'use strict';

// محلل عام يعتمد على بنية المستند (تسميات + مواقع). يعمل مع نص PDF ومخرجات OCR.
const { associate } = require('../extraction/layout');
const { findAmountsInLine, detectCurrencyCode } = require('../utils/money');
const { parseDateFromText, parseTimeFromText } = require('../utils/dates');
const { findIbans, findAccountNumbers, findMaskedAccounts, ibanChecksumValid, bankFromIban } = require('../utils/accounts');
const { cleanPersonName, isLikelyPersonName, cleanText, arabicTextQuality } = require('../utils/text');
const { isBankName, bankNameFromText } = require('./banks');

// ثقة أساسية حسب المصدر
function baseConfidence(seg) {
  if (seg.source === 'pdf_text') return 0.9 * Math.max(0.5, seg.quality ?? 1);
  const c = seg.confidence ?? 60;
  return Math.max(0.2, Math.min(0.9, c / 100));
}

// تحليل قيم كتلة المرسل أو المستلم: اسم + حساب/آيبان + بنك
function interpretPartyBlock(values, side, cands, srcTag) {
  let nameTaken = false;
  for (const a of values) {
    const text = cleanText(a.text);
    if (!text) continue;
    const conf = baseConfidence(a.seg) * (a.relation === 'below' ? 0.95 : 1);
    const ibans = findIbans(text);
    const full = ibans.filter((i) => !i.masked);
    const masked = ibans.filter((i) => i.masked);
    if (full.length) {
      for (const i of full) {
        cands.add(`${side}_iban`, i.value, i.valid ? Math.max(conf, 0.97) : conf * 0.5, srcTag, text);
        cands.add(`${side}_account_last4`, i.last4, i.valid ? 0.97 : conf * 0.5, srcTag, text);
        const b = bankFromIban(i.value);
        if (b && i.valid) cands.add(`${side}_bank`, b, 0.85, `${srcTag}:iban_code`, i.value.slice(0, 6));
      }
      continue;
    }
    if (masked.length) {
      for (const i of masked) if (i.last4) cands.add(`${side}_account_last4`, i.last4, conf, srcTag, text);
      continue;
    }
    const accts = findAccountNumbers(text);
    if (accts.length && text.replace(/[\d\s\-]/g, '').length <= 2) {
      for (const ac of accts) {
        cands.add(`${side}_account`, ac.value, conf, srcTag, text);
        cands.add(`${side}_account_last4`, ac.last4, conf, srcTag, text);
      }
      continue;
    }
    const maskedAcc = findMaskedAccounts(text);
    if (maskedAcc.length && text.replace(/[\d\s*xX•\-]/g, '').length <= 2) {
      for (const m of maskedAcc) cands.add(`${side}_account_last4`, m.last4.replace(/\*/g, ''), conf, srcTag, text);
      continue;
    }
    if (isBankName(text)) {
      cands.add(`${side}_bank`, bankNameFromText(text), conf, srcTag, text);
      continue;
    }
    // اسم مخفي جزئيًا (فر* ف** عا*** ال******)
    if (/\*/.test(text) && /[\u0621-\u064A]/.test(text) && !nameTaken) {
      cands.add(`${side}_name_masked`, text.replace(/\s+/g, ' '), conf, srcTag, text);
      nameTaken = true;
      continue;
    }
    if (!nameTaken && isLikelyPersonName(text)) {
      const cleaned = cleanPersonName(text);
      if (cleaned && cleaned.length >= 3) {
        const q = a.seg.source === 'pdf_text' ? arabicTextQuality(cleaned) : 1;
        // كلمات دخيلة حُذفت من الاسم = قراءة ناقصة؛ نخفض الثقة حتى تفوز القراءة النظيفة من نسخة أخرى
        const removed = Math.max(0, text.split(/\s+/).filter(Boolean).length - cleaned.split(/\s+/).length);
        const penalty = Math.max(0.35, 1 - 0.3 * removed);
        cands.add(`${side}_name`, cleaned, conf * (0.6 + 0.4 * q) * penalty, srcTag, text);
        nameTaken = true;
      }
    }
  }
}

function addMoney(field, values, cands, srcTag) {
  for (const a of values) {
    let found = findAmountsInLine(a.text);
    let lowConf = 1;
    if (!found.length && /^\D{0,6}\d{1,7}\s*[:;]\s*\d{1,2}\D{0,6}$/.test(a.text.trim())) {
      // في حقل مبلغ صريح: OCR يقرأ الفاصلة العشرية الصغيرة كنقطتين (20:00)
      found = findAmountsInLine(a.text.replace(/\s*[:;]\s*/, '.'));
      lowConf = 0.6;
    }
    // في حقل مبلغ صريح نأخذ أول رقم معقول (ليس رقم حساب ولا صفرًا)، ونفضّل ما فيه كسور أو عملة
    // رقم مفرد داخل سطر كلمات (مثل «١ نشاء أمر مستدام») ليس مبلغًا
    const letters = (a.text.match(/[A-Za-z\u0621-\u064A]/g) || []).length;
    const ok = found.filter((f) => f.digitCount <= 9 && (field !== 'amount' || (f.minor > 0 && !(f.digitCount === 1 && letters > 4))));
    const pick = ok.find((f) => f.hasDecimal || f.hasCurrency) || ok[0];
    if (!pick) continue;
    const conf = baseConfidence(a.seg) * lowConf * (pick.hasCurrency || /[.,]\d{2}\b/.test(pick.raw) ? 1 : 0.9);
    cands.add(field, pick.value, Math.min(0.97, conf + 0.05), srcTag, a.text);
    const cur = pick.currency || detectCurrencyCode(a.text);
    if (cur && field === 'amount') cands.add('currency', cur, conf, srcTag, a.text);
    break;
  }
}

function parseStructured(segments, { referenceDate = null, srcTag = 'layout' } = {}) {
  const { Candidates } = require('../extraction/candidates');
  const cands = new Candidates();
  const { byField } = associate(segments);

  if (byField.sender) interpretPartyBlock(byField.sender, 'sender', cands, srcTag);
  if (byField.recipient) interpretPartyBlock(byField.recipient, 'recipient', cands, srcTag);
  if (byField.sender_account) interpretPartyBlock(byField.sender_account, 'sender', cands, srcTag);
  if (byField.recipient_account) interpretPartyBlock(byField.recipient_account, 'recipient', cands, srcTag);

  for (const f of ['amount', 'fees', 'vat', 'total', 'balance']) if (byField[f]) addMoney(f, byField[f], cands, srcTag);

  const dateVals = [...(byField.datetime || []), ...(byField.date || [])];
  for (const a of dateVals) {
    const d = parseDateFromText(a.text, referenceDate);
    if (d) cands.add('transaction_date', d.date, baseConfidence(a.seg) * (d.ambiguous ? 0.75 : 1), srcTag, a.text);
    const t = parseTimeFromText(a.text);
    if (t) cands.add('transaction_time', t.time, baseConfidence(a.seg), srcTag, a.text);
  }
  for (const a of byField.time || []) {
    const t = parseTimeFromText(a.text);
    if (t) cands.add('transaction_time', t.time, baseConfidence(a.seg), srcTag, a.text);
  }
  if (byField.reference) {
    const joined = byField.reference.map((a) => cleanText(a.text).replace(/\s+/g, '')).join('');
    const ref = joined.replace(/[^A-Za-z0-9\-]/g, '');
    if (ref.length >= 5) cands.add('reference_number', ref, baseConfidence(byField.reference[0].seg), srcTag, joined);
  }
  for (const a of [...(byField.recipient_bank || []), ...(byField.bank || [])]) {
    const name = bankNameFromText(a.text) || (cleanText(a.text).length <= 40 ? cleanText(a.text) : null);
    if (name) cands.add('recipient_bank', name, baseConfidence(a.seg) * 0.95, srcTag, a.text);
  }
  if (byField.purpose) cands.add('description', cleanText(byField.purpose.map((a) => a.text).join(' ')), 0.8, srcTag);
  if (byField.memo) {
    const memo = cleanText(byField.memo.map((a) => a.text).join(' '));
    if (memo && !/^n\/?a$/i.test(memo)) cands.add('description', memo, 0.6, srcTag);
  }
  if (byField.type) cands.add('transaction_type', cleanText(byField.type.map((a) => a.text).join(' ')), 0.8, srcTag);
  if (byField.status) cands.add('transaction_status', cleanText(byField.status.map((a) => a.text).join(' ')), 0.8, srcTag);

  return { cands, byField };
}

module.exports = { parseStructured, interpretPartyBlock, ibanChecksumValid };
