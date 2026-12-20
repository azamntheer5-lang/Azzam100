'use strict';

require('dotenv').config();
const os = require('os');
const crypto = require('crypto');

function list(v) {
  return String(v || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const config = {
  port: Number(process.env.PORT || 3000),
  supabaseUrl: process.env.SUPABASE_URL || '',
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  bucket: process.env.SUPABASE_BUCKET || 'receipts-media',
  // نطاقات الواجهة المسموح لها باستدعاء الـ API
  allowedOrigins: list(process.env.ALLOWED_ORIGINS || 'https://azzam100.vercel.app'),
  // قائمة احتياطية للمشرفين إن لم يُنشأ جدول app_admins بعد (يُفضّل الجدول)
  adminEmails: list(process.env.ADMIN_EMAILS).map((e) => e.toLowerCase()),
  // مجموعة واتساب احتياطية إن لم تُحدد من الواجهة
  targetGroupJid: (process.env.TARGET_GROUP_JID || '').trim(),
  instanceId: `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`,
  leaseTtlSeconds: Number(process.env.LEASE_TTL_SECONDS || 90),
  workerIdleMs: Number(process.env.WORKER_IDLE_MS || 4000),
  signedUrlSeconds: Number(process.env.SIGNED_URL_SECONDS || 300),
  defaultTimezone: process.env.DEFAULT_TIMEZONE || 'Asia/Riyadh',
  // للاختبار المحلي فقط: تعطيل واتساب مع إبقاء بقية الخادم
  disableWhatsApp: process.env.DISABLE_WHATSAPP === '1',
  whatsappStartDelayMs: Number(process.env.WHATSAPP_START_DELAY_MS ?? 75000),
};

module.exports = config;
