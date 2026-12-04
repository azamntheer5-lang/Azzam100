'use strict';

require('dotenv').config();
const path = require('path');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const { createClient } = require('@supabase/supabase-js');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const TARGET_GROUP_JID = (process.env.TARGET_GROUP_JID || '').trim();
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

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('[خطأ] يرجى ضبط SUPABASE_URL و SUPABASE_SERVICE_ROLE_KEY في ملف .env');
  process.exit(1);
}
if (!GEMINI_API_KEY) {
  console.error('[خطأ] يرجى ضبط GEMINI_API_KEY في ملف .env لتفريغ الإيصالات');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const STRONG_KEYWORDS = [
  'رقم الحوالة', 'رقم السند', 'رقم المرجع', 'رقم العملية', 'رقم الإيصال', 'رقم الايصال',
  'تم التحويل', 'تم الإيداع', 'تم الايداع', 'إيصال', 'ايصال', 'سند قبض', 'سند تحويل',
  'الكريمي', 'النجم', 'الامتياز', 'العمقي', 'الراجحي', 'الأهلي', 'الاهلي', 'الإنماء', 'الانماء',
  'البلاد', 'الرياض', 'ساب', 'stc pay', 'urpay', 'receipt', 'transaction id', 'reference no',
];

const SUPPORTING_KEYWORDS = [
  'حوالة', 'حواله', 'تحويل', 'إيداع', 'ايداع', 'سند', 'المبلغ', 'مبلغ',
  'ريال', 'ر.س', 'ر.ي', 'دولار', 'sar', 'yer', 'usd', 'المستلم', 'المستفيد',
  'المرسل', 'الحساب', 'آيبان', 'ايبان', 'iban', 'بنك', 'مصرف', 'صرافة', 'مدى', 'transfer', 'amount',
];

function normalizeArabic(str) {
  return String(str || '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[\u064B-\u065F]/g, '');
}

const ALL_STRONG = [...STRONG_KEYWORDS, ...EXTRA_KEYWORDS].map((k) =>
  normalizeArabic(k.toLowerCase())
);
const ALL_SUPPORTING = SUPPORTING_KEYWORDS.map((k) =>
  normalizeArabic(k.toLowerCase())
);

const EXTRACTION_PROMPT = `أنت نظام متخصص في تفريغ إيصالات التحويلات البنكية والصرافات (بالعربية والإنجليزية).
افحص المحتوى المرفق (صورة أو ملف PDF أو نص) وحدّد بدقة هل هو إيصال تحويل/دفع مالي فعلي أم لا (is_receipt).
إذا كان إيصالاً فعلياً، استخرج الحقول التالية بدقة تامة بدون تخمين:
- sender_name: اسم المرسل / المحوّل (أو "" إذا لم يُذكر).
- receiver_name: اسم المستلم / المستفيد (أو "" إذا لم يُذكر).
- amount_numeric: المبلغ كرقم عشري فقط بدون فواصل أو عملة (مثال: 1250.5).
- currency: العملة بصيغة مختصرة موحدة (مثال: "ر.س" للريال السعودي، "ر.ي" للريال اليمني، "دولار" للدولار).
- amount_display: المبلغ مع العملة للعرض (مثال: "1,250 ر.س").
- receipt_date: تاريخ الإيصال (يفضّل YYYY-MM-DD).
- receipt_time: وقت الإيصال كما ورد (مثال: "10:24 ص" أو "14:30").
- bank_name: اسم البنك أو الصرافة (مثال: "مصرف الراجحي"، "مصرف الإنماء"، "البنك الأهلي السعودي"، "بنك الكريمي"، "النجم").

أعد كائن JSON صالح فقط.`;

function passesTextPreFilter(rawText) {
  const text = (rawText || '').trim();
  if (text.length < 15) return false;
  const normalized = normalizeArabic(text.toLowerCase());
  if (!/\b\d{2,}(?:[.,]\d+)?\b/.test(normalized)) return false;

  let score = 0;
  for (const kw of ALL_STRONG) if (normalized.includes(kw)) score += 2;
  for (const kw of ALL_SUPPORTING) if (normalized.includes(kw)) score += 1;
  return score >= TEXT_RECEIPT_MIN_SCORE;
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

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            is_receipt: { type: 'BOOLEAN' },
            sender_name: { type: 'STRING' },
            receiver_name: { type: 'STRING' },
            amount_numeric: { type: 'NUMBER' },
            currency: { type: 'STRING' },
            amount_display: { type: 'STRING' },
            receipt_date: { type: 'STRING' },
            receipt_time: { type: 'STRING' },
            bank_name: { type: 'STRING' },
          },
          required: [
            'is_receipt',
            'sender_name',
            'receiver_name',
            'amount_numeric',
            'currency',
            'amount_display',
            'receipt_date',
            'receipt_time',
            'bank_name',
          ],
        },
      },
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gemini API ${res.status}: ${body.slice(0, 180)}`);
  }

  const data = await res.json();
  const jsonText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return JSON.parse(jsonText);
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
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\nامسح رمز QR من واتساب على الرقم الثانوي:\n');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      console.log('\n[متصل] تم الاتصال بواتساب (وضع القراءة فقط) وربطه بـ Supabase.');
      if (!TARGET_GROUP_JID) {
        const groups = await sock.groupFetchAllParticipating();
        console.log('\nقائمة المجموعات المتاحة:');
        Object.values(groups).forEach((g, i) => console.log(`${i + 1}. ${g.subject} --> ${g.id}`));
        console.log('\nانسخ معرف المجموعة وضعه في TARGET_GROUP_JID داخل .env ثم أعد التشغيل.');
      } else {
        console.log(`[مراقبة] المجموعة: ${TARGET_GROUP_JID}\n`);
      }
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code !== DisconnectReason.loggedOut) {
        setTimeout(start, 5000);
      } else {
        console.log('تم تسجيل الخروج؛ احذف مجلد auth_info وأعد التشغيل.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !TARGET_GROUP_JID) return;

    for (const rawMsg of messages) {
      try {
        if (!rawMsg.message || rawMsg.key.fromMe) continue;
        if (rawMsg.key.remoteJid !== TARGET_GROUP_JID) continue;

        const msgId = rawMsg.key.id;
        const unwrapped = unwrapMessage(rawMsg.message);
        if (!unwrapped || !msgId) continue;

        // 1) إيصال PDF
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
          const extracted = await extractWithGemini({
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
          console.log(`[PDF] تم الحفظ في Supabase: ${extracted.bank_name} — ${extracted.amount_display}`);
          continue;
        }

        // 2) إيصال صورة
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
          const extracted = await extractWithGemini({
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
          console.log(`[صورة] تم الحفظ في Supabase: ${extracted.bank_name} — ${extracted.amount_display}`);
          continue;
        }

        // 3) إيصال نصي كامل
        const textBody =
          unwrapped.conversation || unwrapped.extendedTextMessage?.text || '';
        if (textBody && passesTextPreFilter(textBody)) {
          const extracted = await extractWithGemini({ text: textBody });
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
          console.log(`[نص] تم الحفظ في Supabase: ${extracted.bank_name} — ${extracted.amount_display}`);
        }
      } catch (err) {
        console.error('[خطأ]:', err.message);
      }
    }
  });
}

start();
