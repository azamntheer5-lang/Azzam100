// المرسل والمستلم لكل شخص، والجهات الخارجية (المختصون، المصروفات...) — دوال نقية تُختبر في Node
import { isCountable, minorOf, periodStart, effectiveTime, NON_FINAL_TX } from './totals.js?v=5.0';

// هل يُحتسب الإيصال في «المرسلة» لشخص؟ نفس شروط الاحتساب، ويُقبل «لجهة خارجية» لأنها حوالة صادرة طبيعية
export function isCountableSent(r) {
  if (!r || !r.sender_category || r.deleted_at || r.excluded_from_totals || r.duplicate_of) return false;
  if (!['auto_classified', 'confirmed', 'other_recipient'].includes(r.status)) return false;
  if (r.transaction_status && NON_FINAL_TX.has(r.transaction_status)) return false;
  const m = minorOf(r);
  return m != null && m > 0;
}

// إيصالات اتجاه واحد لشخص (للعرض، بما فيها غير المحتسبة)
export function directionRows(receipts, key, dir) {
  return receipts.filter((r) => {
    if (r.deleted_at || r.status === 'duplicate') return false;
    if (dir === 'sent') return r.sender_category === key && !['invalid', 'processing'].includes(r.status);
    return r.recipient_category === key && !['needs_review', 'failed', 'processing', 'other_recipient'].includes(r.status);
  });
}

// مفتاح التصفير لكل اتجاه (المستلمة تبقى بنفس المفتاح القديم حتى لا يضيع تصفير سابق)
export function resetKey(key, dir) {
  return dir === 'sent' ? `${key}~sent` : key;
}

// إجمالي فترة لاتجاه واحد
export function directionTotal(receipts, key, dir, period, { now = new Date(), timeZone = 'Asia/Riyadh', weekStart = 0, resets = {}, policy = 'received_date', currency = 'SAR' } = {}) {
  const start = periodStart(now, period, { timeZone, weekStart });
  const reset = resets[`${resetKey(key, dir)}:${period}`];
  const resetAt = reset ? new Date(reset.reset_at) : null;
  let minor = 0;
  let count = 0;
  const otherCurrencies = {};
  for (const r of receipts) {
    if (dir === 'sent' ? !(r.sender_category === key && isCountableSent(r)) : !(r.recipient_category === key && isCountable(r))) continue;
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

// كل الوقت (بلا فترة) — لإجمالي ما حُوّل لكل جهة
export function sumMinor(rows, countable) {
  let minor = 0;
  let count = 0;
  for (const r of rows) {
    if (!countable(r) || (r.currency_code || 'SAR') !== 'SAR') continue;
    minor += minorOf(r);
    count += 1;
  }
  return { minor, count };
}

// تطبيع الاسم للتجميع: همزات، تاء مربوطة، ألف مقصورة، تشكيل، مسافات
export function normName(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// هوية الجهة المستلمة: الآيبان، ثم رقم الحساب الكامل، ثم الاسم، ثم آخر 4 أرقام
export function payeeKeyOf(r, peopleKeys = []) {
  if (r.recipient_category && peopleKeys.includes(r.recipient_category)) return `team:${r.recipient_category}`;
  const iban = String(r.recipient_iban || '').replace(/\s/g, '').toUpperCase();
  if (/^SA\d{22}$/.test(iban)) return `iban:${iban}`;
  const acct = String(r.recipient_account || '').replace(/\D/g, '');
  if (acct.length >= 8) return `acct:${acct}`;
  const name = normName(r.recipient_name || r.recipient_name_raw);
  if (name) return `name:${name}`;
  if (r.recipient_account_last4) return `last4:${r.recipient_account_last4}`;
  return 'unknown';
}

const PURPOSE_KIND = { specialist: 'specialist', salary: 'specialist', rent: 'expense', grocery: 'expense', electricity: 'expense', water: 'expense', telecom: 'expense', transport: 'expense', other: 'expense' };
const BUSINESS_RE = /(مؤسسه|موسسه|شركه|شركة|مطعم|مطاعم|تموينات|بقاله|سوبر|ماركت|صيدليه|محطه|مخبز|مغسله|مكتب|متجر|محل|معرض|ورشه|كهرباء|الكهرباء|المياه|stc|mobily|zain|company|est\b|co\.|ltd|market|store|pharmacy)/i;

// نوع الجهة: تصنيف يدوي محفوظ > من الفريق > غرض الملاحظات > استنتاج من الاسم
export function payeeKind(group, payees = {}) {
  const manual = payees[group.key];
  if (manual && manual.kind) return { kind: manual.kind, source: 'manual' };
  if (group.key.startsWith('team:')) return { kind: 'team', source: 'team' };
  const withPurpose = group.rows.filter((r) => r.purpose).sort((a, b) => new Date(b.note_at || b.received_at || 0) - new Date(a.note_at || a.received_at || 0));
  if (withPurpose.length) return { kind: PURPOSE_KIND[withPurpose[0].purpose] || 'expense', source: 'note', purpose: withPurpose[0].purpose };
  if (BUSINESS_RE.test(normName(group.name))) return { kind: 'expense', source: 'auto' };
  if (group.key === 'unknown') return { kind: 'other', source: 'auto' };
  return { kind: 'specialist', source: 'auto' };
}

// تجميع المرسَل من شخص حسب الجهة المستلمة، مع الإجماليات والنوع
export function sentGroups(receipts, key, { peopleKeys = [], payees = {}, labelOf = (k) => k } = {}) {
  const rows = directionRows(receipts, key, 'sent');
  const map = new Map();
  for (const r of rows) {
    const k = payeeKeyOf(r, peopleKeys);
    if (!map.has(k)) map.set(k, { key: k, rows: [], names: new Map(), last4: null });
    const g = map.get(k);
    g.rows.push(r);
    const nm = r.recipient_name || r.recipient_name_raw;
    if (nm) g.names.set(nm, (g.names.get(nm) || 0) + 1);
    if (r.recipient_account_last4) g.last4 = r.recipient_account_last4;
  }
  const out = [];
  for (const g of map.values()) {
    const name = g.key.startsWith('team:') ? labelOf(g.key.slice(5)) : (payees[g.key] && payees[g.key].display_name) || [...g.names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || (g.last4 ? `حساب •••• ${g.last4}` : 'جهة غير معروفة');
    const grp = { key: g.key, name, last4: g.last4, rows: g.rows };
    const k = payeeKind(grp, payees);
    const t = sumMinor(g.rows, isCountableSent);
    const last = g.rows.reduce((a, r) => Math.max(a, new Date(r.transaction_at || r.received_at || 0).getTime()), 0);
    out.push({ ...grp, kind: k.kind, kindSource: k.source, purpose: k.purpose || null, minor: t.minor, count: t.count, total: g.rows.length, last });
  }
  return out.sort((a, b) => b.minor - a.minor || b.last - a.last);
}

export const BUCKETS = [
  { kind: 'specialist', label: 'المرسلة إلى المختصين', icon: 'user' },
  { kind: 'expense', label: 'مصروفات أخرى', icon: 'wallet' },
  { kind: 'team', label: 'إلى أفراد الفريق', icon: 'users' },
  { kind: 'other', label: 'غير محدد', icon: 'circle-alert' },
];

export function bucketTotals(groups) {
  const out = {};
  for (const b of BUCKETS) {
    const gs = groups.filter((g) => g.kind === b.kind);
    out[b.kind] = { minor: gs.reduce((a, g) => a + g.minor, 0), count: gs.reduce((a, g) => a + g.count, 0), payees: gs.length };
  }
  return out;
}

export const PURPOSE_LABELS = { specialist: 'مختص / جلسات', salary: 'راتب / مستحقات', rent: 'إيجار', grocery: 'بقالة', electricity: 'كهرباء', water: 'ماء', telecom: 'اتصالات / إنترنت', transport: 'مواصلات / وقود', other: 'أخرى' };
export const KIND_LABELS = { specialist: 'مختص', expense: 'مصروف', team: 'من الفريق', other: 'غير محدد' };
