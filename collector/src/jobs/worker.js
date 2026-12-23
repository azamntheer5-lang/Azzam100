'use strict';

// طابور المهام الدائم ومعالج المهام المتسلسل
// - كل رسالة إيصال تُسجل كمهمة (job_key = معرف رسالة واتساب) → لا تكرار بعد إعادة التشغيل
// - الأصل يُرفع للتخزين الخاص فور الاستلام، ثم يُفرّغ في المعالج واحدًا تلو الآخر
// - الفشل يعيد المحاولة بتأخير متزايد، والمهام العالقة تعود للطابور تلقائيًا

const repo = require('../database/repo');
const config = require('../config');
const { extractReceipt } = require('../extraction/pipeline');
const { assessDuplicate } = require('../dedupe/dedupe');
const { createVisionHook } = require('../vision/openrouter');
const { extractionToPatch, diffPatch, applicablePatch } = require('./mapping');
const { hashParticipant, messageTimestamp, isReceiptLikeText } = require('../whatsapp/messages');
const { recordReply, applyPendingNotes, captionNote, fullNotePatch } = require('../notes/notes');
const { createLogger } = require('../utils/logger');

const log = createLogger('jobs');

let running = false;
let wakeTimer = null;
let wakeResolve = null;
let waClient = null;
const metrics = { processed: 0, failed: 0, lastJobAt: null, lastError: null, lastMs: null };

function safeId(id) {
  return String(id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

// ===== الاستلام من واتساب =====
async function onWhatsAppMessage(raw, desc) {
  const messageId = raw.key.id;
  if (!messageId) return;
  // رد نصي على إيصال («ايجار الشقه»...) = ملاحظة على ذلك الإيصال، لا إيصال جديد
  if (desc.kind === 'text' && desc.reply && desc.reply.quotedId && !isReceiptLikeText(desc.text)) {
    try {
      const r = await recordReply({
        messageId,
        quotedId: desc.reply.quotedId,
        quotedKind: desc.reply.quotedKind,
        quotedText: desc.reply.quotedText,
        text: desc.text,
        waTs: messageTimestamp(raw),
        participantHash: hashParticipant(raw.key.participant || raw.participant),
      });
      if (r.stored) log.info(`رد على إيصال${r.applied ? ' (طُبق)' : ' (بانتظار التفريغ)'}`);
    } catch (err) {
      log.warn('ملاحظة الرد', err.message);
    }
    return;
  }
  if (desc.kind === 'text' && !isReceiptLikeText(desc.text)) return; // دردشة عادية — لا تُحفظ
  const receivedAt = new Date().toISOString();
  const waTs = messageTimestamp(raw);
  const payload = {
    message_id: messageId,
    kind: desc.kind,
    mime: desc.mime || null,
    ext: desc.ext || null,
    caption: desc.caption || null,
    text: desc.kind === 'text' ? desc.text : null,
    wa_timestamp: waTs,
    received_at: receivedAt,
    chat: raw.key.remoteJid,
    participant_hash: hashParticipant(raw.key.participant || raw.participant),
  };
  const maxBytes = Number(process.env.MAX_FILE_MB || 15) * 1024 * 1024;
  if (desc.size && desc.size > maxBytes) payload.too_large = true;

  const media = desc.kind !== 'text' && !payload.too_large;
  if (media) {
    // نحفظ الرسالة الخام داخل المهمة حتى يمكن إعادة التنزيل لو توقف الخادم قبل رفع الأصل
    const { BufferJSON } = await import('baileys');
    payload.raw_message = JSON.parse(JSON.stringify({ key: raw.key, message: raw.message, messageTimestamp: raw.messageTimestamp }, BufferJSON.replacer));
  }
  const { created } = await repo.enqueueJob({ jobKey: `wa:${messageId}`, type: 'ingest', payload, delayMs: media ? 120000 : 0 });
  if (!created) return; // سبق استلامها (إعادة تشغيل أو تكرار حدث)

  // تنزيل الأصل فورًا (روابط وسائط واتساب تنتهي صلاحيتها) ورفعه للتخزين الخاص
  if (media) {
    try {
      const buffer = await waClient.downloadMedia(raw);
      const day = (waTs || receivedAt).slice(0, 10);
      const path = `originals/${day}/${safeId(messageId)}.${desc.ext}`;
      await repo.uploadOriginal(path, buffer, desc.mime);
      await repo.requeueJob(`wa:${messageId}`, { file_path: path, file_size: buffer.length, raw_message: null });
    } catch (err) {
      log.warn('تأجيل تنزيل الوسائط', err.message);
      await repo.requeueJob(`wa:${messageId}`, {});
    }
  }
  wake();
}

// ===== المعالجة =====
async function ensureReceiptRow(job) {
  const p = job.payload;
  if (job.receipt_id) {
    const r = await repo.getReceipt(job.receipt_id);
    if (r) return r;
  }
  const existing = await repo.getReceiptByMessageId(p.message_id);
  if (existing) return existing;
  return repo.insertReceipt({
    message_id: p.message_id,
    receipt_type: p.kind,
    status: 'processing',
    raw_text: p.caption || p.text || '',
    file_path: p.file_path || '',
    file_url: '',
    mime_type: p.mime,
    file_size: p.file_size || null,
    received_at: p.received_at,
    wa_timestamp: p.wa_timestamp,
    wa_chat_jid: p.chat,
    wa_participant_hash: p.participant_hash,
  });
}

async function obtainBuffer(job) {
  const p = job.payload;
  if (p.kind === 'text') return null;
  if (p.file_path) return repo.downloadOriginal(p.file_path);
  if (p.raw_message) {
    const { BufferJSON } = await import('baileys');
    const raw = JSON.parse(JSON.stringify(p.raw_message), BufferJSON.reviver);
    const buffer = await waClient.downloadMedia(raw);
    const day = (p.wa_timestamp || p.received_at || new Date().toISOString()).slice(0, 10);
    const path = `originals/${day}/${safeId(p.message_id)}.${p.ext}`;
    await repo.uploadOriginal(path, buffer, p.mime);
    const payload = { ...p, file_path: path, file_size: buffer.length };
    delete payload.raw_message;
    await repo.updateJobPayload(job.id, payload);
    job.payload = payload;
    return buffer;
  }
  throw new Error('no_media_source');
}

async function runExtraction({ kind, buffer, text, caption, receivedAt }) {
  const [recipients, settings] = await Promise.all([repo.loadRegistry(), repo.loadSettings()]);
  const vision = createVisionHook({ consent: settings.vision_enabled === true });
  return extractReceipt({
    kind,
    buffer,
    text,
    caption,
    receivedAt,
    recipients,
    timezone: settings.timezone || config.defaultTimezone,
    vision,
    classificationSettings: settings.classification || {},
  });
}

async function applyDedupe(receipt, patch) {
  const candidate = { ...receipt, ...patch, amount_minor: patch.amount ? Math.round(Number(patch.amount) * 100) : null };
  const others = await repo.findDuplicateCandidates(candidate);
  const d = assessDuplicate(candidate, others);
  if (d.decision === 'duplicate') {
    patch.status = 'duplicate';
    patch.duplicate_of = d.of;
    patch.duplicate_reason = d.reason;
    patch.needs_review = false;
  } else if (d.decision === 'possible_duplicate') {
    patch.duplicate_of = null;
    patch.duplicate_reason = `possible:${d.reason}:${d.of}`;
    if (patch.status !== 'invalid' && patch.status !== 'failed') {
      patch.status = 'needs_review';
      patch.needs_review = true;
      patch.review_reasons = [...new Set([...(patch.review_reasons || []), 'possible_duplicate'])];
    }
  } else {
    // إعادة التفريغ أثبتت أنه ليس مكررًا: نزيل علامة التكرار القديمة
    patch.duplicate_of = null;
    patch.duplicate_reason = null;
  }
  return d;
}

async function saveWithDedupe(receipt, patch) {
  try {
    return await repo.updateReceipt(receipt.id, patch);
  } catch (err) {
    if (err.code !== '23505') throw err;
    // سباق بين رسالتين متزامنتين لنفس الحوالة: القيد الفريد في القاعدة منع التكرار
    const again = await applyDedupe(receipt, patch);
    if (again.decision !== 'duplicate') {
      patch.status = 'duplicate';
      patch.duplicate_reason = 'db_unique_constraint';
      patch.needs_review = true;
      patch.review_reasons = [...new Set([...(patch.review_reasons || []), 'possible_duplicate'])];
      patch.file_sha256 = null; // نترك البصمة في raw_extraction ونتجنب القيد
    }
    return repo.updateReceipt(receipt.id, patch);
  }
}

async function processIngest(job) {
  const p = job.payload;
  const receipt = await ensureReceiptRow(job);
  if (receipt.status !== 'processing' && receipt.extraction_version) return receipt.id; // عولجت سابقًا
  if (p.too_large) {
    await repo.updateReceipt(receipt.id, { status: 'failed', needs_review: true, review_reasons: ['file_too_large'] });
    return receipt.id;
  }
  const buffer = await obtainBuffer(job);
  if (buffer && !receipt.file_path) await repo.updateReceipt(receipt.id, { file_path: job.payload.file_path, file_size: buffer.length });
  const result = await runExtraction({ kind: p.kind, buffer, text: p.text, caption: p.caption, receivedAt: p.wa_timestamp || p.received_at });
  const patch = extractionToPatch(result);
  if (result.file) {
    patch.file_sha256 = result.file.sha256;
    patch.mime_type = result.file.mime || p.mime;
  }
  if (result.file && result.file.dhash) patch.file_dhash = result.file.dhash;
  if (result.ok && patch.status !== 'invalid') await applyDedupe(receipt, patch);
  // تعليق الصورة وقت الإرسال («ايجار الشقه») = ملاحظة على الإيصال
  const cap = p.kind !== 'text' ? captionNote(p.caption) : null;
  if (cap && !receipt.note) {
    // تعليق الصورة: ملاحظة، وإن ذكر شخصًا («لفرح») فهو تأكيد يدوي من المرسل
    const reg = await repo.loadRegistry().catch(() => []);
    Object.assign(patch, fullNotePatch({ ...receipt, ...patch }, { ...cap, wa_timestamp: p.wa_timestamp || p.received_at }, reg).patch);
  }
  const saved = await saveWithDedupe(receipt, patch);
  // لقطة فيها أكثر من حوالة: إيصال مستقل لكل حوالة إضافية (نفس الصورة، رقم رسالة فرعي)
  if (result.ok && patch.status !== 'invalid' && Array.isArray(result.extra_transfers) && result.extra_transfers.length) {
    try {
      await saveExtraTransfers(receipt, result, p);
    } catch (err) {
      log.warn('حوالات إضافية في نفس الصورة', err.message);
    }
  }
  // ردود وصلت قبل انتهاء التفريغ
  try {
    await applyPendingNotes(saved || { ...receipt, ...patch });
  } catch (err) {
    log.warn('ملاحظات معلقة', err.message);
  }
  return receipt.id;
}

async function saveExtraTransfers(receipt, result, p) {
  for (const e of result.extra_transfers.slice(0, 5)) {
    const mid = `${receipt.message_id}#t${e.block_index + 1}`;
    const row =
      (await repo.getReceiptByMessageId(mid)) ||
      (await repo.insertReceipt({
        message_id: mid,
        receipt_type: receipt.receipt_type,
        status: 'processing',
        raw_text: e.text,
        file_path: receipt.file_path || p.file_path || '',
        file_url: '',
        mime_type: receipt.mime_type || p.mime,
        received_at: receipt.received_at || p.received_at,
        wa_timestamp: receipt.wa_timestamp || p.wa_timestamp,
        wa_chat_jid: receipt.wa_chat_jid || p.chat,
        wa_participant_hash: receipt.wa_participant_hash || p.participant_hash,
      }));
    if (!row || (row.status !== 'processing' && row.extraction_version)) continue;
    const sub = { ...result, record: e.record, fields: e.fields, classification: e.classification, sender_classification: e.sender_classification, status: e.record.status, review_reasons: e.record.review_reasons, extra_transfers: [] };
    const patch2 = extractionToPatch(sub);
    // البصمة للصورة كاملة تخص الإيصال الرئيسي؛ التكرار هنا بالمبلغ والوقت والحساب
    patch2.file_sha256 = null;
    patch2.file_dhash = null;
    patch2.raw_text = e.text;
    patch2.raw_extraction = { ...(patch2.raw_extraction || {}), split_of: receipt.id, block_index: e.block_index, direction: e.direction };
    await applyDedupe(row, patch2);
    if (patch2.duplicate_of === receipt.id) {
      // ليست نسخة من الرئيسية (حوالة أخرى في نفس الصورة)
      patch2.duplicate_of = null;
      patch2.duplicate_reason = null;
      patch2.status = e.record.status;
    }
    await saveWithDedupe(row, patch2);
  }
}

// إعادة التفريغ: تُنتج «مقترحًا» ولا تكتب فوق التعديلات اليدوية المعتمدة
async function processReprocess(job) {
  const { receipt_id: id, mode = 'propose', actor } = job.payload;
  const receipt = await repo.getReceipt(id);
  if (!receipt) throw new Error('receipt_not_found');
  let buffer = null;
  if (receipt.receipt_type !== 'text') {
    if (!receipt.file_path) throw new Error('no_original_file');
    buffer = await repo.downloadOriginal(receipt.file_path);
  }
  const text = receipt.receipt_type === 'text' ? receipt.raw_text : null;
  const result = await runExtraction({ kind: receipt.receipt_type, buffer, text, caption: receipt.receipt_type === 'text' ? null : receipt.raw_text, receivedAt: receipt.wa_timestamp || receipt.received_at || receipt.created_at });
  const patch = extractionToPatch(result);
  if (result.file) patch.file_sha256 = result.file.sha256;
  if (result.file && result.file.dhash) patch.file_dhash = result.file.dhash;
  const changes = diffPatch(receipt, patch);
  const manual = (receipt.manual_fields || []).filter((f) => f in changes);
  const proposal = { at: new Date().toISOString(), engine: result.engine_version, changes, manual_conflicts: manual, patch, status: patch.status, review_reasons: patch.review_reasons };

  // نطبق مباشرة فقط عند الطلب الصريح ودون تعارض مع تعديل يدوي؛ الإيصالات القديمة تبقى مقترحًا للمراجعة
  if (mode === 'apply' && !manual.length) {
    const { patch: p2 } = applicablePatch(receipt, patch);
    if (p2.status !== 'invalid' && p2.status !== 'failed') await applyDedupe(receipt, p2);
    await saveWithDedupe(receipt, { ...p2, legacy: false, proposed_extraction: null, proposed_at: null });
    if (Array.isArray(result.extra_transfers) && result.extra_transfers.length) await saveExtraTransfers(receipt, result, {});
    await repo.audit(actor || 'system', 'reprocess_apply', 'receipts', id, { changes });
  } else {
    await repo.updateReceipt(id, { proposed_extraction: proposal, proposed_at: proposal.at });
  }
  return id;
}

async function processJob(job) {
  const t0 = Date.now();
  try {
    const receiptId = job.job_type === 'reprocess' ? await processReprocess(job) : await processIngest(job);
    await repo.completeJob(job.id, receiptId);
    metrics.processed += 1;
    metrics.lastMs = Date.now() - t0;
  } catch (err) {
    metrics.failed += 1;
    metrics.lastError = err.message;
    log.error(`فشل المهمة ${job.id}`, err.message);
    const dead = await repo.failJob(job, err);
    if (dead && job.job_type === 'ingest' && job.receipt_id) {
      await repo.updateReceipt(job.receipt_id, { status: 'failed', needs_review: true, review_reasons: ['extraction_failed'] }).catch(() => {});
    } else if (dead && job.job_type === 'ingest') {
      const r = await repo.getReceiptByMessageId(job.payload.message_id).catch(() => null);
      if (r) await repo.updateReceipt(r.id, { status: 'failed', needs_review: true, review_reasons: ['extraction_failed'] }).catch(() => {});
    }
  } finally {
    metrics.lastJobAt = new Date().toISOString();
    if (global.gc) global.gc();
  }
}

function wake() {
  if (wakeResolve) wakeResolve();
}

function sleep(ms) {
  return new Promise((resolve) => {
    wakeResolve = resolve;
    wakeTimer = setTimeout(resolve, ms);
  }).finally(() => {
    clearTimeout(wakeTimer);
    wakeResolve = null;
  });
}

async function loop() {
  while (running) {
    let job = null;
    try {
      job = await repo.claimJob(config.instanceId);
    } catch (err) {
      log.warn('claim', err.message);
    }
    if (!job) {
      await sleep(config.workerIdleMs * 5);
      continue;
    }
    // مهام تحتاج واتساب للتنزيل تنتظر الاتصال
    if (job.payload && job.payload.raw_message && !job.payload.file_path && (!waClient || waClient.state.status !== 'connected')) {
      await repo.deferJob(job, 60000, 'waiting_for_whatsapp');
      continue;
    }
    await processJob(job);
  }
}

function start({ whatsapp } = {}) {
  waClient = whatsapp || null;
  if (running) return;
  running = true;
  loop().catch((err) => log.error('worker loop', err.message));
}

function stop() {
  running = false;
  wake();
}

module.exports = { start, stop, wake, onWhatsAppMessage, processJob, processIngest, processReprocess, metrics, applyDedupe };
