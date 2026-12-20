'use strict';

const { normalizeForMatch } = require('../utils/text');

// تحديد نوع الملف الحقيقي من البايتات الأولى (لا نثق بالامتداد أو mimetype المرسل)
function sniffFileType(buffer) {
  if (!buffer || buffer.length < 12) return { kind: 'unknown', mime: 'application/octet-stream', ext: 'bin' };
  const b = buffer;
  const ascii = (s, e) => b.slice(s, e).toString('latin1');
  if (ascii(0, 5) === '%PDF-' || b.slice(0, 1024).toString('latin1').includes('%PDF-')) return { kind: 'pdf', mime: 'application/pdf', ext: 'pdf' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'image', mime: 'image/jpeg', ext: 'jpg' };
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return { kind: 'image', mime: 'image/png', ext: 'png' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { kind: 'image', mime: 'image/webp', ext: 'webp' };
  if (ascii(0, 3) === 'GIF') return { kind: 'image', mime: 'image/gif', ext: 'gif' };
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (/^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return { kind: 'image', mime: 'image/heic', ext: 'heic' };
    if (/^(avif|avis)$/.test(brand)) return { kind: 'image', mime: 'image/avif', ext: 'avif' };
  }
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a) || (b[0] === 0x4d && b[1] === 0x4d && b[3] === 0x2a)) return { kind: 'image', mime: 'image/tiff', ext: 'tiff' };
  if (b[0] === 0x42 && b[1] === 0x4d) return { kind: 'image', mime: 'image/bmp', ext: 'bmp' };
  return { kind: 'unknown', mime: 'application/octet-stream', ext: 'bin' };
}

const RECEIPT_KEYWORDS = [
  'ايصال', 'إيصال', 'حواله', 'تحويل', 'المستفيد', 'المبلغ', 'مبلغ', 'رقم العمليه', 'الرقم المرجعي', 'الايبان', 'ايبان',
  'transfer', 'receipt', 'beneficiary', 'amount', 'iban', 'reference', 'transaction', 'sar', 'ريال', 'صادره', 'وارده',
];

// اكتشاف اتجاه ولغة النص
function detectLanguage(text) {
  const ar = (String(text).match(/[\u0621-\u064A]/g) || []).length;
  const en = (String(text).match(/[A-Za-z]/g) || []).length;
  if (!ar && !en) return { language: null, direction: null };
  const language = ar && en ? (ar / (ar + en) > 0.8 ? 'ar' : en / (ar + en) > 0.8 ? 'en' : 'mixed') : ar ? 'ar' : 'en';
  return { language, direction: ar >= en ? 'rtl' : 'ltr' };
}

// تقدير هل المستند إيصال حوالة: يعتمد على الحقول المستخرجة والكلمات المفتاحية معًا
function receiptLikelihood(text, fields) {
  const n = normalizeForMatch(text);
  let kw = 0;
  for (const k of RECEIPT_KEYWORDS) if (n.includes(normalizeForMatch(k))) kw += 1;
  const has = (f) => Boolean(fields[f] && fields[f].value);
  let score = 0;
  if (has('amount')) score += 0.35;
  if (has('recipient_name') || has('recipient_name_masked')) score += 0.2;
  if (has('recipient_iban') || has('recipient_account') || has('recipient_account_last4')) score += 0.2;
  if (has('transaction_date')) score += 0.08;
  if (has('reference_number')) score += 0.07;
  if (has('sender_bank') || has('recipient_bank')) score += 0.05;
  score += Math.min(0.25, kw * 0.05);
  return Math.min(1, score);
}

module.exports = { sniffFileType, detectLanguage, receiptLikelihood };
