'use strict';

// سجل بسيط يحجب البيانات الحساسة (أرقام الحسابات والآيبان والهواتف والمفاتيح) قبل الطباعة.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const current = LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] || 20;

function redact(input) {
  let s = typeof input === 'string' ? input : safeJson(input);
  s = s
    .replace(/\bSA\d{2}[0-9]{10,22}\b/gi, (m) => `SA••••${m.slice(-4)}`)
    .replace(/(?<![\dA-Za-z])\d{9,24}(?![\dA-Za-z])/g, (m) => `••••${m.slice(-4)}`)
    .replace(/eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{5,}/g, '[jwt]')
    .replace(/sk-or-[A-Za-z0-9\-_]{10,}/g, '[api-key]')
    .replace(/(sb_secret_|service_role)[A-Za-z0-9_\-]*/gi, '[secret]');
  return s;
}

function safeJson(v) {
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  try {
    return JSON.stringify(v);
  } catch (_) {
    return String(v);
  }
}

function log(level, scope, msg, extra) {
  if (LEVELS[level] < current) return;
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} [${scope}] ${redact(msg)}${extra !== undefined ? ' ' + redact(extra) : ''}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function createLogger(scope) {
  return {
    debug: (m, e) => log('debug', scope, m, e),
    info: (m, e) => log('info', scope, m, e),
    warn: (m, e) => log('warn', scope, m, e),
    error: (m, e) => log('error', scope, m, e),
  };
}

module.exports = { createLogger, redact };
