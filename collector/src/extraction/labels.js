'use strict';

const { normalizeForMatch } = require('../utils/text');

// قاموس التسميات: كل تسمية تحدد دور القيمة المجاورة لها.
// الترتيب مهم: العبارات الأطول أولًا حتى لا تبتلع «من» عبارة «من حساب».
const LABELS = [
  // حسابات (قبل الأسماء)
  ['sender_account', ['من حساب', 'حساب المحول', 'حساب المرسل', 'رقم حساب المرسل', 'الحساب المحول منه', 'from account', 'account from', 'debit account', 'source account', 'sender account']],
  ['recipient_account', ['الى حساب', 'حساب المستفيد', 'رقم حساب المستفيد', 'حساب المستلم', 'ايبان المستفيد', 'رقم الايبان', 'الايبان', 'ايبان', 'iban', 'beneficiary account', 'beneficiaryaccount', 'target account', 'to account', 'account to', 'credit account', 'beneficiary iban']],
  // الأسماء
  ['recipient', ['الى مستفيد', 'اسم المستفيد', 'المستفيد', 'اسم المستلم', 'المستلم', 'المحول اليه', 'المحول له', 'لصالح', 'الى', 'to beneficiary', 'beneficiary name', 'beneficiary', 'receiver name', 'receiver', 'recipient name', 'recipient', 'transferred to', 'paid to', 'pay to', 'to']],
  ['sender', ['اسم المرسل', 'المرسل', 'اسم المحول', 'المحول', 'المحول منه', 'من', 'sender name', 'sender', 'remitter name', 'remitter', 'from', 'paid by', 'payer']],
  // المبالغ
  ['total', ['اجمالي مبلغ الرسوم', 'total charge amount', 'المبلغ الاجمالي', 'الاجمالي', 'اجمالي المبلغ', 'total amount', 'total']],
  ['vat', ['مبلغ ضريبه القيمه المضافه', 'ضريبه القيمه المضافه', 'نسبه ضريبه القيمه المضافه', 'الضريبه', 'vat amount', 'vat percentage', 'vat']],
  ['fees', ['اجمالي الرسوم', 'رسوم التحويل', 'الرسوم', 'رسوم', 'العموله', 'عموله', 'fee amount', 'fees', 'fee', 'charges', 'commission']],
  ['balance', ['الرصيد المتاح', 'الرصيد المتبقي', 'الرصيد', 'available balance', 'balance']],
  ['amount', ['مبلغ الحواله', 'مبلغ التحويل', 'المبلغ المحول', 'المبلغ', 'مبلغ', 'القيمه', 'transfer amount', 'amount']],
  // التاريخ والوقت
  ['datetime', ['التاريخ والوقت', 'تاريخ ووقت العمليه', 'date and time', 'date & time', 'date/time']],
  ['date', ['تاريخ العمليه', 'تاريخ التحويل', 'تاريخ الحواله', 'التاريخ', 'transaction date', 'transfer date', 'value date', 'date']],
  ['time', ['وقت العمليه', 'الوقت', 'time']],
  // المرجع
  ['reference', ['معرف عمليه برق', 'رقم العمليه', 'الرقم المرجعي', 'رقم المرجع', 'المرجع', 'رقم الحواله', 'رقم الايصال', 'رقم السند', 'reference number', 'reference no', 'reference #', 'reference', 'ref no', 'ref', 'transaction id', 'transaction number', 'trx id']],
  // البنك
  ['recipient_bank', ['بنك المستفيد', 'مصرف المستفيد', 'beneficiary bank', 'recipient bank']],
  ['bank', ['اسم البنك', 'البنك', 'المصرف', 'bank name', 'bank']],
  // أخرى
  ['purpose', ['الغرض من التحويل', 'الغرض', 'سبب التحويل', 'fund transfer purpose', 'purpose']],
  ['type', ['نوع التحويل', 'نوع العمليه', 'transfer type', 'type']],
  ['status', ['حاله العمليه', 'حاله التحويل', 'الحاله', 'status']],
  ['memo', ['مذكره', 'ملاحظات', 'الوصف', 'وصف', 'memo', 'description', 'notes']],
];

const LABEL_INDEX = [];
for (const [field, list] of LABELS) {
  for (const phrase of list) LABEL_INDEX.push({ field, phrase: normalizeForMatch(phrase) });
}
LABEL_INDEX.sort((a, b) => b.phrase.length - a.phrase.length);

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// هل المقطع تسمية خالصة؟ يعيد { field, rest } أو null
// يقبل التسمية المزدوجة «التاريخ Date» و«إلى To» ويقبل «المبلغ:» مع نقطتين
function matchLabel(text) {
  let s = normalizeForMatch(text).replace(/[:：#]+$/g, '').trim();
  if (!s || s.length > 60) return null;
  const fields = [];
  let guard = 0;
  while (s && guard++ < 4) {
    let hit = null;
    for (const l of LABEL_INDEX) {
      const re = new RegExp(`^${escapeRe(l.phrase)}(?=$|[\\s:：\\-#])`, 'i');
      if (re.test(s)) {
        hit = l;
        s = s.replace(re, '').replace(/^[\s:：\-#]+/, '').trim();
        break;
      }
    }
    if (!hit) break;
    fields.push(hit.field);
  }
  if (!fields.length) return null;
  return { field: fields[0], fields, rest: s };
}

function isPureLabel(text) {
  const m = matchLabel(text);
  return Boolean(m && !m.rest);
}

module.exports = { LABELS, matchLabel, isPureLabel };
