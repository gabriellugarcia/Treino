// Sincronização com Firebase (login + Firestore).
// O app continua funcionando só com os dados locais; este módulo apenas espelha
// esses dados na conta do usuário e traz as mudanças feitas em outros aparelhos.
//
// Estrutura no Firestore:
//   usuarios/{uid}/dados/principal   → { treinos, config, sessao, atualizadoEm }
//   usuarios/{uid}/historico/{id}    → um documento por treino realizado
import { FIREBASE_CONFIG } from './firebase-config.js';

const SDK = 'https://www.gstatic.com/firebasejs/13.4.0/';
const nuvem = { status: 'desligado', user: null, erro: '' };
window.nuvem = nuvem;

let A, F, auth, fs, refPrincipal, colHistorico;
let cancelar = [];            // listeners ativos
let histSincronizado = new Set();
let timerEnvio = null;
let renderPendente = false;
let mesclado = false;         // a junção inicial com a nuvem terminou?
let juntando = false, timerJuncao = null, sessaoLogin = 0;
const CHAVE_UID = 'meutreino.syncUid';

/* ---------- utilidades ---------- */
const limpo = o => JSON.parse(JSON.stringify(o ?? null));   // remove undefined (o Firestore não aceita)
const ERROS = {
  'auth/invalid-credential': 'E-mail ou senha incorretos.',
  'auth/wrong-password': 'E-mail ou senha incorretos.',
  'auth/user-not-found': 'Não existe conta com esse e-mail.',
  'auth/email-already-in-use': 'Já existe uma conta com esse e-mail. Use "Entrar" ou "Entrar com Google".',
  'auth/weak-password': 'A senha precisa ter pelo menos 6 caracteres.',
  'auth/invalid-email': 'E-mail inválido.',
  'auth/missing-password': 'Digite a senha.',
  'auth/popup-closed-by-user': 'Login cancelado.',
  'auth/network-request-failed': 'Sem internet. Tente de novo quando estiver conectado.',
  'auth/unauthorized-domain': 'Este endereço não está autorizado no Firebase (Authentication → Configurações → Domínios autorizados).',
  'auth/too-many-requests': 'Muitas tentativas. Aguarde um pouco e tente de novo.',
  'permission-denied': 'Sem permissão no Firestore. Confira as regras de segurança.',
};
function mostrarErro(e){
  console.warn('[nuvem]', e);
  nuvem.erro = ERROS[e?.code] || e?.message || String(e);
  atualizarUI();
}
function campoEmFoco(){ const a = document.activeElement; return a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName); }

/* Re-renderiza sem atrapalhar quem está digitando ou editando um treino */
function renderSeguro(){
  if (document.getElementById('tNome') || campoEmFoco()) { renderPendente = true; return; }
  renderPendente = false; render();
}
document.addEventListener('focusout', () => setTimeout(() => {
  if (renderPendente && !document.getElementById('tNome') && !campoEmFoco()) { renderPendente = false; render(); }
}, 300));

function atualizarUI(){
  const mostraAviso = tab !== 'config' && !db.treinos.length && !db.sessao;   // telas vazias exibem o convite de login
  if (mostraAviso) return renderSeguro();
  if (tab !== 'config') return;
  if (campoEmFoco()) {
    const el = document.getElementById('nuvemStatus'); if (el) el.innerHTML = textoStatus();
    return;
  }
  render();
}

/* ---------- HTML da seção em Ajustes ---------- */
function textoStatus(){
  return ({
    'nao-configurado': 'Sincronização não configurada.',
    'carregando': 'Carregando…',
    'sem-sdk': '⚠️ Sem internet para carregar a sincronização. Os dados continuam salvos neste aparelho.',
    'desligado': 'Entre para guardar seus treinos na nuvem e usar em vários aparelhos. Faça isso antes de adicionar o app à Tela de Início: no iPhone, o app instalado começa vazio.',
    'aguardando': '⏳ Não consegui falar com a nuvem. Seus dados continuam neste aparelho e vou tentar de novo.',
    'sincronizando': '🔄 Sincronizando…',
    'pendente': '⏳ Alterações salvas no aparelho, aguardando internet para enviar.',
    'ok': '✅ Tudo sincronizado.',
  })[nuvem.status] || '';
}
window.nuvemHTML = function(){
  const s = nuvem.status;
  let h = `<h2>Sincronização</h2><div class="card">`;
  if (nuvem.user) {
    h += `<div class="row"><div class="grow"><b>${esc(nuvem.user.email || nuvem.user.displayName || 'Conectado')}</b>
            <div class="muted" id="nuvemStatus">${textoStatus()}</div></div>
          <button class="ghost" onclick="nuvemSair()">Sair</button></div>`;
  } else {
    h += `<p class="muted" style="margin-top:0" id="nuvemStatus">${textoStatus()}</p>`;
    if (s === 'desligado') {
      h += `<button class="primary block" onclick="nuvemEntrarGoogle()">Entrar com Google</button>
        <details style="margin-top:10px"><summary class="muted" style="cursor:pointer">Entrar com e-mail e senha</summary>
          <label>E-mail</label><input id="nvEmail" type="email" autocomplete="username" inputmode="email">
          <label>Senha</label><input id="nvSenha" type="password" autocomplete="current-password">
          <div class="grid2" style="margin-top:10px">
            <button class="primary" onclick="nuvemEntrarEmail(false)">Entrar</button>
            <button onclick="nuvemEntrarEmail(true)">Criar conta</button></div>
          <button class="ghost" style="margin-top:6px" onclick="nuvemRecuperarSenha()">Esqueci a senha</button>
        </details>`;
    }
  }
  if (nuvem.erro) h += `<p style="color:var(--danger);font-size:.85rem;margin:8px 0 0">${esc(nuvem.erro)}</p>`;
  return h + `</div>`;
};

/* convite mostrado em Montar e Praticar quando não há nenhum treino */
window.nuvemConvite = function(){
  const erro = nuvem.erro ? `<p style="color:var(--danger);font-size:.85rem;margin:8px 0 0">${esc(nuvem.erro)}</p>` : '';
  if (nuvem.user && ['sincronizando', 'aguardando'].includes(nuvem.status))
    return `<div class="card" style="text-align:center"><p class="muted" style="margin:0">${nuvem.status === 'sincronizando' ? '🔄 Buscando seus treinos…' : textoStatus()}</p>${erro}</div>`;
  if (nuvem.status !== 'desligado') return '';
  return `<div class="card" style="text-align:center"><b>Já tem treinos salvos?</b>
    <p class="muted" style="margin:4px 0 10px">Entre na sua conta para recuperar treinos, histórico e configurações.</p>
    <button class="primary block" onclick="nuvemEntrarGoogle()">Entrar com Google</button>
    <button class="ghost" style="margin-top:6px" onclick="tab='config';render()">Outras opções</button>${erro}</div>`;
};

/* ---------- inicialização ---------- */
if (!FIREBASE_CONFIG || !FIREBASE_CONFIG.apiKey) {
  nuvem.status = 'nao-configurado';
} else {
  iniciar();
}

async function iniciar(){
  nuvem.status = 'carregando';
  let App;
  try {
    [App, A, F] = await Promise.all([
      import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-firestore.js')]);
  } catch (e) { nuvem.status = 'sem-sdk'; atualizarUI(); return; }

  const app = App.initializeApp(FIREBASE_CONFIG);
  try {
    fs = F.initializeFirestore(app, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }) });
  } catch (e) { fs = F.getFirestore(app); }
  auth = A.getAuth(app);
  A.useDeviceLanguage(auth);
  A.getRedirectResult(auth).catch(mostrarErro);

  window.nuvemEntrarGoogle = async () => {
    nuvem.erro = '';
    const p = new A.GoogleAuthProvider();
    try { await A.signInWithPopup(auth, p); }
    catch (e) {
      if (['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment', 'auth/cancelled-popup-request'].includes(e.code))
        return A.signInWithRedirect(auth, p).catch(mostrarErro);
      mostrarErro(e);
    }
  };
  window.nuvemEntrarEmail = async (criar) => {
    nuvem.erro = '';
    const email = document.getElementById('nvEmail').value.trim(), senha = document.getElementById('nvSenha').value;
    try {
      if (criar) await A.createUserWithEmailAndPassword(auth, email, senha);
      else await A.signInWithEmailAndPassword(auth, email, senha);
    } catch (e) { mostrarErro(e); }
  };
  window.nuvemRecuperarSenha = async () => {
    const email = document.getElementById('nvEmail').value.trim();
    if (!email) return mostrarErro({ code: 'auth/invalid-email' });
    try { await A.sendPasswordResetEmail(auth, email); alert('Enviamos um e-mail para redefinir a senha.'); }
    catch (e) { mostrarErro(e); }
  };
  window.nuvemSair = async () => {
    if (!confirm('Sair da conta? Os dados continuam neste aparelho, mas param de sincronizar.')) return;
    await enviarAgora();
    await A.signOut(auth);
  };

  A.onAuthStateChanged(auth, u => { u ? conectar(u) : desconectar(); });
}

function desconectar(){
  pararDeEscutar();
  refPrincipal = colHistorico = null;
  nuvem.user = null; nuvem.status = 'desligado';
  atualizarUI();
}

/* ---------- conexão: junta dados locais e da nuvem, depois escuta mudanças ---------- */
// Regra de segurança: enquanto a junção inicial não terminar (mesclado = false), nada é
// enviado e nenhuma mudança da nuvem é aplicada. Assim uma falha de internet no login
// não apaga os dados do aparelho nem sobrescreve a nuvem com um app vazio.
async function conectar(u){
  pararDeEscutar();
  nuvem.user = u; nuvem.status = 'sincronizando'; nuvem.erro = ''; atualizarUI();
  refPrincipal = F.doc(fs, 'usuarios', u.uid, 'dados', 'principal');
  colHistorico = F.collection(fs, 'usuarios', u.uid, 'historico');
  await juntar();
}
function pararDeEscutar(){
  sessaoLogin++; mesclado = false; juntando = false;
  clearTimeout(timerJuncao); clearTimeout(timerEnvio); timerEnvio = null;
  cancelar.forEach(f => f()); cancelar = [];
}
function lerUidAnterior(){ try { return localStorage.getItem(CHAVE_UID); } catch (e) { return null; } }

async function juntar(){
  if (mesclado || juntando || !nuvem.user) return;
  juntando = true; clearTimeout(timerJuncao);
  const minha = sessaoLogin, uid = nuvem.user.uid;
  const conhecido = lerUidAnterior() === uid;    // este aparelho já sincronizou com esta conta
  try {
    // primeiro login: só confia na resposta do servidor (o cache vazio pareceria "sem dados")
    const [snap, hs] = await Promise.all(conhecido
      ? [F.getDoc(refPrincipal), F.getDocs(colHistorico)]
      : [F.getDocFromServer(refPrincipal), F.getDocsFromServer(colHistorico)]);
    if (minha !== sessaoLogin) return;
    if (snap.exists()) {
      const r = snap.data(), daNuvem = r.treinos || [];
      // a nuvem manda, a não ser que este aparelho tenha mudanças mais novas que ainda não subiram
      const localMaisNovo = conhecido && (db.atualizadoEm || 0) > (r.atualizadoEm || 0);
      const [base, extra] = localMaisNovo ? [db.treinos, daNuvem] : [daNuvem, db.treinos];
      const ids = new Set(base.map(t => t.id));
      // treinos excluídos em qualquer aparelho não voltam pela junção
      const excluidos = new Set([...(db.excluidos || []), ...(r.excluidos || [])].filter(id => !ids.has(id)));
      db.treinos = [...base, ...extra.filter(t => !ids.has(t.id) && !excluidos.has(t.id))];
      db.excluidos = [...excluidos].slice(-300);
      if (!localMaisNovo) {
        db.config = { ...CONFIG_PADRAO, ...(r.config || {}) };
        db.sessao = db.sessao || r.sessao || null;
      }
    }
    // histórico: união dos dois lados
    const nuvemHist = new Map(hs.docs.map(d => [d.id, d.data()]));
    const soLocal = db.historico.filter(h => !nuvemHist.has(h.id));
    db.historico = [...nuvemHist.values(), ...soLocal].sort((a, b) => a.inicio - b.inicio);
    histSincronizado = new Set(nuvemHist.keys());

    db.atualizadoEm = Date.now();
    mesclado = true; nuvem.erro = '';
    try { localStorage.setItem(CHAVE_UID, uid); } catch (e) {}
    salvarLocal(); aplicarAparencia(); renderSeguro();
    await enviarAgora();     // sobe o resultado da junção
    if (minha !== sessaoLogin) return;
  } catch (e) {
    if (minha !== sessaoLogin) return;
    console.warn('[nuvem] junção falhou, tentando de novo em breve', e);
    if (e?.code === 'permission-denied') nuvem.erro = ERROS['permission-denied'];
    nuvem.status = 'aguardando'; atualizarUI();
    timerJuncao = setTimeout(juntar, 15000);
    return;
  } finally { if (minha === sessaoLogin) juntando = false; }
  escutar();
}

function escutar(){
  // mudanças vindas de outros aparelhos
  cancelar.push(F.onSnapshot(refPrincipal, { includeMetadataChanges: true }, s => {
    atualizarStatus(s.metadata);
    if (!s.exists() || s.metadata.hasPendingWrites) return;
    const r = s.data();
    if ((r.atualizadoEm || 0) <= (db.atualizadoEm || 0)) return;
    db.treinos = r.treinos || [];
    db.config = { ...CONFIG_PADRAO, ...(r.config || {}) };
    db.sessao = r.sessao ?? null;
    db.excluidos = r.excluidos || [];
    db.atualizadoEm = r.atualizadoEm;
    if (db.sessao === null && typeof ui !== 'undefined') ui.exAberto = null;
    salvarLocal(); aplicarAparencia(); renderSeguro();
  }, mostrarErro));

  cancelar.push(F.onSnapshot(colHistorico, { includeMetadataChanges: true }, s => {
    atualizarStatus(s.metadata);
    if (s.metadata.fromCache) return;   // o cache pode estar incompleto: nunca remove registros por causa dele
    const novo = s.docs.map(d => d.data()).sort((a, b) => a.inicio - b.inicio);
    const mudou = novo.length !== db.historico.length || novo.some((h, i) => h.id !== db.historico[i]?.id);
    histSincronizado = new Set(s.docs.map(d => d.id));
    if (!mudou) return;
    db.historico = novo;
    salvarLocal(); renderSeguro();
  }, mostrarErro));
}

function atualizarStatus(meta){
  const antes = nuvem.status;
  nuvem.status = meta.hasPendingWrites ? (navigator.onLine ? 'sincronizando' : 'pendente') : 'ok';
  if (antes !== nuvem.status) atualizarUI();
}

/* grava no aparelho sem disparar um novo envio */
function salvarLocal(){ window.__aplicandoRemoto = true; try { save(); } finally { window.__aplicandoRemoto = false; } }

/* ---------- envio (chamado a cada save() do app) ---------- */
window.nuvemSalvar = function(){
  if (!nuvem.user || !mesclado) return;   // antes da junção, fica só no aparelho
  sincronizarHistorico();
  clearTimeout(timerEnvio);
  timerEnvio = setTimeout(enviarPrincipal, 800);   // agrupa digitação rápida
};
function sincronizarHistorico(){
  const ids = new Set(db.historico.map(h => h.id));
  for (const h of db.historico) if (!histSincronizado.has(h.id)) {
    F.setDoc(F.doc(colHistorico, h.id), limpo(h)).catch(mostrarErro); histSincronizado.add(h.id);
  }
  for (const id of [...histSincronizado]) if (!ids.has(id)) {
    F.deleteDoc(F.doc(colHistorico, id)).catch(mostrarErro); histSincronizado.delete(id);
  }
}
function enviarPrincipal(){
  timerEnvio = null;
  return F.setDoc(refPrincipal, limpo({
    treinos: db.treinos, config: db.config, sessao: db.sessao, excluidos: db.excluidos || [], atualizadoEm: db.atualizadoEm || Date.now(),
  })).catch(mostrarErro);
}
async function enviarAgora(){
  if (!nuvem.user || !mesclado) return;
  clearTimeout(timerEnvio);
  sincronizarHistorico();
  // com cache offline o setDoc só resolve quando o servidor confirma; não esperar se estiver sem internet
  const p = enviarPrincipal();
  if (navigator.onLine) await Promise.race([p, new Promise(r => setTimeout(r, 3000))]);
}
// ao sair do app, envia o que estiver pendente na hora
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && timerEnvio) enviarAgora(); });
window.addEventListener('online', () => { atualizarUI(); juntar(); });
window.addEventListener('offline', () => { if (nuvem.user) { nuvem.status = 'pendente'; atualizarUI(); } });
