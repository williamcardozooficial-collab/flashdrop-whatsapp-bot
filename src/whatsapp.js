const { Client, LocalAuth } = require('whatsapp-web.js');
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

  // Ignora todas as mensagens recebidas - sem resposta automatica
  newClient.on('message', (msg) => {
    if (!isCurrent()) return;
    logger.log('incoming', 'Mensagem recebida de ' + msg.from + ' (ignorada)');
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
  if (!client) createClient();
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
  status = { connected: false, phone: null, state: 'REINICIANDO' };
  currentQR = null;
  const old = client;
  client = null;
  await safeDestroy(old);
  setTimeout(() => { if (!client) createClient(); }, 5000);
}

module.exports = { getClient, getStatus, getQRCode, sendMessage, restartClient };
