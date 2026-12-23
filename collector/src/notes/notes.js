'use strict';

// تطبيق الملاحظات على الإيصالات:
// - رد في المجموعة على رسالة الإيصال («ايجار الشقه»، «مع صاحب البقاله»...) سواء كان الإيصال مفروزًا سابقًا أو جديدًا
// - تعليق الصورة نفسها وقت الإرسال
// - الملاحظة اليدوية من اللوحة تتقدم دائمًا ولا يكتب فوقها رد لاحق (يُحفظ الرد في السجل فقط)
// واتساب للقراءة فقط: نقرأ الرد ولا نرسل أي شيء.

const repo = require('../database/repo');
const { detectPurpose, isNoteText } = require('./purpose');
const { detectPersonMention, mentionPatch } = require('./mention');
const { isReceiptLikeText } = require('../whatsapp/messages');
const { createLogger } = require('../utils/logger');

const log = createLogger('notes');

// الحقول المحدثة على الإيصال (دالة نقية)
function notePatch(receipt, { text, source, at, purpose }) {
  const history = Array.isArray(receipt.note_history) ? receipt.note_history.slice(-49) : [];
  const entry = { text, source, at: at || new Date().toISOString(), purpose: purpose || null };
  const dup = history.some((h) => h.text === entry.text && h.source === entry.source);
  const out = { note_history: dup ? history : [...history, entry] };
  const manual = new Set(receipt.manual_fields || []);
  if (manual.has('note') && source !== 'manual') return out; // تعديل يدوي سابق يتقدم
  // لا نستبدل ملاحظة أحدث بأقدم (ردود تصل بغير ترتيب)
  if (receipt.note_at && at && new Date(at) < new Date(receipt.note_at) && receipt.note_source !== 'caption') return out;
  out.note = text;
  out.note_source = source;
  out.note_at = entry.at;
  if (purpose && !manual.has('purpose')) out.purpose = purpose;
  return out;
}

// الرد يُحفظ في سجل الملاحظات ثم يُطبق فورًا إن كان الإيصال موجودًا، وإلا يُطبق عند انتهاء تفريغه
async function recordReply({ messageId, quotedId, quotedKind, quotedText, text, waTs, participantHash }) {
  if (!quotedId || !isNoteText(text)) return { stored: false, reason: 'not_a_note' };
  const receipt = await repo.getReceiptByMessageId(quotedId).catch(() => null);
  // ردود الدردشة على رسائل عادية لا تُحفظ: فقط ردود على صورة/PDF أو نص إيصال أو إيصال معروف
  const onReceipt = receipt || quotedKind === 'image' || quotedKind === 'pdf' || (quotedKind === 'text' && isReceiptLikeText(quotedText));
  if (!onReceipt) return { stored: false, reason: 'not_on_receipt' };
  const p = detectPurpose(text);
  const row = await repo.insertNote({
    message_id: messageId,
    quoted_message_id: quotedId,
    text: String(text).trim().slice(0, 300),
    source: 'reply',
    purpose: p ? p.purpose : null,
    wa_timestamp: waTs,
    participant_hash: participantHash,
  });
  if (!row) return { stored: false, reason: 'notes_table_missing_or_duplicate' };
  if (receipt && receipt.status !== 'processing') {
    await applyNote(receipt, row);
    return { stored: true, applied: true, receipt_id: receipt.id };
  }
  return { stored: true, applied: false };
}

// سجل الأشخاص (مخزن مؤقتًا دقيقة واحدة)
let regCache = { at: 0, data: null };
async function registry() {
  if (!regCache.data || Date.now() - regCache.at > 60000) regCache = { at: Date.now(), data: await repo.loadRegistry() };
  return regCache.data;
}

// ملاحظة + (إن ذُكر شخص في الرد) تأكيد المستلم/المرسل — تأكيد يدوي من المجموعة بطلب المالك
function fullNotePatch(receipt, note, reg) {
  const patch = notePatch(receipt, { text: note.text, source: note.source || 'reply', at: note.wa_timestamp || note.created_at, purpose: note.purpose });
  const mention = detectPersonMention(note.text, reg);
  const mp = mention ? mentionPatch({ ...receipt, ...patch }, mention) : null;
  if (mp) {
    Object.assign(patch, mp);
    // نحفظ القيم السابقة في سجل الملاحظات للتراجع
    const h = patch.note_history || [];
    if (h.length) h[h.length - 1] = { ...h[h.length - 1], assigned: { recipient: mention.recipient || null, sender: mention.sender || null }, previous: { recipient_category: receipt.recipient_category || null, sender_category: receipt.sender_category || null, status: receipt.status } };
  }
  return { patch, mention: mp ? mention : null };
}

async function applyNote(receipt, note) {
  const reg = await registry().catch(() => []);
  const { patch, mention } = fullNotePatch(receipt, note, reg);
  await repo.updateReceipt(receipt.id, patch);
  if (mention) await repo.audit('whatsapp', 'reply_assign', 'receipts', receipt.id, { text: note.text, ...mention, previous: { recipient_category: receipt.recipient_category, sender_category: receipt.sender_category, status: receipt.status } });
  // رد على نسخة مكررة: الملاحظة (والتأكيد) تخص الحوالة الأصلية أيضًا
  if (receipt.duplicate_of) {
    const original = await repo.getReceipt(receipt.duplicate_of).catch(() => null);
    if (original) await repo.updateReceipt(original.id, fullNotePatch(original, note, reg).patch);
  }
  if (note.id) await repo.markNoteApplied(note.id, receipt.id);
  await repo.audit('whatsapp', 'note_applied', 'receipts', receipt.id, { text: note.text, source: note.source || 'reply', purpose: note.purpose || null });
  log.info(`ملاحظة على إيصال ${receipt.id}: ${note.purpose || 'نص حر'}`);
  return patch;
}

// بعد تفريغ إيصال جديد: الردود التي وصلت قبله
async function applyPendingNotes(receipt) {
  if (!receipt || !receipt.message_id) return 0;
  const notes = await repo.pendingNotesFor(receipt.message_id);
  let current = receipt;
  for (const n of notes) {
    const patch = await applyNote(current, n);
    current = { ...current, ...patch };
  }
  return notes.length;
}

// تعليق الصورة/الملف وقت الإرسال: ملاحظة إن لم يكن هو نفسه نص إيصال
function captionNote(caption) {
  const t = String(caption || '').trim();
  if (!t || !isNoteText(t) || isReceiptLikeText(t)) return null;
  const p = detectPurpose(t);
  return { text: t.slice(0, 300), source: 'caption', purpose: p ? p.purpose : null };
}

module.exports = { notePatch, fullNotePatch, recordReply, applyNote, applyPendingNotes, captionNote, _resetRegistryCache: () => (regCache = { at: 0, data: null }) };
