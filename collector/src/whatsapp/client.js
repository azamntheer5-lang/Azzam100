'use strict';

// عميل واتساب للقراءة فقط من مجموعة واحدة محددة
const pino = require('pino');
const QRCode = require('qrcode');
const { useSupabaseAuthState } = require('./authState');
const { readOnlySocket } = require('./readonly');
const { describeMessage, messageTimestamp } = require('./messages');
const repo = require('../database/repo');
const config = require('../config');
const { createLogger } = require('../utils/logger');

const log = createLogger('whatsapp');
const BACKFILL_HOURS = Number(process.env.BACKFILL_HOURS || 72);

let baileys = null;
async function loadBaileys() {
  if (!baileys) baileys = await import('baileys');
  return baileys;
}

const state = {
  status: 'stopped', // stopped | connecting | waiting_qr | connected | disconnected | logged_out | replaced | error
  qr: null,
  groups: [],
  targetGroupJid: null,
  targetGroupName: null,
  connectedAt: null,
  lastMessageAt: null,
  lastDisconnectCode: null,
  reconnects: 0,
  me: null,
};

let sock = null; // المقبس المحمي
let rawSock = null;
let stopped = true;
let reconnectTimer = null;
let onReceiptMessage = null;
let authHandle = null;

function publicState() {
  return {
    status: state.status,
    connected_at: state.connectedAt,
    last_message_at: state.lastMessageAt,
    last_disconnect_code: state.lastDisconnectCode,
    reconnects: state.reconnects,
    target_group_configured: Boolean(state.targetGroupJid),
    target_group_name: state.targetGroupName,
    account: state.me ? `•••${String(state.me).split('@')[0].split(':')[0].slice(-4)}` : null,
  };
}

async function publish() {
  await repo.setSystemStatus('whatsapp', publicState());
}

async function loadTarget() {
  const cfg = await repo.getAppConfig();
  state.targetGroupJid = (cfg.target_group_jid || config.targetGroupJid || '').trim() || null;
  state.targetGroupName = cfg.target_group_name || null;
}

function scheduleReconnect(ms) {
  if (stopped) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connect().catch((e) => log.error('reconnect', e.message)), ms);
}

async function connect() {
  if (stopped) return;
  const { default: makeWASocket, Browsers, DisconnectReason, fetchLatestBaileysVersion, BufferJSON, initAuthCreds, proto } = await loadBaileys();
  await loadTarget();
  state.status = 'connecting';
  publish();
  authHandle = await useSupabaseAuthState({ BufferJSON, initAuthCreds, proto });
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }
  const s = makeWASocket({
    version,
    auth: authHandle.state,
    browser: Browsers.ubuntu('Chrome'),
    logger: pino({ level: 'silent' }),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    generateHighQualityLinkPreview: false,
    emitOwnEvents: false,
    fireInitQueries: true,
    getMessage: async () => undefined,
  });
  rawSock = s;
  sock = readOnlySocket(s);

  s.ev.on('creds.update', authHandle.saveCreds);

  s.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (rawSock !== s) return;
    if (qr) {
      state.status = 'waiting_qr';
      state.qr = qr;
      publish();
    }
    if (connection === 'open') {
      state.status = 'connected';
      state.qr = null;
      state.connectedAt = new Date().toISOString();
      state.me = s.user && s.user.id;
      state.reconnects = 0;
      log.info('متصل بواتساب (قراءة فقط)');
      try {
        const groups = await sock.groupFetchAllParticipating();
        state.groups = Object.values(groups).map((g) => ({ id: g.id, subject: g.subject || g.id, size: (g.participants || []).length }));
        const t = state.groups.find((g) => g.id === state.targetGroupJid);
        if (t && t.subject !== state.targetGroupName) {
          state.targetGroupName = t.subject;
          await repo.setAppConfig({ target_group_name: t.subject });
        }
      } catch (err) {
        log.warn('تعذر جلب المجموعات', err.message);
      }
      publish();
    }
    if (connection === 'close') {
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
      state.lastDisconnectCode = code || null;
      log.warn(`انقطع الاتصال (${code})`);
      if (code === DisconnectReason.loggedOut) {
        // لا نحذف الجلسة تلقائيًا؛ المشرف يقرر إعادة الربط من الواجهة
        state.status = 'logged_out';
        publish();
        return;
      }
      if (code === DisconnectReason.connectionReplaced) {
        // نسخة أخرى أخذت الاتصال — نتوقف ونترك القفل يحدد من يعمل
        state.status = 'replaced';
        publish();
        scheduleReconnect(120000);
        return;
      }
      state.status = 'disconnected';
      state.reconnects += 1;
      publish();
      const delay = code === DisconnectReason.restartRequired ? 500 : Math.min(60000, 2000 * 2 ** Math.min(state.reconnects, 5));
      scheduleReconnect(delay);
    }
  });

  s.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    if (!state.targetGroupJid) return;
    for (const raw of messages || []) {
      try {
        if (!raw || !raw.key || raw.key.remoteJid !== state.targetGroupJid) continue; // مجموعة واحدة فقط
        if (!raw.message) continue;
        const ts = messageTimestamp(raw);
        if (type === 'append' && ts && Date.now() - new Date(ts).getTime() > BACKFILL_HOURS * 3600000) continue;
        const desc = describeMessage(raw);
        if (!desc) continue;
        state.lastMessageAt = new Date().toISOString();
        if (onReceiptMessage) await onReceiptMessage(raw, desc, { type });
      } catch (err) {
        log.error('معالجة رسالة', err.message);
      }
    }
  });
}

async function start({ onMessage }) {
  onReceiptMessage = onMessage;
  stopped = false;
  await connect();
}

async function stop() {
  stopped = true;
  clearTimeout(reconnectTimer);
  if (rawSock) {
    try {
      rawSock.ev.removeAllListeners();
      rawSock.end(undefined);
    } catch {
      /* ignore */
    }
  }
  rawSock = null;
  sock = null;
  state.status = 'stopped';
}

async function downloadMedia(raw) {
  const { downloadMediaMessage } = await loadBaileys();
  if (!rawSock) throw new Error('whatsapp_not_connected');
  const { unwrapMessage } = require('./messages');
  return downloadMediaMessage({ ...raw, message: unwrapMessage(raw.message) }, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage, logger: pino({ level: 'silent' }) });
}

async function qrSvg() {
  if (!state.qr) return null;
  return QRCode.toString(state.qr, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
}

async function requestPairing(phoneDigits) {
  if (!sock) throw new Error('whatsapp_not_started');
  if (state.status === 'connected') return { already_connected: true };
  const code = await sock.requestPairingCode(phoneDigits);
  return { code: code && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code };
}

async function selectGroup(jid) {
  const g = state.groups.find((x) => x.id === jid);
  if (!g) throw new Error('group_not_found');
  state.targetGroupJid = g.id;
  state.targetGroupName = g.subject;
  await repo.setAppConfig({ target_group_jid: g.id, target_group_name: g.subject });
  publish();
  return g;
}

// إعادة الربط: حذف بيانات الجلسة فقط (تبقى الإعدادات) ثم عرض QR جديد
async function relink() {
  const n = authHandle ? await authHandle.clearSession() : 0;
  await stop();
  stopped = false;
  state.status = 'connecting';
  setTimeout(() => connect().catch((e) => log.error('relink', e.message)), 1000);
  return n;
}

module.exports = { start, stop, state, publicState, publish, downloadMedia, qrSvg, requestPairing, selectGroup, relink };
