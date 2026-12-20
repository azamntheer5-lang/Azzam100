'use strict';

// نموذج الرؤية الخارجي (اختياري). لا يُستدعى إلا عند توفر المفتاح + تفعيل صاحب النظام للمعالجة الخارجية صراحة.
// المخرجات JSON منظمة بمخطط صارم، ويتم التحقق من كل حقل محليًا قبل قبوله، ولا يُقبل حقل بلا دليل نصي.

const { Candidates } = require('../extraction/candidates');
const { normalizeAmountString, detectCurrencyCode } = require('../utils/money');
const { ibanChecksumValid, normalizeIban, digitsOnly } = require('../utils/accounts');
const { cleanPersonName, isLikelyPersonName, cleanText } = require('../utils/text');
const { validYmd, parseTimeFromText } = require('../utils/dates');
const { createLogger } = require('../utils/logger');

const log = createLogger('vision');
const MODES = ['LOCAL_ONLY', 'VISION_ONLY', 'HYBRID', 'AUTO'];

const FIELD_KEYS = [
  'sender_name', 'recipient_name', 'amount', 'currency', 'transaction_date', 'transaction_time', 'sender_bank', 'recipient_bank',
  'sender_account', 'recipient_account', 'sender_iban', 'recipient_iban', 'reference_number', 'transaction_type', 'transaction_status', 'fees', 'description',
];

function schema() {
  const field = {
    type: 'object',
    additionalProperties: false,
    required: ['value', 'evidence', 'confidence'],
    properties: {
      value: { type: ['string', 'null'] },
      evidence: { type: ['string', 'null'], description: 'النص كما يظهر حرفيًا في المستند' },
      confidence: { type: 'number' },
    },
  };
  const props = { is_receipt: { type: 'boolean' }, notes: { type: ['string', 'null'] } };
  for (const k of FIELD_KEYS) props[k] = field;
  return {
    name: 'bank_transfer_receipt',
    strict: true,
    schema: { type: 'object', additionalProperties: false, required: ['is_receipt', 'notes', ...FIELD_KEYS], properties: props },
  };
}

const PROMPT = `أنت مدقق إيصالات تحويلات بنكية سعودية. اقرأ المستند المرفق بصريًا واستخرج الحقول المطلوبة فقط.
قواعد إلزامية:
- لا تخترع أي معلومة. إذا لم يظهر الحقل بوضوح ضع value = null و evidence = null.
- evidence يجب أن يكون النص كما يظهر حرفيًا في المستند للحقل نفسه.
- فرّق بدقة بين المرسل (من / From / المحول / Sender) والمستلم (إلى / To / المستفيد / Beneficiary / Recipient). لا تنقل اسمًا من جهة لأخرى.
- amount هو مبلغ الحوالة فقط، وليس الرسوم أو الضريبة أو الرصيد أو الإجمالي شاملًا الرسوم. اكتبه بأرقام لاتينية مع خانتين عشريتين مثل 1250.75.
- رمز الريال السعودي الجديد أو SAR أو SR أو ر.س يعني currency = "SAR".
- اكتب الأسماء كما هي في المستند دون ترجمة أو تصحيح إملائي.
- أرقام الحسابات والآيبان كما هي دون مسافات؛ إذا كانت مخفية بنجوم انسخها كما هي.
- transaction_date بصيغة YYYY-MM-DD و transaction_time بصيغة HH:MM (24 ساعة).
- transaction_status واحدة من: completed أو pending أو rejected أو cancelled أو null إن لم تُذكر.
- confidence بين 0 و1 تعبر عن وضوح القراءة.`;

function getConfig() {
  return {
    apiKey: (process.env.OPENROUTER_API_KEY || '').trim(),
    model: (process.env.VISION_MODEL || '').trim(),
    fallbackModel: (process.env.VISION_FALLBACK_MODEL || '').trim(),
    mode: MODES.includes((process.env.EXTRACTION_MODE || '').toUpperCase()) ? process.env.EXTRACTION_MODE.toUpperCase() : 'AUTO',
    timeoutMs: Number(process.env.VISION_TIMEOUT_MS || 45000),
  };
}

// الوضع الفعلي: بدون مفتاح أو بدون موافقة صريحة = محلي فقط دائمًا
function effectiveMode(consent) {
  const cfg = getConfig();
  // لا نفترض اسم نموذج: يجب تحديده صراحة في VISION_MODEL
  if (!cfg.apiKey || !cfg.model || !consent) return 'LOCAL_ONLY';
  if (cfg.mode === 'AUTO') return 'HYBRID';
  return cfg.mode;
}

function uncertainFields(resolved) {
  const out = [];
  const low = (f, t) => !resolved[f] || resolved[f].confidence < t || resolved[f].conflict;
  if (low('amount', 0.8)) out.push('amount');
  if (low('recipient_name', 0.75) && !resolved.recipient_name_masked) out.push('recipient_name');
  if (!resolved.recipient_iban && !resolved.recipient_account && !resolved.recipient_account_last4) out.push('recipient_account');
  if (low('sender_name', 0.6)) out.push('sender_name');
  if (!resolved.transaction_date) out.push('transaction_date');
  return out;
}

async function callOpenRouter({ images = [], text = null, model, cfg }) {
  const content = [{ type: 'text', text: PROMPT }];
  if (text) content.push({ type: 'text', text: `نص الإيصال:\n${text.slice(0, 6000)}` });
  for (const img of images) content.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.buffer.toString('base64')}` } });
  const body = {
    model,
    temperature: 0,
    messages: [{ role: 'user', content }],
    response_format: { type: 'json_schema', json_schema: schema() },
    // عدم السماح للمزودين الذين يحتفظون بالبيانات للتدريب
    provider: { data_collection: 'deny', require_parameters: true },
  };
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json', 'X-Title': 'Receipts Manager' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`openrouter_http_${res.status}`);
        await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt));
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`openrouter_http_${res.status}: ${String(data?.error?.message || '').slice(0, 160)}`);
      const raw = data?.choices?.[0]?.message?.content || '';
      const json = JSON.parse(String(raw).replace(/^```(?:json)?\s*|\s*```$/g, ''));
      return { json, usage: data.usage || null, model: data.model || model };
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (/openrouter_http_4\d\d/.test(err.message) && !/429/.test(err.message)) break;
      await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt));
    }
  }
  throw lastErr || new Error('openrouter_failed');
}

// التحقق من مخرجات النموذج وتحويلها إلى مرشحين — يرفض أي قيمة غير صالحة أو بلا دليل
function validateToCandidates(json, model, weight = 0.85) {
  const cands = new Candidates();
  const src = `vision:${model}`;
  const rejected = [];
  if (!json || typeof json !== 'object') return { cands, rejected: ['invalid_json'], isReceipt: null };
  for (const k of FIELD_KEYS) {
    const f = json[k];
    if (!f || f.value === null || f.value === undefined || String(f.value).trim() === '') continue;
    if (!f.evidence || !String(f.evidence).trim()) {
      rejected.push(`${k}:no_evidence`);
      continue;
    }
    const conf = Math.max(0, Math.min(1, Number(f.confidence) || 0.5)) * weight;
    const value = cleanText(String(f.value));
    switch (k) {
      case 'amount':
      case 'fees': {
        const n = normalizeAmountString(value.replace(/[^\d.,٫٬]/g, ''));
        if (!n || n === '0.00') rejected.push(`${k}:invalid`);
        else cands.add(k, n, conf, src, f.evidence);
        break;
      }
      case 'currency': {
        const c = /^[A-Z]{3}$/.test(value) ? value : detectCurrencyCode(value);
        if (c) cands.add(k, c, conf, src, f.evidence);
        break;
      }
      case 'sender_iban':
      case 'recipient_iban': {
        const iban = normalizeIban(value);
        if (/\*/.test(iban)) {
          const l4 = iban.match(/(\d{4})$/);
          if (l4) cands.add(k.replace('_iban', '_account_last4'), l4[1], conf, src, f.evidence);
        } else if (ibanChecksumValid(iban)) {
          cands.add(k, iban, Math.max(conf, 0.9), src, f.evidence);
          cands.add(k.replace('_iban', '_account_last4'), iban.slice(-4), 0.9, src, f.evidence);
        } else rejected.push(`${k}:checksum`);
        break;
      }
      case 'sender_account':
      case 'recipient_account': {
        if (/[*xX•]/.test(value)) {
          const l4 = value.match(/(\d{3,4})\s*$/);
          if (l4) cands.add(k.replace('_account', '_account_last4'), l4[1].slice(-4), conf, src, f.evidence);
          break;
        }
        const d = digitsOnly(value);
        if (d.length >= 8 && d.length <= 24) {
          cands.add(k, d, conf, src, f.evidence);
          cands.add(k.replace('_account', '_account_last4'), d.slice(-4), conf, src, f.evidence);
        } else rejected.push(`${k}:invalid`);
        break;
      }
      case 'sender_name':
      case 'recipient_name': {
        if (/\*/.test(value)) {
          if (k === 'recipient_name') cands.add('recipient_name_masked', value, conf, src, f.evidence);
          break;
        }
        const nm = cleanPersonName(value);
        if (nm && isLikelyPersonName(nm)) cands.add(k, nm, conf, src, f.evidence);
        else rejected.push(`${k}:invalid`);
        break;
      }
      case 'transaction_date': {
        const m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (m && validYmd(+m[1], +m[2], +m[3])) cands.add(k, value, conf, src, f.evidence);
        else rejected.push(`${k}:invalid`);
        break;
      }
      case 'transaction_time': {
        const t = parseTimeFromText(value);
        if (t) cands.add(k, t.time, conf, src, f.evidence);
        break;
      }
      case 'transaction_status': {
        if (['completed', 'pending', 'rejected', 'cancelled'].includes(value)) cands.add(k, value, conf, src, f.evidence);
        break;
      }
      case 'reference_number': {
        const ref = value.replace(/\s+/g, '');
        if (/^[A-Za-z0-9\-]{4,48}$/.test(ref)) cands.add(k, ref, conf, src, f.evidence);
        break;
      }
      default:
        if (value.length <= 120) cands.add(k, value, conf * 0.9, src, f.evidence);
    }
  }
  return { cands, rejected, isReceipt: typeof json.is_receipt === 'boolean' ? json.is_receipt : null };
}

// مُنشئ خطاف الرؤية الذي يمرره المعالج إلى خط التفريغ
function createVisionHook({ consent, onUsage } = {}) {
  const cfg = getConfig();
  const mode = effectiveMode(consent);
  return {
    mode,
    async maybeRun({ kind, buffer, text, mime, resolved }) {
      if (mode === 'LOCAL_ONLY') return { used: false, mode, reason: !cfg.apiKey ? 'no_api_key' : !cfg.model ? 'no_model' : 'consent_disabled' };
      const needs = uncertainFields(resolved);
      if (mode === 'HYBRID' && !needs.length) return { used: false, mode, reason: 'local_confident' };
      const images = [];
      if (kind === 'image' && buffer) {
        const sharp = require('sharp');
        images.push({ mime: 'image/jpeg', buffer: await sharp(buffer, { failOn: 'none' }).rotate().resize({ width: 1600, withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer() });
      } else if (kind === 'pdf' && buffer) {
        const { renderPdfPages } = require('../pdf/render');
        const pages = await renderPdfPages(buffer, { maxPages: 2, dpi: 150 });
        for (const p of pages) images.push({ mime: 'image/png', buffer: p.png });
      }
      const started = Date.now();
      let res;
      try {
        res = await callOpenRouter({ images, text: kind === 'text' ? text : null, model: cfg.model, cfg });
      } catch (err) {
        if (!cfg.fallbackModel) throw err;
        log.warn('فشل النموذج الأساسي، تجربة البديل', err.message);
        res = await callOpenRouter({ images, text: kind === 'text' ? text : null, model: cfg.fallbackModel, cfg });
      }
      const v = validateToCandidates(res.json, res.model, mode === 'VISION_ONLY' ? 1 : 0.85);
      if (onUsage) onUsage({ model: res.model, usage: res.usage, ms: Date.now() - started });
      return { used: true, mode, model: res.model, reason: needs.join(','), cands: v.cands, rejected: v.rejected, vision_is_receipt: v.isReceipt };
    },
  };
}

module.exports = { createVisionHook, effectiveMode, validateToCandidates, uncertainFields, getConfig, MODES };
