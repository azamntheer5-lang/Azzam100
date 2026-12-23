'use strict';

// استنتاج غرض الحوالة من ملاحظة مكتوبة (رد على الإيصال في المجموعة، أو تعليق الصورة)
// «ايجار الشقه» → rent، «مع صاحب البقاله» → grocery، «الكهرباء» → electricity ...
// الكلمات تُطابق بعد التطبيع (همزات، تاء مربوطة، ألف مقصورة) وككلمات كاملة أو بادئات معروفة.

const { normalizeForMatch } = require('../utils/text');

const PURPOSES = [
  { purpose: 'specialist', kind: 'specialist', words: ['اخصائي', 'اخصائيه', 'الاخصائي', 'الاخصائيه', 'مختص', 'مختصه', 'المختص', 'المختصه', 'المختصين', 'جلسه', 'جلسات', 'الجلسه', 'الجلسات', 'معالج', 'معالجه', 'المعالج', 'المعالجه', 'علاج', 'دكتور', 'دكتوره', 'الدكتور', 'الدكتوره', 'استشاره', 'تخاطب', 'specialist', 'therapist', 'session', 'sessions'] },
  { purpose: 'salary', kind: 'specialist', words: ['راتب', 'رواتب', 'الراتب', 'الرواتب', 'مستحقات', 'اجره', 'الاجره', 'اجور', 'مكافاه', 'salary'] },
  { purpose: 'rent', kind: 'expense', words: ['ايجار', 'الايجار', 'اجار', 'الاجار', 'شقه', 'الشقه', 'سكن', 'السكن', 'المحل', 'مكتب', 'المكتب', 'rent'] },
  { purpose: 'grocery', kind: 'expense', words: ['بقاله', 'البقاله', 'بقالة', 'تموينات', 'التموينات', 'سوبرماركت', 'ماركت', 'الماركت', 'مقاضي', 'المقاضي', 'grocery'] },
  { purpose: 'electricity', kind: 'expense', words: ['كهرباء', 'الكهرباء', 'كهربا', 'الكهربا', 'electricity'] },
  { purpose: 'water', kind: 'expense', words: ['ماء', 'الماء', 'مياه', 'المياه', 'مويه', 'المويه', 'وايت', 'water'] },
  { purpose: 'telecom', kind: 'expense', words: ['انترنت', 'الانترنت', 'نت', 'النت', 'جوال', 'الجوال', 'شحن', 'باقه', 'الباقه', 'فاتوره', 'stc', 'موبايلي', 'زين', 'internet'] },
  { purpose: 'transport', kind: 'expense', words: ['بنزين', 'البنزين', 'وقود', 'محطه', 'المحطه', 'توصيل', 'مشوار', 'سواق', 'السواق', 'اوبر', 'كريم', 'taxi', 'uber'] },
];

function tokensOf(text) {
  return normalizeForMatch(String(text || ''))
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    // حروف الجر الملتصقة: «للكهرباء» «بالبقاله» «والايجار»
    .flatMap((t) => {
      const out = [t];
      for (const p of ['لل', 'بال', 'وال', 'فال', 'كال', 'ل', 'ب', 'و', 'ف']) {
        if (t.startsWith(p) && t.length - p.length >= 3) out.push((p.endsWith('ل') && p.length > 1 ? 'ال' : '') + t.slice(p.length));
      }
      return out;
    });
}

// يعيد { purpose, kind } أو null إذا لم تُفهم الملاحظة (تبقى نصًا حرًا: purpose = other)
function detectPurpose(text) {
  const toks = new Set(tokensOf(text));
  if (!toks.size) return null;
  const norm = (w) => normalizeForMatch(w);
  for (const p of PURPOSES) {
    if (p.words.some((w) => toks.has(norm(w)))) return { purpose: p.purpose, kind: p.kind };
  }
  return null;
}

const ACKS = new Set(['تمام', 'تم', 'شكرا', 'شكرا لك', 'مشكور', 'يعطيك العافيه', 'الله يعطيك العافيه', 'وصل', 'وصلت', 'تم الاستلام', 'استلمت', 'اوكي', 'اوك', 'طيب', 'ok', 'okay', 'thanks', 'نعم', 'لا', 'ايه', 'اي', 'هلا', 'جزاك الله خير'].map((w) => normalizeForMatch(w)));

// هل نص الرد ملاحظة صالحة على إيصال؟ (ليس فارغًا، ليس رابطًا، ليس طويلًا كدردشة)
function isNoteText(text) {
  const t = String(text || '').trim();
  if (t.length < 2 || t.length > 300) return false;
  if (/^https?:\/\//i.test(t)) return false;
  if (!/[\p{L}]/u.test(t)) return false; // أرقام أو رموز فقط
  // ردود الإقرار ليست ملاحظات: «تمام» «شكرا» «وصل» «ok»
  const n = normalizeForMatch(t).replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (ACKS.has(n)) return false;
  return true;
}

const PURPOSE_LABELS = { specialist: 'مختص / جلسات', salary: 'راتب / مستحقات', rent: 'إيجار', grocery: 'بقالة', electricity: 'كهرباء', water: 'ماء', telecom: 'اتصالات / إنترنت', transport: 'مواصلات / وقود', other: 'أخرى' };

module.exports = { detectPurpose, isNoteText, PURPOSES, PURPOSE_LABELS };
