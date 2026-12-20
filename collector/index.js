'use strict';

require('dotenv').config();
const http = require('http');
const pino = require('pino');
const { createClient } = require('@supabase/supabase-js');
let _baileysMod = null;
async function loadBaileys() {
  if (!_baileysMod) {
    _baileysMod = await import('baileys');
  }
  return _baileysMod;
}

let pdfParse = null;
try {
  pdfParse = require('pdf-parse/lib/pdf-parse.js');
} catch (_) {
  try {
    pdfParse = require('pdf-parse');
  } catch (__) {
    pdfParse = null;
  }
}

let Tesseract = null;
try {
  Tesseract = require('tesseract.js');
} catch (_) {
  Tesseract = null;
}

let sharp = null;
try {
  sharp = require('sharp');
} catch (_) {
  sharp = null;
}

// معالجة بصرية احترافية للصورة قبل OCR: عكس الوضع الداكن تلقائيًا + تكبير + رفع التباين + زيادة الحدة
async function preprocessImageForOcr(buffer) {
  if (!sharp || !buffer) return buffer;
  try {
    const img = sharp(buffer).rotate();
    const meta = await img.metadata();
    const statsInfo = await img.clone().greyscale().stats();
    const meanBrightness = statsInfo?.channels?.[0]?.mean ?? 200;

    let pipeline = img.greyscale();
    // إذا كانت الصورة بالوضع الليلي (خلفية داكنة)، نعكسها لتصبح نصًا أسود على خلفية بيضاء
    if (meanBrightness < 120) {
      pipeline = pipeline.negate({ alpha: false });
    }
    // تكبير لقطات شاشة الجوال الصغيرة لرفع دقة الأرقام والنقاط العربية
    if (meta.width && meta.width < 1500) {
      const targetWidth = Math.min(1800, Math.round(meta.width * 2));
      pipeline = pipeline.resize({ width: targetWidth, kernel: sharp.kernel.lanczos3 });
    }
    return await pipeline.normalize().sharpen({ sigma: 1.1 }).png().toBuffer();
  } catch (err) {
    console.error('[Image Preprocess] fallback to raw buffer:', err.message);
    return buffer;
  }
}

// طابور تسلسلي للـ OCR المحلي حتى لا يستهلك ذاكرة Render عند وصول عدة صور معًا
let ocrQueue = Promise.resolve();
function runLocalImageOcr(buffer) {
  const job = ocrQueue.then(async () => {
    if (!Tesseract || !buffer) return '';
    let worker = null;
    try {
      const preparedBuffer = await preprocessImageForOcr(buffer);
      worker = await Tesseract.createWorker(['ara', 'eng'], 1, {
        cachePath: '/tmp/tesseract-cache',
        logger: () => {},
      });
      await worker.setParameters({
        tessedit_pageseg_mode: '6',
        preserve_interword_spaces: '1',
      });
      const { data } = await worker.recognize(preparedBuffer);
      return (data?.text || '').trim();
    } catch (err) {
      console.error('[OCR المحلي] تعذرت قراءة الصورة:', err.message);
      return '';
    } finally {
      if (worker) {
        try { await worker.terminate(); } catch (_) {}
      }
    }
  });
  ocrQueue = job.catch(() => {});
  return job;
}

process.on('unhandledRejection', (err) => {
  console.error('[تنبيه] unhandledRejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('[تنبيه] uncaughtException:', err?.message || err);
});

const PORT = Number(process.env.PORT || 3000);
const ENV_TARGET_GROUP_JID = (process.env.TARGET_GROUP_JID || '').trim();
const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY || '').trim();
const OPENROUTER_MODEL = (process.env.OPENROUTER_MODEL || 'google/gemini-2.5-flash').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const SUPABASE_BUCKET = (process.env.SUPABASE_BUCKET || 'receipts-media').trim();
const TEXT_RECEIPT_MIN_SCORE = Number(process.env.TEXT_RECEIPT_MIN_SCORE || 2);
const EXTRA_KEYWORDS = (process.env.EXTRA_RECEIPT_KEYWORDS || '')
  .split(',')
  .map((k) => k.trim())
  .filter(Boolean);

let activeTargetGroupJid = ENV_TARGET_GROUP_JID;
let whatsappStatus = 'starting';
let latestQr = '';
let cachedGroups = [];
let lastGroupsFetchAt = 0;
let activeSock = null;
let activeClearAll = null;
let startWhatsApp = null;
const startedAt = Date.now();
const stats = { local_parsed: 0, ai_parsed: 0, total_saved: 0, errors: 0 };
const processedMsgIds = new Set();

const activeAiProvider = OPENROUTER_API_KEY
  ? `openrouter (${OPENROUTER_MODEL})`
  : GEMINI_API_KEY
  ? `gemini (${GEMINI_MODEL})`
  : 'local-only';

const supabase =
  SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    : null;

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 100000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (_) {
        resolve({});
      }
    });
  });
}

async function loadSavedTargetGroup() {
  if (!supabase || activeTargetGroupJid) return;
  try {
    const { data } = await supabase
      .from('whatsapp_auth')
      .select('data')
      .eq('id', 'app_config')
      .maybeSingle();
    if (data?.data?.target_group_jid) {
      activeTargetGroupJid = String(data.data.target_group_jid).trim();
      console.log(`[الإعدادات] تم استرجاع المجموعة المحفوظة من Supabase: ${activeTargetGroupJid}`);
    }
  } catch (_) {}
}

async function saveTargetGroup(groupJid) {
  activeTargetGroupJid = String(groupJid || '').trim();
  if (supabase) {
    await supabase.from('whatsapp_auth').upsert(
      {
        id: 'app_config',
        data: { target_group_jid: activeTargetGroupJid },
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' }
    );
  }
}

function renderQrPage() {
  if (whatsappStatus === 'connected') {
    const groupsHtml = cachedGroups.length
      ? cachedGroups
          .map(
            (g) => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;border:1px solid #e2e8f0;border-radius:10px;margin-bottom:8px;background:#f8fafc;">
            <div style="text-align:right;">
              <div style="font-weight:bold;color:#0f172a;">${escHtml(g.subject)}</div>
              <div style="font-family:monospace;font-size:12px;color:#475569;direction:ltr;">${escHtml(g.id)}</div>
            </div>
            <button onclick="navigator.clipboard.writeText('${escHtml(g.id)}');this.textContent='تم النسخ ✓';" style="padding:6px 12px;border:none;border-radius:8px;background:#059669;color:#fff;font-weight:bold;cursor:pointer;">نسخ</button>
          </div>`
          )
          .join('')
      : '<p style="color:#64748b;">جاري تحميل المجموعات...</p>';

    return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>حالة واتساب</title></head>
    <body style="font-family:sans-serif;background:#f1f5f9;margin:0;padding:20px;display:flex;justify-content:center;">
      <div style="background:#fff;border-radius:16px;padding:24px;max-width:520px;width:100%;box-shadow:0 4px 16px rgba(0,0,0,0.06);">
        <h2 style="color:#059669;margin-top:0;">✓ متصل بواتساب بنجاح</h2>
        <p style="color:#334155;font-size:14px;">المجموعة المراقبة: <strong style="direction:ltr;display:inline-block;">${escHtml(activeTargetGroupJid || 'غير محددة بعد')}</strong></p>
        ${groupsHtml}
      </div>
    </body></html>`;
  }

  if (!latestQr) {
    return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="3"><title>تجهيز رمز QR</title></head>
    <body style="font-family:sans-serif;background:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;">
      <div style="background:#fff;border-radius:16px;padding:28px;max-width:420px;width:100%;text-align:center;">
        <h2 style="margin-top:0;">جاري توليد رمز QR...</h2>
        <p style="color:#64748b;font-size:14px;">الحالة: ${escHtml(whatsappStatus)}</p>
      </div>
    </body></html>`;
  }

  const qrImgUrl = `https://api.qrserver.com/v1/create-qr-code/?size=320x320&margin=12&data=${encodeURIComponent(latestQr)}`;
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="15"><title>مسح رمز QR</title></head>
  <body style="font-family:sans-serif;background:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;">
    <div style="background:#fff;border-radius:18px;padding:24px;max-width:420px;width:100%;text-align:center;">
      <h2 style="margin-top:0;">امسح رمز QR من واتساب</h2>
      <img src="${qrImgUrl}" width="280" height="280" alt="QR" style="margin:12px auto;display:block;border:2px solid #e2e8f0;border-radius:12px;padding:8px;" />
    </div>
  </body></html>`;
}

// =========================================================================
// محرك الفحص المحلي السريع (للإيصالات النصية وملفات PDF النصية)
// =========================================================================
const BANK_PATTERNS = [
  { name: 'مصرف الراجحي', re: /(الراجحي|راجحي|al\s*rajhi|alrajhi)/i },
  { name: 'مصرف الإنماء', re: /(الانماء|الإنماء|انماء|إنماء|alinma)/i },
  { name: 'البنك الأهلي السعودي', re: /(الاهلي|الأهلي|snb|alahli|ncb)/i },
  { name: 'بنك الكريمي', re: /(الكريمي|كريمي|kuraimi|alkuraimi)/i },
  { name: 'النجم للصرافة', re: /(النجم|نجم\s*للصراف)/i },
  { name: 'الامتياز للصرافة', re: /(الامتياز|امتياز)/i },
  { name: 'العمقي للصرافة', re: /(العمقي|عمقي)/i },
  { name: 'بنك البلاد', re: /(البلاد|albilad)/i },
  { name: 'بنك الرياض', re: /(بنك\s*الرياض|riyad\s*bank)/i },
  { name: 'البنك العربي الوطني', re: /(العربي\s*الوطني|anb)/i },
  { name: 'البنك السعودي الأول', re: /(?:بنك\s*ساب|البنك\s*السعودي\s*الأول|البنك\s*السعودي\s*الاول|(?:^|\s)ساب(?:\s|$)|\bsab\b)/i },
  { name: 'بنك الجزيرة', re: /(الجزيره|الجزيرة|aljazira)/i },
  { name: 'STC Pay', re: /(stc\s*pay|اس\s*تي\s*سي\s*باي)/i },
  { name: 'urpay', re: /(urpay|يورباي)/i },
  { name: 'برق (barq)', re: /(?:\bbarq\b|تطبيق\s*برق|عملية\s*برق)/i },
  { name: 'البسيري للصرافة', re: /(البسيري|بسيري)/i },
  { name: 'الحزمي للصرافة', re: /(الحزمي|حزمي)/i },
  { name: 'بنك التضامن', re: /(التضامن|تضامن)/i },
  { name: 'بنك سبأ الإسلامي', re: /(سبا|سبأ)/i },
  { name: 'كاك بنك', re: /(كاك\s*بنك|cac\s*bank)/i },
];

const STRONG_KEYWORDS = [
  'رقم الحوالة', 'رقم السند', 'رقم المرجع', 'رقم العملية', 'رقم الإيصال', 'رقم الايصال',
  'تم التحويل', 'تم الإيداع', 'تم الايداع', 'تم تنفيذ', 'إيصال', 'ايصال', 'سند قبض', 'سند تحويل',
  'الكريمي', 'النجم', 'الامتياز', 'العمقي', 'الراجحي', 'الأهلي', 'الاهلي', 'الإنماء', 'الانماء',
  'البلاد', 'الرياض', 'ساب', 'stc pay', 'urpay', 'receipt', 'transaction id', 'reference no',
];

const SUPPORTING_KEYWORDS = [
  'حوالة', 'حواله', 'تحويل', 'إيداع', 'ايداع', 'سند', 'المبلغ', 'مبلغ',
  'ريال', 'ر.س', 'ر.ي', 'دولار', 'sar', 'yer', 'usd', 'المستلم', 'المستفيد',
  'المرسل', 'الحساب', 'آيبان', 'ايبان', 'iban', 'بنك', 'مصرف', 'صرافة', 'مدى', 'transfer', 'amount',
];

function stripBidi(str) {
  return String(str || '').replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
}

function toAsciiDigits(str) {
  return String(str || '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/\u066C/g, ',')
    .replace(/\u066B/g, '.');
}

function normalizeArabic(str) {
  return toAsciiDigits(stripBidi(str))
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F]/g, '');
}

const ALL_STRONG = [...STRONG_KEYWORDS, ...EXTRA_KEYWORDS].map((k) =>
  normalizeArabic(k.toLowerCase())
);
const ALL_SUPPORTING = SUPPORTING_KEYWORDS.map((k) =>
  normalizeArabic(k.toLowerCase())
);

function passesTextPreFilter(rawText) {
  const text = stripBidi(rawText).trim();
  if (text.length < 15) return false;
  const normalized = normalizeArabic(text.toLowerCase());
  if (!/\b\d{2,}(?:[.,]\d+)?\b/.test(normalized)) return false;

  let score = 0;
  for (const kw of ALL_STRONG) if (normalized.includes(kw)) score += 2;
  for (const kw of ALL_SUPPORTING) if (normalized.includes(kw)) score += 1;
  return score >= TEXT_RECEIPT_MIN_SCORE;
}

function detectCurrency(text, bankName = '') {
  const norm = normalizeArabic(text).toLowerCase();
  // الأولوية للعملة الصريحة (بدون  مع الأحرف العربية لأن  لا يدعم العربية في JS)
  if (/(?:ريال\s*يمني|(?:^|[\s0-9.,])ر\.\s*ي(?:$|[\s.,،:؛\-])|\byer\b|يمني)/.test(norm)) return 'ر.ي';
  if (/(?:ريال\s*سعودي|(?:^|[\s0-9.,])ر\.\s*س(?:$|[\s.,،:؛\-])|\bsar\b)/.test(norm)) return 'ر.س';
  if (/(?:درهم|(?:^|[\s0-9.,])د\.\s*ا(?:$|[\s.,،:؛\-])|\baed\b)/.test(norm)) return 'د.إ';
  if (/(?:دولار|\busd\b|\$\s*\d|\d\s*\$)/.test(norm)) return 'دولار';
  if (/(?:ريال)/.test(norm)) return 'ر.س';
  if (/(?:الراجحي|الإنماء|الأهلي|البلاد|الرياض|السعودي|stc|urpay)/i.test(bankName)) return 'ر.س';
  return 'ر.س';
}

function detectBank(text) {
  const clean = stripBidi(text);
  for (const b of BANK_PATTERNS) {
    if (b.re.test(clean)) return b.name;
  }
  const labeled = clean.match(/(?:البنك|المصرف|الصرافة|جهة\s*التحويل|bank)\s*[:\-]\s*([^\n|،]{2,45})/i);
  return labeled ? labeled[1].trim() : '';
}

function extractLabeledName(lines, sameLineRegex, standaloneLabelRegex) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (standaloneLabelRegex && standaloneLabelRegex.test(line) && i + 1 < lines.length) {
      const nextLine = lines[i + 1]
        .replace(/\(.*?\)/g, '')
        .replace(/\b\d{6,}\b/g, '')
        .trim();
      if (
        nextLine.length >= 3 &&
        nextLine.length <= 70 &&
        !/[\uFB50-\uFDFF\uFE70-\uFEFFٮڡ?!$]/.test(nextLine) &&
        !/^(?:SA\d{6,}|\d{4,}|المبلغ|البنك|الآيبان|الايبان|التاريخ|الوقت|إلى|الى|من|amount|bank|iban|date|time|to|from)$/i.test(nextLine)
      ) {
        return nextLine;
      }
    }
    const m = line.match(sameLineRegex);
    if (m && m[1]) {
      const cleaned = m[1]
        .replace(/\(.*?\)/g, '')
        .replace(/\b\d{6,}\b/g, '')
        .trim();
      if (cleaned.length >= 3 && cleaned.length <= 70 && !/[\uFB50-\uFDFF\uFE70-\uFEFFٮڡ?!$]/.test(cleaned)) return cleaned;
    }
  }
  return '';
}

function parseAmount(text) {
  const ascii = toAsciiDigits(stripBidi(text));
  // استبعاد أسطر الرسوم والضريبة حتى لا يُلتقط مبلغ الرسوم بدل مبلغ الحوالة
  const withoutFees = ascii
    .split(/\r?\n/)
    .filter((l) => !/^\s*(?:رسوم|الرسوم|ضريبة|الضريبة|عمولة|fee|fees|vat|tax|charges?)\b/i.test(l))
    .join('\n');

  // 1) مبلغ مسبوق بتسمية صريحة (عربي أو إنجليزي، في نفس السطر أو السطر التالي مباشرة)
  const labeled = withoutFees.match(
    /(?:المبلغ|مبلغ\s*التحويل|مبلغ\s*الحوالة|مبلغ|القيمة|transfer\s*amount|total\s*amount|amount\s*paid|amount|total)\s*[:\-]?\s*(?:\r?\n\s*)?[^0-9\n]{0,12}(\d{1,3}(?:[, ]\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i
  );
  if (labeled) {
    const num = Number(labeled[1].replace(/[, ]/g, ''));
    if (num > 0 && num < 1e8) return num;
  }
  // 2) رقم متبوع أو مسبوق بعملة (عربي أو إنجليزي)
  const withCur = withoutFees.match(
    /(?:SAR|YER|USD|AED|ر\.?\s*س|ر\.?\s*ي|\$)\s*(\d{1,3}(?:[, ]\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)|(\d{1,3}(?:[, ]\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:ريال(?:\s*(?:سعودي|يمني))?|ر\.?\s*س|ر\.?\s*ي|دولار|SAR|YER|USD|AED)/i
  );
  if (withCur) {
    const rawNum = withCur[1] || withCur[2];
    const num = Number(String(rawNum).replace(/[, ]/g, ''));
    if (num > 0 && num < 1e8) return num;
  }
  return 0;
}

const EN_MONTHS = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

function parseDate(text) {
  const ascii = toAsciiDigits(stripBidi(text));
  // 1) YYYY-MM-DD or YYYY/MM/DD
  const ymd = ascii.match(/\b(20\d{2})[\/\-](0?[1-9]|1[0-2])[\/\-](0?[1-9]|[12]\d|3[01])\b/);
  if (ymd) {
    return `${ymd[1]}-${String(ymd[2]).padStart(2, '0')}-${String(ymd[3]).padStart(2, '0')}`;
  }
  // 2) DD-MM-YYYY or DD/MM/YYYY
  const dmy = ascii.match(/\b(0?[1-9]|[12]\d|3[01])[\/\-](0?[1-9]|1[0-2])[\/\-](20\d{2})\b/);
  if (dmy) {
    return `${dmy[3]}-${String(dmy[2]).padStart(2, '0')}-${String(dmy[1]).padStart(2, '0')}`;
  }
  // 3) English month name: "19 Dec 2026" or "19 December 2026"
  const dMonY = ascii.match(/\b(0?[1-9]|[12]\d|3[01])[\s\-,]+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[\s\-,]+(20\d{2})\b/i);
  if (dMonY) {
    const mon = EN_MONTHS[dMonY[2].toLowerCase()];
    if (mon) return `${dMonY[3]}-${mon}-${String(dMonY[1]).padStart(2, '0')}`;
  }
  // 4) English month name: "Dec 19, 2026"
  const monDY = ascii.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(0?[1-9]|[12]\d|3[01])[\s,]+(20\d{2})\b/i);
  if (monDY) {
    const mon = EN_MONTHS[monDY[1].toLowerCase()];
    if (mon) return `${monDY[3]}-${mon}-${String(monDY[2]).padStart(2, '0')}`;
  }
  // 5) 2-digit year: DD-MM-YY (30-10-26) or YY-MM-DD
  const shortDate = ascii.match(/\b(\d{2})[\/\-](\d{2})[\/\-](\d{2})\b/);
  if (shortDate) {
    const a = Number(shortDate[1]);
    const b = Number(shortDate[2]);
    const c = Number(shortDate[3]);
    if (b >= 1 && b <= 12) {
      if (c >= 20 && c <= 29 && a >= 1 && a <= 31) {
        return `20${String(c).padStart(2, '0')}-${String(b).padStart(2, '0')}-${String(a).padStart(2, '0')}`;
      }
      if (a >= 20 && a <= 29 && c >= 1 && c <= 31) {
        return `20${String(a).padStart(2, '0')}-${String(b).padStart(2, '0')}-${String(c).padStart(2, '0')}`;
      }
    }
  }
  return '';
}

function parseTime(text) {
  const ascii = toAsciiDigits(stripBidi(text));
  const m = ascii.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\s*(ص|م|صباحا|مساء|صباحاً|مساءً|AM|PM)?/i);
  if (!m) return '';
  const period = m[3] ? ` ${m[3]}` : '';
  return `${String(m[1]).padStart(2, '0')}:${m[2]}${period}`.trim();
}

function parseReceiptLocally(rawText) {
  const clean = stripBidi(rawText).trim();
  if (!passesTextPreFilter(clean)) {
    return { confident: false, is_receipt: false };
  }

  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const amount_numeric = parseAmount(clean);
  const bank_name = detectBank(clean);
  const currency = detectCurrency(clean, bank_name);
  const sender_name = extractLabeledName(
    lines,
    /^(?:اسم\s*)?(?:المرسل|المحو\u0651?ل\u0651?|من\s*حساب|من|sender\s*name|remitter\s*name|from\s*account|sender|remitter|payer|paid\s*by|from)(?:\s*[:\-]\s*|\s+)(?!\*?\d{3,}|SA\d{4,})(.+)$/i,
    /^(?:اسم\s*)?(?:المرسل|المحو\u0651?ل\u0651?|من\s*حساب|من|sender\s*name|remitter\s*name|sender|remitter|payer|from)\s*[:\-]?$/i
  );
  const receiver_name = extractLabeledName(
    lines,
    /^(?:(?:اسم\s*)?(?:المستلم|المستفيد|إلى|الى|لصالح|beneficiary\s*name|receiver\s*name|recipient\s*name|pay\s*to|beneficiary|receiver|recipient|to)(?:\s*[:\-]\s*|\s+)|لـ\s*|ل\s+)(?!حساب|رقم|\*?\d{3,}|SA\d{4,})(.+)$/i,
    /^(?:اسم\s*)?(?:المستلم|المستفيد|إلى|الى|لصالح|beneficiary\s*name|receiver\s*name|recipient\s*name|beneficiary|receiver|recipient|to)\s*[:\-]?$/i
  );
  const receipt_date = parseDate(clean);
  const receipt_time = parseTime(clean);

  const filledMeta = [bank_name, sender_name, receiver_name, receipt_date].filter(Boolean).length;
  // لا نعتمد الفحص المحلي إلا إذا استخرج المبلغ + حقلين مؤكدين على الأقل
  const confident = amount_numeric > 0 && filledMeta >= 2;

  const formattedNum = amount_numeric.toLocaleString('en-US', {
    minimumFractionDigits: amount_numeric % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });

  return {
    confident,
    is_receipt: true,
    sender_name,
    receiver_name,
    amount_numeric,
    currency,
    amount_display: amount_numeric > 0 ? `${formattedNum} ${currency}` : '',
    receipt_date,
    receipt_time,
    bank_name,
  };
}

// =========================================================================
// محرك التفريغ الذكي (OpenRouter / Gemini) مع إعادة المحاولة التلقائية
// =========================================================================
const EXTRACTION_PROMPT = `أنت نظام محاسبي متخصص في تفريغ إيصالات التحويلات البنكية والصرافات باللغتين العربية والإنجليزية بدقة 100%.
افحص المحتوى المرفق (صورة أو ملف PDF أو نص) وحدّد بدقة هل هو إيصال تحويل/دفع مالي فعلي أم لا (is_receipt).
قواعد صارمة:
1. تجاهل الرسوم (Fees / VAT / رسوم) واستخرج مبلغ الحوالة الأساسي فقط في amount_numeric.
2. رمز الريال السعودي الجديد الملاصق للأرقام في إيصالات البنوك السعودية (مثل الراجحي وبرق وSTC Pay والإنماء والأهلي) يعني عملة "ر.س" وليس دولارًا.
3. انسخ اسم المرسل والمستلم كما وردا بالضبط (بالعربية أو الإنجليزية) بدون ترجمة أو اختصار.
4. حوّل التاريخ دائمًا إلى صيغة YYYY-MM-DD إن أمكن.
5. أعد كائن JSON فقط بدون أي نص خارجي أو علامات markdown، يحتوي المفاتيح التالية بالضبط:
{
  "is_receipt": true أو false,
  "sender_name": "اسم المرسل / المحوّل أو نص فارغ",
  "receiver_name": "اسم المستلم / المستفيد أو نص فارغ",
  "amount_numeric": رقم عشري فقط بدون فواصل أو عملة (مثال 1250.5),
  "currency": "العملة مختصرة مثل ر.س أو ر.ي أو دولار",
  "amount_display": "المبلغ مع العملة للعرض مثل 1,250 ر.س",
  "receipt_date": "تاريخ الإيصال بصيغة YYYY-MM-DD",
  "receipt_time": "وقت الإيصال كما ورد مثل 10:24 ص أو 09:43 PM",
  "bank_name": "اسم البنك أو الصرافة بالعربية إن أمكن مثل مصرف الراجحي أو مصرف الإنماء أو البنك الأهلي السعودي أو بنك الكريمي أو برق (barq)"
}`;

function parseJsonResponse(rawText) {
  const cleaned = String(rawText || '{}')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const startIdx = cleaned.indexOf('{');
  const endIdx = cleaned.lastIndexOf('}');
  const jsonSlice = startIdx !== -1 && endIdx !== -1 ? cleaned.slice(startIdx, endIdx + 1) : cleaned;
  return JSON.parse(jsonSlice);
}

async function fetchWithRetry(url, options, maxRetries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return res;
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function extractWithOpenRouter({ text, buffer, mimeType }) {
  const content = [{ type: 'text', text: EXTRACTION_PROMPT }];
  if (text && text.trim()) {
    content.push({ type: 'text', text: `النص أو التعليق:\n${text.trim()}` });
  }
  if (buffer && mimeType) {
    const b64 = buffer.toString('base64');
    if (mimeType === 'application/pdf') {
      content.push({
        type: 'file',
        file: {
          filename: 'receipt.pdf',
          file_data: `data:application/pdf;base64,${b64}`,
        },
      });
    } else {
      content.push({
        type: 'image_url',
        image_url: {
          url: `data:${mimeType};base64,${b64}`,
        },
      });
    }
  }

  const res = await fetchWithRetry('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      'Content-Type': 'application/json',
      'X-Title': 'WhatsApp Receipts Collector',
    },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content }],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenRouter API ${res.status}: ${body.slice(0, 200)}`);
  }

  const data = await res.json();
  const rawContent = data?.choices?.[0]?.message?.content || '{}';
  return parseJsonResponse(rawContent);
}

async function extractWithGemini({ text, buffer, mimeType }) {
  const parts = [{ text: EXTRACTION_PROMPT }];
  if (text && text.trim()) {
    parts.push({ text: `النص أو التعليق:\n${text.trim()}` });
  }
  if (buffer && mimeType) {
    parts.push({
      inline_data: {
        mime_type: mimeType,
        data: buffer.toString('base64'),
      },
    });
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gemini API ${res.status}: ${body.slice(0, 180)}`);
  }

  const data = await res.json();
  const jsonText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return parseJsonResponse(jsonText);
}

async function extractWithAi(input) {
  if (OPENROUTER_API_KEY) return extractWithOpenRouter(input);
  if (GEMINI_API_KEY) return extractWithGemini(input);
  return { is_receipt: false };
}

// الدالة الموحّدة الهجينة: فحص محلي فوري أولاً للنصوص وPDF النصي، ثم تصعيد تلقائي للذكاء الاصطناعي عند الحاجة
async function extractReceiptHybrid({ kind, text, buffer, mimeType }) {
  // 1) الإيصالات النصية: نحاول الفحص المحلي الدقيق أولاً
  if (kind === 'text' && text) {
    const local = parseReceiptLocally(text);
    if (local.confident) {
      stats.local_parsed += 1;
      return { ...local, source: 'local' };
    }
    if (OPENROUTER_API_KEY || GEMINI_API_KEY) {
      const ai = await extractWithAi({ text });
      if (ai.is_receipt) stats.ai_parsed += 1;
      return { ...ai, source: 'ai' };
    }
    return local.is_receipt ? { ...local, source: 'local_fallback' } : { is_receipt: false };
  }

  // 2) ملفات PDF: نستخرج النص محليًا أولاً؛ إن كان PDF رقميًا واضحًا نفرّغه محليًا مجانًا، وإلا نصعّده للـ AI
  if (kind === 'pdf' && buffer) {
    let extractedPdfText = '';
    if (pdfParse) {
      try {
        const pdfData = await pdfParse(buffer);
        extractedPdfText = (pdfData?.text || '').trim();
      } catch (_) {
        extractedPdfText = '';
      }
    }
    const combinedText = [extractedPdfText, text || ''].filter(Boolean).join('\n');
    const hasCorruptedArabicFont = /[\uFB50-\uFDFF\uFE70-\uFEFF]/.test(extractedPdfText) || /[ٮڡ]/.test(extractedPdfText);
    if (combinedText.length >= 25) {
      const local = parseReceiptLocally(combinedText);
      // إذا كان خط PDF العربي مشوّهًا (مثل PDF الراجحي) ولدينا مفتاح ذكاء اصطناعي، نصعّده للـ AI لقراءة الأسماء بدقة 100%
      if (local.confident && (!hasCorruptedArabicFont || (!OPENROUTER_API_KEY && !GEMINI_API_KEY))) {
        stats.local_parsed += 1;
        return { ...local, source: 'local_pdf' };
      }
    }
    const ai = await extractWithAi({ text, buffer, mimeType });
    if (ai.is_receipt) stats.ai_parsed += 1;
    return { ...ai, source: 'ai_pdf' };
  }

  // 3) الصور: ذكاء اصطناعي عند توفر المفتاح، أو OCR محلي (عربي + إنجليزي) بدون أي مفتاح
  if (OPENROUTER_API_KEY || GEMINI_API_KEY) {
    const ai = await extractWithAi({ text, buffer, mimeType });
    if (ai.is_receipt) stats.ai_parsed += 1;
    return { ...ai, source: 'ai_image' };
  }
  const ocrText = await runLocalImageOcr(buffer);
  const combined = [ocrText, text || ''].filter(Boolean).join('\n');
  const parsed = combined ? parseReceiptLocally(combined) : { is_receipt: false };
  stats.local_parsed += 1;
  return {
    is_receipt: true,
    sender_name: parsed.sender_name || '',
    receiver_name: parsed.receiver_name || '',
    amount_numeric: parsed.amount_numeric || 0,
    currency: parsed.currency || 'ر.س',
    amount_display: parsed.amount_display || (parsed.amount_numeric ? `${parsed.amount_numeric} ${parsed.currency || 'ر.س'}` : 'غير مقروء'),
    receipt_date: parsed.receipt_date || new Date().toISOString().slice(0, 10),
    receipt_time: parsed.receipt_time || '',
    bank_name: parsed.bank_name || 'صورة إيصال (OCR محلي)',
    source: 'local_image_ocr',
  };
}

function unwrapMessage(message) {
  if (!message) return null;
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  if (message.documentWithCaptionMessage?.message) {
    return unwrapMessage(message.documentWithCaptionMessage.message);
  }
  return message;
}

async function uploadMediaToSupabase(buffer, folder, ext, mimeType, msgId) {
  const datePrefix = new Date().toISOString().slice(0, 10);
  const safeId = String(msgId).replace(/[^a-zA-Z0-9_-]/g, '');
  const storagePath = `${folder}/${datePrefix}/${Date.now()}_${safeId}.${ext}`;

  const { error } = await supabase.storage
    .from(SUPABASE_BUCKET)
    .upload(storagePath, buffer, { contentType: mimeType, upsert: false });

  if (error) throw error;

  const { data } = supabase.storage.from(SUPABASE_BUCKET).getPublicUrl(storagePath);
  return { file_path: storagePath, file_url: data.publicUrl };
}

async function saveReceiptToSupabase(record) {
  const { error } = await supabase
    .from('receipts')
    .upsert(record, { onConflict: 'message_id', ignoreDuplicates: true });
  if (error) throw error;
  stats.total_saved += 1;
}

async function useSupabaseAuthState({ BufferJSON, initAuthCreds, proto }) {
  const readData = async (key) => {
    const { data, error } = await supabase
      .from('whatsapp_auth')
      .select('data')
      .eq('id', key)
      .maybeSingle();
    if (error || !data) return null;
    return JSON.parse(JSON.stringify(data.data), BufferJSON.reviver);
  };

  const writeData = async (key, value) => {
    const serialized = JSON.parse(JSON.stringify(value, BufferJSON.replacer));
    const { error } = await supabase
      .from('whatsapp_auth')
      .upsert(
        { id: key, data: serialized, updated_at: new Date().toISOString() },
        { onConflict: 'id' }
      );
    if (error) console.error(`[Auth] تعذر حفظ ${key}:`, error.message);
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          if (!ids.length) return out;
          const keysToFetch = ids.map((id) => `${type}-${id}`);
          const { data, error } = await supabase
            .from('whatsapp_auth')
            .select('id, data')
            .in('id', keysToFetch);

          if (!error && Array.isArray(data)) {
            const byId = new Map(data.map((row) => [row.id, row.data]));
            for (const id of ids) {
              const raw = byId.get(`${type}-${id}`);
              if (raw !== undefined) {
                let value = JSON.parse(JSON.stringify(raw), BufferJSON.reviver);
                if (type === 'app-state-sync-key' && value) {
                  value = proto.Message.AppStateSyncKeyData.fromObject(value);
                }
                out[id] = value;
              }
            }
          }
          return out;
        },
        set: async (data) => {
          const upserts = [];
          const deletes = [];
          const nowIso = new Date().toISOString();
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) {
                upserts.push({
                  id: key,
                  data: JSON.parse(JSON.stringify(value, BufferJSON.replacer)),
                  updated_at: nowIso,
                });
              } else {
                deletes.push(key);
              }
            }
          }
          if (upserts.length) {
            const { error } = await supabase
              .from('whatsapp_auth')
              .upsert(upserts, { onConflict: 'id' });
            if (error) console.error('[Auth] batch upsert error:', error.message);
          }
          if (deletes.length) {
            await supabase.from('whatsapp_auth').delete().in('id', deletes);
          }
        },
      },
    },
    saveCreds: async () => {
      await writeData('creds', creds);
    },
    clearAll: async () => {
      await supabase.from('whatsapp_auth').delete().neq('id', 'app_config');
    },
  };
}

// =========================================================================
// التشغيل الرئيسي فقط عند تشغيل الملف مباشرة (يسمح بالاختبار الآلي دون فتح منفذ)
// =========================================================================
if (require.main === module) {
  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/' || urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'whatsapp-receipt-collector',
          mode: 'hybrid-auto',
          whatsapp_status: whatsappStatus,
          ai_provider: activeAiProvider,
          target_group_configured: Boolean(activeTargetGroupJid),
          stats,
          uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
        })
      );
      return;
    }

    if (urlPath === '/api/whatsapp-status') {
      if (whatsappStatus === 'connected' && activeSock && Date.now() - lastGroupsFetchAt > 10000) {
        lastGroupsFetchAt = Date.now();
        try {
          const groups = await activeSock.groupFetchAllParticipating();
          cachedGroups = Object.values(groups).map((g) => ({ id: g.id, subject: g.subject || g.id }));
        } catch (err) {
          console.error('[Groups refresh]:', err.message);
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          status: whatsappStatus,
          qr: latestQr,
          qr_image_url: latestQr
            ? `https://api.qrserver.com/v1/create-qr-code/?size=320x320&margin=12&data=${encodeURIComponent(latestQr)}`
            : '',
          target_group_jid: activeTargetGroupJid,
          groups: cachedGroups,
        })
      );
      return;
    }

    if (urlPath === '/api/resets' && req.method === 'GET') {
      try {
        let resets = {};
        if (supabase) {
          const { data } = await supabase
            .from('whatsapp_auth')
            .select('data')
            .eq('id', 'recipient_resets')
            .maybeSingle();
          if (data?.data && typeof data.data === 'object') resets = data.data;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, resets }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (urlPath === '/api/resets' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const key = String(body.key || '').trim();
        const resetAt = String(body.reset_at || new Date().toISOString()).trim();
        if (!/^(ghazwa|farah|aisha|nawaf|unknown)_(daily|weekly|monthly)$/.test(key)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'invalid_reset_key' }));
          return;
        }
        let resets = {};
        if (supabase) {
          const { data } = await supabase
            .from('whatsapp_auth')
            .select('data')
            .eq('id', 'recipient_resets')
            .maybeSingle();
          if (data?.data && typeof data.data === 'object') resets = { ...data.data };
          resets[key] = resetAt;
          const { error } = await supabase.from('whatsapp_auth').upsert(
            { id: 'recipient_resets', data: resets, updated_at: new Date().toISOString() },
            { onConflict: 'id' }
          );
          if (error) throw error;
        } else {
          resets[key] = resetAt;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, resets }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (urlPath === '/api/select-group' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const gid = String(body.group_jid || '').trim();
      if (!gid || !gid.endsWith('@g.us')) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_group_jid' }));
        return;
      }
      await saveTargetGroup(gid);
      console.log(`[مراقبة] تم اختيار المجموعة من الموقع: ${activeTargetGroupJid}`);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, target_group_jid: activeTargetGroupJid }));
      return;
    }

    if (urlPath === '/api/pair-phone' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const digits = String(body.phone || '').replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: false,
            error: 'رقم الهاتف غير مكتمل — أدخل رمز الدولة مع الرقم كاملًا (مثال لليمن: 96773xxxxxxx أي 12 رقمًا).',
          })
        );
        return;
      }
      if (whatsappStatus === 'connected') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, already_connected: true }));
        return;
      }
      try {
        // مسح أي جلسة قديمة عالقة وفتح اتصال جديد نظيف قبل توليد كود الربط
        if (activeClearAll) await activeClearAll();
        if (activeSock) {
          try { activeSock.end(undefined); } catch (_) {}
          activeSock = null;
        }
        if (typeof startWhatsApp === 'function') {
          await startWhatsApp();
        }
        await new Promise((r) => setTimeout(r, 2500));
        if (!activeSock) {
          throw new Error('لم يجهز الاتصال بعد، أعد المحاولة خلال ثوانٍ');
        }
        const rawCode = await activeSock.requestPairingCode(digits);
        const formatted = rawCode && rawCode.length === 8 ? `${rawCode.slice(0, 4)}-${rawCode.slice(4)}` : rawCode;
        console.log(`[Pairing] تم توليد كود ربط جديد نظيف للرقم ${digits}`);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, code: formatted, raw_code: rawCode }));
      } catch (err) {
        console.error('[Pairing Error]:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'تعذر توليد الكود: ' + (err.message || 'تأكد من صحة الرقم وحاول مجددًا') }));
      }
      return;
    }

    if (urlPath === '/api/reset-auth' && req.method === 'POST') {
      try {
        if (activeClearAll) await activeClearAll();
        latestQr = '';
        whatsappStatus = 'restarting';
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => process.exit(0), 500);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (urlPath === '/qr') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderQrPage());
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[HTTP] خادم الفحص الهجين يعمل على المنفذ ${PORT}`);
  });

  if (!supabase) {
    console.error('[خطأ] يرجى ضبط SUPABASE_URL و SUPABASE_SERVICE_ROLE_KEY في متغيرات البيئة');
    whatsappStatus = 'missing_supabase_env';
  } else {
    startWhatsApp = async function start() {
      console.log(`[AI] الوضع الهجين التلقائي نشط (محلي للنصوص/PDF الرقمي + ${activeAiProvider} للصور)`);
      const {
        default: makeWASocket,
        DisconnectReason,
        downloadMediaMessage,
        fetchLatestBaileysVersion,
        initAuthCreds,
        proto,
        BufferJSON,
        Browsers,
      } = await loadBaileys();
      await loadSavedTargetGroup();
      const { state, saveCreds, clearAll } = await useSupabaseAuthState({ BufferJSON, initAuthCreds, proto });
      activeClearAll = clearAll;
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        version,
        auth: state,
        browser: Browsers.ubuntu('Chrome'),
        logger: pino({ level: 'silent' }),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
      });
      activeSock = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (qr) {
          whatsappStatus = 'waiting_qr';
          latestQr = qr;
          console.log('[QR] تم تحديث رمز QR وجاهز للعرض في الموقع.');
        }
        if (connection === 'open') {
          whatsappStatus = 'connected';
          latestQr = '';
          console.log('[متصل] تم الاتصال بواتساب (وضع القراءة فقط — فحص تلقائي).');
          try {
            const groups = await sock.groupFetchAllParticipating();
            cachedGroups = Object.values(groups).map((g) => ({ id: g.id, subject: g.subject || g.id }));
          } catch (err) {
            console.error('[خطأ] تعذر جلب قائمة المجموعات:', err.message);
          }
        }
        if (connection === 'close') {
          if (activeSock !== sock) return;
          whatsappStatus = 'disconnected';
          const code = lastDisconnect?.error?.output?.statusCode;
          console.log(`[WhatsApp] انقطع الاتصال (كود ${code})`);
          if (code === DisconnectReason.loggedOut) {
            latestQr = '';
            await clearAll();
            setTimeout(start, 3000);
          } else if (code === DisconnectReason.restartRequired || code === 515) {
            // إعادة اتصال فورية لإتمام شاشة «جارٍ تسجيل الدخول...» بنجاح
            setTimeout(start, 500);
          } else {
            setTimeout(start, 4000);
          }
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' || !activeTargetGroupJid) return;

        for (const rawMsg of messages) {
          try {
            if (!rawMsg.message || rawMsg.key.fromMe) continue;
            if (rawMsg.key.remoteJid !== activeTargetGroupJid) continue;

            const msgId = rawMsg.key.id;
            if (!msgId || processedMsgIds.has(msgId)) continue;
            processedMsgIds.add(msgId);
            if (processedMsgIds.size > 2000) {
              const first = processedMsgIds.values().next().value;
              processedMsgIds.delete(first);
            }

            const unwrapped = unwrapMessage(rawMsg.message);
            if (!unwrapped) continue;

            // 1) إيصال PDF (محلي مجاني إذا كان رقميًا، وإلا تصعيد تلقائي للذكاء الاصطناعي)
            if (unwrapped.documentMessage) {
              const doc = unwrapped.documentMessage;
              const mime = (doc.mimetype || '').toLowerCase();
              const name = doc.fileName || '';
              if (!mime.includes('pdf') && !name.toLowerCase().endsWith('.pdf')) continue;

              const buffer = await downloadMediaMessage(
                { ...rawMsg, message: unwrapped },
                'buffer',
                {},
                { reuploadRequest: sock.updateMediaMessage }
              );
              const extracted = await extractReceiptHybrid({
                kind: 'pdf',
                text: doc.caption || '',
                buffer,
                mimeType: 'application/pdf',
              });
              if (!extracted.is_receipt) continue;

              const media = await uploadMediaToSupabase(buffer, 'pdf', 'pdf', 'application/pdf', msgId);
              await saveReceiptToSupabase({
                message_id: msgId,
                receipt_type: 'pdf',
                sender_name: extracted.sender_name || '',
                receiver_name: extracted.receiver_name || '',
                amount_numeric: Number(extracted.amount_numeric) || 0,
                currency: extracted.currency || 'ر.س',
                amount_display: extracted.amount_display || '',
                receipt_date: extracted.receipt_date || '',
                receipt_time: extracted.receipt_time || '',
                bank_name: extracted.bank_name || '',
                raw_text: doc.caption || '',
                file_url: media.file_url,
                file_path: media.file_path,
              });
              console.log(`[PDF | ${extracted.source}] تم الحفظ: ${extracted.bank_name} — ${extracted.amount_display}`);
              continue;
            }

            // 2) إيصال صورة (ذكاء اصطناعي مباشر لدقة عالية)
            if (unwrapped.imageMessage) {
              const img = unwrapped.imageMessage;
              const mime = (img.mimetype || 'image/jpeg').toLowerCase();
              const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';

              const buffer = await downloadMediaMessage(
                { ...rawMsg, message: unwrapped },
                'buffer',
                {},
                { reuploadRequest: sock.updateMediaMessage }
              );
              const extracted = await extractReceiptHybrid({
                kind: 'image',
                text: img.caption || '',
                buffer,
                mimeType: mime,
              });
              if (!extracted.is_receipt) continue;

              const media = await uploadMediaToSupabase(buffer, 'images', ext, mime, msgId);
              await saveReceiptToSupabase({
                message_id: msgId,
                receipt_type: 'image',
                sender_name: extracted.sender_name || '',
                receiver_name: extracted.receiver_name || '',
                amount_numeric: Number(extracted.amount_numeric) || 0,
                currency: extracted.currency || 'ر.س',
                amount_display: extracted.amount_display || '',
                receipt_date: extracted.receipt_date || '',
                receipt_time: extracted.receipt_time || '',
                bank_name: extracted.bank_name || '',
                raw_text: img.caption || '',
                file_url: media.file_url,
                file_path: media.file_path,
              });
              console.log(`[صورة | ${extracted.source}] تم الحفظ: ${extracted.bank_name} — ${extracted.amount_display}`);
              continue;
            }

            // 3) إيصال نصي كامل (فحص محلي مجاني أولاً، وتصعيد تلقائي للـ AI إن نقصت البيانات)
            const textBody = unwrapped.conversation || unwrapped.extendedTextMessage?.text || '';
            if (textBody && passesTextPreFilter(textBody)) {
              const extracted = await extractReceiptHybrid({ kind: 'text', text: textBody });
              if (!extracted.is_receipt) continue;

              await saveReceiptToSupabase({
                message_id: msgId,
                receipt_type: 'text',
                sender_name: extracted.sender_name || '',
                receiver_name: extracted.receiver_name || '',
                amount_numeric: Number(extracted.amount_numeric) || 0,
                currency: extracted.currency || 'ر.س',
                amount_display: extracted.amount_display || '',
                receipt_date: extracted.receipt_date || '',
                receipt_time: extracted.receipt_time || '',
                bank_name: extracted.bank_name || '',
                raw_text: textBody,
                file_url: '',
                file_path: '',
              });
              console.log(`[نص | ${extracted.source}] تم الحفظ: ${extracted.bank_name} — ${extracted.amount_display}`);
            }
          } catch (err) {
            stats.errors += 1;
            console.error('[خطأ]:', err.message);
          }
        }
      });
    };
    startWhatsApp().catch((err) => {
      whatsappStatus = 'error';
      console.error('[خطأ في بدء التشغيل]:', err.message);
    });
  }
}

module.exports = { parseReceiptLocally, passesTextPreFilter };
