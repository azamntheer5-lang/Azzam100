'use strict';

// أدوات تطبيع النصوص العربية والإنجليزية المستخدمة في كل مراحل التفريغ.
// القاعدة: لا نعكس النص كاملًا عشوائيًا، ولا نحذف أي محرف يحمل معلومة (أرقام، نقاط عشرية).

const BIDI_CONTROLS = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C\uFEFF]/g;
const TASHKEEL = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const TATWEEL = /\u0640/g;

function stripBidi(str) {
  return String(str ?? '').replace(BIDI_CONTROLS, '');
}

// تحويل الأرقام العربية الهندية والفارسية إلى أرقام لاتينية + فواصل الأرقام العربية
function toAsciiDigits(str) {
  return String(str ?? '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/\u066B/g, '.') // الفاصلة العشرية العربية ٫
    .replace(/\u066C/g, ','); // فاصل الآلاف العربي ٬
}

// NFKC يحوّل أشكال العرض العربية (Presentation Forms) والروابط مثل ﷲ إلى حروفها الأساسية
function nfkc(str) {
  try {
    return String(str ?? '').normalize('NFKC');
  } catch (_) {
    return String(str ?? '');
  }
}

// تنظيف عام آمن: NFKC + إزالة علامات الاتجاه + توحيد المسافات (دون تغيير الحروف)
function cleanText(str) {
  return toAsciiDigits(nfkc(stripBidi(str)))
    .replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .trim();
}

// تطبيع للمطابقة فقط (لا يُعرض للمستخدم): توحيد الهمزات والتاء المربوطة والياء وإزالة التشكيل والتطويل
function normalizeForMatch(str) {
  return cleanText(str)
    .toLowerCase()
    .replace(TASHKEEL, '')
    .replace(TATWEEL, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ء/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// الهيكل الحرفي بدون نقاط (الرسم): يسمح بمقارنة نص PDF المشوّه النقاط مع نتيجة OCR أو أسماء السجل
const RASM_MAP = {};
const RASM_GROUPS = {
  B: 'بتثنيىٮئںیۍ',
  H: 'جحخ',
  D: 'دذ',
  R: 'رز',
  S: 'سش',
  C: 'صض',
  T: 'طظ',
  E: 'عغ',
  F: 'فقڡٯ',
  K: 'كک',
  L: 'ل',
  M: 'م',
  O: 'هةۀ',
  W: 'وؤ',
  A: 'اأإآٱء',
};
for (const [k, chars] of Object.entries(RASM_GROUPS)) {
  for (const ch of chars) RASM_MAP[ch] = k;
}

function rasm(str) {
  const s = nfkc(stripBidi(str)).replace(TASHKEEL, '').replace(TATWEEL, '');
  let out = '';
  for (const ch of s) {
    if (RASM_MAP[ch]) out += RASM_MAP[ch];
    else if (/\s/.test(ch)) out += ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}

const ARABIC_LETTER = /[\u0621-\u064A\u066E-\u06D3\u06FA-\u06FF]/;
const ARABIC_LETTER_G = /[\u0621-\u064A\u066E-\u06D3\u06FA-\u06FF]/g;
const LATIN_LETTER_G = /[A-Za-z]/g;
const DOTLESS_G = /[\u066E\u066F\u06A1\u06BA]/g; // ٮ ٯ ڡ ں : حروف بلا نقاط تدل على خط PDF تالف

function countMatches(str, re) {
  const m = String(str || '').match(re);
  return m ? m.length : 0;
}

function hasArabic(str) {
  return ARABIC_LETTER.test(String(str || ''));
}

// مؤشر جودة لنص عربي: 1 = سليم، 0 = مشوه تمامًا
function arabicTextQuality(str) {
  const s = nfkc(stripBidi(str));
  const letters = countMatches(s, ARABIC_LETTER_G);
  if (!letters) return 1;
  const dotless = countMatches(s, DOTLESS_G);
  // علامات ASCII ملتصقة بحروف عربية (نقاط محوّلة إلى رموز) مثل ٮ$ أو ڡ0
  const glued = countMatches(s, /[\u0621-\u064A\u066E-\u06D3][!-\/:-@\[-`{-~0-9]|[!-\/:-@\[-`{-~0-9][\u0621-\u064A\u066E-\u06D3]/g);
  const latinInside = countMatches(s, /[\u0621-\u064A][A-Za-z]|[A-Za-z][\u0621-\u064A]/g);
  const bad = dotless * 1.5 + glued + latinInside;
  return Math.max(0, Math.min(1, 1 - bad / letters));
}

function letterStats(str) {
  const s = String(str || '');
  return {
    arabic: countMatches(s, ARABIC_LETTER_G),
    latin: countMatches(s, LATIN_LETTER_G),
    digits: countMatches(s, /[0-9]/g),
    length: s.length,
  };
}

// تقسيم الاسم إلى كلمات مع إزالة الرموز
function nameTokens(str) {
  return normalizeForMatch(str)
    .replace(/[^\u0621-\u064Aa-z\s*]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

// تنظيف الاسم المستخرج: إزالة الكلمات اللاتينية الدخيلة القصيرة داخل اسم عربي (أخطاء OCR)
// مع الإبقاء على الأسماء الإنجليزية الصحيحة عندما يكون الاسم كله إنجليزيًا.
// كلمات عناوين الحقول (عربي/إنجليزي): «حساب» «الاسم» «Name» «Beneficiary» ليست أسماء أشخاص
const FIELD_LABEL_WORDS = new Set(
  ['حساب', 'الحساب', 'رقم', 'الاسم', 'اسم', 'الايبان', 'ايبان', 'البنك', 'بنك', 'المستفيد', 'مستفيد', 'المرسل', 'المستلم', 'من', 'الى', 'المبلغ', 'مبلغ', 'النوع', 'التاريخ', 'الوقت', 'المرجع', 'المرجعي', 'الرسوم', 'تفاصيل', 'العمليه', 'الحاله',
   'name', 'number', 'no', 'account', 'iban', 'bank', 'beneficiary', 'from', 'to', 'amount', 'type', 'date', 'time', 'reference', 'details', 'sender', 'recipient', 'receiver', 'credit', 'debit', 'value', 'fees', 'status', 'prepared', 'for']
);
function isLabelToken(t) {
  return FIELD_LABEL_WORDS.has(normalizeForMatch(t).toLowerCase());
}
function isFieldLabelText(str) {
  const toks = cleanText(str).split(/\s+/).filter(Boolean);
  return toks.length > 0 && toks.every(isLabelToken);
}

function cleanPersonName(raw) {
  let s = cleanText(raw).replace(/\n+/g, ' ');
  s = s.replace(/[|_~^`"“”«»<>{}\[\]\\]/g, ' ');
  const st = letterStats(s);
  let tokens = s.split(/\s+/).filter(Boolean);
  if (st.arabic >= 3 && st.arabic >= st.latin) {
    // اسم عربي: احذف الكلمات اللاتينية والرموز والأرقام الملتصقة (مثل wle و To و I”)
    tokens = tokens
      .map((t) => {
        if (/^[A-Za-z0-9.,:;'’!?$%+*#@&=\-]+$/.test(t)) return '';
        // كلمة عربية ملتصق بها حروف لاتينية: «العصيميTo» -> «العصيمي»
        return t.replace(/[A-Za-z0-9!?$%+#@&=:;]+/g, '');
      })
      .filter((t) => t && hasArabic(t));
  } else {
    tokens = tokens.filter((t) => /[A-Za-z]/.test(t)).map((t) => t.replace(/[^A-Za-z'\-.]/g, ''));
  }
  // عنوان حقل ملتصق بطرفي الاسم: «FARAH FAHAD ALOSAIMI Beneficiary» / «الاسم عائشه ...»
  while (tokens.length > 1 && isLabelToken(tokens[tokens.length - 1])) tokens.pop();
  while (tokens.length > 1 && isLabelToken(tokens[0])) tokens.shift();
  return tokens.join(' ').replace(/\s+/g, ' ').trim();
}

function isLikelyPersonName(str) {
  const s = cleanText(str);
  if (!s || s.length < 3 || s.length > 80) return false;
  const st = letterStats(s);
  if (st.digits > 2) return false;
  const letters = st.arabic + st.latin;
  if (letters < 3) return false;
  if (isFieldLabelText(s)) return false;
  if (/(bank|مصرف|بنك|iban|sar|ريال|transfer|حوالة|حواله|purpose|الغرض)/i.test(s)) return false;
  return true;
}

module.exports = {
  stripBidi,
  toAsciiDigits,
  nfkc,
  cleanText,
  normalizeForMatch,
  rasm,
  hasArabic,
  arabicTextQuality,
  letterStats,
  nameTokens,
  cleanPersonName,
  isLikelyPersonName,
  isFieldLabelText,
  ARABIC_LETTER,
};
