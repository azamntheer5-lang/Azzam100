'use strict';

// تجميع المرشحين لكل حقل من مصادر مختلفة (نص PDF، OCR بعدة معالجات، قواعد البنك، الرؤية الذكية)
// ثم اختيار القيمة الأكثر موثوقية لكل حقل بشكل مستقل مع حفظ مصدرها ودرجة ثقتها.

const FIELDS = [
  'sender_name', 'recipient_name', 'recipient_name_masked', 'amount', 'currency', 'fees', 'vat', 'total', 'balance',
  'transaction_date', 'transaction_time', 'sender_bank', 'recipient_bank', 'sender_account', 'recipient_account',
  'sender_iban', 'recipient_iban', 'sender_account_last4', 'recipient_account_last4', 'reference_number',
  'transaction_type', 'transaction_status', 'description',
];

function keyOf(field, value) {
  const v = String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return `${field}::${v}`;
}

class Candidates {
  constructor() {
    this.map = new Map(); // field -> Map(valueKey -> {value, score, sources, evidence})
  }

  add(field, value, confidence, source, evidence) {
    if (value === null || value === undefined || value === '') return;
    // مبلغ الحوالة لا يكون صفرًا أو سالبًا أبدًا (قراءة «00» من الكسور الصغيرة مثلًا)
    if (field === 'amount' && !(Number(value) > 0)) return;
    if (!this.map.has(field)) this.map.set(field, new Map());
    const k = keyOf(field, value);
    const bucket = this.map.get(field);
    const prev = bucket.get(k);
    const conf = Math.max(0, Math.min(1, Number(confidence) || 0));
    if (prev) {
      // اتفاق مصدرين مستقلين يرفع الثقة
      const independent = !prev.sources.includes(source);
      prev.confidence = independent ? 1 - (1 - prev.confidence) * (1 - conf * 0.6) : Math.max(prev.confidence, conf);
      if (independent) prev.sources.push(source);
      if (evidence && prev.evidence.length < 3) prev.evidence.push(evidence);
    } else {
      bucket.set(k, { value, confidence: conf, sources: [source], evidence: evidence ? [evidence] : [] });
    }
  }

  // حذف قيم ثبت أنها أثر قراءة (مثل رقم زائد من حرف مقروء رقمًا)
  drop(field, predicate) {
    if (!this.map.has(field)) return 0;
    const bucket = this.map.get(field);
    let n = 0;
    for (const [k, c] of bucket) {
      if (predicate(c)) {
        bucket.delete(k);
        n++;
      }
    }
    return n;
  }

  has(field) {
    return this.map.has(field) && this.map.get(field).size > 0;
  }

  all(field) {
    if (!this.map.has(field)) return [];
    return [...this.map.get(field).values()].sort((a, b) => b.confidence - a.confidence);
  }

  best(field) {
    return this.all(field)[0] || null;
  }

  merge(other, { weight = 1, sourceSuffix = '' } = {}) {
    for (const [field, bucket] of other.map) {
      for (const c of bucket.values()) {
        for (const src of c.sources) this.add(field, c.value, c.confidence * weight, src + sourceSuffix, c.evidence[0]);
      }
    }
  }

  // النتيجة النهائية: قيمة + ثقة + مصدر لكل حقل، مع تعليم التعارض
  resolve() {
    const out = {};
    for (const f of FIELDS) {
      const list = this.all(f);
      if (!list.length) continue;
      const top = list[0];
      const second = list[1];
      const conflict = Boolean(second && second.confidence > 0.5 && top.confidence - second.confidence < 0.15);
      out[f] = {
        value: top.value,
        confidence: Number(top.confidence.toFixed(3)),
        source: top.sources.join('+'),
        evidence: top.evidence[0] || null,
        conflict,
        alternatives: list.slice(1, 3).map((c) => ({ value: c.value, confidence: Number(c.confidence.toFixed(3)), source: c.sources.join('+') })),
      };
    }
    return out;
  }
}

module.exports = { Candidates, FIELDS };
