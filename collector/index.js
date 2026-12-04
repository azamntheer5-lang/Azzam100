'use strict';

require('dotenv').config();
const http = require('http');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const { createClient } = require('@supabase/supabase-js');
const {
  default: makeWASocket,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  initAuthCreds,
  proto,
  BufferJSON,
} = require('@whiskeysockets/baileys');

const PORT = Number(process.env.PORT || 3000);
const TARGET_GROUP_JID = (process.env.TARGET_GROUP_JID || '').trim();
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

let whatsappStatus = 'starting';
const startedAt = Date.now();
const activeAiProvider = OPENROUTER_API_KEY ? `openrouter (${OPENROUTER_MODEL})` : GEMINI_API_KEY ? `gemini (${GEMINI_MODEL})` : 'none';

// خادم HTTP خفيف لـ Render وفحص الحالة والتنشيط كل 5 دقائق
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/' || urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'whatsapp-receipt-collector',
        whatsapp_status: whatsappStatus,
        ai_provider: activeAiProvider,
        target_group_configured: Boolean(TARGET_GROUP_JID),
        uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
      })
    );
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'not_found' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[HTTP] خادم فحص الحالة يعمل على المنفذ ${PORT} (المسار: /health)`);
});

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('[خطأ] يرجى ضبط SUPABASE_URL و SUPABASE_SERVICE_ROLE_KEY في متغيرات البيئة');
  whatsappStatus = 'missing_supabase_env';
  return;
}
if (!OPENROUTER_API_KEY && !GEMINI_API_KEY) {
  console.error('[خطأ] يرجى ضبط OPENROUTER_API_KEY (أو GEMINI_API_KEY) في متغيرات البيئة');
  whatsappStatus = 'missing_ai_key';
  return;
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// حفظ واسترجاع جلسة واتساب داخل جدول whatsapp_auth في Supabase
async function useSupabaseAuthState() {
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
    if (error) {
      console.error(`[Auth] تعذر حفظ ${key}:`, error.message);
    }
  };

  const removeData = async (key) => {
    const { error } = await supabase.from('whatsapp_auth').delete().eq('id', key);
    if (error) {
      console.error(`[Auth] تعذر حذف ${key}:`, error.message);
    }
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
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
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              tasks.push(value ? writeData(key, value) : removeData(key));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: async () => {
      await writeData('creds', creds);
    },
    clearAll: async () => {
      await supabase.from('whatsapp_auth').delete().neq('id', '');
    },
  };
}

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
أعد كائن JSON فقط بدون أي نص خارجي أو علامات markdown، يحتوي المفاتيح التالية بالضبط:
{
  "is_receipt": true أو false,
  "sender_name": "اسم المرسل / المحوّل أو نص فارغ",
  "receiver_name": "اسم المستلم / المستفيد أو نص فارغ",
  "amount_numeric": رقم عشري فقط بدون فواصل أو عملة (مثال 1250.5),
  "currency": "العملة مختصرة مثل ر.س أو ر.ي أو دولار",
  "amount_display": "المبلغ مع العملة للعرض مثل 1,250 ر.س",
  "receipt_date": "تاريخ الإيصال ويفضّل YYYY-MM-DD",
  "receipt_time": "وقت الإيصال كما ورد مثل 10:24 ص",
  "bank_name": "اسم البنك أو الصرافة مثل مصرف الراجحي أو مصرف الإنماء أو بنك الكريمي"
}`;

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

  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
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

  const res = await fetch(url, {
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

async function extractReceipt(input) {
  if (OPENROUTER_API_KEY) {
    return extractWithOpenRouter(input);
  }
  return extractWithGemini(input);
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
  console.log(`[AI] المزوّد النشط لتفريغ الإيصالات: ${activeAiProvider}`);
  const { state, saveCreds, clearAll } = await useSupabaseAuthState();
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
      whatsappStatus = 'waiting_qr';
      console.log('\n[QR] امسح رمز QR التالي من واتساب على الرقم الثانوي:\n');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      whatsappStatus = 'connected';
      console.log('\n[متصل] تم الاتصال بواتساب (وضع القراءة فقط) وحفظ الجلسة في Supabase.');
      if (!TARGET_GROUP_JID) {
        try {
          const groups = await sock.groupFetchAllParticipating();
          console.log('\nقائمة المجموعات المتاحة:');
          Object.values(groups).forEach((g, i) => console.log(`${i + 1}. ${g.subject} --> ${g.id}`));
          console.log('\nانسخ معرف المجموعة وضعه في TARGET_GROUP_JID داخل متغيرات البيئة في Render ثم أعد التشغيل.');
        } catch (err) {
          console.error('[خطأ] تعذر جلب قائمة المجموعات:', err.message);
        }
      } else {
        console.log(`[مراقبة] المجموعة: ${TARGET_GROUP_JID}\n`);
      }
    }
    if (connection === 'close') {
      whatsappStatus = 'disconnected';
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.log('[تسجيل خروج] جاري مسح الجلسة القديمة من Supabase لتوليد QR جديد...');
        await clearAll();
        setTimeout(start, 4000);
      } else {
        console.log(`[إعادة اتصال] انقطع الاتصال (كود ${code})، جاري المحاولة خلال 5 ثوانٍ...`);
        setTimeout(start, 5000);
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
          const extracted = await extractReceipt({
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
          const extracted = await extractReceipt({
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
          const extracted = await extractReceipt({ text: textBody });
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

start().catch((err) => {
  whatsappStatus = 'error';
  console.error('[خطأ في بدء التشغيل]:', err.message);
});
