'use strict';

// كشف التكرار متعدد المستويات.
// القاعدة: المطابقة القوية فقط تُعتبر تكرارًا مؤكدًا. التشابه الجزئي (مبلغ + تاريخ فقط) لا يكفي،
// والحالات المشكوك فيها تُرسل للمراجعة بدل إخفائها.

const { normalizeForMatch } = require('../utils/text');
const { hammingHex } = require('../ocr/preprocess');

function normRef(ref) {
  if (!ref) return null;
  const s = String(ref).replace(/[\s\-_.:#]/g, '').toUpperCase();
  return s.length >= 5 ? s : null;
}

function minuteKey(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor(d.getTime() / 60000);
}

function sameName(a, b) {
  if (!a || !b) return null; // غير معروف
  const x = normalizeForMatch(a).replace(/\*/g, '').split(/\s+/).filter(Boolean);
  const y = normalizeForMatch(b).replace(/\*/g, '').split(/\s+/).filter(Boolean);
  if (!x.length || !y.length) return null;
  const common = x.filter((t) => y.includes(t)).length;
  return common / Math.min(x.length, y.length) >= 0.6;
}

function sameAmount(a, b) {
  if (a.amount_minor == null || b.amount_minor == null) return null;
  return Number(a.amount_minor) === Number(b.amount_minor) && (a.currency_code || a.currency || 'SAR') === (b.currency_code || b.currency || 'SAR');
}

function sameRecipient(a, b) {
  const la = a.recipient_account_last4;
  const lb = b.recipient_account_last4;
  if (la && lb) return la === lb;
  if (a.recipient_category && b.recipient_category && a.recipient_category !== 'other' && b.recipient_category !== 'other') {
    return a.recipient_category === b.recipient_category;
  }
  return null;
}

// candidate: السجل الجديد (حقول مسطحة)؛ existing: سجلات موجودة مرشحة
// يعيد { decision: 'duplicate' | 'possible_duplicate' | 'unique', of, reason }
function assessDuplicate(candidate, existing) {
  let possible = null;
  for (const e of existing) {
    if (!e || e.id === candidate.id) continue;
    if (e.deleted_at) continue;
    const target = e.duplicate_of || e.id;
    // سجل مكرر «منّي» (أُعيد تفريغ الأصل): لا نجعل الأصل نسخة مكررة من نفسه
    if (candidate.id && target === candidate.id) continue;

    // 1) نفس الملف حرفيًا
    if (candidate.file_sha256 && e.file_sha256 && candidate.file_sha256 === e.file_sha256) {
      return { decision: 'duplicate', of: target, reason: 'same_file_sha256' };
    }

    const amt = sameAmount(candidate, e);
    // 2) نفس الرقم المرجعي
    const ra = normRef(candidate.reference_number);
    const rb = normRef(e.reference_number);
    if (ra && rb && ra === rb) {
      const bankOk = !candidate.sender_bank || !e.sender_bank || candidate.sender_bank === e.sender_bank;
      if (bankOk && amt !== false) return { decision: 'duplicate', of: target, reason: 'same_reference' };
      possible = possible || { decision: 'possible_duplicate', of: target, reason: 'same_reference_different_amount' };
      continue;
    }
    // مرجعان مختلفان وواضحان = حوالتان مختلفتان مهما تشابهت بقية الحقول
    const refsDiffer = ra && rb && ra !== rb;

    // 3) نفس الصورة تقريبًا (لقطة شاشة مكررة بضغط مختلف)
    if (!refsDiffer && candidate.file_dhash && e.file_dhash) {
      const dist = hammingHex(candidate.file_dhash, e.file_dhash);
      if (dist <= 3 && amt === true) return { decision: 'duplicate', of: target, reason: 'same_image_hash' };
    }

    // 4) نفس الحوالة بصيغتين (صورة + PDF): مبلغ + دقيقة التحويل + المستلم + المرسل
    if (refsDiffer || amt !== true) continue;
    const ma = minuteKey(candidate.transaction_at);
    const mb = minuteKey(e.transaction_at);
    if (ma == null || mb == null) continue; // تاريخ بلا وقت لا يكفي
    if (Math.abs(ma - mb) > 1) continue;
    const rec = sameRecipient(candidate, e);
    if (rec === false) continue;
    const snd = sameName(candidate.sender_name, e.sender_name);
    if (snd === false) continue;
    if (rec === true && snd === true) return { decision: 'duplicate', of: target, reason: 'same_transfer_fields' };
    // مبلغ + وقت متطابق لكن دليل المرسل/المستلم ناقص → مراجعة
    possible = possible || { decision: 'possible_duplicate', of: target, reason: 'same_amount_and_minute' };
  }
  return possible || { decision: 'unique', of: null, reason: null };
}

module.exports = { assessDuplicate, normRef, sameName };
