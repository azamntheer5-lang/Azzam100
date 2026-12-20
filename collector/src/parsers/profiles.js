'use strict';

// ملفات تعريف البنوك: تتعرف على قالب الإيصال وتضيف قواعد خاصة به فوق المحلل العام.
// كل ملف تعريف مستقل ويمكن إضافة بنوك جديدة دون المساس بالبقية.
const { normalizeForMatch, cleanText } = require('../utils/text');
const { findMaskedAccounts } = require('../utils/accounts');

const PROFILES = [
  {
    id: 'alrajhi_receipt',
    bank: 'مصرف الراجحي',
    verified: true,
    match: (t) => /(alrajhi|الراجحي)/i.test(t) && /(transfer receipt|ايصال التحويل|إيصال التحويل)/i.test(t),
    apply(cands, text) {
      cands.add('sender_bank', 'مصرف الراجحي', 0.9, 'profile:alrajhi', 'issuer');
      const n = normalizeForMatch(text);
      if (/(لمستفيد مصرف الراجحي|alrajhi bank beneficiary)/i.test(n)) {
        cands.add('recipient_bank', 'مصرف الراجحي', 0.9, 'profile:alrajhi', 'alrajhi bank beneficiary');
        cands.add('transaction_type', 'داخلية', 0.85, 'profile:alrajhi');
      } else if (/(local bank beneficiary|لمستفيد بنك محلي)/i.test(n)) {
        cands.add('transaction_type', 'محلية', 0.85, 'profile:alrajhi');
      } else if (/(international|دولي)/i.test(n)) {
        cands.add('transaction_type', 'دولية', 0.8, 'profile:alrajhi');
      }
      // إيصال التحويل لا يصدر إلا بعد تنفيذ العملية
      cands.add('transaction_status', 'completed', 0.7, 'profile:alrajhi:inferred');
    },
  },
  {
    id: 'alrajhi_sms',
    bank: 'مصرف الراجحي',
    verified: true,
    match: (t) => /حوال[ةه]\s*(?:داخلي[ةه]|محلي[ةه]|دولي[ةه])\s*صادر[ةه]\s*بـ\s*(?:SR|SAR)/i.test(t),
    apply(cands, text) {
      cands.add('sender_bank', 'مصرف الراجحي', 0.8, 'profile:alrajhi_sms', 'sms format');
      if (/داخلي/.test(text)) cands.add('recipient_bank', 'مصرف الراجحي', 0.6, 'profile:alrajhi_sms', 'internal transfer');
      cands.add('transaction_status', 'completed', 0.7, 'profile:alrajhi_sms:inferred');
    },
  },
  {
    id: 'alinma_transfer',
    bank: 'مصرف الإنماء',
    verified: true,
    match: (t) => /(alinma|الانماء|الإنماء)/i.test(t) && /(make a transfer|اجراء تحويل|إجراء تحويل)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'مصرف الإنماء', 0.9, 'profile:alinma', 'issuer');
      cands.add('transaction_status', 'completed', 0.6, 'profile:alinma:inferred');
    },
  },
  {
    id: 'barq',
    bank: 'برق',
    verified: true,
    match: (t) => /(\bbarq\b|معرف\s*عملي[ةه]\s*برق)/i.test(t),
    apply(cands, text) {
      cands.add('sender_bank', 'برق', 0.85, 'profile:barq', 'issuer');
      // رأس الإيصال: «مصرف الراجحي • 1880» = بنك المستفيد وآخر أربعة أرقام من حسابه
      const m = cleanText(text).match(/(مصرف|بنك|البنك)\s*([\u0621-\u064A ]{2,25}?)\s*[•·.o]?\s*0?(\d{4})\b/);
      if (m) {
        cands.add('recipient_account_last4', m[3], 0.85, 'profile:barq', m[0]);
      }
      cands.add('transaction_status', 'completed', 0.6, 'profile:barq:inferred');
    },
  },
  {
    id: 'stcbank',
    bank: 'STC Bank',
    match: (t) => /(stc\s*bank|stc\s*pay)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'STC Bank', 0.7, 'profile:stcbank', 'issuer');
    },
  },
  {
    id: 'urpay',
    bank: 'urpay',
    match: (t) => /(urpay|يورباي)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'urpay', 0.7, 'profile:urpay', 'issuer');
    },
  },
  {
    id: 'd360',
    bank: 'D360',
    match: (t) => /(\bd360\b)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'D360', 0.7, 'profile:d360', 'issuer');
    },
  },
  {
    id: 'snb',
    bank: 'البنك الأهلي السعودي',
    match: (t) => /(\bsnb\b|الاهلي|الأهلي|alahli)/i.test(t) && /(تحويل|حوال|transfer)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'البنك الأهلي السعودي', 0.6, 'profile:snb', 'issuer');
    },
  },
  {
    id: 'riyad',
    bank: 'بنك الرياض',
    match: (t) => /(riyad\s*bank|بنك الرياض)/i.test(t) && /(تحويل|حوال|transfer)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'بنك الرياض', 0.6, 'profile:riyad', 'issuer');
    },
  },
  {
    id: 'albilad',
    bank: 'بنك البلاد',
    match: (t) => /(albilad|بنك البلاد|enjaz)/i.test(t) && /(تحويل|حوال|transfer)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'بنك البلاد', 0.6, 'profile:albilad', 'issuer');
    },
  },
  {
    id: 'sab',
    bank: 'البنك السعودي الأول',
    match: (t) => /(\bsab\b|البنك السعودي الاول|البنك السعودي الأول)/i.test(t) && /(تحويل|حوال|transfer)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'البنك السعودي الأول', 0.6, 'profile:sab', 'issuer');
    },
  },
  {
    id: 'bsf',
    bank: 'البنك السعودي الفرنسي',
    match: (t) => /(fransi|السعودي الفرنسي)/i.test(t) && /(تحويل|حوال|transfer)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'البنك السعودي الفرنسي', 0.6, 'profile:bsf', 'issuer');
    },
  },
  {
    id: 'anb',
    bank: 'البنك العربي الوطني',
    match: (t) => /(arab national|العربي الوطني|\banb\b)/i.test(t) && /(تحويل|حوال|transfer)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'البنك العربي الوطني', 0.6, 'profile:anb', 'issuer');
    },
  },
  {
    id: 'aljazira',
    bank: 'بنك الجزيرة',
    match: (t) => /(aljazira|بنك الجزيرة|بنك الجزيره)/i.test(t) && /(تحويل|حوال|transfer)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'بنك الجزيرة', 0.6, 'profile:aljazira', 'issuer');
    },
  },
  {
    id: 'saib',
    bank: 'البنك السعودي للاستثمار',
    match: (t) => /(\bsaib\b|السعودي للاستثمار)/i.test(t) && /(تحويل|حوال|transfer)/i.test(t),
    apply(cands) {
      cands.add('sender_bank', 'البنك السعودي للاستثمار', 0.6, 'profile:saib', 'issuer');
    },
  },
];

function detectProfile(text) {
  const t = String(text || '');
  const n = normalizeForMatch(t);
  for (const p of PROFILES) {
    if (p.match(t) || p.match(n)) return p;
  }
  return null;
}

module.exports = { PROFILES, detectProfile, findMaskedAccounts };
