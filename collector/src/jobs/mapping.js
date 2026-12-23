'use strict';

// تحويل نتيجة محرك التفريغ إلى أعمدة جدول receipts
const { ENGINE_VERSION } = require('../extraction/pipeline');

const CURRENCY_SYMBOL = { SAR: 'ر.س', YER: 'ر.ي', USD: 'دولار', AED: 'د.إ', EUR: 'يورو' };

// الحقول التي يمكن للمشرف تعديلها يدويًا (وتُحمى من الكتابة عند إعادة التفريغ)
const EDITABLE_FIELDS = [
  'sender_name',
  'recipient_name',
  'recipient_category',
  'sender_category',
  'amount',
  'currency_code',
  'fees',
  'balance',
  'transaction_date',
  'transaction_time',
  'sender_bank',
  'recipient_bank',
  'sender_account',
  'recipient_account',
  'sender_iban',
  'recipient_iban',
  'recipient_account_last4',
  'reference_number',
  'transaction_type',
  'transaction_status',
  'description',
  'status',
];

function extractionToPatch(result) {
  if (!result || !result.ok) {
    return {
      status: 'failed',
      needs_review: true,
      review_reasons: [result && result.error ? result.error : 'extraction_failed'],
      extraction_version: ENGINE_VERSION,
    };
  }
  const r = result.record;
  const cur = r.currency || null;
  return {
    status: r.status,
    needs_review: r.status === 'needs_review',
    review_reasons: r.review_reasons || [],
    suggested_categories: r.suggested_categories || [],
    recipient_category: r.recipient_category || null,
    sender_category: r.sender_category || null,
    classification_reason: r.classification_reason || null,
    sender_name: r.sender_name || '',
    recipient_name: r.recipient_name,
    recipient_name_raw: r.recipient_name_raw,
    amount: r.amount,
    currency_code: cur,
    fees: r.fees,
    balance: r.balance,
    transaction_date: r.transaction_date,
    transaction_time: r.transaction_time,
    transaction_at: r.transaction_at,
    sender_bank: r.sender_bank,
    recipient_bank: r.recipient_bank,
    sender_account: r.sender_account,
    recipient_account: r.recipient_account,
    sender_iban: r.sender_iban,
    recipient_iban: r.recipient_iban,
    sender_account_last4: r.sender_account_last4,
    recipient_account_last4: r.recipient_account_last4,
    reference_number: r.reference_number,
    transaction_type: r.transaction_type,
    transaction_status: r.transaction_status,
    description: r.description,
    extraction_method: r.extraction_method,
    extraction_version: result.engine_version,
    field_confidence: result.field_confidence,
    field_sources: result.field_sources,
    quality_score: result.receipt_score,
    page_count: result.file && result.file.pageCount ? result.file.pageCount : null,
    raw_extraction: {
      raw: result.raw,
      warnings: result.warnings,
      timings: result.timings,
      document: result.document,
      vision: result.vision,
      classification: result.classification ? { evidence: result.classification.evidence, confidence: result.classification.confidence } : null,
      sender_classification: result.sender_classification || null,
      alternatives: Object.fromEntries(Object.entries(result.fields || {}).filter(([, v]) => v.alternatives && v.alternatives.length).map(([k, v]) => [k, v.alternatives.slice(0, 3)])),
    },
    // أعمدة النسخة السابقة (للتوافق)
    receiver_name: r.recipient_name || r.recipient_name_raw || '',
    amount_numeric: r.amount ? Number(r.amount) : 0,
    currency: cur ? CURRENCY_SYMBOL[cur] || cur : 'ر.س',
    amount_display: result.display_amount || '',
    receipt_date: r.transaction_date || '',
    receipt_time: r.transaction_time || '',
    bank_name: r.sender_bank || '',
  };
}

// المقارنة بين القيم الحالية والمقترحة (لإعادة المعالجة)
function diffPatch(current, patch) {
  const changes = {};
  for (const f of EDITABLE_FIELDS) {
    if (!(f in patch)) continue;
    const a = current[f] == null ? null : String(current[f]);
    const b = patch[f] == null ? null : String(patch[f]);
    // «120» و«120.00» نفس المبلغ: لا نعدّه تغييرًا (ولا تعارضًا مع تعديل يدوي)
    const numericSame = a != null && b != null && /^-?\d+(\.\d+)?$/.test(a) && /^-?\d+(\.\d+)?$/.test(b) && Number(a) === Number(b);
    if (a !== b && !numericSame && !(a === '' && b === null) && !(a === null && b === '')) changes[f] = { from: current[f] ?? null, to: patch[f] ?? null };
  }
  return changes;
}

// تطبيق مقترح مع احترام الحقول المعدلة يدويًا
function applicablePatch(current, patch, { overrideManual = [] } = {}) {
  const manual = new Set((current.manual_fields || []).filter((f) => !overrideManual.includes(f)));
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (manual.has(k)) continue;
    if (k === 'receiver_name' && manual.has('recipient_name')) continue;
    if (['amount_numeric', 'amount_display'].includes(k) && manual.has('amount')) continue;
    if (['receipt_date'].includes(k) && manual.has('transaction_date')) continue;
    if (['receipt_time'].includes(k) && manual.has('transaction_time')) continue;
    if (['needs_review', 'review_reasons'].includes(k) && manual.has('status')) continue;
    if (k === 'transaction_at' && (manual.has('transaction_date') || manual.has('transaction_time'))) continue;
    out[k] = v;
  }
  return { patch: out, skipped: [...manual].filter((f) => f in patch) };
}

module.exports = { extractionToPatch, diffPatch, applicablePatch, EDITABLE_FIELDS, CURRENCY_SYMBOL };
