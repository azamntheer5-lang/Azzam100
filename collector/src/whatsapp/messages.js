'use strict';

const crypto = require('crypto');
const { parseTextual } = require('../parsers/textual');
const { cleanText, normalizeForMatch } = require('../utils/text');

function unwrapMessage(message, depth = 0) {
  if (!message || depth > 5) return null;
  const inner =
    message.ephemeralMessage?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message.viewOnceMessageV2Extension?.message ||
    message.documentWithCaptionMessage?.message ||
    message.editedMessage?.message;
  return inner ? unwrapMessage(inner, depth + 1) : message;
}

// وصف الرسالة: نوع المحتوى والبيانات الوصفية فقط
function describeMessage(raw) {
  const m = unwrapMessage(raw.message);
  if (!m) return null;
  if (m.protocolMessage || m.reactionMessage || m.pollUpdateMessage || (m.senderKeyDistributionMessage && Object.keys(m).length === 1)) return null;
  if (m.documentMessage) {
    const d = m.documentMessage;
    const mime = String(d.mimetype || '').toLowerCase();
    const name = String(d.fileName || '');
    if (mime.includes('pdf') || /\.pdf$/i.test(name)) return { kind: 'pdf', mime: 'application/pdf', ext: 'pdf', caption: d.caption || '', size: Number(d.fileLength || 0), node: m };
    if (mime.startsWith('image/')) return { kind: 'image', mime, ext: mime.split('/')[1].replace('jpeg', 'jpg'), caption: d.caption || '', size: Number(d.fileLength || 0), node: m };
    return null;
  }
  if (m.imageMessage) {
    const i = m.imageMessage;
    const mime = String(i.mimetype || 'image/jpeg').toLowerCase();
    const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
    return { kind: 'image', mime, ext, caption: i.caption || '', size: Number(i.fileLength || 0), node: m };
  }
  const text = m.conversation || m.extendedTextMessage?.text || '';
  if (text) return { kind: 'text', text, node: m, reply: replyInfo(m) };
  return null;
}

// رسالة رد: معرف الرسالة المقتبسة ونوعها (نهتم فقط بالردود على إيصالات: صورة أو PDF أو نص إيصال)
function replyInfo(m) {
  const ctx = m && m.extendedTextMessage && m.extendedTextMessage.contextInfo;
  if (!ctx || !ctx.stanzaId) return null;
  const q = unwrapMessage(ctx.quotedMessage) || {};
  let quotedKind = null;
  if (q.imageMessage) quotedKind = 'image';
  else if (q.documentMessage) quotedKind = /pdf/i.test(String(q.documentMessage.mimetype || q.documentMessage.fileName || '')) ? 'pdf' : String(q.documentMessage.mimetype || '').startsWith('image/') ? 'image' : 'document';
  else if (q.conversation || (q.extendedTextMessage && q.extendedTextMessage.text)) quotedKind = 'text';
  return { quotedId: String(ctx.stanzaId), quotedKind, quotedText: q.conversation || (q.extendedTextMessage && q.extendedTextMessage.text) || '' };
}

const RECEIPT_WORDS = ['حواله', 'تحويل', 'مستفيد', 'المستفيد', 'ايداع', 'مبلغ', 'رقم العمليه', 'المرجع', 'transfer', 'beneficiary', 'amount', 'iban', 'sar', 'ريال', 'ر.س'];

// فحص أولي سريع للرسائل النصية: لا نحفظ الدردشة العادية
function isReceiptLikeText(text) {
  const t = cleanText(text || '');
  if (t.length < 12 || t.length > 4000) return false;
  const norm = normalizeForMatch(t);
  const words = RECEIPT_WORDS.filter((w) => norm.includes(normalizeForMatch(w))).length;
  if (words === 0) return false;
  const p = parseTextual(t, { srcTag: 'prefilter' });
  const hasAmount = p.cands.has('amount');
  const hasParty = ['recipient_name', 'recipient_account_last4', 'recipient_iban', 'recipient_account'].some((f) => p.cands.has(f));
  return hasAmount && (hasParty || words >= 2);
}

function hashParticipant(jid) {
  if (!jid) return null;
  return crypto.createHash('sha256').update(String(jid)).digest('hex').slice(0, 16);
}

function messageTimestamp(raw) {
  const t = raw.messageTimestamp;
  const n = typeof t === 'number' ? t : t && typeof t.toNumber === 'function' ? t.toNumber() : Number(t || 0);
  return n ? new Date(n * 1000).toISOString() : null;
}

module.exports = { unwrapMessage, describeMessage, replyInfo, isReceiptLikeText, hashParticipant, messageTimestamp };
