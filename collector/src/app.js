'use strict';

// نقطة تشغيل الخادم: HTTP + قفل النسخة الواحدة + واتساب (قراءة فقط) + معالج المهام
const http = require('http');
const config = require('./config');
const repo = require('./database/repo');
const whatsapp = require('./whatsapp/client');
const worker = require('./jobs/worker');
const { createHandler } = require('./routes/api');
const { createLogger } = require('./utils/logger');
const { ENGINE_VERSION } = require('./extraction/pipeline');

const log = createLogger('app');
let isLeader = false;
let leaseTimer = null;
let heartbeatTimer = null;
let shuttingDown = false;

async function becomeLeader() {
  isLeader = true;
  log.info(`هذه النسخة هي النشطة (${config.instanceId})`);
  worker.start({ whatsapp });
  if (!config.disableWhatsApp) {
    await whatsapp.start({ onMessage: (raw, desc) => worker.onWhatsAppMessage(raw, desc) });
  }
}

async function loseLeadership() {
  isLeader = false;
  log.warn('فقدت هذه النسخة القفل — إيقاف واتساب والمعالج');
  worker.stop();
  await whatsapp.stop();
}

async function leaseTick() {
  if (shuttingDown) return;
  try {
    const ok = await repo.acquireLease(config.instanceId, config.leaseTtlSeconds);
    if (ok && !isLeader) await becomeLeader();
    else if (!ok && isLeader) await loseLeadership();
    else if (!ok) log.info('نسخة أخرى نشطة — بانتظار انتهاء قفلها');
  } catch (err) {
    log.error('lease', err.message);
  }
}

async function heartbeat() {
  await repo.setSystemStatus('collector', {
    version: ENGINE_VERSION,
    leader: isLeader,
    worker: worker.metrics,
    memory_mb: Math.round(process.memoryUsage().rss / 1048576),
    at: new Date().toISOString(),
  });
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`إيقاف (${signal})`);
  clearInterval(leaseTimer);
  clearInterval(heartbeatTimer);
  worker.stop();
  await whatsapp.stop().catch(() => {});
  if (isLeader) await repo.releaseLease(config.instanceId).catch(() => {});
  setTimeout(() => process.exit(0), 300);
}

async function main() {
  const handler = createHandler({ whatsapp, leader: () => isLeader });
  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.listen(config.port, () => log.info(`الخادم يعمل على المنفذ ${config.port}`));

  if (!config.supabaseUrl || !config.supabaseServiceKey) {
    log.error('متغيرات Supabase غير مضبوطة — الخادم يعمل دون واتساب');
    return;
  }

  await leaseTick();
  leaseTimer = setInterval(leaseTick, Math.max(10, Math.floor(config.leaseTtlSeconds / 3)) * 1000);
  heartbeatTimer = setInterval(() => heartbeat().catch(() => {}), 60000);
  heartbeat().catch(() => {});

  // اختياري: إبقاء خدمة Render المجانية مستيقظة عبر طلب دوري للرابط العام
  if (process.env.KEEPALIVE_URL) {
    setInterval(() => fetch(process.env.KEEPALIVE_URL).catch(() => {}), 10 * 60000);
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => log.error('unhandledRejection', err && err.message));
}

module.exports = { main };
