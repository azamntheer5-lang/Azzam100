// منطق الفترات والإجماليات (دوال نقية — تُختبر في Node وتُستخدم في المتصفح)
// المبالغ تُجمع بالهللات (أعداد صحيحة) لتجنب أخطاء الفاصلة العائمة، ولا تُجمع عملات مختلفة معًا.

export const RECIPIENT_KEYS = ['ghazwa', 'farah', 'aisha', 'nawaf'];
export const PERIODS = ['day', 'week', 'month'];
export const COUNTABLE_STATUSES = new Set(['auto_classified', 'confirmed']);
export const NON_FINAL_TX = new Set(['rejected', 'cancelled', 'pending']);

// أجزاء التاريخ المحلي في منطقة زمنية
export function localParts(date, timeZone) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[p.weekday];
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, wd };
}

// فرق المنطقة الزمنية بالدقائق في لحظة معينة
export function tzOffsetMinutes(date, timeZone) {
  const p = localParts(date, timeZone);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

// تحويل منتصف ليل يوم محلي إلى لحظة UTC
export function localMidnightToDate(y, m, d, timeZone) {
  const guess = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
  let off = tzOffsetMinutes(guess, timeZone);
  let t = new Date(guess.getTime() - off * 60000);
  const off2 = tzOffsetMinutes(t, timeZone);
  if (off2 !== off) t = new Date(guess.getTime() - off2 * 60000);
  return t;
}

export function periodStart(now, period, { timeZone = 'Asia/Riyadh', weekStart = 0 } = {}) {
  const p = localParts(now, timeZone);
  if (period === 'day') return localMidnightToDate(p.y, p.m, p.d, timeZone);
  if (period === 'month') return localMidnightToDate(p.y, p.m, 1, timeZone);
  const back = (p.wd - weekStart + 7) % 7;
  const base = new Date(Date.UTC(p.y, p.m - 1, p.d) - back * 86400000);
  return localMidnightToDate(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), timeZone);
}

// آخر تصفير فعّال (غير متراجع عنه) لكل مستلم/فترة
export function lastResets(resets) {
  const out = {};
  for (const r of resets || []) {
    if (r.undone_at) continue;
    const k = `${r.recipient_key}:${r.period}`;
    if (!out[k] || new Date(r.reset_at) > new Date(out[k].reset_at)) out[k] = r;
  }
  return out;
}

export function minorOf(r) {
  if (r.amount_minor != null) return Number(r.amount_minor);
  if (r.amount == null || r.amount === '') return null;
  const [i, f = ''] = String(r.amount).split('.');
  return Number(i) * 100 + Number((f + '00').slice(0, 2)) * (String(r.amount).startsWith('-') ? -1 : 1);
}

// هل الإيصال مؤكد ويُحتسب في الإجماليات؟
export function isCountable(r) {
  if (!r || r.deleted_at || r.excluded_from_totals) return false;
  if (r.duplicate_of) return false;
  if (!COUNTABLE_STATUSES.has(r.status)) return false;
  if (r.transaction_status && NON_FINAL_TX.has(r.transaction_status)) return false;
  return minorOf(r) != null && minorOf(r) > 0;
}

// تاريخ احتساب الإيصال حسب سياسة الإيصالات المتأخرة
export function effectiveTime(r, policy = 'received_date') {
  const tx = r.transaction_at || (r.transaction_date ? `${r.transaction_date}T12:00:00Z` : null);
  if (policy === 'received_date') return new Date(r.received_at || r.created_at);
  return new Date(tx || r.received_at || r.created_at);
}

// إجمالي مستلم واحد لفترة واحدة
// - الفترة تُحدد افتراضيًا بوقت وصول الإيصال (أو بتاريخ الحوالة الفعلي حسب السياسة)
// - التصفير يُطبق على وقت وصول الإيصال: ما وصل قبل التصفير لا يُحتسب بعده
export function periodTotal(receipts, key, period, { now = new Date(), timeZone = 'Asia/Riyadh', weekStart = 0, resets = {}, policy = 'received_date', currency = 'SAR' } = {}) {
  const start = periodStart(now, period, { timeZone, weekStart });
  const reset = resets[`${key}:${period}`];
  const resetAt = reset ? new Date(reset.reset_at) : null;
  let minor = 0;
  let count = 0;
  const otherCurrencies = {};
  for (const r of receipts) {
    if (r.recipient_category !== key || !isCountable(r)) continue;
    const t = effectiveTime(r, policy);
    if (Number.isNaN(t.getTime()) || t < start || t > new Date(now.getTime() + 86400000)) continue;
    const received = new Date(r.received_at || r.created_at);
    if (resetAt && received <= resetAt) continue;
    const cur = r.currency_code || 'SAR';
    if (cur !== currency) {
      otherCurrencies[cur] = (otherCurrencies[cur] || 0) + minorOf(r);
      continue;
    }
    minor += minorOf(r);
    count += 1;
  }
  return { minor, count, start, resetAt, otherCurrencies };
}

export function formatMinor(minor, currency = 'SAR') {
  const neg = minor < 0;
  const abs = Math.abs(minor);
  const int = Math.floor(abs / 100).toLocaleString('en-US');
  const frac = String(abs % 100).padStart(2, '0');
  const sym = { SAR: 'ر.س', YER: 'ر.ي', USD: '$', AED: 'د.إ', EUR: '€' }[currency] || currency;
  return `${neg ? '-' : ''}${int}.${frac} ${sym}`;
}

// إحصاءات بطاقات المستلمين والتبويبات
export function categoryStats(receipts, opts) {
  const out = {};
  const live = receipts.filter((r) => !r.deleted_at && r.status !== 'duplicate');
  for (const k of (opts && opts.keys) || RECIPIENT_KEYS) {
    const mine = live.filter((r) => r.recipient_category === k && r.status !== 'needs_review' && r.status !== 'processing');
    const month = periodTotal(receipts, k, 'month', opts);
    out[k] = { count: mine.length, month_minor: month.minor, month_count: month.count, new: mine.filter((r) => !r.acknowledged_at).length };
  }
  // الحوالات الصادرة من أحد أفراد الفريق تُعرض تحت «المرسلة» له، لا هنا
  const other = live.filter((r) => (r.status === 'other_recipient' || (r.recipient_category === 'other' && r.status !== 'needs_review')) && !r.sender_category);
  out.other = { count: other.length, minor: other.reduce((a, r) => a + (minorOf(r) || 0), 0), new: other.filter((r) => !r.acknowledged_at).length };
  const review = live.filter((r) => ['needs_review', 'failed', 'processing'].includes(r.status) || r.proposed_extraction_flag);
  out.review = { count: review.length, minor: review.reduce((a, r) => a + (minorOf(r) || 0), 0), new: review.filter((r) => !r.acknowledged_at).length };
  return out;
}
