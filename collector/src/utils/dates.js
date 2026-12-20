'use strict';

const { toAsciiDigits, stripBidi, nfkc } = require('./text');

const EN_MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const AR_MONTHS = {
  يناير: 1, فبراير: 2, مارس: 3, ابريل: 4, أبريل: 4, إبريل: 4, مايو: 5, يونيو: 6, يوليو: 7,
  اغسطس: 8, أغسطس: 8, سبتمبر: 9, اكتوبر: 10, أكتوبر: 10, نوفمبر: 11, ديسمبر: 12,
};

function pad(n) {
  return String(n).padStart(2, '0');
}

function validYmd(y, m, d) {
  if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function ymd(y, m, d) {
  return `${y}-${pad(m)}-${pad(d)}`;
}

function daysBetween(a, b) {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
}

// اختيار أقرب تفسير صالح للتاريخ قبل/حول تاريخ الاستلام (للتواريخ ذات السنة بخانتين)
function pickClosest(candidates, referenceDate) {
  const valid = candidates.filter((c) => validYmd(c.y, c.m, c.d)).map((c) => ymd(c.y, c.m, c.d));
  if (!valid.length) return null;
  if (!referenceDate) return valid[0];
  let best = null;
  let bestScore = Infinity;
  for (const v of valid) {
    const diff = daysBetween(referenceDate, v); // موجب = قبل تاريخ الاستلام
    const score = diff >= -1 ? diff : 10000 + Math.abs(diff);
    if (score < bestScore) {
      bestScore = score;
      best = v;
    }
  }
  return best;
}

// يعيد { date: 'YYYY-MM-DD', raw, ambiguous }
function parseDateFromText(text, referenceDate = null) {
  const s = toAsciiDigits(nfkc(stripBidi(text)));
  let m;
  // 2026/12/11 أو 2026-12-11 أو 2026.12.11
  if ((m = s.match(/\b(20\d{2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\b/))) {
    const y = +m[1], mo = +m[2], d = +m[3];
    if (validYmd(y, mo, d)) return { date: ymd(y, mo, d), raw: m[0], ambiguous: false };
  }
  // 11/12/2026 أو 11-12-2026 (يوم/شهر/سنة هو المعتاد في السعودية)
  if ((m = s.match(/\b(\d{1,2})\s*[\/\-.]\s*(\d{1,2})\s*[\/\-.]\s*(20\d{2})\b/))) {
    const a = +m[1], b = +m[2], y = +m[3];
    if (validYmd(y, b, a)) return { date: ymd(y, b, a), raw: m[0], ambiguous: a <= 12 && b <= 12 && a !== b };
    if (validYmd(y, a, b)) return { date: ymd(y, a, b), raw: m[0], ambiguous: false };
  }
  // 19 Dec 2026 / 19 December, 2026
  if ((m = s.match(/\b(\d{1,2})[\s\-,]+([A-Za-z]{3,9})[\s\-,.]+(20\d{2})\b/))) {
    const mo = EN_MONTHS[m[2].toLowerCase()];
    if (mo && validYmd(+m[3], mo, +m[1])) return { date: ymd(+m[3], mo, +m[1]), raw: m[0], ambiguous: false };
  }
  // Dec 19, 2026
  if ((m = s.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(20\d{2})\b/))) {
    const mo = EN_MONTHS[m[1].toLowerCase()];
    if (mo && validYmd(+m[3], mo, +m[2])) return { date: ymd(+m[3], mo, +m[2]), raw: m[0], ambiguous: false };
  }
  // 19 ديسمبر 2026
  if ((m = s.match(/\b(\d{1,2})\s+([\u0621-\u064A]{3,7})\s+(20\d{2})\b/))) {
    const mo = AR_MONTHS[m[2]];
    if (mo && validYmd(+m[3], mo, +m[1])) return { date: ymd(+m[3], mo, +m[1]), raw: m[0], ambiguous: false };
  }
  // 8 أرقام متصلة: 20261212
  if ((m = s.match(/\b(20\d{2})(\d{2})(\d{2})(?=\D|$)/))) {
    const y = +m[1], mo = +m[2], d = +m[3];
    if (validYmd(y, mo, d) && /(تاريخ|date)/i.test(s)) return { date: ymd(y, mo, d), raw: m[0], ambiguous: false };
  }
  // سنة بخانتين: 26/12/12 (رسائل البنوك السعودية: سنة/شهر/يوم) أو 12/12/26
  if ((m = s.match(/(?:^|[^\d])(\d{2})\s*[\/\-.]\s*(\d{2})\s*[\/\-.]\s*(\d{2})(?!\d)/))) {
    const a = +m[1], b = +m[2], c = +m[3];
    const date = pickClosest(
      [
        { y: 2000 + a, m: b, d: c }, // YY/MM/DD
        { y: 2000 + c, m: b, d: a }, // DD/MM/YY
        { y: 2000 + c, m: a, d: b }, // MM/DD/YY
      ],
      referenceDate
    );
    if (date) return { date, raw: m[0].trim(), ambiguous: true };
  }
  return null;
}

// يعيد الوقت بصيغة 24 ساعة HH:MM
function parseTimeFromText(text) {
  const s = toAsciiDigits(nfkc(stripBidi(text)));
  const m = s.match(/(?:^|[^\d])([01]?\d|2[0-3])\s*:\s*([0-5]\d)(?:\s*:\s*([0-5]\d))?\s*(AM|PM|A\.M\.|P\.M\.|ص|م|صباحا|صباحاً|مساء|مساءً)?/i);
  if (!m) return null;
  let h = +m[1];
  const min = +m[2];
  const sec = m[3] ? +m[3] : null;
  let period = m[4] || '';
  if (!period) {
    // في النص المختلط قد يظهر PM قبل الوقت: «PM 9:43»
    const before = s.slice(Math.max(0, m.index - 8), m.index + (m[0].length - m[0].trimStart().length));
    const pb = before.match(/(AM|PM|ص|م)\s*$/i);
    if (pb) period = pb[1];
  }
  const p = period.toLowerCase().replace(/\./g, '');
  if (p === 'pm' || p.startsWith('م')) {
    if (h < 12) h += 12;
  } else if (p === 'am' || p.startsWith('ص')) {
    if (h === 12) h = 0;
  }
  if (h > 23) return null;
  return { time: `${pad(h)}:${pad(min)}`, seconds: sec, raw: m[0].trim(), hadPeriod: Boolean(p) };
}

// إزاحة المنطقة الزمنية بالدقائق لتاريخ معين (Intl)
function tzOffsetMinutes(timeZone, date) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = Object.fromEntries(dtf.formatToParts(date).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

// تحويل تاريخ ووقت محليين (في المنطقة الزمنية) إلى ISO UTC
function localToIso(dateStr, timeStr, timeZone = 'Asia/Riyadh') {
  if (!dateStr) return null;
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [h, mi] = (timeStr || '12:00').split(':').map(Number);
  const guess = new Date(Date.UTC(y, mo - 1, d, h, mi));
  const off = tzOffsetMinutes(timeZone, guess);
  return new Date(guess.getTime() - off * 60000).toISOString();
}

function isoToLocalDate(iso, timeZone = 'Asia/Riyadh') {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return parts; // YYYY-MM-DD
}

module.exports = { parseDateFromText, parseTimeFromText, localToIso, isoToLocalDate, tzOffsetMinutes, validYmd };
