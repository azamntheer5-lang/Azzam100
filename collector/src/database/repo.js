'use strict';

// طبقة الوصول لقاعدة البيانات (service role — من الخادم فقط)
const { getDb } = require('./client');
const config = require('../config');
const { createLogger } = require('../utils/logger');

const log = createLogger('db');

function check(res, what) {
  if (res.error) {
    const e = new Error(`${what}: ${res.error.message}`);
    e.code = res.error.code;
    e.details = res.error.details;
    throw e;
  }
  return res.data;
}

// ===== المستلمون (السجل المرجعي للتصنيف) =====
async function loadRegistry() {
  const db = getDb();
  const recipients = check(await db.from('recipients').select('*').order('sort_order'), 'recipients');
  const accounts = check(await db.from('recipient_accounts').select('*'), 'recipient_accounts');
  return recipients.map((r) => ({
    key: r.key,
    display_name: r.display_name,
    full_name: r.full_name,
    full_name_variants: r.full_name_variants || [],
    aliases: r.aliases || [],
    allow_alias_only: r.allow_alias_only,
    active: r.is_active,
    accounts: accounts
      .filter((a) => a.recipient_key === r.key)
      .map((a) => ({ kind: a.kind, value: a.value, last4: a.last4, confirmed: a.confirmed, bank: a.bank })),
  }));
}

// ===== الإعدادات =====
const SETTINGS_DEFAULTS = {
  timezone: config.defaultTimezone,
  week_start: 0,
  vision_enabled: false,
  late_receipt_policy: 'received_date',
  alerts: { sound: false, browser: false },
  classification: {},
};

async function loadSettings() {
  const db = getDb();
  const rows = check(await db.from('app_settings').select('key,value'), 'app_settings');
  const out = { ...SETTINGS_DEFAULTS };
  for (const r of rows) out[r.key] = r.value;
  return out;
}

async function saveSetting(key, value, actor) {
  const db = getDb();
  check(await db.from('app_settings').upsert({ key, value, updated_at: new Date().toISOString(), updated_by: actor || null }), 'save setting');
}

// ===== إعداد المجموعة (متوافق مع النسخة السابقة: whatsapp_auth.app_config) =====
async function getAppConfig() {
  const db = getDb();
  const res = await db.from('whatsapp_auth').select('data').eq('id', 'app_config').maybeSingle();
  if (res.error) return {};
  return (res.data && res.data.data) || {};
}

async function setAppConfig(patch) {
  const db = getDb();
  const current = await getAppConfig();
  const data = { ...current, ...patch };
  check(await db.from('whatsapp_auth').upsert({ id: 'app_config', data, updated_at: new Date().toISOString() }), 'app_config');
  return data;
}

// ===== الإيصالات =====
const RECEIPT_COLUMNS =
  'id,message_id,receipt_type,status,legacy,sender_name,recipient_name,recipient_name_raw,recipient_category,amount,amount_minor,currency_code,fees,balance,transaction_date,transaction_time,transaction_at,received_at,sender_bank,recipient_bank,recipient_account_last4,sender_account_last4,reference_number,transaction_status,file_path,file_sha256,file_dhash,duplicate_of,deleted_at,manual_fields,created_at';

async function getReceipt(id) {
  const db = getDb();
  return check(await db.from('receipts').select('*').eq('id', id).maybeSingle(), 'get receipt');
}

async function getReceiptByMessageId(messageId) {
  const db = getDb();
  return check(await db.from('receipts').select('*').eq('message_id', messageId).maybeSingle(), 'get receipt by message');
}

// أعمدة ترحيل v5 قد لا تكون أُضيفت بعد في القاعدة الحية: نسقطها ونكمل بدل أن يتوقف الاستلام
const V5_RECEIPT_COLUMNS = ['sender_category', 'note', 'note_source', 'note_at', 'note_history', 'purpose'];
const missingColumns = new Set();
function isMissingColumn(err) {
  const msg = String((err && (err.message || err.details)) || '');
  return (err && (err.code === 'PGRST204' || err.code === '42703')) || /column .* does not exist|Could not find the '.*' column/i.test(msg);
}
function missingColumnName(err) {
  const msg = String((err && (err.message || '')) || '');
  const m = msg.match(/'([a-z_0-9]+)' column/i) || msg.match(/column (?:[a-z_]+\.)?"?([a-z_0-9]+)"? (?:of relation [^ ]+ )?does not exist/i);
  return m ? m[1] : null;
}
function withoutMissing(row) {
  const out = { ...row };
  for (const c of missingColumns) delete out[c];
  return out;
}
async function writeTolerant(fn, row, what) {
  let r = withoutMissing(row);
  for (let i = 0; i < V5_RECEIPT_COLUMNS.length + 1; i++) {
    const res = await fn(r);
    if (!res.error || !isMissingColumn(res.error)) return res;
    const col = missingColumnName(res.error);
    const drop = col && col in r ? [col] : V5_RECEIPT_COLUMNS.filter((c) => c in r);
    if (!drop.length) return res;
    drop.forEach((c) => missingColumns.add(c));
    log.warn(`${what}: أعمدة v5 غير موجودة بعد (${drop.join(', ')}) — طبّق 002_people_notes.sql`);
    r = withoutMissing(r);
  }
  return fn(r);
}
function schemaV5Ready() {
  return !V5_RECEIPT_COLUMNS.some((c) => missingColumns.has(c));
}

async function insertReceipt(row) {
  const db = getDb();
  const res = await writeTolerant((r) => db.from('receipts').insert(r).select('*').single(), row, 'insert receipt');
  if (res.error && res.error.code === '23505' && row.message_id) {
    return getReceiptByMessageId(row.message_id); // سباق: أُدخل من نسخة أخرى
  }
  return check(res, 'insert receipt');
}

async function updateReceipt(id, patch) {
  const db = getDb();
  return check(await writeTolerant((r) => db.from('receipts').update(r).eq('id', id).select('*').single(), { ...patch, updated_at: new Date().toISOString() }, 'update receipt'), 'update receipt');
}

// ===== ملاحظات الردود (v5) =====
async function insertNote(row) {
  const db = getDb();
  const res = await db.from('receipt_notes').upsert(row, { onConflict: 'message_id', ignoreDuplicates: true }).select('*');
  if (res.error) {
    if (/receipt_notes/.test(res.error.message || '') || res.error.code === '42P01' || res.error.code === 'PGRST205') {
      log.warn('receipt_notes غير موجود بعد — طبّق 002_people_notes.sql');
      return null;
    }
    check(res, 'insert note');
  }
  return (res.data && res.data[0]) || null;
}

async function pendingNotesFor(messageId) {
  const db = getDb();
  const res = await db.from('receipt_notes').select('*').eq('quoted_message_id', messageId).is('applied_at', null).order('wa_timestamp', { ascending: true });
  if (res.error) return [];
  return res.data || [];
}

async function markNoteApplied(id, receiptId) {
  const db = getDb();
  const res = await db.from('receipt_notes').update({ applied_at: new Date().toISOString(), receipt_id: receiptId }).eq('id', id);
  if (res.error) log.warn('mark note', res.error.message);
}

async function getPayee(key) {
  const db = getDb();
  const res = await db.from('payees').select('*').eq('key', key).maybeSingle();
  return res.error ? null : res.data;
}

// مرشحو التكرار: نفس البصمة، نفس المرجع، أو نفس المبلغ في نافذة زمنية قريبة، أو صور حديثة لها dHash
async function findDuplicateCandidates(rec) {
  const db = getDb();
  const seen = new Map();
  const add = (rows) => (rows || []).forEach((r) => r.id !== rec.id && seen.set(r.id, r));
  const base = () => db.from('receipts').select(RECEIPT_COLUMNS).is('deleted_at', null).neq('status', 'processing').limit(50);
  if (rec.file_sha256) add(check(await base().eq('file_sha256', rec.file_sha256), 'dup sha'));
  if (rec.reference_number) add(check(await base().eq('reference_number', rec.reference_number), 'dup ref'));
  if (rec.amount_minor != null && rec.transaction_at) {
    const t = new Date(rec.transaction_at).getTime();
    add(
      check(
        await base()
          .eq('amount', rec.amount)
          .gte('transaction_at', new Date(t - 3 * 60000).toISOString())
          .lte('transaction_at', new Date(t + 3 * 60000).toISOString()),
        'dup amount'
      )
    );
  }
  if (rec.file_dhash && rec.amount) {
    add(check(await base().eq('amount', rec.amount).not('file_dhash', 'is', null).gte('received_at', new Date(Date.now() - 120 * 86400000).toISOString()), 'dup dhash'));
  }
  return [...seen.values()];
}

// ===== التخزين (خاص) =====
async function uploadOriginal(path, buffer, contentType) {
  const db = getDb();
  const res = await db.storage.from(config.bucket).upload(path, buffer, { contentType, upsert: false });
  if (res.error && !/exists|Duplicate/i.test(res.error.message)) throw new Error(`upload: ${res.error.message}`);
  return path;
}

async function downloadOriginal(path) {
  const db = getDb();
  const res = await db.storage.from(config.bucket).download(path);
  if (res.error) throw new Error(`download: ${res.error.message}`);
  return Buffer.from(await res.data.arrayBuffer());
}

async function signedUrl(path, seconds = config.signedUrlSeconds, download = false) {
  const db = getDb();
  const res = await db.storage.from(config.bucket).createSignedUrl(path, seconds, download ? { download: true } : undefined);
  if (res.error) throw new Error(`sign: ${res.error.message}`);
  return res.data.signedUrl;
}

// ===== طابور المهام =====
async function enqueueJob({ jobKey, type = 'ingest', payload = {}, receiptId = null, delayMs = 0 }) {
  const db = getDb();
  const row = { job_key: jobKey, job_type: type, payload, receipt_id: receiptId };
  if (delayMs) row.next_attempt_at = new Date(Date.now() + delayMs).toISOString();
  const res = await db
    .from('ingest_jobs')
    .upsert(row, { onConflict: 'job_key', ignoreDuplicates: true })
    .select('id');
  const data = check(res, 'enqueue');
  return { created: Array.isArray(data) && data.length > 0 };
}

async function requeueJob(jobKey, payloadPatch = {}) {
  const db = getDb();
  const cur = check(await db.from('ingest_jobs').select('id,payload').eq('job_key', jobKey).maybeSingle(), 'job get');
  if (!cur) return null;
  check(
    await db
      .from('ingest_jobs')
      .update({ status: 'pending', attempts: 0, next_attempt_at: new Date().toISOString(), last_error: null, payload: { ...cur.payload, ...payloadPatch }, updated_at: new Date().toISOString() })
      .eq('id', cur.id),
    'requeue'
  );
  return cur.id;
}

async function claimJob(worker) {
  const db = getDb();
  const data = check(await db.rpc('claim_ingest_job', { p_worker: worker }), 'claim');
  return Array.isArray(data) ? data[0] || null : data;
}

async function completeJob(id, receiptId) {
  const db = getDb();
  check(await db.from('ingest_jobs').update({ status: 'done', receipt_id: receiptId || null, last_error: null, locked_at: null, updated_at: new Date().toISOString() }).eq('id', id), 'complete job');
}

function backoffMs(attempts) {
  // 30ث، 2د، 8د، 30د، 2س ...
  return Math.min(6 * 3600000, 30000 * 4 ** Math.max(0, attempts - 1));
}

async function failJob(job, err) {
  const db = getDb();
  const dead = job.attempts >= job.max_attempts;
  check(
    await db
      .from('ingest_jobs')
      .update({
        status: dead ? 'dead' : 'failed',
        last_error: String((err && err.message) || err).slice(0, 500),
        next_attempt_at: new Date(Date.now() + backoffMs(job.attempts)).toISOString(),
        locked_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id),
    'fail job'
  );
  return dead;
}

// إرجاع مهمة للطابور دون احتساب محاولة (مثلًا: بانتظار اتصال واتساب)
async function deferJob(job, ms, reason) {
  const db = getDb();
  check(
    await db
      .from('ingest_jobs')
      .update({ status: 'pending', attempts: Math.max(0, job.attempts - 1), next_attempt_at: new Date(Date.now() + ms).toISOString(), last_error: reason || null, locked_at: null, updated_at: new Date().toISOString() })
      .eq('id', job.id),
    'defer job'
  );
}

async function updateJobPayload(id, payload) {
  const db = getDb();
  check(await db.from('ingest_jobs').update({ payload, updated_at: new Date().toISOString() }).eq('id', id), 'job payload');
}

async function jobStats() {
  const db = getDb();
  const out = {};
  for (const s of ['pending', 'processing', 'failed', 'dead']) {
    const res = await db.from('ingest_jobs').select('id', { count: 'exact', head: true }).eq('status', s);
    out[s] = res.count || 0;
  }
  return out;
}

// ===== قفل النسخة الواحدة =====
async function acquireLease(holder, ttl) {
  const db = getDb();
  return Boolean(check(await db.rpc('acquire_collector_lease', { p_id: 'whatsapp', p_holder: holder, p_ttl_seconds: ttl }), 'lease'));
}

async function releaseLease(holder) {
  const db = getDb();
  await db.rpc('release_collector_lease', { p_id: 'whatsapp', p_holder: holder });
}

// ===== حالة النظام (للواجهة عبر Realtime) =====
async function setSystemStatus(id, data) {
  const db = getDb();
  const res = await db.from('system_status').upsert({ id, data, updated_at: new Date().toISOString() });
  if (res.error) log.warn('system_status', res.error.message);
}

// ===== سجل العمليات =====
async function audit(actor, action, entity, entityId, details) {
  const db = getDb();
  const res = await db.from('audit_log').insert({ actor: actor || 'system', action, entity, entity_id: entityId ? String(entityId) : null, details: details || null });
  if (res.error) log.warn('audit', res.error.message);
}

async function isAdminEmail(email) {
  if (!email) return false;
  const e = email.toLowerCase();
  const db = getDb();
  const res = await db.from('app_admins').select('email').eq('email', e).maybeSingle();
  if (!res.error && res.data) return true;
  return config.adminEmails.includes(e);
}

module.exports = {
  check,
  loadRegistry,
  loadSettings,
  saveSetting,
  getAppConfig,
  setAppConfig,
  getReceipt,
  getReceiptByMessageId,
  insertReceipt,
  updateReceipt,
  insertNote,
  pendingNotesFor,
  markNoteApplied,
  getPayee,
  schemaV5Ready,
  findDuplicateCandidates,
  uploadOriginal,
  downloadOriginal,
  signedUrl,
  enqueueJob,
  requeueJob,
  claimJob,
  completeJob,
  failJob,
  deferJob,
  updateJobPayload,
  jobStats,
  backoffMs,
  acquireLease,
  releaseLease,
  setSystemStatus,
  audit,
  isAdminEmail,
  SETTINGS_DEFAULTS,
};
