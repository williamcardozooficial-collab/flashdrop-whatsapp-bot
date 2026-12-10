const { Client, LocalAuth, Location, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const logger = require('./logger');

let client = null;
let currentQR = null;
let status = { connected: false, phone: null, state: 'DESCONECTADO' };

function getStatus() { return status; }
function getQRCode() { return currentQR; }

// Fecha o browser do Puppeteer com seguranca, sem travar o resto do fluxo
// caso ja tenha caido sozinho.
async function safeDestroy(c) {
  if (!c) return;
  try { await c.destroy(); } catch (e) { /* ja pode estar fechado */ }
}

// O Chrome deixa travas (Singleton*) na pasta da sessao; com a sessao guardada no volume elas
// sobrevivem ao reinicio e o Chrome novo se recusa a abrir. Apaga antes de iniciar.
function limparTravas() {
  const fs = require('fs'), path = require('path');
  const base = path.join(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || '/tmp', 'wwebjs_auth');
  try {
    (fs.readdirSync(base) || []).forEach((d) => {
      ['SingletonLock', 'SingletonCookie', 'SingletonSocket'].forEach((f) => { try { fs.rmSync(path.join(base, d, f), { force: true }); } catch (e) {} });
    });
  } catch (e) {}
}

// ---------- robo atendente do admin ----------
const TIPOS_CLIENTE = ['chat', 'location', 'image', 'video', 'audio', 'ptt', 'document', 'sticker'];
const ehPrivado = (jid) => /@(c\.us|lid)$/.test(String(jid || ''));
const fim8 = (v) => String(v || '').replace(/\D/g, '').slice(-8);
const notificados = new Map();   // ultimos 8 digitos -> quando recebeu aviso automatico (coletado, motoboy chegou...)
const enviadosRobo = new Map();  // texto -> quando o proprio bot mandou (pra nao confundir com o William digitando)
const UMA_HORA = 3600000;
function marcarNotificado(numero) { const k = fim8(numero); if (k.length === 8) notificados.set(k, Date.now()); }
function marcarEnviado(texto) {
  const agora = Date.now(); enviadosRobo.set(String(texto || '').trim(), agora);
  if (enviadosRobo.size > 500) enviadosRobo.forEach((t, k) => { if (agora - t > 5 * 60000) enviadosRobo.delete(k); });
}
// Numero de telefone de verdade (contas novas vem como @lid, um codigo interno que NAO e telefone)
async function numeroDe(c, jid) {
  const id = String(jid || '');
  if (/@c\.us$/.test(id)) return id.split('@')[0];
  try {
    if (typeof c.getContactLidAndPhone === 'function') {
      const r = await Promise.race([c.getContactLidAndPhone([id]), new Promise((ok) => setTimeout(() => ok(null), 8000))]);
      const pn = r && r[0] && r[0].pn; if (pn) return String(pn).split('@')[0];
    }
  } catch (e) {}
  try { const ct = await c.getContactById(id); if (ct && ct.number && ct.id && ct.id.server !== 'lid') return String(ct.number); } catch (e) {}
  return '';
}
// Conversas em que o proprio robo acabou de mandar algo (pino, QR, texto): nao confundir com o William digitando
const roboEscrevendo = new Map();
function marcarChat(chatId) { roboEscrevendo.set(String(chatId), Date.now()); }
async function postBackend(body) {
  const url = (process.env.BACKEND_URL || 'https://flashdrop-backend-production.up.railway.app') + '/robo-admin/mensagem';
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-bot-secret': process.env.BOT_SECRET || 'flashdrop-bot-secret' }, body: JSON.stringify(body) });
  if (!r.ok) return [];
  const j = await r.json().catch(() => ({})); return Array.isArray(j.respostas) ? j.respostas : [];
}
// ---------- trava contra robo (ex.: atendente automatico da Claro) ----------
// Robo responde em 1-3 s e repete menu; pessoa demora pra ler. Se parecer robo, para de responder esse contato por 12h.
const travaRobo = new Map();  // chat -> { rapidas: [tempos], recebidas: [tempos], ultTexto, repetidas, ultResposta, bloqueadoAte }
function pareceRobo(chatId, texto) {
  const agora = Date.now(), k = String(chatId);
  const t = travaRobo.get(k) || { rapidas: [], recebidas: [], ultTexto: '', repetidas: 0, ultResposta: 0, bloqueadoAte: 0 };
  travaRobo.set(k, t);
  if (t.bloqueadoAte > agora) return true;
  t.recebidas = t.recebidas.filter((x) => agora - x < 3 * 60000); t.recebidas.push(agora);
  if (t.ultResposta && agora - t.ultResposta < 1500) t.rapidas.push(agora);
  t.rapidas = t.rapidas.filter((x) => agora - x < 5 * 60000);
  const tx = String(texto || '').trim().toLowerCase();
  // resposta curta ("1", "2", "sim") e normal em menu: so conta repeticao de mensagem longa (menu de outro robo)
  if (tx.length > 15) { t.repetidas = tx === t.ultTexto ? t.repetidas + 1 : 0; t.ultTexto = tx; }
  if (t.rapidas.length >= 4 || t.recebidas.length >= 20 || t.repetidas >= 2) {
    t.bloqueadoAte = agora + 12 * UMA_HORA;
    logger.log('system', 'Robo atendente PAROU de responder ' + k + ' por 12h: parece outro robo respondendo (mensagens rapidas/repetidas)');
    return true;
  }
  return false;
}
async function roboAtender(c, msg) {
  if (msg.fromMe || msg.isStatus || !ehPrivado(msg.from)) return;
  if (TIPOS_CLIENTE.indexOf(msg.type) === -1) return;
  if (msg.type === 'chat' && !String(msg.body || '').trim()) return;
  if (pareceRobo(msg.from, msg.type === 'chat' ? msg.body : msg.type)) return;
  const numero = await numeroDe(c, msg.from); if (!numero) return;
  // Cliente de loja que recebeu aviso automatico ha menos de 1h e respondeu: o robo nao entra na conversa
  const t = notificados.get(fim8(numero)); if (t && Date.now() - t < UMA_HORA) return;
  const loc = msg.type === 'location' && msg.location ? { lat: parseFloat(msg.location.latitude), lng: parseFloat(msg.location.longitude) } : {};
  const respostas = await postBackend(Object.assign({ phone: numero, texto: msg.type === 'chat' ? msg.body : '', tipo: msg.type }, loc));
  for (const r of respostas) {
    if (!r || !r.texto) continue;
    await new Promise((ok) => setTimeout(ok, 1200));
    marcarEnviado(r.texto); marcarChat(msg.from);
    if (r.imagem) {
      // QR Code do Pix: imagem com o texto de legenda
      const b64 = String(r.imagem).replace(/^data:image\/\w+;base64,/, '');
      await c.sendMessage(msg.from, new MessageMedia('image/png', b64, 'pix.png'), { caption: r.texto });
    } else if (r.loc && isFinite(parseFloat(r.loc.lat)) && isFinite(parseFloat(r.loc.lng))) {
      // Pino no mapa pra conferir o endereco, e a pergunta logo depois
      await c.sendMessage(msg.from, new Location(parseFloat(r.loc.lat), parseFloat(r.loc.lng), { name: r.loc.nome || '' }));
      marcarChat(msg.from);
      await new Promise((ok) => setTimeout(ok, 800));
      marcarChat(msg.from);
      await c.sendMessage(msg.from, r.texto);
    } else {
      await c.sendMessage(msg.from, r.texto);
    }
  }
  if (respostas.length) { const t = travaRobo.get(String(msg.from)); if (t) t.ultResposta = Date.now(); logger.log('outgoing', 'Robo atendente respondeu ' + numero); }
}
async function roboDeMim(c, msg) {
  if (!ehPrivado(msg.to) || msg.isStatus) return;
  // Qualquer resposta do William conta: texto, audio, foto, figurinha, documento...
  if (msg.type === 'chat') {
    const txt = String(msg.body || '').trim(); if (!txt) return;
    const t = enviadosRobo.get(txt); if (t && Date.now() - t < 2 * 60000) return; // foi o robo
  } else {
    // midia: o robo so manda pino do mapa e QR do Pix, logo depois de marcar a conversa; o resto e do William
    if (['e2e_notification', 'notification_template', 'gp2', 'protocol', 'revoked', 'ciphertext', 'call_log'].indexOf(msg.type) !== -1) return;
    const cap = String(msg.body || '').trim(); const t = cap && enviadosRobo.get(cap); if (t && Date.now() - t < 2 * 60000) return;
    const r = roboEscrevendo.get(String(msg.to)); if (r && Date.now() - r < 20000) return; // foi o robo (pino/QR)
  }
  const tr = travaRobo.get(String(msg.to)); if (tr) tr.bloqueadoAte = 0; // William assumiu: o backend pausa 10 min (renova a cada mensagem dele)
  const numero = await numeroDe(c, msg.to); if (!numero) return;
  await postBackend({ phone: numero, deMim: true });
}

// ---------- limpeza automatica das conversas paradas ----------
// Apaga (a conversa inteira) as conversas PRIVADAS sem mensagem ha mais de X dias. Nunca grupo, nunca conversa fixada.
// Roda uma vez por dia, quando o Flash Drop ABRE (fechado nao apaga nada).
function cfgLimpezaArq() { return require('path').join(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || '/tmp', 'limpeza.json'); }
function lerLimpeza() { try { return Object.assign({ ativo: true, dias: 7, ultimaData: '', ultimaQtd: 0 }, JSON.parse(require('fs').readFileSync(cfgLimpezaArq(), 'utf8'))); } catch (e) { return { ativo: true, dias: 7, ultimaData: '', ultimaQtd: 0 }; } }
function salvarLimpeza(c) { try { require('fs').writeFileSync(cfgLimpezaArq(), JSON.stringify(c)); } catch (e) {} }
function hojeBR() { return new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10); }
let limpando = false;
// Apagar de verdade: o "apagar" do WhatsApp Web as vezes so esvazia a conversa (principalmente as que ja estavam vazias)
// e ela continua na lista. Entao confere se sumiu e, se nao, tenta de outro jeito.
async function sumiuDaLista(c, id) {
  try { return await c.pupPage.evaluate((cid) => { const w = window.require('WAWebWidFactory').createWid(cid); return !window.require('WAWebCollections').Chat.get(w); }, id); }
  catch (e) { return false; }
}
let diagN = 0;
async function apagarDeVez(c, ch) {
  const id = ch.id && ch.id._serialized;
  const espera = (ms) => new Promise((ok) => setTimeout(ok, ms));
  let erro = '', info = null;
  // Limpa (com favoritas) e apaga "com status"; o apagar comum so esvaziava as conversas que ja estavam vazias
  try {
    info = await c.pupPage.evaluate(async (cid) => {
      const w = window.require('WAWebWidFactory').createWid(cid);
      const chat = window.require('WAWebCollections').Chat.get(w); if (!chat) return { sumiu: true };
      const o = { efemera: chat.ephemeralDuration || 0, msgs: chat.msgs ? chat.msgs.length : null };
      try { await window.require('WAWebChatClearBridge').sendClear(chat, true); o.limpou = true; } catch (e) { o.limpouErro = e.message; }
      const D = window.require('WAWebDeleteChatAction');
      try { o.r1 = String(await D.sendDeleteWithStatus(chat)); } catch (e) { o.r1 = 'erro: ' + e.message; }
      return o;
    }, id);
    if (info && info.sumiu) return { ok: true, jeito: 'ja tinha sumido' };
  } catch (e) { erro = e.message; }
  await espera(1500);
  if (await sumiuDaLista(c, id)) return { ok: true, jeito: 'limpar+apagar' };
  try { await ch.delete(); } catch (e) { erro = erro || e.message; }
  await espera(1200);
  if (await sumiuDaLista(c, id)) return { ok: true, jeito: 'apagar comum' };
  if (diagN < 3) { diagN++; logger.log('system', 'Limpeza ficou: ' + JSON.stringify(info) + (erro ? ' erro=' + erro : '')); }
  return { ok: false, erro };
}
async function limparConversas(c, forcar) {
  const cfg = lerLimpeza();
  if (limpando || !c || !status.connected || (!cfg.ativo && !forcar)) return { ok: false };
  if (!forcar && cfg.ultimaData === hojeBR()) return { ok: false, jaHoje: true };
  limpando = true; let apagadas = 0;
  try {
    const limite = Date.now() - Math.max(1, parseInt(cfg.dias, 10) || 7) * 86400000;
    const chats = await c.getChats();
    let grupos = 0, fixadas = 0, recentes = 0, semData = 0;
    // A data da conversa no WhatsApp sobe com avisos automaticos (ex: "mensagens temporarias", codigo de seguranca),
    // entao confere a ultima mensagem DE VERDADE (texto, foto, audio...) de cada conversa.
    const REAIS = ['chat', 'image', 'video', 'audio', 'ptt', 'document', 'sticker', 'location', 'vcard', 'multi_vcard'];
    const alvo = [];
    for (const ch of chats) {
      if (alvo.length >= 1000) break;
      if (ch.isGroup || !ehPrivado(ch.id && ch.id._serialized)) { grupos++; continue; }
      if (ch.pinned) { fixadas++; continue; }
      let ts = 0;
      try {
        const msgs = await ch.fetchMessages({ limit: 15 });
        (msgs || []).forEach((m) => { if (REAIS.indexOf(m.type) !== -1) ts = Math.max(ts, (parseInt(m.timestamp, 10) || 0) * 1000); });
      } catch (e) { ts = (parseInt(ch.timestamp, 10) || 0) * 1000; }
      if (!ts) { semData++; alvo.push(ch); continue; }
      if (ts > limite) { recentes++; continue; }
      alvo.push(ch);
    }
    logger.log('system', 'Limpeza comecou: ' + alvo.length + ' pra apagar de ' + chats.length + ' conversas (' + recentes + ' recentes, ' + fixadas + ' fixadas, ' + grupos + ' grupos/outros, ' + semData + ' sem data)');
    let ficaram = 0, feitas = 0; const jeitos = {};
    for (const ch of alvo) {
      const r = await apagarDeVez(c, ch); feitas++;
      if (r.ok) { apagadas++; jeitos[r.jeito] = (jeitos[r.jeito] || 0) + 1; } else ficaram++;
      if (feitas % 50 === 0) { cfg.ultimaQtd = apagadas; logger.log('system', 'Limpeza: ' + feitas + '/' + alvo.length + ' (sumiram ' + apagadas + ', ficaram ' + ficaram + ')'); }
      await new Promise((ok) => setTimeout(ok, 500));
    }
    logger.log('system', 'Limpeza conferida: sumiram ' + apagadas + ' ' + JSON.stringify(jeitos) + ', continuam na lista ' + ficaram);
    cfg.ultimaData = hojeBR(); cfg.ultimaQtd = apagadas; salvarLimpeza(cfg);
    logger.log('system', 'Limpeza: ' + apagadas + ' conversa(s) parada(s) ha mais de ' + cfg.dias + ' dias apagada(s)');
    return { ok: true, apagadas };
  } catch (e) { logger.log('error', 'Limpeza: ' + e.message); return { ok: false, erro: e.message }; }
  finally { limpando = false; }
}
async function fdAberto() {
  try {
    const r = await fetch((process.env.BACKEND_URL || 'https://flashdrop-backend-production.up.railway.app') + '/funcionamento');
    const j = await r.json(); return !!j && j.aberto_agora !== false;
  } catch (e) { return false; }
}
// Fica acordado no horario do Flash Drop OU no horario do robo atendente (configurado no admin)
async function precisaAcordado() {
  try {
    const r = await fetch((process.env.BACKEND_URL || 'https://flashdrop-backend-production.up.railway.app') + '/robo-admin/acordado');
    const j = await r.json(); if (j && typeof j.acordado === 'boolean') return j.acordado;
  } catch (e) {}
  return fdAberto();
}
// ---------- hibernar com o Flash Drop fechado ----------
// Fechado e 10 min sem mandar nada: fecha o Chrome (o login fica guardado no volume) e "dorme".
// Abriu: acorda sozinho. Precisou mandar aviso dormindo: acorda na hora, manda e depois volta a dormir.
let dormindo = false, ultimaAtividade = Date.now(), acordando = null;
function atividade() { ultimaAtividade = Date.now(); }
async function dormir() {
  if (dormindo || !client || limpando) return;
  dormindo = true; const old = client; client = null; currentQR = null;
  status = { connected: false, phone: status.phone, state: 'DORMINDO' };
  logger.log('system', 'Flash Drop fechado e fora do horario do robo: dormindo (economia). Acorda sozinho quando abrir ou quando precisar mandar aviso.');
  await safeDestroy(old);
}
// Acorda e espera conectar (ate 2 min). Usado pelas rotas de envio quando chega aviso com o robo dormindo.
function acordar() {
  atividade();
  if (!dormindo) return Promise.resolve();
  if (acordando) return acordando;
  dormindo = false; logger.log('system', 'Robo acordando...');
  status = { connected: false, phone: status.phone, state: 'ACORDANDO' };
  createClient();
  acordando = new Promise((ok) => {
    const ini = Date.now();
    const t = setInterval(() => { if (status.connected || Date.now() - ini > 120000) { clearInterval(t); acordando = null; ok(); } }, 1000);
  });
  return acordando;
}
// Primeira conferencia 2 min depois de ligar (nao espera os 5 min). Versao nova da limpeza: roda de novo uma vez.
setTimeout(async () => {
  if (!client || !status.connected || limpando) return;
  const cfg = lerLimpeza();
  if (cfg.ativo && cfg.versao !== 7) { cfg.versao = 7; salvarLimpeza(cfg); limparConversas(client, true).catch(() => {}); return; }
  if (cfg.ativo && cfg.ultimaData !== hojeBR() && (await fdAberto())) limparConversas(client).catch(() => {});
}, 2 * 60000);
// A cada 5 min: aberto -> acorda (se dormindo) e limpa as conversas 1x no dia; fechado e parado -> dorme
setInterval(async () => {
  const aberto = await precisaAcordado();
  if (aberto) {
    if (dormindo) await acordar();
    if (!client || !status.connected || limpando) return;
    const cfg = lerLimpeza(); if (cfg.ativo && cfg.ultimaData !== hojeBR() && (await fdAberto())) limparConversas(client).catch(() => {});
  } else if (!dormindo && client && status.connected && Date.now() - ultimaAtividade > 10 * 60000) {
    await dormir();
  }
}, 5 * 60000);

function createClient() {
  limparTravas();
  const newClient = new Client({
    // Sessao do WhatsApp numa pasta que sobrevive ao redeploy (volume do Railway em DATA_DIR, ex: /data).
    // Sem DATA_DIR continua em /tmp (perde o login a cada atualizacao, como antes).
    authStrategy: new LocalAuth({ dataPath: require('path').join(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || '/tmp', 'wwebjs_auth') }),
    puppeteer: {
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--disable-software-rasterizer',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-default-apps',
        '--disable-sync',
        '--disable-translate',
        '--hide-scrollbars',
        '--mute-audio',
        '--safebrowsing-disable-auto-update',
        '--ignore-certificate-errors',
        '--disable-web-security'
      ],
      headless: true,
            protocolTimeout: 120000
    }
  });

  // Se enquanto isso outro createClient()/restartClient() ja rolou, esse
  // client virou "velho" e nao deve mais mexer no estado global (evita
  // condicao de corrida e client duplicado rodando ao mesmo tempo).
  const isCurrent = () => client === newClient;

  newClient.on('qr', async (qr) => {
    if (!isCurrent()) return;
    console.log('QR Code gerado, escaneie no painel admin');
    status = { connected: false, phone: null, state: 'AGUARDANDO_QR' };
    try {
      currentQR = await qrcode.toDataURL(qr);
    } catch (e) {
      console.error('Erro ao gerar QR:', e);
    }
  });

  newClient.on('ready', () => {
    if (!isCurrent()) return;
    console.log('WhatsApp conectado!');
    currentQR = null;
    const info = newClient.info;
    status = { connected: true, phone: info ? info.wid.user : 'Desconhecido', state: 'CONECTADO' };
    logger.log('system', 'WhatsApp conectado: ' + status.phone);

  });

  newClient.on('disconnected', async (reason) => {
    if (!isCurrent()) return;
    console.log('WhatsApp desconectado:', reason);
    status = { connected: false, phone: null, state: 'DESCONECTADO' };
    currentQR = null;
    logger.log('system', 'WhatsApp desconectado: ' + reason);
    client = null;
    // Fecha o browser desse client explicitamente - o evento 'disconnected'
    // por si so nao mata o processo do Chrome, que ficaria orfao consumindo
    // memoria pra sempre (era o mesmo bug corrigido no bot da loja).
    await safeDestroy(newClient);
    setTimeout(() => { if (!client) createClient(); }, 10000);
  });

  // Robo atendente do admin: repassa ao backend so mensagem privada de verdade (sem grupo, status ou aviso do WhatsApp).
  // O backend decide se responde (robo ligado no painel + Flash Drop aberto).
  newClient.on('message', (msg) => {
    if (!isCurrent()) return;
    atividade();
    roboAtender(newClient, msg).catch((e) => logger.log('error', 'Robo atendente: ' + e.message));
  });
  // William respondeu pelo celular (mensagem dele que nao foi o robo que mandou): avisa o backend pra pausar 30 min
  newClient.on('message_create', (msg) => {
    if (!isCurrent() || !msg.fromMe) return;
    roboDeMim(newClient, msg).catch(() => {});
  });

  newClient.initialize().catch(err => {
    console.error('Erro ao inicializar WhatsApp:', err);
    if (!isCurrent()) return;
    client = null;
    setTimeout(() => { if (!client) createClient(); }, 30000);
  });

  client = newClient;
  return newClient;
}

function getClient() {
  if (!client) { if (dormindo) { acordar(); return client; } createClient(); }
  return client;
}

async function sendMessage(phone, text) {
  const c = getClient();
  if (!status.connected) throw new Error('WhatsApp nao conectado');

  // Limpa o numero: remove tudo que nao e digito
  let digits = phone.replace(/\D/g, '');

  // Remove 55 inicial se ja tiver (evita duplicar)
  if (digits.startsWith('55') && digits.length > 11) digits = digits.slice(2);

  // Garante o 9 apos DDD para celular brasileiro (10 digitos -> 11)
  if (digits.length === 10) digits = digits.slice(0, 2) + '9' + digits.slice(2);

  // Monta JID com codigo do pais
  const jid = '55' + digits + '@c.us';
  await c.sendMessage(jid, text);
  logger.log('outgoing', 'Mensagem enviada para ' + jid);
}

async function restartClient() {
  dormindo = false; atividade();
  status = { connected: false, phone: null, state: 'REINICIANDO' };
  currentQR = null;
  const old = client;
  client = null;
  await safeDestroy(old);
  setTimeout(() => { if (!client) createClient(); }, 5000);
}

module.exports = { acordar, atividade, estaDormindo: () => dormindo, getClient, getStatus, getQRCode, sendMessage, restartClient, marcarNotificado, marcarEnviado, lerLimpeza, salvarLimpeza, limparConversas: (forcar) => limparConversas(client, forcar) };
