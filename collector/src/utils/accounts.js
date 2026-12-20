'use strict';

const { toAsciiDigits, stripBidi, nfkc } = require('./text');

// رموز البنوك في الآيبان السعودي (الخانتان 5-6). نضع فقط الرموز المعروفة بثقة.
const SA_IBAN_BANK_CODES = {
  '05': 'مصرف الإنماء',
  '10': 'البنك الأهلي السعودي',
  '15': 'بنك البلاد',
  '20': 'بنك الرياض',
  '30': 'البنك العربي الوطني',
  '45': 'البنك السعودي الأول',
  '55': 'البنك السعودي الفرنسي',
  '60': 'بنك الجزيرة',
  '65': 'البنك السعودي للاستثمار',
  '80': 'مصرف الراجحي',
};

function ibanChecksumValid(iban) {
  const s = String(iban || '').replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

function normalizeIban(raw) {
  const s = toAsciiDigits(nfkc(stripBidi(raw))).replace(/[\s\-]/g, '').toUpperCase();
  return s;
}

function bankFromIban(iban) {
  const s = normalizeIban(iban);
  if (!/^SA\d{22}$/.test(s)) return null;
  return SA_IBAN_BANK_CODES[s.slice(4, 6)] || null;
}

// استخراج الآيبانات الكاملة (مع التحقق) والمخفية
function findIbans(text) {
  const s = toAsciiDigits(nfkc(stripBidi(text))).toUpperCase();
  const out = [];
  const full = /\bSA\s?\d{2}(?:\s?[0-9]{2,4}){5,7}\b/g;
  let m;
  while ((m = full.exec(s))) {
    const iban = m[0].replace(/\s+/g, '');
    if (iban.length === 24) out.push({ value: iban, masked: false, valid: ibanChecksumValid(iban), last4: iban.slice(-4), index: m.index });
  }
  const masked = /\bSA[\d*Xx•]{2}(?:[\s\-]?[\d*Xx•]{2,4}){3,7}\b/g;
  while ((m = masked.exec(s))) {
    const v = m[0].replace(/[\s\-]/g, '');
    if (!/[*X•]/i.test(v)) continue;
    const last = v.match(/(\d{3,4})$/);
    out.push({ value: v, masked: true, valid: null, last4: last ? last[1].slice(-4) : null, index: m.index });
  }
  return out;
}

// أرقام الحسابات: سلاسل أرقام طويلة (10-24 خانة) ليست تاريخًا أو هاتفًا
function findAccountNumbers(text) {
  const s = toAsciiDigits(nfkc(stripBidi(text)));
  const out = [];
  const re = /(?<![\dA-Za-z])(\d{10,24})(?![\dA-Za-z])/g;
  let m;
  while ((m = re.exec(s))) {
    const v = m[1];
    if (/^20\d{6}/.test(v) && v.length <= 14) continue; // طابع زمني/تاريخ
    out.push({ value: v, last4: v.slice(-4), index: m.index });
  }
  return out;
}

// الحسابات المخفية: *0121 أو ****7862 أو xxxx xxxx 8000 أو "لحساب *0121" أو "لـ7862"
function findMaskedAccounts(text) {
  const s = toAsciiDigits(nfkc(stripBidi(text)));
  const out = [];
  const re = /(?:[*xX•]{1,}[\s\-]*)+(\d{3,4})(?!\d)/g;
  let m;
  while ((m = re.exec(s))) {
    out.push({ value: m[0].replace(/\s+/g, ' ').trim(), last4: m[1].padStart(4, '*').slice(-4), index: m.index });
  }
  return out;
}

function maskAccount(value) {
  const s = String(value || '').replace(/\s+/g, '');
  if (!s) return '';
  if (s.length <= 4) return s;
  const last = s.slice(-4);
  const prefix = /^[A-Z]{2}/i.test(s) ? s.slice(0, 2).toUpperCase() : '';
  return `${prefix}••••${last}`;
}

function digitsOnly(s) {
  return toAsciiDigits(String(s || '')).replace(/\D/g, '');
}

function last4Of(s) {
  const d = digitsOnly(s);
  return d.length >= 4 ? d.slice(-4) : null;
}

module.exports = {
  ibanChecksumValid,
  normalizeIban,
  bankFromIban,
  findIbans,
  findAccountNumbers,
  findMaskedAccounts,
  maskAccount,
  digitsOnly,
  last4Of,
  SA_IBAN_BANK_CODES,
};
