'use strict';

// ذكر شخص مسجل في رد على الإيصال = تأكيد يدوي من صاحب المجموعة (بطلب المالك):
//   «هذا لفرح» «لعائشة» «حق نواف» «تبع علاء» «ام فرح» → المستلم
//   «من نواف» «مرسل من علاء» → المرسل
// القواعد: يجب أن يُذكر شخص واحد فقط لكل جهة؛ الأسماء الأطول أولًا («ام فرح» قبل «فرح»)؛
// الكلمة كاملة (لا تطابق «فرح» داخل «فرحان»)؛ لا اسم = لا تغيير.

const { normalizeForMatch } = require('../utils/text');
const { isLabelLike } = require('../classification/classify');

// نفي مباشر قبل الاسم: «مو لفرح» «ليس لعائشة» «مو هذا لفرح»
const NEGATION = /(?:^|\s)(?:مو|مب|ليس|ليست|مهو|ماهو|ما هو|غير|not)\s+(?:هذا\s+|هذي\s+|هذه\s+)?$/;

function norm(s) {
  return ` ${normalizeForMatch(String(s || ''))
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()} `;
}

// كل صيغ اسم الشخص: الاسم المختصر، الأسماء البديلة، الاسم الكامل وصيغه (ومنها الكنى مثل «ام فرح»)
function namesOf(p) {
  const all = [p.display_name, ...(p.aliases || []), p.full_name, ...(p.full_name_variants || [])].filter((n) => n && !isLabelLike(n));
  return [...new Set(all.map((n) => norm(n).trim()).filter((n) => n.length >= 2))];
}

function detectPersonMention(text, registry) {
  let t = norm(text);
  if (t.trim().length < 2) return null;
  const phrases = [];
  for (const p of registry || []) {
    if (p.active === false || p.is_active === false) continue;
    for (const n of namesOf(p)) phrases.push({ key: p.key, n });
  }
  phrases.sort((a, b) => b.n.length - a.n.length);
  const found = { recipient: new Set(), sender: new Set() };
  for (const { key, n } of phrases) {
    // الاسم كلمة كاملة، ويُسمح بحرف جر ملتصق قبله: «لفرح» «للفرح» «بفرح» «وفرح»
    const re = new RegExp(`(\\s)((?:من\\s+|مرسل\\s+من\\s+|المرسل\\s+)?)(?:و|ف)?(?:لل|ل|ب)?${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s)`, 'g');
    let m;
    while ((m = re.exec(t))) {
      const before = t.slice(0, m.index + 1);
      if (NEGATION.test(before)) continue; // «مو لفرح»
      (m[2] && m[2].trim() ? found.sender : found.recipient).add(key);
      // نمسح المطابقة حتى لا يطابق «فرح» داخل «ام فرح» بعدها
      t = t.slice(0, m.index + 1) + ' '.repeat(m[0].length - 1) + t.slice(m.index + m[0].length);
      re.lastIndex = 0;
    }
  }
  const out = {};
  if (found.recipient.size === 1) out.recipient = [...found.recipient][0];
  if (found.sender.size === 1) out.sender = [...found.sender][0];
  if (found.recipient.size > 1 || found.sender.size > 1) out.ambiguous = true;
  return out.recipient || out.sender || out.ambiguous ? out : null;
}

// الحقول المحدثة على الإيصال عند التأكيد من الرد (دالة نقية)
function mentionPatch(receipt, mention) {
  if (!mention || mention.ambiguous) return null;
  const patch = {};
  const manual = new Set(receipt.manual_fields || []);
  if (mention.recipient && mention.recipient !== receipt.recipient_category) {
    patch.recipient_category = mention.recipient;
    manual.add('recipient_category');
  }
  if (mention.recipient) {
    // مؤكد ويُحتسب إن كان المبلغ واضحًا؛ بلا مبلغ يبقى للمراجعة لكن بالمستلم الصحيح
    const amountOk = receipt.amount != null && Number(receipt.amount) > 0;
    const reasons = (receipt.review_reasons || []).filter((r) => /^amount|^transaction_|possible_duplicate|status_uncertain/.test(r));
    if (receipt.status !== 'duplicate' && receipt.status !== 'invalid') {
      if (amountOk && !reasons.some((r) => /^amount|possible_duplicate|status_uncertain/.test(r))) {
        patch.status = 'confirmed';
        patch.needs_review = false;
      } else {
        patch.status = 'needs_review';
        patch.needs_review = true;
      }
      patch.review_reasons = reasons;
      manual.add('status');
    }
    patch.suggested_categories = [];
  }
  if (mention.sender && mention.sender !== receipt.sender_category) {
    patch.sender_category = mention.sender;
    manual.add('sender_category');
  }
  if (!Object.keys(patch).length) return null;
  patch.manual_fields = [...manual];
  patch.acknowledged_at = new Date().toISOString();
  return patch;
}

module.exports = { detectPersonMention, mentionPatch };
