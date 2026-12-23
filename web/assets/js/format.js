// تنسيق وعرض آمن
export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export const NA = 'غير متوفر';
export const UNCLEAR = 'غير واضح';

export function maskAccount(v) {
  if (!v) return null;
  const s = String(v).replace(/\s/g, '');
  if (s.length <= 4) return s;
  return `•••• ${s.slice(-4)}`;
}

export const CATEGORY_LABELS = { ghazwa: 'غزوى', farah: 'فرح', aisha: 'عائشة', nawaf: 'نواف', alaa: 'علاء', other: 'خارج الفريق', review: 'بحاجة للمراجعة' };

export const STATUS_LABELS = {
  processing: { t: 'قيد المعالجة', c: 'navy' },
  auto_classified: { t: 'مصنف تلقائيًا', c: 'green' },
  confirmed: { t: 'مؤكد يدويًا', c: 'green' },
  needs_review: { t: 'بحاجة للمراجعة', c: 'red' },
  other_recipient: { t: 'مستلم آخر', c: 'orange' },
  duplicate: { t: 'مكرر', c: '' },
  invalid: { t: 'ليس إيصالًا', c: '' },
  failed: { t: 'فشل التفريغ', c: 'red' },
};

export const TX_STATUS = { completed: 'ناجحة', pending: 'معلقة', rejected: 'مرفوضة', cancelled: 'ملغاة' };

export const REASONS = {
  amount_missing: 'المبلغ غير موجود',
  amount_low_confidence: 'المبلغ غير واضح',
  status_uncertain: 'قد تكون العملية مرفوضة أو ملغاة — تحقق',
  recipient_partial_name: 'اسم المستلم مقروء جزئيًا ويشبه أحد المسجلين',
  amount_reread_only: 'المبلغ من قراءة مقرّبة فقط — تأكد منه',
  amount_conflict: 'تعارض في قراءة المبلغ',
  recipient_iban_invalid: 'الآيبان غير صحيح (فشل التحقق)',
  receipt_uncertain: 'غير مؤكد أنه إيصال',
  transaction_rejected: 'الحوالة مرفوضة',
  transaction_cancelled: 'الحوالة ملغاة',
  transaction_pending: 'الحوالة معلقة',
  partial_processing: 'المعالجة لم تكتمل (تجاوز الوقت)',
  ambiguous_recipient: 'الاسم يطابق أكثر من مستلم',
  name_account_conflict: 'الاسم يخالف الحساب',
  name_account_mismatch: 'الاسم لا يتوافق مع الحساب',
  fuzzy_name_low_quality: 'الاسم مقروء جزئيًا',
  last4_only: 'آخر 4 أرقام فقط دون دليل آخر',
  alias_only: 'اسم مختصر فقط دون دليل آخر',
  unknown_recipient_account: 'حساب مستفيد غير مسجل',
  recipient_name_unclear: 'اسم المستلم غير واضح',
  recipient_not_found: 'لم يُعثر على المستلم',
  possible_duplicate: 'قد يكون مكررًا',
  legacy_unverified: 'إيصال قديم لم يُتحقق منه بالمحرك الجديد',
  file_too_large: 'الملف أكبر من الحد المسموح',
  extraction_failed: 'فشل التفريغ',
  not_a_receipt: 'ليس إيصالًا',
};

export const FIELD_LABELS = {
  amount: 'المبلغ',
  currency_code: 'العملة',
  fees: 'الرسوم',
  balance: 'الرصيد',
  sender_name: 'المرسل',
  recipient_name: 'المستلم',
  recipient_category: 'التصنيف',
  transaction_date: 'التاريخ',
  transaction_time: 'الوقت',
  sender_bank: 'بنك المرسل',
  recipient_bank: 'بنك المستلم',
  sender_account: 'حساب المرسل',
  recipient_account: 'حساب المستلم',
  sender_iban: 'آيبان المرسل',
  recipient_iban: 'آيبان المستلم',
  recipient_account_last4: 'آخر 4 من حساب المستلم',
  reference_number: 'الرقم المرجعي',
  transaction_type: 'نوع العملية',
  transaction_status: 'حالة الحوالة',
  description: 'الوصف',
  status: 'حالة السجل',
};

export const SOURCE_LABELS = { pdf_text: 'نص PDF', pdf_lines: 'نص PDF', message: 'نص الرسالة', text: 'نص الرسالة', derived: 'مشتق', default_sa: 'افتراضي', manual: 'يدوي' };
export function sourceLabel(s) {
  if (!s) return '';
  if (SOURCE_LABELS[s]) return SOURCE_LABELS[s];
  if (s.startsWith('ocr')) return 'OCR';
  if (s.startsWith('vision')) return 'نموذج رؤية';
  if (s.startsWith('profile')) return 'قالب البنك';
  return s;
}

export function fmtDateTime(iso, tz = 'Asia/Riyadh') {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('ar-SA-u-nu-latn-ca-gregory', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: true }).format(d);
}

export function fmtDate(iso, tz = 'Asia/Riyadh') {
  if (!iso) return null;
  const d = new Date(iso);
  return new Intl.DateTimeFormat('ar-SA-u-nu-latn-ca-gregory', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(d);
}

export function timeAgo(iso) {
  if (!iso) return '';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'الآن';
  if (s < 3600) return `قبل ${Math.round(s / 60)} د`;
  if (s < 86400) return `قبل ${Math.round(s / 3600)} س`;
  return `قبل ${Math.round(s / 86400)} يوم`;
}

export function amountText(amount, currency = 'SAR') {
  if (amount == null || amount === '') return null;
  const [i, f = '00'] = String(amount).split('.');
  const sym = { SAR: 'ر.س', YER: 'ر.ي', USD: '$', AED: 'د.إ', EUR: '€' }[currency || 'SAR'] || currency;
  return `${Number(i).toLocaleString('en-US')}.${(f + '00').slice(0, 2)} ${sym}`;
}

// تصدير CSV متوافق مع Excel (BOM + فاصلة) ومحمي من حقن الصيغ
export function toCsv(rows, columns) {
  const cell = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const head = columns.map((c) => cell(c.label)).join(',');
  const body = rows.map((r) => columns.map((c) => cell(typeof c.get === 'function' ? c.get(r) : r[c.key])).join(',')).join('\r\n');
  return `\uFEFF${head}\r\n${body}`;
}
