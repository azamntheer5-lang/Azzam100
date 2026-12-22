'use strict';

// التعامل مع المبالغ كسلاسل عشرية وبالوحدة الصغرى (هللة) بأعداد صحيحة لتجنب أخطاء الفاصلة العائمة.

const { toAsciiDigits, stripBidi, nfkc } = require('./text');

const CURRENCY_PATTERNS = [
  { code: 'SAR', re: /(?:\bSAR\b|\bSR\b|ر\.?\s?س\.?|ريال(?:\s*سعودي)?|رس\b|\u20C1|\uFDFC)/i },
  { code: 'YER', re: /(?:\bYER\b|ر\.?\s?ي\.?(?![\u0621-\u064A])|ريال\s*يمني)/i },
  { code: 'USD', re: /(?:\bUSD\b|\$|دولار)/i },
  { code: 'AED', re: /(?:\bAED\b|درهم|د\.?\s?إ)/i },
  { code: 'EUR', re: /(?:\bEUR\b|€|يورو)/i },
];

function detectCurrencyCode(text) {
  const s = toAsciiDigits(nfkc(stripBidi(text)));
  // ترتيب الأولوية: العملة اليمنية الصريحة قبل «ريال» العام
  if (/ريال\s*يمني|\bYER\b|(?:^|[\s\d.,])ر\.\s?ي(?:$|[\s.,،:؛\-])/i.test(s)) return 'YER';
  for (const c of CURRENCY_PATTERNS) {
    if (c.code === 'YER') continue;
    if (c.re.test(s)) return c.code;
  }
  return null;
}

// تحويل نص رقمي إلى سلسلة عشرية بخانتين: "1,250.75" -> "1250.75"، "١٢٥٫٥٠" -> "125.50"
function normalizeAmountString(raw) {
  let s = toAsciiDigits(stripBidi(String(raw ?? ''))).trim();
  s = s.replace(/[\s\u00A0\u202F']/g, ''); // مسافات أو فواصل آلاف على شكل فراغ
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  let intPart;
  let fracPart = '';
  if (lastDot >= 0 && lastComma >= 0) {
    // كلاهما موجود: الأخير هو الفاصلة العشرية
    const decIdx = Math.max(lastDot, lastComma);
    intPart = s.slice(0, decIdx).replace(/[.,]/g, '');
    fracPart = s.slice(decIdx + 1);
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? '.' : ',';
    const parts = s.split(sep);
    if (parts.length > 2) {
      // 1.250.000 أو 1,250,000 = فواصل آلاف
      if (parts.slice(1).every((p) => p.length === 3)) {
        intPart = parts.join('');
      } else return null;
    } else {
      const [a, b] = parts;
      if (sep === ',' && b.length === 3) {
        intPart = a + b; // 1,250 = ألف ومئتان وخمسون
      } else if (sep === '.' && b.length === 3 && a.length <= 3 && a !== '0') {
        // 1.250 غامضة: نفضّل اعتبارها عشرية فقط إذا كان الجزء العشري ≤ خانتين؛ هنا 3 خانات => آلاف
        intPart = a + b;
      } else {
        intPart = a;
        fracPart = b;
      }
    }
  } else {
    intPart = s;
  }
  if (!/^\d+$/.test(intPart || '')) return null;
  if (fracPart && !/^\d{1,3}$/.test(fracPart)) return null;
  if (fracPart.length === 3) {
    // ثلاث خانات عشرية غير معتادة في الريال؛ نقبلها فقط إذا كانت الخانة الثالثة صفرًا
    if (!fracPart.endsWith('0')) return null;
    fracPart = fracPart.slice(0, 2);
  }
  intPart = intPart.replace(/^0+(?=\d)/, '');
  const frac = (fracPart + '00').slice(0, 2);
  return `${intPart}.${frac}`;
}

function toMinorUnits(amountStr) {
  if (amountStr === null || amountStr === undefined || amountStr === '') return null;
  const s = String(amountStr).trim();
  const m = s.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const cents = Number(m[2]) * 100 + Number(((m[3] || '') + '00').slice(0, 2));
  return sign * cents;
}

function fromMinorUnits(minor) {
  if (minor === null || minor === undefined || !Number.isFinite(minor)) return null;
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(Math.round(minor));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function formatAmount(amountStr, currency = 'SAR') {
  if (amountStr === null || amountStr === undefined) return '';
  const minor = toMinorUnits(amountStr);
  if (minor === null) return '';
  const [i, f] = fromMinorUnits(minor).split('.');
  const grouped = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const sym = { SAR: 'ر.س', YER: 'ر.ي', USD: '$', AED: 'د.إ', EUR: '€' }[currency] || currency || '';
  return `${grouped}.${f} ${sym}`.trim();
}

// استخراج كل المبالغ المرشحة من سطر واحد مع العملة إن وجدت بجانبها
const NUM_RE = /(\d{1,3}(?:[,\u066C]\d{3})+(?:[.\u066B]\d{1,2})?|\d+(?:[.\u066B,]\d{1,2})?)/g;

function findAmountsInLine(line) {
  const s = toAsciiDigits(nfkc(stripBidi(line)));
  const out = [];
  let m;
  NUM_RE.lastIndex = 0;
  while ((m = NUM_RE.exec(s))) {
    const raw = m[1];
    const start = m.index;
    const end = start + raw.length;
    const before = s.slice(Math.max(0, start - 14), start);
    const after = s.slice(end, end + 14);
    // تجاهل الأرقام الملتصقة بأرقام أخرى أو بحروف لاتينية (أرقام حسابات/مراجع)
    const prevCh = s[start - 1] || '';
    const nextCh = s[end] || '';
    if (/[0-9A-Za-z*]/.test(prevCh) || /[0-9A-Za-z*]/.test(nextCh)) {
      // استثناء: SR300 أو 300SAR
      const curAdj = /(SR|SAR|ر\.?س)$/i.test(before) || /^(SR|SAR)/i.test(after);
      if (!curAdj) continue;
    }
    // تجاهل التواريخ والأوقات: 2026/12/11 أو 10:47
    if (/[\/:\-]$/.test(before.trimEnd()) && /\d$/.test(before.replace(/[\/:\-\s]+$/, ''))) continue;
    if (/^\s*[\/:]\s*\d/.test(after) || /^\s*-\s*\d{1,2}[\/\-]/.test(after)) continue;
    const normalized = normalizeAmountString(raw);
    if (!normalized) continue;
    const digitsOnly = raw.replace(/\D/g, '');
    const curNear = detectCurrencyCode(`${before.slice(-6)} ${after.slice(0, 8)}`);
    // أرقام الحسابات والمراجع الطويلة ليست مبالغ (أكثر من 9 أرقام صحيحة بلا فواصل آلاف)
    const intDigits = raw.split(/[.\u066B]/)[0].replace(/\D/g, '');
    if (intDigits.length > 9 && !/[,\u066C]\d{3}/.test(raw)) continue;
    if (/^0\d{3,}/.test(raw) && !curNear) continue; // يبدأ بصفر: رقم حساب لا مبلغ
    out.push({
      raw,
      value: normalized,
      minor: toMinorUnits(normalized),
      currency: curNear,
      hasCurrency: Boolean(curNear),
      hasDecimal: /[.\u066B]\d{1,2}$/.test(raw) || /,\d{2}$/.test(raw),
      digitCount: digitsOnly.length,
      index: start,
    });
  }
  // رمز الريال (⃁) يُقرأ كثيرًا رقمًا مفردًا قبل المبلغ: «3 80.00» أو «1 120.00» — نتجاهل الرقم المفرد
  return out.filter((a, i) => {
    if (a.digitCount !== 1 || a.hasDecimal) return true;
    const next = out[i + 1];
    if (!next || !next.hasDecimal) return true;
    const gap = s.slice(a.index + a.raw.length, next.index);
    return !/^\s+$/.test(gap);
  });
}

module.exports = {
  detectCurrencyCode,
  normalizeAmountString,
  toMinorUnits,
  fromMinorUnits,
  formatAmount,
  findAmountsInLine,
};
