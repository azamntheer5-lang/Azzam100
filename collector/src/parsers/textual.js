'use strict';

// محلل الإيصالات النصية (رسائل SMS المحوّلة، نص الرسالة، أو نص OCR خام) بقواعد سطرية.
const { Candidates } = require('../extraction/candidates');
const { findAmountsInLine, detectCurrencyCode } = require('../utils/money');
const { parseDateFromText, parseTimeFromText } = require('../utils/dates');
const { findIbans, findAccountNumbers, ibanChecksumValid, bankFromIban } = require('../utils/accounts');
const { cleanText, cleanPersonName, isLikelyPersonName, normalizeForMatch } = require('../utils/text');
const { bankNameFromText } = require('./banks');
const { matchLabel } = require('../extraction/labels');

// قيمة هي نفسها تسمية (مثل «مستفيد حساب المستفيد») ليست اسمًا
function looksLikeLabel(val) {
  const first = String(val || '').split(/\s{2,}|\s\|\s/)[0];
  return Boolean(matchLabel(first)) || /^(?:مستفيد|حساب|account|beneficiary)(?=$|\s)/i.test(normalizeForMatch(first));
}

const FEE_RE = /^(?:اجمالي\s*)?(?:رسوم|الرسوم|عموله|العموله|ضريبه|الضريبه|vat|fee|fees|charges?|commission)(?=$|[^A-Za-z\u0621-\u064A])/i;
const BAL_RE = /^(?:الرصيد|رصيد|available\s*balance|balance)(?=$|[^A-Za-z\u0621-\u064A])/i;
const TOTAL_RE = /^(?:الاجمالي|اجمالي|المبلغ\s*الاجمالي|total)(?=$|[^A-Za-z\u0621-\u064A])/i;
const AMOUNT_LABEL_RE = /(?:^|\s)(?:مبلغ\s*(?:الحواله|التحويل)?|المبلغ|بمبلغ|بقيمه|بـ|ب\s|ب(?=\d)|amount|transfer\s*amount|of)\s*:?/i;

const STATUS_RULES = [
  { status: 'rejected', re: /(مرفوض|رفض|فشل|فشلت|لم\s*تتم|غير\s*ناجح|declined|rejected|failed|unsuccessful)/i },
  { status: 'cancelled', re: /(ملغا|ملغي|الغاء|ألغيت|الغيت|تم\s*الالغاء|cancel+ed|reversed|مسترجع|استرجاع)/i },
  { status: 'pending', re: /(قيد\s*(?:التنفيذ|المعالجه|الانتظار|المراجعه)|معلق|بانتظار|pending|processing|in\s*progress|scheduled|مجدول)/i },
  { status: 'completed', re: /(ناجح|تمت\s*العمليه|تم\s*التحويل|تم\s*بنجاح|تم\s*الارسال|تم\s*ارسال|تم\s*تنفيذ|completed|successful|success|done|sent)/i },
];

// OCR يزيح نقاط الحروف («تم رفض» → «بم رقص»)؛ نطابق هيكل الكلمة بلا نقاط لحالتي الرفض والإلغاء فقط.
// تطابق الهيكل وحده قرينة أضعف: يُرسل الإيصال للمراجعة بدل احتسابه أو إسقاطه.
const SKELETON_STATUS = [
  { status: 'rejected', words: ['RFC', 'ALRFC', 'BALRFC', 'MRFWC', 'MRFWCO', 'FSL', 'FSLB', 'BFSL'] },
  { status: 'cancelled', words: ['ALEAA', 'MLEB', 'MLEA', 'MLEAO', 'ALEBB', 'ALEBO'] },
];
function detectStatusSkeleton(text) {
  const { rasm } = require('../utils/text');
  const tokens = new Set(rasm(String(text || '')).split(' '));
  for (const r of SKELETON_STATUS) if (r.words.some((w) => tokens.has(w))) return r.status;
  return null;
}

function detectStatus(text) {
  const s = normalizeForMatch(text);
  for (const r of STATUS_RULES) if (r.re.test(s)) return r.status;
  return null;
}

function detectType(text) {
  const s = normalizeForMatch(text);
  if (/(دولي|international|swift)/i.test(s)) return 'دولية';
  if (/(سريع|فوري|instant|sarie|سريع)/i.test(s)) return 'فورية';
  if (/(داخليه|داخلي|بين\s*حساباتي|internal|own\s*account)/i.test(s)) return 'داخلية';
  if (/(محليه|محلي|local|domestic)/i.test(s)) return 'محلية';
  return null;
}

function parseTextual(rawText, { referenceDate = null, srcTag = 'text', baseConf = 0.85 } = {}) {
  const cands = new Candidates();
  const text = cleanText(rawText);
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  // نص رسالة تحويل بنكية (SMS أو لقطة شاشة لها): يسمح بقراءة سطر «XXXX;الاسم» حتى لو ضاعت «لـ» في OCR
  // آخر طرف ذُكر (مستلم/مرسل): سطر «الحساب: *5502» أو «Account: ****6603» يتبع الطرف الذي قبله
  let lastParty = null;
  let sectionParty = null; // قسم «من/إلى» ثنائي اللغة
  const isTransferSms = /(?:حوال[هة]|تحويل)\s*(?:داخلي[هة]|محلي[هة]|سريع[هة]|فوري[هة]|دولي[هة])?\s*(?:صادر[هة]|وارد[هة])/.test(text);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const norm = normalizeForMatch(line);

    // المستلم بصيغة «لـ ...» (الأهلي، ساب، الراجحي): «لـ7862;فرح فهد العصيمي» أو «لـ عائشه ...»
    // OCR يسقط التطويل كثيرًا: «ل4401:الاسم» = «لـ4401;الاسم»
    let m = line.match(/^(?:لـ|ل\s+|لـ\s*|ل(?=\*?\d))\s*(\*?\d{3,4})?\s*[;؛:,،\-]?\s*(.*)$/);
    // داخل رسالة تحويل: سطر يبدأ بأربعة أرقام ثم فاصل ثم اسم (ضاعت «لـ» كلها في OCR)
    if (!m && isTransferSms) {
      const g = line.match(/^[(\[]?\s*(\d{4})\s*[;؛:,،]\s*([\u0621-\u064A][\u0621-\u064A\s]+)$/);
      if (g && !lines.slice(0, i).some((l) => new RegExp(`^لـ?\\s*\\*?${g[1]}`).test(l))) m = [line, g[1], g[2]];
    }
    if (m && (m[1] || m[2]) && !/^ل(?:حساب|صالح)/.test(line)) {
      if (m[1]) cands.add('recipient_account_last4', m[1].replace('*', '').slice(-4), baseConf, srcTag, line);
      const nm = cleanPersonName(m[2] || '');
      if (nm && isLikelyPersonName(nm)) cands.add('recipient_name', nm, baseConf, srcTag, line);
      lastParty = 'recipient';
      continue;
    }
    // «To:» مقروءة «0:» أو «:0» بجوار اسم عربي (OCR يخلط الاتجاه) — فقط بعد سطر المرسل مباشرة
    if (lastParty === 'sender') {
      const t = line.match(/^(?::\s*)?(?:T[o0]|[oO0])\s*:?\s*([\u0621-\u064A][\u0621-\u064A\s]+)$/) || line.match(/^:\s*[oO0]\s+([\u0621-\u064A][\u0621-\u064A\s]+)$/);
      if (t) {
        const nm = cleanPersonName(t[1]);
        if (nm && isLikelyPersonName(nm)) {
          cands.add('recipient_name', nm, baseConf * 0.9, srcTag, line);
          lastParty = 'recipient';
          continue;
        }
      }
    }
    // عنوان قسم ثنائي اللغة وحده: «من   From» / «إلى   To» (D360، الأهلي) — يحدد طرف الأسطر التالية
    if (/^(?:من|الى|الي|إلى)(?:\s+(?:from|to))?$|^(?:from|to)$/i.test(norm.replace(/\s+/g, ' ').trim())) {
      sectionParty = /^(?:الى|الي|إلى|to)/i.test(norm.trim()) ? 'recipient' : 'sender';
      lastParty = sectionParty;
      continue;
    }
    // داخل القسم: «الاسم   عائشه ...   Name» / «رقم الآيبان   SA..   IBAN Number» / «حساب   SA..   Account»
    if (sectionParty) {
      const sm = line.match(/^(?:الاسم|اسم|name|رقم الآيبان|رقم الايبان|الآيبان|الايبان|iban(?:\s*number)?|رقم الحساب|الحساب|حساب|account(?:\s*number)?|البنك|bank)\s+(.+)$/i);
      if (sm) {
        const side = sectionParty;
        const head = normalizeForMatch(line).split(/\s+/)[0];
        const val = sm[1].replace(/\s+(?:name|iban\s*number|iban|account(?:\s*number)?|bank)\s*$/i, '').trim();
        if (/^(?:الاسم|اسم|name)$/i.test(head)) {
          const nm = cleanPersonName(val);
          if (nm && isLikelyPersonName(nm)) cands.add(`${side}_name`, nm, baseConf, srcTag, line);
          else if (/\*/.test(val)) cands.add(`${side}_name_masked`, val, baseConf * 0.9, srcTag, line);
          continue;
        }
        if (/^(?:البنك|bank)$/i.test(head)) {
          const b = bankNameFromText(val);
          if (b) cands.add(`${side}_bank`, b, baseConf * 0.9, srcTag, line);
          continue;
        }
        const ib = findIbans(val);
        const full = ib.filter((x) => !x.masked);
        if (full.length) {
          cands.add(`${side}_iban`, full[0].value, full[0].valid ? 0.97 : 0.5, srcTag, line);
          cands.add(`${side}_account_last4`, full[0].last4, 0.95, srcTag, line);
          continue;
        }
        if (ib.length && ib[0].last4) {
          cands.add(`${side}_account_last4`, ib[0].last4, baseConf, srcTag, line);
          continue;
        }
        const accts = findAccountNumbers(val);
        if (accts.length) {
          cands.add(`${side}_account`, accts[0].value, baseConf, srcTag, line);
          cands.add(`${side}_account_last4`, accts[0].last4, baseConf, srcTag, line);
          continue;
        }
      }
    }
    // «إلى: ...» / «المستفيد: ...»
    m = line.match(/^(?:الى|إلى|المستفيد|اسم المستفيد|المستلم|اسم المستلم|لصالح|to|beneficiary(?:\s*name)?|recipient(?:\s*name)?|receiver)(?=[\s:：\-\d*])\s*[:：\-]?\s*(.+)$/i);
    if (m && !/^(?:حساب|account)/i.test(m[1])) {
      const val = m[1].trim();
      if (looksLikeLabel(val)) continue;
      const ib = findIbans(val).filter((x) => !x.masked);
      if (ib.length) {
        cands.add('recipient_iban', ib[0].value, ib[0].valid ? 0.97 : 0.5, srcTag, line);
        cands.add('recipient_account_last4', ib[0].last4, 0.95, srcTag, line);
      } else if (/^\*?\d{3,4}$/.test(val.replace(/\s/g, ''))) {
        cands.add('recipient_account_last4', val.replace(/\D/g, '').slice(-4), baseConf, srcTag, line);
      } else {
        const nm = cleanPersonName(val);
        if (nm && isLikelyPersonName(nm)) cands.add('recipient_name', nm, baseConf, srcTag, line);
        else if (/\*/.test(val)) cands.add('recipient_name_masked', val, baseConf * 0.9, srcTag, line);
      }
      lastParty = 'recipient';
      continue;
    }
    // حساب المستفيد: «لحساب *0121» / «إلى حساب SA..» / «الآيبان SA...»
    m = line.match(/^(?:لحساب|الى حساب|إلى حساب|حساب المستفيد|الايبان|الآيبان|ايبان|iban|to account|beneficiary account)(?=[\s:：\-\d*A-Z])\s*[:：\-]?\s*(.+)$/i);
    if (m) {
      const val = m[1];
      const ib = findIbans(val);
      const accts = findAccountNumbers(val);
      if (ib.length && !ib[0].masked) {
        cands.add('recipient_iban', ib[0].value, ib[0].valid ? 0.97 : 0.5, srcTag, line);
        cands.add('recipient_account_last4', ib[0].last4, 0.95, srcTag, line);
        const b = bankFromIban(ib[0].value);
        if (b && ib[0].valid) cands.add('recipient_bank', b, 0.8, `${srcTag}:iban_code`);
      } else if (accts.length) {
        cands.add('recipient_account', accts[0].value, baseConf, srcTag, line);
        cands.add('recipient_account_last4', accts[0].last4, baseConf, srcTag, line);
      } else {
        const d = val.match(/(\d{3,4})\s*$/);
        if (d) cands.add('recipient_account_last4', d[1].slice(-4), baseConf, srcTag, line);
      }
      continue;
    }
    // المرسل: «من3816» / «من: اسم» / «from: ...»
    m = line.match(/^(?:من حساب|من|المرسل|اسم المرسل|المحول|from account|from|sender(?:\s*name)?)(?=[\s:：\-\d*])\s*[:：\-]?\s*(.+)$/i);
    if (m) {
      const val = m[1].trim();
      if (looksLikeLabel(val)) continue;
      const ib = findIbans(val);
      if (ib.length && !ib[0].masked) {
        cands.add('sender_iban', ib[0].value, ib[0].valid ? 0.95 : 0.5, srcTag, line);
        cands.add('sender_account_last4', ib[0].last4, 0.9, srcTag, line);
      } else if (/^[*xX•\s]*\d{3,4}$/.test(val)) {
        cands.add('sender_account_last4', val.replace(/\D/g, '').slice(-4), baseConf, srcTag, line);
      } else {
        const nm = cleanPersonName(val);
        if (nm && isLikelyPersonName(nm)) cands.add('sender_name', nm, baseConf * 0.95, srcTag, line);
      }
      lastParty = 'sender';
      continue;
    }
    // «الحساب: *5502» / «Account: ****6603» / «رقم الحساب: ...» → للطرف المذكور قبله مباشرة
    m = line.match(/^(?:الحساب|حساب|رقم الحساب|account(?:\s*(?:no\.?|number))?|a\/c|acc(?:t)?\.?)\s*[:：\-]\s*(.+)$/i);
    if (m && lastParty) {
      const val = m[1].trim();
      const ib = findIbans(val).filter((x) => !x.masked);
      const accts = findAccountNumbers(val);
      const p = lastParty;
      if (ib.length) {
        cands.add(`${p}_iban`, ib[0].value, ib[0].valid ? 0.95 : 0.5, srcTag, line);
        cands.add(`${p}_account_last4`, ib[0].last4, 0.9, srcTag, line);
      } else if (accts.length) {
        cands.add(`${p}_account`, accts[0].value, baseConf, srcTag, line);
        cands.add(`${p}_account_last4`, accts[0].last4, baseConf, srcTag, line);
      } else {
        const d = val.match(/^[*xX•\s]*(\d{3,4})$/);
        if (d) cands.add(`${p}_account_last4`, d[1].slice(-4), baseConf, srcTag, line);
      }
      continue;
    }

    // المبالغ
    const amounts = findAmountsInLine(line).filter((a) => a.digitCount <= 9);
    if (amounts.length) {
      if (FEE_RE.test(norm)) {
        cands.add('fees', amounts[0].value, baseConf, srcTag, line);
        continue;
      }
      if (BAL_RE.test(norm)) {
        cands.add('balance', amounts[0].value, baseConf, srcTag, line);
        continue;
      }
      if (TOTAL_RE.test(norm)) {
        cands.add('total', amounts[0].value, baseConf * 0.9, srcTag, line);
        continue;
      }
      const labeled = AMOUNT_LABEL_RE.test(norm) || /بـ\s*(?:sr|sar|ر\.?س)/i.test(line);
      for (const a of amounts) {
        const cur = a.currency || detectCurrencyCode(line);
        if (!labeled && !cur) continue;
        // استبعاد أرقام صغيرة جدًا مرتبطة بالوقت أو النسب
        if (/%/.test(line) && !labeled) continue;
        cands.add('amount', a.value, baseConf * (labeled ? 1 : 0.7) * (cur ? 1 : 0.85), srcTag, line);
        if (cur) cands.add('currency', cur, baseConf, srcTag, line);
        break;
      }
    }
  }

  // التاريخ والوقت والحالة والنوع من النص كاملًا
  const d = parseDateFromText(text, referenceDate);
  if (d) cands.add('transaction_date', d.date, baseConf * (d.ambiguous ? 0.8 : 1), srcTag, d.raw);
  const t = parseTimeFromText(text);
  if (t) cands.add('transaction_time', t.time, baseConf * 0.95, srcTag, t.raw);
  const st = detectStatus(text);
  if (st) cands.add('transaction_status', st, 0.8, srcTag);
  const ty = detectType(lines.slice(0, 3).join(' '));
  if (ty) cands.add('transaction_type', ty, 0.7, srcTag);
  const refM = text.match(/(?:رقم\s*(?:العملية|العمليه|المرجع|الحوالة|الحواله)|الرقم\s*المرجعي|المرجع|reference(?:\s*(?:no|number|#))?|ref(?:\s*no)?|transaction\s*id)\s*[:：#.]?\s*([A-Za-z0-9\-]{5,40})/i);
  if (refM) cands.add('reference_number', refM[1], baseConf, srcTag, refM[0]);

  // آيبانات كاملة في النص بلا تسمية: لا نعرف إن كانت للمرسل أو المستلم — نحفظها كمرشح ضعيف للمستلم فقط إن كانت وحيدة
  const allIbans = findIbans(text).filter((x) => !x.masked && x.valid);
  if (allIbans.length === 1 && !cands.has('recipient_iban') && !cands.has('sender_iban')) {
    cands.add('recipient_iban', allIbans[0].value, 0.45, `${srcTag}:unlabeled`, allIbans[0].value);
  }
  const bank = bankNameFromText(text);
  if (bank) cands.add('issuer_bank_hint', bank, 0.5, srcTag);
  return { cands, lines };
}

module.exports = {
  detectStatusSkeleton, parseTextual, detectStatus, detectType, ibanChecksumValid };
