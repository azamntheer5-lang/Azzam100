'use strict';

const { normalizeForMatch } = require('../utils/text');

// تعريفات البنوك والمحافظ. «verified» = تم التحقق منها على عينات حقيقية متاحة في هذا المشروع.
const BANKS = [
  { id: 'alrajhi', name: 'مصرف الراجحي', en: 'Al Rajhi Bank', verified: true, re: /(الراجحي|راجحي|al\s*rajhi|alrajhi|alrajhibank|920\s?003\s?344)/i },
  { id: 'alinma', name: 'مصرف الإنماء', en: 'Alinma Bank', verified: true, re: /(الانماء|الإنماء|انماء|alinma|920\s?028\s?000|alin-vat)/i },
  { id: 'barq', name: 'برق', en: 'barq', verified: true, re: /(\bbarq\b|معرف\s*عملي[ةه]\s*برق|تطبيق\s*برق)/i, wallet: true },
  { id: 'snb', name: 'البنك الأهلي السعودي', en: 'Saudi National Bank', re: /(الاهلي|الأهلي|\bsnb\b|alahli|\bncb\b|saudi national bank)/i },
  { id: 'riyad', name: 'بنك الرياض', en: 'Riyad Bank', re: /(بنك\s*الرياض|riyad\s*bank|riyadbank)/i },
  { id: 'albilad', name: 'بنك البلاد', en: 'Bank Albilad', re: /(بنك\s*البلاد|البلاد|albilad|enjaz)/i },
  { id: 'sab', name: 'البنك السعودي الأول', en: 'SAB', re: /(البنك\s*السعودي\s*الاول|البنك\s*السعودي\s*الأول|بنك\s*ساب|\bsab\b|\bsabb\b)/i },
  { id: 'bsf', name: 'البنك السعودي الفرنسي', en: 'Banque Saudi Fransi', re: /(السعودي\s*الفرنسي|fransi|\bbsf\b)/i },
  { id: 'anb', name: 'البنك العربي الوطني', en: 'Arab National Bank', re: /(العربي\s*الوطني|arab\s*national|\banb\b)/i },
  { id: 'aljazira', name: 'بنك الجزيرة', en: 'Bank AlJazira', re: /(الجزيره|الجزيرة|aljazira|bank\s*al\s*jazira)/i },
  { id: 'saib', name: 'البنك السعودي للاستثمار', en: 'SAIB', re: /(السعودي\s*للاستثمار|\bsaib\b)/i },
  { id: 'stcbank', name: 'STC Bank', en: 'STC Bank', re: /(stc\s*bank|stc\s*pay|اس\s*تي\s*سي)/i, wallet: true },
  { id: 'urpay', name: 'urpay', en: 'urpay', re: /(urpay|يور\s*باي|يورباي)/i, wallet: true },
  { id: 'd360', name: 'D360', en: 'D360 Bank', re: /(\bd360\b|دال\s*360|بنك\s*دال)/i },
  { id: 'kuraimi', name: 'بنك الكريمي', en: 'Al-Kuraimi', re: /(الكريمي|كريمي|kuraimi)/i },
];

const BY_ID = Object.fromEntries(BANKS.map((b) => [b.id, b]));

function detectBanks(text) {
  const s = normalizeForMatch(text);
  const raw = String(text || '');
  const hits = [];
  for (const b of BANKS) {
    const m = b.re.exec(raw) || b.re.exec(s);
    if (m) hits.push({ id: b.id, name: b.name, index: m.index });
  }
  return hits;
}

function bankNameFromText(text) {
  const hits = detectBanks(text);
  return hits.length ? hits[0].name : null;
}

function isBankName(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return BANKS.some((b) => b.re.test(s)) && s.length <= 40;
}

module.exports = { BANKS, BY_ID, detectBanks, bankNameFromText, isBankName };
