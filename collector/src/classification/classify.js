'use strict';

// تصنيف المستلم وفق أولويات صارمة تمنع الخلط بين المرسل والمستلم:
// 1) آيبان المستفيد الكامل 2) رقم حساب المستفيد الكامل 3) الحساب المخفي/آخر 4 أرقام + اسم أو قرينة مستقلة
// 4) الاسم الكامل بعد التطبيع 5) الاسم البديل مع قرائن 6) مطابقة تقريبية بأدلة كافية.
// لا يُستخدم أي حقل من جهة المرسل للتصنيف إطلاقًا.

const { nameTokens, normalizeForMatch } = require('../utils/text');
const { digitsOnly, normalizeIban } = require('../utils/accounts');

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function tokenEq(a, b) {
  if (a === b) return true;
  // «عبدالله» و«عبد الله»
  if (a.replace(/\s/g, '') === b.replace(/\s/g, '')) return true;
  if (a.length >= 4 && b.length >= 4 && levenshtein(a, b) <= 1) return true;
  return false;
}

// دمج «عبد» مع الكلمة التالية وتوحيد «ال» حتى تتطابق الصيغ المختلفة
function canonicalTokens(name) {
  const t = nameTokens(name).filter((x) => x !== '*');
  const out = [];
  for (let i = 0; i < t.length; i++) {
    if ((t[i] === 'عبد' || t[i] === 'ابو' || t[i] === 'بن') && t[i + 1] && t[i] !== 'بن') {
      out.push(t[i] + t[i + 1]);
      i++;
    } else out.push(t[i]);
  }
  return out;
}

// صيغة اسم محفوظة خطأً وهي في الحقيقة عنوان حقل من الإيصال («تاريخ إنشاء الأمر») — تُتجاهل
const LABEL_WORDS = /(?:^|\s)(?:تاريخ|رقم|مبلغ|المبلغ|حساب|الحساب|ايبان|آيبان|الايبان|مرجع|المرجع|الرسوم|رسوم|الحالة|حالة|نوع|العملية|عملية|بنك|البنك|المستفيد|مستفيد|المرسل|المستلم|إنشاء|انشاء|الأمر|الامر|تحويل|حوالة|iban|amount|date|account|reference)(?:\s|$)/i;
function isLabelLike(n) {
  return LABEL_WORDS.test(String(n || '').trim());
}

function prepareRegistry(recipients) {
  return (recipients || [])
    .filter((r) => r && r.key && r.active !== false)
    .map((r) => {
      const accounts = (r.accounts || []).filter((a) => a && a.value && a.confirmed !== false);
      const ibans = accounts.filter((a) => a.kind === 'iban').map((a) => normalizeIban(a.value));
      const nums = accounts.filter((a) => a.kind !== 'iban' && a.kind !== 'masked').map((a) => digitsOnly(a.value));
      const last4s = new Set(accounts.map((a) => a.last4 || digitsOnly(a.value).slice(-4)).filter((x) => x && x.length === 4));
      const fullNames = [r.full_name, ...(r.full_name_variants || [])].filter((n) => n && !isLabelLike(n));
      const fullTokens = fullNames.map(canonicalTokens).filter((t) => t.length);
      const aliasTokens = new Set([r.display_name, ...(r.aliases || [])].filter(Boolean).flatMap((a) => canonicalTokens(a)));
      if (fullTokens[0] && fullTokens[0][0]) aliasTokens.add(fullTokens[0][0]);
      return { ...r, ibans, nums, last4s, fullTokens, aliasTokens };
    });
}

// ===== اسم مكتوب بالإنجليزية مقابل الاسم المسجل بالعربية («FARAH FAHAD ALOSAIMI» = «فرح فهد العصيمي») =====
// نقارن «الهيكل الساكن» للكلمة في الحالتين: حروف العلة والعين والهمزة تُحذف، والحروف المتقاربة نطقًا توحد.
const AR_SKEL = { ب: 'B', ت: 'T', ط: 'T', ث: 'S', س: 'S', ص: 'S', ج: 'J', ح: 'H', ه: 'H', خ: 'K', د: 'D', ض: 'D', ذ: 'D', ظ: 'D', ر: 'R', ز: 'Z', ش: 'X', غ: 'G', ف: 'F', ق: 'K', ك: 'K', ل: 'L', م: 'M', ن: 'N' };
function arabicSkeleton(tok) {
  let t = normalizeForMatch(tok).replace(/^ال(?=..)/, '');
  if (/^عبد(?=..)/.test(t)) t = 'عبد' + t.slice(3).replace(/^ال/, '');
  // التاء المربوطة/الهاء في آخر الكلمة غالبًا لا تُكتب بالإنجليزية (عائشه = Aisha)
  t = t.replace(/ه$/, '');
  return [...t].map((c) => AR_SKEL[c] || '').join('');
}
function latinSkeleton(tok) {
  let t = String(tok || '').toLowerCase().replace(/[^a-z]/g, '');
  t = t.replace(/^(?:al|el)(?=[a-z]{3})/, '');
  t = t.replace(/^abdul?(?=[a-z]{3})/, 'abd').replace(/^abd(?:al|el|ul)(?=[a-z]{3})/, 'abd');
  t = t.replace(/sh/g, 'X').replace(/kh/g, 'K').replace(/gh/g, 'G').replace(/th/g, 'T').replace(/dh/g, 'D').replace(/ph/g, 'F');
  t = t.replace(/[qkc]/g, 'K').replace(/[aeiouyw']/g, '');
  t = t.replace(/(.)\1+/g, '$1'); // تشديد مكتوب بحرفين: Mohammed
  return t.toUpperCase().replace(/X/g, 'X');
}
function isLatinName(name) {
  const s = String(name || '');
  const lat = (s.match(/[A-Za-z]/g) || []).length;
  const ar = (s.match(/[\u0621-\u064A]/g) || []).length;
  return lat >= 4 && lat > ar * 2;
}
const LATIN_SKIP = new Set(['BN', 'N', 'BNT', 'MR', 'MRS', 'MS']);
function latinEvidence(name, R) {
  const toks = String(name).split(/\s+/).map(latinSkeleton).filter((t) => t && !LATIN_SKIP.has(t));
  if (!toks.length) return null;
  const sk = (arr) => arr.map(arabicSkeleton).filter(Boolean);
  // الهاء الأخيرة تُكتب أحيانًا وأحيانًا لا (Aishah/Aisha، فرح/Farah)
  const eq = (a, b) => Boolean(a && b) && (a === b || a.replace(/H$/, '') === b.replace(/H$/, '')) && a.replace(/H$/, '').length >= 1;
  // الاسم الأول (اسم البطاقة أو أول كلمة من الاسم الكامل)
  const first = [...R.aliasTokens].some((a) => eq(toks[0], arabicSkeleton(a)));
  let bestOverlap = 0;
  let full = false;
  for (const ft0 of R.fullTokens) {
    // اسم مسجل بالإنجليزية أصلًا: يقارن بنفس الطريقة
    const ft = /[a-z]/i.test(ft0.join('')) ? ft0.map(latinSkeleton) : sk(ft0);
    const used = new Set();
    let matched = 0;
    let strong = 0; // كلمات هيكلها حرفان فأكثر (الهيكل من حرف واحد قرينة ضعيفة)
    for (const t of toks) {
      const idx = ft.findIndex((f, i) => !used.has(i) && eq(t, f));
      if (idx >= 0) {
        used.add(idx);
        matched += 1;
        if (t.replace(/H$/, '').length >= 2) strong += 1;
      }
    }
    const overlap = matched / toks.length;
    if (overlap > bestOverlap) bestOverlap = overlap;
    // كامل: 3 كلمات على الأقل متطابقة (اثنتان منها قويتان)، الأولى مع الأولى، والمختلف كلمة واحدة على الأكثر
    if (matched >= Math.min(3, ft.length) && strong >= 2 && toks.length - matched <= 1 && eq(toks[0], ft[0])) full = true;
  }
  return { first, overlap: bestOverlap, full };
}

// قياس تطابق الاسم المستخرج مع أسماء المستلم المسجلة
function nameEvidence(name, R) {
  if (isLatinName(name) && !R.fullTokens.some((ft) => /[a-z]/i.test(ft.join(''))) ) {
    const le = latinEvidence(name, R);
    if (le) {
      const score = le.full ? 0.95 : le.first ? 0.5 + 0.45 * le.overlap : 0.55 * le.overlap;
      return { score, first: le.first, full: le.full, overlap: le.overlap, tokens: canonicalTokens(name), latin: true };
    }
  }
  const tokens = canonicalTokens(name);
  if (!tokens.length) return { score: 0, first: false, full: false, overlap: 0, tokens };
  const first = [...R.aliasTokens].some((a) => tokenEq(tokens[0], a));
  let bestOverlap = 0;
  let full = false;
  for (const ft of R.fullTokens) {
    let matched = 0;
    const used = new Set();
    for (const t of tokens) {
      const idx = ft.findIndex((f, i) => !used.has(i) && tokenEq(t, f));
      if (idx >= 0) {
        used.add(idx);
        matched += 1;
      }
    }
    const overlap = matched / Math.max(tokens.length, 1);
    const coverage = matched / ft.length;
    if (overlap > bestOverlap) bestOverlap = overlap;
    if (matched >= Math.min(3, ft.length) && overlap >= 0.99 && coverage >= 0.74 && tokenEq(tokens[0], ft[0])) full = true;
  }
  const score = full ? 1 : first ? 0.5 + 0.5 * bestOverlap : 0.6 * bestOverlap;
  return { score, first, full, overlap: bestOverlap, tokens };
}

// توافق الاسم المخفي (فر* ف** عا*** ال******) مع الاسم الكامل بالبادئات
function maskedCompatible(masked, R) {
  if (!masked) return false;
  const parts = normalizeForMatch(masked)
    .split(/\s+/)
    .map((p) => p.replace(/\*+/g, ''))
    .filter((p) => p.length > 0);
  if (parts.length < 2) return false;
  return R.fullTokens.some((ft) => {
    if (ft.length < parts.length) return false;
    return parts.every((p, i) => ft[i].startsWith(p) || (p === 'ال' && ft[i].startsWith('ال')));
  });
}

function classify(fields, recipients, { nameQuality = 1, settings = {}, contextCategory = null } = {}) {
  const reg = prepareRegistry(recipients);
  const v = (f) => (fields[f] && fields[f].value !== undefined ? fields[f].value : fields[f]) || null;
  const recip = {
    name: v('recipient_name'),
    masked: v('recipient_name_masked'),
    iban: v('recipient_iban') ? normalizeIban(v('recipient_iban')) : null,
    account: v('recipient_account') ? digitsOnly(v('recipient_account')) : null,
    last4: v('recipient_account_last4') ? String(v('recipient_account_last4')) : null,
  };
  if (!recip.last4 && recip.iban) recip.last4 = recip.iban.slice(-4);
  if (!recip.last4 && recip.account) recip.last4 = recip.account.slice(-4);

  // قراءات بديلة للاسم (من نسخ OCR أخرى): تُستخدم فقط كقرينة مساندة مع آخر 4 أرقام لنفس الشخص
  const altNames = (fields.recipient_name && Array.isArray(fields.recipient_name.alternatives) ? fields.recipient_name.alternatives : [])
    .filter((a) => a && a.value && a.value !== recip.name && (a.confidence || 0) >= 0.4)
    .map((a) => a.value);
  const sender = { name: v('sender_name'), iban: v('sender_iban'), account: v('sender_account'), last4: v('sender_account_last4') };

  const evaluations = reg.map((R) => {
    const ne = recip.name ? nameEvidence(recip.name, R) : { score: 0, first: false, full: false, overlap: 0, tokens: [] };
    const ev = {
      key: R.key,
      iban: Boolean(recip.iban && R.ibans.includes(recip.iban)),
      account: Boolean(recip.account && R.nums.includes(recip.account)),
      last4: Boolean(recip.last4 && R.last4s.has(recip.last4)),
      name: ne,
      masked: maskedCompatible(recip.masked, R),
    };
    // أعلى مستوى أولوية محقق
    let level = 0;
    let reason = null;
    // قرينة اسمية مستقلة: الاسم الكامل، أو الاسم الأول (أحد الأسماء البديلة)، أو تطابق معظم الكلمات، أو اسم مخفي متوافق
    let nameSupport = ne.full || ne.first || ne.overlap >= 0.66 || ev.masked;
    if (!nameSupport && ev.last4 && altNames.length) {
      const alt = altNames.map((n) => nameEvidence(n, R)).find((x) => x.full || x.first || x.overlap >= 0.66);
      if (alt) {
        nameSupport = true;
        ev.alt_name_support = true;
      }
    }
    if (ev.iban) [level, reason] = [1, 'exact_recipient_iban'];
    else if (ev.account) [level, reason] = [2, 'exact_recipient_account'];
    else if (ev.last4 && nameSupport) [level, reason] = [3, 'masked_account_with_name'];
    // آخر 4 مسجلة لنفس الشخص + حوالة أخرى في نفس اللقطة مؤكدة له بأدلة قوية (آيبان/اسم كامل)
    else if (ev.last4 && contextCategory && contextCategory === R.key) [level, reason] = [3, 'masked_account_with_context'];
    else if (ne.full) [level, reason] = [4, 'full_name_match'];
    else if (ne.first && ne.tokens.length >= 2 && ne.overlap >= 0.5) [level, reason] = [5, 'alias_with_context'];
    else if (ne.first && (R.allow_alias_only || settings.allowAliasOnly) && ne.tokens.length >= 1) [level, reason] = [5, 'alias_only_allowed'];
    else if (ne.score >= 0.75 && ne.tokens.length >= 3) [level, reason] = [6, 'fuzzy_name'];
    ev.level = level;
    ev.reason = reason;
    ev.weak = { last4Only: ev.last4 && !nameSupport, aliasOnly: ne.first && !level };
    return ev;
  });

  const matched = evaluations.filter((e) => e.level > 0).sort((a, b) => a.level - b.level);
  const result = {
    category: null,
    status: 'needs_review',
    reason: null,
    confidence: 0,
    review_reasons: [],
    suggestions: [],
    evidence: evaluations.filter((e) => e.level || e.weak.last4Only || e.weak.aliasOnly).map((e) => ({ key: e.key, level: e.level, reason: e.reason, last4: e.last4, name_score: Number(e.name.score.toFixed(2)) })),
    sender_is_registered: null,
  };

  // معلومة فقط: هل المرسل أحد المستلمين الأربعة؟ (لا تؤثر في التصنيف)
  for (const R of reg) {
    const sn = sender.name ? nameEvidence(sender.name, R) : null;
    const sIban = sender.iban && R.ibans.includes(normalizeIban(sender.iban));
    if ((sn && sn.full) || sIban) result.sender_is_registered = R.key;
  }

  const LEVEL_CONF = { 1: 0.99, 2: 0.98, 3: 0.93, 4: 0.9, 5: 0.8, 6: 0.7 };

  if (matched.length) {
    const top = matched[0];
    const sameLevel = matched.filter((m) => m.level === top.level && m.key !== top.key);
    // تعارض: الحساب يشير لشخص والاسم يشير لشخص آخر
    const nameOther = evaluations.find((e) => e.key !== top.key && (e.name.full || (e.name.first && e.name.overlap >= 0.5)));
    const topNameWeak = recip.name && nameQuality >= 0.8 && top.name.overlap === 0 && !top.name.first && !top.masked;
    if (sameLevel.length) {
      result.review_reasons.push('ambiguous_recipient');
      result.suggestions = [top.key, ...sameLevel.map((s) => s.key)];
    } else if (top.level <= 3 && nameOther) {
      result.review_reasons.push('name_account_conflict');
      result.suggestions = [top.key, nameOther.key];
    } else if (top.level <= 2 && topNameWeak && canonicalTokens(recip.name).length >= 2) {
      result.review_reasons.push('name_account_mismatch');
      result.suggestions = [top.key];
    } else {
      result.category = top.key;
      result.status = 'auto_classified';
      result.reason = top.reason;
      result.confidence = LEVEL_CONF[top.level] * (top.level >= 4 ? Math.max(0.6, nameQuality) : 1);
      // مستوى 6 (تقريبي) يحتاج تأكيدًا إذا كانت جودة الاسم منخفضة
      if (top.level === 6 && nameQuality < 0.85) {
        result.category = null;
        result.status = 'needs_review';
        result.review_reasons.push('fuzzy_name_low_quality');
        result.suggestions = [top.key];
      }
    }
    if (result.status === 'needs_review') result.reason = top.reason;
    return result;
  }

  const weakLast4 = evaluations.filter((e) => e.weak.last4Only);
  const weakAlias = evaluations.filter((e) => e.weak.aliasOnly);
  if (weakLast4.length || weakAlias.length) {
    result.review_reasons.push(weakLast4.length ? 'last4_only' : 'alias_only');
    result.suggestions = [...new Set([...weakLast4, ...weakAlias].map((e) => e.key))];
    return result;
  }

  // اسم مبتور يشارك شخصًا مسجلًا كلمتين أو أكثر (مثل «عبدالله سالم القحطاني» من «هند عبدالله سالم القحطاني»):
  // لا نحكم بأنه «مستلم آخر» — قد يكون أول الاسم ضاع في القراءة. يذهب للمراجعة مع اقتراح.
  const partial = evaluations.filter((e) => e.name && e.name.tokens.length >= 2 && Math.round(e.name.overlap * e.name.tokens.length) >= 2 && e.name.overlap >= 0.66);
  if (partial.length) {
    result.review_reasons.push('recipient_partial_name');
    result.suggestions = partial.map((e) => e.key);
    return result;
  }

  // لا تطابق مع الأربعة
  const goodName = recip.name && canonicalTokens(recip.name).length >= 2 && nameQuality >= 0.7;
  if (goodName) {
    result.category = 'other';
    result.status = 'other_recipient';
    result.reason = 'recipient_not_registered';
    result.confidence = 0.85 * nameQuality;
    return result;
  }
  if (recip.iban || recip.account) {
    result.review_reasons.push('unknown_recipient_account');
    return result;
  }
  result.review_reasons.push(recip.name ? 'recipient_name_unclear' : 'recipient_not_found');
  return result;
}

// تصنيف المرسل: من أي شخص مسجل خرجت الحوالة؟
// أدلة قوية فقط: آيبان/حساب المرسل الكامل، أو الاسم الكامل، أو آخر 4 أرقام مع اسم يطابق نفس الشخص.
// لا يُصنَّف بالاسم الأول وحده (قد يكون «نواف» آخر) ولا بآخر 4 أرقام وحدها. عند تعارض شخصين لا تصنيف.
function classifySender(fields, recipients) {
  const reg = prepareRegistry(recipients);
  const v = (f) => (fields[f] && fields[f].value !== undefined ? fields[f].value : fields[f]) || null;
  const s = {
    name: v('sender_name'),
    iban: v('sender_iban') ? normalizeIban(v('sender_iban')) : null,
    account: v('sender_account') ? digitsOnly(v('sender_account')) : null,
    last4: v('sender_account_last4') ? String(v('sender_account_last4')) : null,
  };
  if (!s.last4 && s.iban) s.last4 = s.iban.slice(-4);
  if (!s.last4 && s.account && s.account.length >= 4) s.last4 = s.account.slice(-4);
  const found = [];
  for (const R of reg) {
    if (s.iban && R.ibans.includes(s.iban)) {
      found.push({ key: R.key, reason: 'exact_sender_iban', confidence: 0.99 });
      continue;
    }
    if (s.account && s.account.length >= 8 && R.nums.includes(s.account)) {
      found.push({ key: R.key, reason: 'exact_sender_account', confidence: 0.97 });
      continue;
    }
    const ne = s.name ? nameEvidence(s.name, R) : null;
    if (ne && ne.full) {
      found.push({ key: R.key, reason: 'sender_full_name', confidence: 0.9 });
      continue;
    }
    if (ne && s.last4 && R.last4s.has(s.last4) && ne.first && ne.overlap >= 0.5) {
      found.push({ key: R.key, reason: 'sender_masked_account_with_name', confidence: 0.9 });
    }
  }
  const keys = [...new Set(found.map((f) => f.key))];
  if (keys.length !== 1) return { category: null, reason: keys.length > 1 ? 'sender_ambiguous' : null, confidence: 0, candidates: keys };
  const best = found.sort((a, b) => b.confidence - a.confidence)[0];
  return { category: best.key, reason: best.reason, confidence: best.confidence, candidates: keys };
}

module.exports = {
  isLabelLike, latinSkeleton, arabicSkeleton, classify, classifySender, prepareRegistry, nameEvidence, maskedCompatible, canonicalTokens, levenshtein };
