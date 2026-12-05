require('dotenv').config();
const express = require('express');
const path = require('path');
const { acordar, getClient, getStatus, getQRCode, restartClient, marcarNotificado, marcarEnviado, lerLimpeza, salvarLimpeza, limparConversas } = require('./whatsapp');
const logger = require('./logger'); function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); } function withTimeout(promise, ms, label) { return new Promise(function (resolve, reject) { var timer = setTimeout(function () { reject(new Error('TIMEOUT: ' + label + ' demorou mais de ' + ms + 'ms')); }, ms); Promise.resolve(promise).then(function (v) { clearTimeout(timer); resolve(v); }, function (e) { clearTimeout(timer); reject(e); }); }); }
// sendWithRetry agora tambem coloca o timeout (nao so os erros classicos do
// Puppeteer) como motivo para reiniciar o WhatsApp e tentar de novo. Antes,
// um travamento tipo "TIMEOUT: getNumberId demorou..." nao disparava o
// reinicio automatico - so falhava e ficava travado ate alguem clicar em
// "Reconectar" manualmente no painel.
async function sendWithRetry(sendFn, timeoutMs, label) {
  timeoutMs = timeoutMs || 25000;
  label = label || 'operacao';
  try {
    await withTimeout(sendFn(), timeoutMs, label);
  } catch (e) {
    if (/Runtime\.callFunctionOn timed out|Protocol error|Target closed|^TIMEOUT:/i.test(e.message)) {
      logger.log('error', 'Falha transitoria (' + label + '), reiniciando WhatsApp e tentando novamente: ' + e.message);
      await restartClient();
      await sleep(10000);
      await withTimeout(sendFn(), timeoutMs, label);
      return;
    }
    throw e;
  }
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '../admin')));

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'flashdrop@2026';
const BOT_SECRET = process.env.BOT_SECRET || 'flashdrop-bot-secret';
// Pasta que sobrevive ao redeploy (volume do Railway). Sem ela, /tmp como antes.
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || '/tmp';
try { require('fs').mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}

function basicAuth(req, res, next) {
  // O painel admin do Flash Drop chama pelo backend com o segredo do bot (sem login separado)
  if (req.headers['x-bot-secret'] && req.headers['x-bot-secret'] === BOT_SECRET) return next();
  const auth = req.headers['authorization'];
  if (!auth || !auth.startsWith('Basic ')) {
    res.set('WWW-Authenticate', 'Basic realm="Admin"');
    return res.status(401).send('Autenticação necessária');
  }
  const [user, pass] = Buffer.from(auth.slice(6), 'base64').toString().split(':');
  if (user === ADMIN_USER && pass === ADMIN_PASS) return next();
  res.set('WWW-Authenticate', 'Basic realm="Admin"');
  return res.status(401).send('Credenciais inválidas');
}

app.get('/health', (req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

app.get('/api/status', basicAuth, (req, res) => {
  res.json(getStatus());
});

app.get('/api/qrcode', basicAuth, (req, res) => {
  const qr = getQRCode();
  if (!qr) return res.json({ qr: null });
  res.json({ qr });
});

app.post('/api/restart', basicAuth, async (req, res) => {
  await restartClient();
  res.json({ ok: true, message: 'Reconectando...' });
})
app.post('/api/logout', basicAuth, async (req, res) => {
  try {
    const c = getClient();
    if (c) await c.logout();
    logger.log('WhatsApp desconectado via painel admin');
    res.json({ ok: true });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});
;

app.get('/admin', basicAuth, (req, res) => {
  res.sendFile(path.join(__dirname, '../admin/index.html'));
});

// Limpeza automatica das conversas paradas (configurada pelo painel admin do Flash Drop)
app.get('/api/limpeza', basicAuth, (req, res) => { res.json(lerLimpeza()); });
app.post('/api/limpeza', basicAuth, async (req, res) => {
  const c = lerLimpeza(), b = req.body || {};
  if (b.ativo !== undefined) c.ativo = !!b.ativo;
  if (b.dias !== undefined) c.dias = Math.min(90, Math.max(1, parseInt(b.dias, 10) || 7));
  salvarLimpeza(c);
  let r = null; if (b.agora) r = await limparConversas(true);
  res.json(Object.assign(lerLimpeza(), { resultado: r }));
});

app.get('/api/logs', basicAuth, (req, res) => {
  res.json(logger.getLogs());
});

// Rota interna para envio de mensagem WhatsApp (chamada pelo backend)
app.post('/api/send-message', async (req, res) => {
  const secret = req.headers['x-bot-secret'];
  if (secret !== BOT_SECRET) {
    return res.status(403).json({ error: 'Acesso negado' });
  }
  const { phone, message } = req.body;
  if (!phone || !message) {
    return res.status(400).json({ error: 'phone e message são obrigatórios' });
  }
  try {
    await acordar(); // dormindo (Flash Drop fechado): acorda e espera conectar
    const status = getStatus();
    if (!status.connected) {
      return res.status(503).json({ error: 'WhatsApp não conectado' });
    }
    // Formata o número: remove tudo que não é dígito
    let digits = phone.replace(/\D/g, '');
    // Remove 55 inicial se já tiver para não duplicar
    if (digits.startsWith('55') && digits.length > 11) digits = digits.slice(2);
    // Se tiver 10 dígitos (sem o 9), adiciona o 9 após o DDD
    if (digits.length === 10) digits = digits.slice(0, 2) + '9' + digits.slice(2);
    const withCountry = '55' + digits;
    // Usa getNumberId para obter o JID correto no protocolo multi-device.
    // Envolvido em sendWithRetry: se essa chamada travar (era o que estava
    // acontecendo - Chrome travado sem dar erro nenhum, so nao respondia),
    // reinicia o WhatsApp sozinho e tenta de novo em vez de so falhar.
    let numberId;
    await sendWithRetry(async function () { numberId = await (getClient()).getNumberId(withCountry); }, 20000, 'getNumberId');
    // Conta antiga registrada SEM o 9 (antes do nono digito): tenta tambem sem o 9
    if (!numberId && digits.length === 11 && digits[2] === '9') {
      const sem9 = '55' + digits.slice(0, 2) + digits.slice(3);
      await sendWithRetry(async function () { numberId = await (getClient()).getNumberId(sem9); }, 20000, 'getNumberId');
    }
    if (!numberId) {
      logger.log('error', 'Número não encontrado no WhatsApp: ' + withCountry);
      return res.status(404).json({ error: 'Numero nao encontrado no WhatsApp: ' + withCountry });
    }
    // Aviso automatico (coletado, motoboy chegou...): o robo atendente ignora essa pessoa por 1h se ela responder
    // (mensagens do proprio robo atendente vem com robo:true e nao bloqueiam a conversa)
    if (!req.body.robo) marcarNotificado(digits); marcarEnviado(message);
    await sendWithRetry(async function () { await (getClient()).sendMessage(numberId._serialized, message); }, 20000, 'sendMessage');
    logger.log('outgoing', 'Mensagem enviada para ' + numberId._serialized);
    res.json({ ok: true, to: numberId._serialized });
  } catch (e) {
    logger.log('error', 'Erro ao enviar mensagem: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Link(s) do(s) grupo(s) WhatsApp (persistido em arquivo /tmp). Suporta mais de
// um grupo simultaneo - "principal" (grupo 1, comportamento original/padrao) e
// "secundario" (grupo 2, novo) - cada um com seu proprio link salvo e suas
// proprias mensagens, decididas por quem chama /api/send-group-message atraves
// do campo "grupo" no corpo da requisicao ('principal' por padrao, para nao
// quebrar quem ja chama esse endpoint sem informar o campo).
const fs = require('fs');
const GROUPS = {
  principal: { file: path.join(DATA_DIR, 'group_link.txt'), envVar: 'GROUP_LINK' },
  secundario: { file: path.join(DATA_DIR, 'group_link_2.txt'), envVar: 'GROUP_LINK_2' },
};
function _loadGroupLink(file) { try { return fs.readFileSync(file,'utf8').trim(); } catch(e) { return ''; } }
function _saveGroupLink(file, v) { try { fs.writeFileSync(file, v||'', 'utf8'); } catch(e) {} }
const _groupLinks = {
  // O que foi escolhido no painel (arquivo no volume) vale mais que a variavel do Railway
  principal: _loadGroupLink(GROUPS.principal.file) || process.env.GROUP_LINK || '',
  secundario: _loadGroupLink(GROUPS.secundario.file) || process.env.GROUP_LINK_2 || '',
};
function _grupoKey(v) { return (v === 'secundario' || v === 2 || v === '2') ? 'secundario' : 'principal'; }

app.get('/api/group-link', basicAuth, (req, res) => {
  const key = _grupoKey(req.query.grupo);
  res.json({ link: _groupLinks[key] });
});
app.post('/api/group-link', basicAuth, (req, res) => {
  const { link, grupo } = req.body;
  const key = _grupoKey(grupo);
  _groupLinks[key] = (link || '').trim();
  _saveGroupLink(GROUPS[key].file, _groupLinks[key]);
  res.json({ ok: true, link: _groupLinks[key] });
});
app.delete('/api/group-link', basicAuth, (req, res) => {
  const key = _grupoKey(req.query.grupo || (req.body && req.body.grupo));
  _groupLinks[key] = '';
  _saveGroupLink(GROUPS[key].file, '');
  res.json({ ok: true });
});
app.get('/api/group-link/internal', (req, res) => {
  const secret = req.headers['x-bot-secret'];
  if (secret !== BOT_SECRET) return res.status(403).json({ error: 'Acesso negado' });
  const key = _grupoKey(req.query.grupo);
  res.json({ link: _groupLinks[key] });
});

// MODO TESTE: botao no painel para silenciar as mensagens enviadas aos GRUPOS
// (principal e secundario). Quando ligado, /api/send-group-message nao envia
// nada ao WhatsApp - responde ok com skipped:true (para o backend nao tratar
// como erro nem tentar de novo) e so registra no log e conta quantas foram
// seguradas. Mensagens individuais (/api/send-message) NAO sao afetadas.
// O estado fica em arquivo; se o servidor reiniciar sem o arquivo, volta a enviar.
const MUTE_FILE = path.join(DATA_DIR, 'groups_muted.txt');
function _loadMuted() { if (process.env.GROUPS_MUTED === '1') return true; try { return fs.readFileSync(MUTE_FILE, 'utf8').trim() === '1'; } catch (e) { return false; } }
let _gruposSilenciados = _loadMuted();
let _gruposBloqueadas = 0;
app.get('/api/groups-mute', basicAuth, (req, res) => {
  res.json({ muted: _gruposSilenciados, bloqueadas: _gruposBloqueadas });
});
app.post('/api/groups-mute', basicAuth, (req, res) => {
  const muted = !!(req.body && (req.body.muted === true || req.body.muted === 'true' || req.body.muted === 1));
  _gruposSilenciados = muted;
  if (!muted) _gruposBloqueadas = 0;
  try { fs.writeFileSync(MUTE_FILE, muted ? '1' : '0', 'utf8'); } catch (e) {}
  logger.log('system', muted ? 'MODO TESTE LIGADO: mensagens para os grupos estao silenciadas' : 'Modo teste desligado: mensagens para os grupos voltaram a ser enviadas');
  res.json({ ok: true, muted: _gruposSilenciados, bloqueadas: _gruposBloqueadas });
});

// Envia mensagem para o grupo WhatsApp pelo ID salvo. O campo opcional "grupo"
// no corpo ('principal' ou 'secundario', ou 1/2) escolhe qual grupo recebe -
// se omitido, usa o grupo principal (mesmo comportamento de sempre).
app.post('/api/send-group-message', async (req, res) => {
  const secret = req.headers['x-bot-secret'];
  if (secret !== BOT_SECRET) return res.status(403).json({ error: 'Acesso negado' });
  const { message, mentionAll, grupo } = req.body;
  const key = _grupoKey(grupo);
  const groupLink = _groupLinks[key];
  if (!message) return res.status(400).json({ error: 'message obrigatorio' });
  if (_gruposSilenciados) {
    _gruposBloqueadas++;
    logger.log('system', 'MODO TESTE: mensagem para o grupo (' + key + ') NAO enviada (silenciado) - total segurado: ' + _gruposBloqueadas);
    return res.json({ ok: true, skipped: true, motivo: 'grupos silenciados (modo teste)', grupo: key });
  }
  if (!groupLink) return res.status(404).json({ error: 'Grupo (' + key + ') nao configurado' });
  if (!groupLink.includes('@g.us')) return res.status(400).json({ error: 'Use Ver Grupos para selecionar o grupo (' + key + ') pelo ID direto' });
  try {
    await acordar();
    const client = getClient();
    const status = getStatus();
    if (!status.connected) return res.status(503).json({ error: 'WhatsApp nao conectado' });
    let finalMessage = message; let mentionIds = []; if (mentionAll) { try { const chat = await client.getChatById(groupLink.trim()); if (chat && chat.participants) { mentionIds = chat.participants.map(p => p.id._serialized); if (mentionIds.length) { finalMessage = finalMessage + ' ' + mentionIds.map(id => '@' + id.split('@')[0]).join(' '); } } } catch (eMention) { logger.log('error', 'Erro ao buscar participantes: ' + eMention.message); } } await sendWithRetry(async function () { await (getClient()).sendMessage(groupLink.trim(), finalMessage, mentionIds.length ? { mentions: mentionIds } : undefined); }, 20000, 'sendGroupMessage');
    logger.log('outgoing', 'Mensagem enviada para o grupo (' + key + '): ' + groupLink);
    res.json({ ok: true, groupId: groupLink, grupo: key });
  } catch (e) {
    logger.log('error', 'Erro grupo: ' + e.message);
    res.status(500).json({ error: e.message });
  }
});

// Lista os grupos que o bot participa (para obter o ID direto)
app.get('/api/groups', basicAuth, async (req, res) => {
  try {
    const client = getClient();
    const status = getStatus();
    if (!status.connected) return res.status(503).json({ error: 'WhatsApp nao conectado' });
    const chats = await client.getChats();
    const groups = chats
      .filter(c => c.isGroup)
      .map(c => ({ id: c.id._serialized, name: c.name }));
    res.json(groups);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});


const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('FlashDrop WhatsApp Bot rodando na porta ' + PORT);
  getClient();
});
