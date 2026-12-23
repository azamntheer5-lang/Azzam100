'use strict';

// محرك التفريغ متعدد المراحل:
// 1) التعرف على المستند  2) تحسين الصور  3) معالجة PDF (نص + إحداثيات + ترميم + OCR احتياطي)
// 4) OCR متعدد النسخ  5) محللات البنوك + المحلل البنيوي العام  6) دمج المرشحين لكل حقل
// 7) (اختياري) نموذج رؤية  8) التحقق  9) التصنيف وقرار المراجعة

const crypto = require('crypto');
const { Candidates } = require('./candidates');
const { sniffFileType, detectLanguage, receiptLikelihood } = require('./detect');
const { parseStructured } = require('../parsers/structured');
const { parseTextual, detectStatus, detectStatusSkeleton } = require('../parsers/textual');
const { detectProfile } = require('../parsers/profiles');
const { classify, classifySender } = require('../classification/classify');
const { rasm, arabicTextQuality, cleanText, normalizeForMatch } = require('../utils/text');
const { toMinorUnits, formatAmount } = require('../utils/money');
const { ibanChecksumValid, last4Of } = require('../utils/accounts');
const { localToIso } = require('../utils/dates');
const { createLogger } = require('../utils/logger');

const log = createLogger('pipeline');
const ENGINE_VERSION = '4.0.0';

const LIMITS = {
  maxFileBytes: Number(process.env.MAX_FILE_MB || 15) * 1024 * 1024,
  maxPdfPages: Number(process.env.MAX_PDF_PAGES || 5),
  maxOcrPages: Number(process.env.MAX_OCR_PAGES || 3),
  timeBudgetMs: Number(process.env.EXTRACTION_BUDGET_MS || 150000),
};

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// تحويل المقاطع إلى أسطر نصية (للمحلل السطري) مع ترتيب القراءة
function segmentsToText(segments) {
  const rows = [];
  const sorted = [...segments].sort((a, b) => (a.page || 1) - (b.page || 1) || a.bbox.y0 - b.bbox.y0);
  for (const s of sorted) {
    const cy = (s.bbox.y0 + s.bbox.y1) / 2;
    const h = Math.max(6, s.bbox.y1 - s.bbox.y0);
    let row = rows.find((r) => r.page === (s.page || 1) && Math.abs(r.cy - cy) < h * 0.5);
    if (!row) rows.push((row = { page: s.page || 1, cy, segs: [] }));
    row.segs.push(s);
  }
  return rows
    .map((r) => r.segs.sort((a, b) => b.bbox.x1 - a.bbox.x1).map((s) => s.text).join('   '))
    .join('\n');
}

// لقطات الرسائل النصية (SMS) والإشعارات نص حر بلا تسميات «الحقل: القيمة»: نقرأ كل محاولة OCR كنص حر أيضًا
const PARTY_FIELDS = ['amount', 'recipient_name', 'recipient_account_last4', 'recipient_iban'];
function probeAttempt(segs, text, ctx, tag, meanConfidence = 0) {
  const probe = parseStructured(segs, { referenceDate: ctx.referenceDate, srcTag: `ocr:${tag}` });
  // نص السطور بعد تصحيح اتجاه العربي/اللاتيني؛ نص Tesseract الخام يقلب الترتيب ويلصق الكلمات أحيانًا
  const lineText = segs.length ? segs.map((x) => x.text).join('\n') : text || '';
  // قراءة OCR واضحة جدًا تقترب من النص الأصلي: الثقة من 0.5 (قراءة ضعيفة) حتى 0.8 (ثقة OCR ≥ 95)
  const baseConf = 0.5 + 0.3 * Math.max(0, Math.min(1, (meanConfidence - 60) / 35));
  const tx = parseTextual(lineText, { referenceDate: ctx.referenceDate, srcTag: `ocr_text:${tag}`, baseConf });
  const got = PARTY_FIELDS.filter((f) => probe.cands.has(f) || tx.cands.has(f)).length;
  return { probe, tx, got };
}

async function ocrImageVariants(buffer, ctx, { label = 'image', page = 1 } = {}) {
  const { imageInfo, buildVariants, rotateBuffer } = require('../ocr/preprocess');
  const ocr = require('../ocr/tesseract');
  const info = await imageInfo(buffer);
  ctx.document.image = { width: info.width, height: info.height, dark: info.dark, low_contrast: info.lowContrast };
  const variants = await buildVariants(buffer, info);
  const results = [];
  for (const v of variants) {
    if (Date.now() - ctx.started > ctx.limits.timeBudgetMs) {
      ctx.warnings.push('time_budget_exceeded');
      break;
    }
    const r = await ocr.recognize(v.buffer);
    const segs = r.segments.map((s) => ({ ...s, page }));
    results.push({ variant: v.name, skew: v.skew, ocr: r, segments: segs, buffer: v.buffer });
    ctx.timings[`ocr_${label}_${v.name}`] = r.ms;
    // تقييم جودة هذه النسخة: هل وجدنا مبلغًا وجهة المستلم (كنموذج بتسميات أو كنص حر)؟
    const { probe, tx, got } = probeAttempt(segs, r.text, ctx, v.name, r.meanConfidence);
    results[results.length - 1].probe = probe;
    results[results.length - 1].tx = tx;
    results[results.length - 1].got = got;
    results[results.length - 1].score = got + r.meanConfidence / 100;
    const rn = probe.cands.best('recipient_name');
    const nameClean = !rn || (rn.evidence[0] && !/[A-Za-z]/.test(rn.evidence[0]));
    if (got >= 3 && r.meanConfidence >= 70 && nameClean) break; // جودة كافية — لا داعي لبقية النسخ
  }
  // بعض التصاميم تجعل Tesseract (PSM 3) يتجاهل عمود التسميات الفاتحة: نعيد القراءة كسطور كاملة (PSM 6)
  const top = [...results].sort((a, b) => b.score - a.score)[0];
  const labelCount = (x) => (x && x.probe ? Object.keys(x.probe.byField || {}).length : 0);
  const hasParty = (x) => x && x.probe && ['recipient_name', 'recipient_account', 'recipient_iban', 'recipient_account_last4'].some((f) => x.probe.cands.has(f) || (x.tx && x.tx.cands.has(f)));
  // نص حر مقروء بوضوح (رسالة SMS مثلًا) لا يحتاج قراءة سطرًا بسطر
  const textComplete = top && top.got >= 3 && hasParty(top) && top.ocr.meanConfidence >= 75;
  if (top && !textComplete && (labelCount(top) < 3 || !hasParty(top)) && Date.now() - ctx.started < ctx.limits.timeBudgetMs) {
    // نبدأ بالنسخة القياسية، وإن لم يظهر المستلم نجرب نسخة ثانية (لقطات الوضع الداكن خصوصًا)
    const pref = info.dark ? ['plain', 'standard', 'inverted'] : ['standard', 'plain', 'inverted'];
    const order = pref.map((n) => results.find((x) => x.variant === n)).filter(Boolean);
    if (!order.length) order.push(results[0]);
    for (const base of order.slice(0, 2)) {
      if (Date.now() - ctx.started > ctx.limits.timeBudgetMs) break;
      const r = await ocr.recognize(base.buffer, { psm: '6' });
      const segs = r.segments.map((s) => ({ ...s, page }));
      const { probe, tx, got } = probeAttempt(segs, r.text, ctx, `${base.variant}_lines`, r.meanConfidence);
      ctx.timings[`ocr_${label}_${base.variant}_psm6`] = r.ms;
      const entry = { variant: `${base.variant}_psm6`, ocr: r, segments: segs, buffer: base.buffer, probe, tx, got, score: got + r.meanConfidence / 100 + 0.01 * Object.keys(probe.byField || {}).length };
      results.push(entry);
      if (hasParty(entry)) break;
    }
  }
  // صورة مقلوبة أو مدارة 90°: ثقة منخفضة جدًا في كل النسخ
  const best = results.sort((a, b) => b.score - a.score)[0];
  if (best && best.ocr.meanConfidence < 40 && best.score < 1.5 && Date.now() - ctx.started < ctx.limits.timeBudgetMs) {
    for (const angle of [90, 270, 180]) {
      const rot = await rotateBuffer(results[0].buffer, angle);
      const r = await ocr.recognize(rot);
      const segs = r.segments.map((s) => ({ ...s, page }));
      const { probe, tx, got } = probeAttempt(segs, r.text, ctx, `rot${angle}`, r.meanConfidence);
      const score = got + r.meanConfidence / 100;
      if (score > best.score + 0.5) {
        results.unshift({ variant: `rot${angle}`, ocr: r, segments: segs, buffer: rot, probe, tx, got, score });
        ctx.document.rotation_corrected = angle;
        break;
      }
    }
  }
  return results.sort((a, b) => b.score - a.score);
}

// تحويل قراءة سطر المبلغ إلى قيمة: إزالة رمز الريال المقروء خطأً (#، £، م، ...) وإلصاق الكسور
function parseAmountReading(text) {
  const { findAmountsInLine } = require('../utils/money');
  const { toAsciiDigits } = require('../utils/text');
  let s = toAsciiDigits(String(text || '')).replace(/[^\d.,\s]/g, ' ').trim();
  s = s.replace(/(\d)\s+([.,]\d{1,2})(?!\d)/g, '$1$2'); // «80 .00» -> «80.00»
  s = s.replace(/(\d{1,3})[.,](\d{3})[.,]?\s*(\d{2})(?!\d)/, '$1,$2.$3'); // «1.250. 75» -> «1,250.75»
  s = s.replace(/[.,]+(?=\s|$)/g, '').trim(); // نقاط/فواصل معلّقة في الأطراف
  // مجموعات أرقام تفصلها مسافات: نقبل فقط الأنماط المفهومة، وإلا فالقراءة ملتبسة (قد تكون «1 20» = 120)
  const tokens = s.split(/\s+/).filter(Boolean);
  const isDec = (t) => /[.,]\d{1,2}$/.test(t);
  if (tokens.length === 3) {
    // رمز الريال مقروءًا رقمًا + المبلغ + الكسور: «3 80 00»
    if (/^\d$/.test(tokens[0]) && /^\d{2,6}$/.test(tokens[1]) && /^\d{2}$/.test(tokens[2])) s = `${tokens[1]}.${tokens[2]}`;
    else return null;
  } else if (tokens.length === 2) {
    if (/^\d{1,6}$/.test(tokens[0]) && /^\d{2}$/.test(tokens[1]) && tokens[0].length >= 2) s = `${tokens[0]}.${tokens[1]}`; // «80 00»
    else if (/^\d$/.test(tokens[0]) && isDec(tokens[1])) s = tokens[1]; // «3 80.00»: رمز الريال + مبلغ بكسور
    else return null;
  } else if (tokens.length > 3) return null;
  const found = findAmountsInLine(s).filter((a) => a.minor > 0 && a.digitCount <= 9);
  const pick = found.find((a) => a.hasDecimal) || found.find((a) => a.digitCount >= 2);
  return pick ? pick.value : null;
}

function toAsciiDigitsSafe(t) {
  return require('../utils/text').toAsciiDigits(String(t || ''));
}

// المبلغ يُكتب غالبًا بخط كبير بجانب رمز الريال الجديد؛ نقصّ سطره بعرض الصورة ونكبّره ونقرؤه
// بوضع السطر الواحد بعدة مقاييس، وتُضاف كل قراءة كصوت مستقل يُجمع مع بقية النسخ
async function readAmountLine(results, cands, ctx) {
  try {
    const sharp = require('sharp');
    const ocr = require('../ocr/tesseract');
    // نختار سطر المبلغ الأكثر أرقامًا بين كل النسخ (بعض النسخ تربط التسمية بسطر خاطئ)
    const digitsIn = (t) => (String(t || '').match(/[0-9\u0660-\u0669]/g) || []).length;
    let src = null;
    let seg = null;
    for (const x of results) {
      for (const v of (x.probe && x.probe.byField.amount) || []) {
        if (!v.seg || !v.seg.bbox) continue;
        if (!seg || digitsIn(v.seg.text) > digitsIn(seg.text)) {
          src = x;
          seg = v.seg;
        }
      }
    }
    // رسالة نصية بلا تسمية «المبلغ»: نأخذ السطر الذي فيه عملة وأرقام (مثل «حوالة ... بـ50 SR»)
    const smsLine = !seg;
    if (!seg) {
      const CUR = /(?:\bSAR\b|\bSR\b|ر\.?\s?س|ريال)/i;
      for (const x of results) {
        const hit = (x.segments || []).find((sg) => sg.bbox && CUR.test(sg.text) && digitsIn(sg.text) >= 1 && digitsIn(sg.text) <= 12);
        if (hit) {
          src = x;
          seg = hit;
          break;
        }
      }
    }
    if (!seg || digitsIn(seg.text) < 1) return;
    const { bbox } = seg;
    const meta = await sharp(src.buffer).metadata();
    const h = Math.max(8, bbox.y1 - bbox.y0);
    const top = Math.max(0, Math.round(bbox.y0 - h * 0.35));
    const height = Math.max(8, Math.min(meta.height - top, Math.round(h * 1.7)));
    // نقص حول القيمة فقط (مع هامش لرمز العملة) حتى لا تدخل تسمية «Amount/المبلغ» في نفس الصف
    const left = Math.max(0, Math.round(bbox.x0 - h * 1.4));
    const width = Math.max(8, Math.min(meta.width - left, Math.round(bbox.x1 - bbox.x0 + h * 2.8)));
    const segDigits = toAsciiDigitsSafe(seg.text).replace(/\D/g, '');
    const consistent = (v) => {
      const vd = String(v).replace(/\.00$/, '').replace(/\D/g, '');
      return vd.length > 0 && (segDigits.includes(vd) || (vd.includes(segDigits) && segDigits.length >= 2) || (segDigits.length === vd.length + 1 && segDigits.startsWith(vd)));
    };
    // القيم التي وجدتها محاولات OCR الأخرى قبل هذه المرحلة: القراءة القوية يجب أن ترتبط بإحداها
    const dg = (v) => String(v).replace(/\.00$/, '').replace(/\D/g, '');
    const prior = cands.all('amount').map((c) => dg(c.value));
    const related = (v) => {
      const a = dg(v);
      if (!prior.length) return true;
      return prior.some((b) => a === b || (b.length === a.length + 1 && b.startsWith(a)) || (a.length === b.length + 1 && a.startsWith(b)) || (b.length === a.length - 2 && a.startsWith(b)));
    };
    const reads = [];
    const strong = new Set();
    let i = 0;
    for (const target of [110, 170]) {
      const scale = Math.max(0.8, Math.min(4, target / h));
      // في الصور الداكنة النسخة «standard» غير معكوسة (نص فاتح على خلفية داكنة): نعكس القصاصة
      const needsNegate = ctx.document.image && ctx.document.image.dark && /^standard/.test(src.variant);
      let crop = sharp(src.buffer).extract({ left, top, width, height }).greyscale();
      if (needsNegate) crop = crop.negate({ alpha: false });
      const buf = await crop
        .resize({ width: Math.round(width * scale), kernel: sharp.kernel.lanczos3 })
        .normalize()
        .extend({ top: 24, bottom: 24, left: 24, right: 24, background: '#ffffff' })
        .png()
        .toBuffer();
      // وضع الأرقام فقط يقرأ الحروف العربية أرقامًا: لا نستخدمه على سطر رسالة فيه كلمات
      for (const mode of smsLine ? ['line'] : ['digits', 'line']) {
        if (Date.now() - ctx.started > ctx.limits.timeBudgetMs) break;
        const r = mode === 'digits' ? await ocr.recognizeDigits(buf) : await ocr.recognize(buf, { psm: '7' });
        const value = parseAmountReading(r.text);
        reads.push({ text: r.text.slice(0, 40), value });
        if (!value) continue;
        // في سطر الرسالة: القراءة يجب أن تتسق مع أرقام السطر الأصلي (وإلا فهي من قصاصة خاطئة)
        if (smsLine && (!consistent(value) || !related(value))) {
          reads[reads.length - 1].rejected = true;
          continue;
        }
        // «بـ65» مقروءة صراحة بحرف الباء: دليل قوي، وقراءة «655» في النسخ الأخرى أثر للحرف نفسه
        const withBa = r.text.match(/ب\s*ـ?\s*([0-9\u0660-\u0669][0-9\u0660-\u0669.,٫٬]*)/);
        const baValue0 = withBa && mode === 'line' ? parseAmountReading(withBa[1]) : null;
        const baValue = baValue0 && (!smsLine || consistent(baValue0)) && related(baValue0) ? baValue0 : null;
        if (baValue) {
          cands.add('amount', baValue, 0.9, `ocr:amount_line_ba_${i++}`, r.text.slice(0, 60));
          strong.add(baValue);
        } else cands.add('amount', value, Math.min(0.8, 0.45 + (r.meanConfidence || 0) / 300), `ocr:amount_line_${i++}`, r.text.slice(0, 60));
      }
    }
    ctx.document.amount_line_reads = reads;
    // حذف أثر «بـ» المقروءة 5: نفس الأرقام + خمسة زائدة في آخرها (65 → 655، 7.50 → 7.505)
    const digitsOf = (v) => String(v).replace(/\.00$/, '').replace(/\D/g, '');
    for (const sv of strong) {
      const d = digitsOf(sv);
      const n = cands.drop('amount', (c) => {
        if (strong.has(c.value)) return false;
        const cd = digitsOf(c.value);
        // أثر الباء (65 → 655) أو كسور ضائعة من نفس الرقم (1,250.75 → 1,250)
        return (cd.length === d.length + 1 && cd.startsWith(d)) || cd === `${d}05` || (/\.\d[1-9]|\.[1-9]/.test(sv) && cd.length === d.length - 2 && d.startsWith(cd));
      });
      if (n) {
        ctx.document.amount_ba_artifact_dropped = (ctx.document.amount_ba_artifact_dropped || 0) + n;
        // القراءة الكاملة رأت نفس الأرقام (مع أثر الحرف): هذا تأكيد من قراءة كاملة لا مجرد إعادة قراءة
        cands.add('amount', sv, 0.5, 'ocr:full_read_corrected', `artifact_removed:${n}`);
      }
    }
  } catch (err) {
    ctx.warnings.push('amount_line_failed');
  }
}

// قراءة مخصصة للأرقام: نعيد قراءة منطقة المبلغ وأرقام الحساب بقائمة محارف رقمية فقط للتحقق
async function verifyDigitsRegions(best, cands, ctx) {
  try {
    const { cropRegion } = require('../ocr/preprocess');
    const ocr = require('../ocr/tesseract');
    const { findAmountsInLine } = require('../utils/money');
    const { byField } = best.probe;
    for (const field of ['amount']) {
      const vals = byField[field];
      if (!vals || !vals[0]) continue;
      const crop = await cropRegion(best.buffer, vals[0].seg.bbox);
      if (!crop) continue;
      const r = await ocr.recognizeDigits(crop);
      // المجموعات المفصولة بمسافتين أو أكثر مستقلة (مثل رمز الريال المقروء «1»)، والمسافة المفردة داخل الرقم تُدمج
      const groups = r.text
        .replace(/SA\s?R?/gi, ' ')
        .split(/\s{2,}/)
        .map((g) => g.replace(/(\d)\s+(?=[\d.,])/g, '$1').replace(/\s+([.,]\d)/g, '$1').trim())
        .filter(Boolean);
      const parsed = groups.map((g) => findAmountsInLine(g)[0]).filter(Boolean);
      const pick = parsed.find((p) => p.hasDecimal) || parsed.sort((a, b) => b.digitCount - a.digitCount)[0];
      if (pick) cands.add(field, pick.value, Math.min(0.9, r.meanConfidence / 100), 'ocr:digits', r.text);
    }
  } catch (err) {
    ctx.warnings.push('digits_pass_failed');
  }
}

function crossValidateNames(pdfCands, ocrCands, cands) {
  // إذا تطابق الهيكل الحرفي (بدون نقاط) لاسم من نص PDF مع اسم من OCR فكلاهما صحيح بنيويًا
  for (const f of ['recipient_name', 'sender_name']) {
    const p = pdfCands.best(f);
    const o = ocrCands.best(f);
    if (!p || !o) continue;
    if (rasm(p.value) === rasm(o.value)) {
      if (p.value === o.value) cands.add(f, p.value, 0.97, 'pdf+ocr_agree');
      else {
        // نفس الهيكل واختلاف النقاط: نفضّل نص PDF المرمم إذا كانت جودته كاملة، وإلا OCR
        const pq = arabicTextQuality(p.value);
        cands.add(f, pq >= 0.99 ? p.value : o.value, 0.9, 'pdf_ocr_rasm_agree');
      }
    }
  }
}

const TRANSFER_HEADER = /حوال[هة]\s*(?:داخلي[هة]|محلي[هة]|سريع[هة]|فوري[هة]|دولي[هة])?\s*(صادر[هة]|وارد[هة])/g;
function splitTransferBlocks(text) {
  const t = String(text || '');
  const heads = [...t.matchAll(TRANSFER_HEADER)];
  if (heads.length < 2) return [];
  return heads.map((h, i) => ({ index: i, out: /^صادر/.test(h[1]), text: t.slice(h.index, i + 1 < heads.length ? heads[i + 1].index : t.length) }));
}
const BLOCK_FIELDS = ['amount', 'currency', 'recipient_name', 'recipient_name_masked', 'recipient_account_last4', 'recipient_iban', 'recipient_account', 'sender_account_last4', 'sender_name', 'transaction_date', 'transaction_time', 'transaction_status'];
const BLOCK_PARTY_FIELDS = ['recipient_name', 'recipient_name_masked', 'recipient_account_last4', 'recipient_iban', 'recipient_account', 'sender_account_last4', 'sender_name'];
function applyBlock(resolved, br, source) {
  for (const f of BLOCK_FIELDS) {
    if (br[f]) resolved[f] = { ...br[f], conflict: false, alternatives: [], source };
    else if (BLOCK_PARTY_FIELDS.includes(f)) delete resolved[f];
  }
}

function riyalGlyphArtifact(amount) {
  if (!amount || !amount.conflict || !Array.isArray(amount.alternatives)) return;
  const win = String(amount.value);
  const ev = String(amount.evidence || '');
  const glyph = ev.match(/(?:^|\s)([1237])\s+(\d[\d,]*(?:\.\d+)?)/);
  if (!glyph || Number(glyph[2].replace(/,/g, '')) !== Number(win)) return;
  const rest = amount.alternatives.filter((a) => {
    const v = String(a.value);
    return !(v.length > win.length && v.startsWith(glyph[1]) && Number(v.slice(1)) === Number(win));
  });
  if (rest.length === amount.alternatives.length) return;
  amount.alternatives = rest;
  if (!rest.some((a) => a.confidence >= amount.confidence * 0.8)) {
    amount.conflict = false;
    amount.glyph_artifact = true;
    // نفس المبلغ من قراءتين لسطر المبلغ + دليل الرمز = قراءة مؤكدة
    if (/^ocr:amount_line/.test(String(amount.source)) && String(amount.source).includes('+')) amount.source = `${amount.source}+riyal_glyph`;
  }
}

function decideStatus({ isReceipt, receiptScore, cls, resolved, warnings, statusFromSkeleton = null, senderCategory = null }) {
  const reasons = [...cls.review_reasons];
  const amount = resolved.amount;
  if (!isReceipt) return { status: 'invalid', reasons: ['not_a_receipt'] };
  if (!amount) reasons.push('amount_missing');
  else if (amount.confidence < 0.6) reasons.push('amount_low_confidence');
  // مبلغ لم يأتِ إلا من إعادة قراءة سطر المبلغ (لم تؤكده أي قراءة كاملة للصورة): لا يُحتسب تلقائيًا
  else if (amount.source && String(amount.source).split('+').every((x) => /^ocr:amount_line/.test(x)) && !amount.glyph_artifact) reasons.push('amount_reread_only');
  else if (amount.conflict) reasons.push('amount_conflict');
  if (resolved.recipient_iban && resolved.recipient_iban.value && !ibanChecksumValid(resolved.recipient_iban.value)) reasons.push('recipient_iban_invalid');
  if (receiptScore < 0.55) reasons.push('receipt_uncertain');
  const ts = resolved.transaction_status && resolved.transaction_status.value;
  if (ts && ['rejected', 'cancelled', 'pending'].includes(ts)) reasons.push(`transaction_${ts}`);
  if (statusFromSkeleton) reasons.push('status_uncertain');
  if (warnings.includes('time_budget_exceeded')) reasons.push('partial_processing');
  let status = cls.status;
  const blocking = reasons.filter((r) => !/^transaction_/.test(r));
  if (status === 'auto_classified' && blocking.length) status = 'needs_review';
  if (status === 'other_recipient' && blocking.some((r) => r.startsWith('amount'))) status = 'needs_review';
  // صادرة من شخص مسجل إلى جهة غير مسجلة لها اسم أو حساب: تُعرض تحت «المرسلة» للمرسل
  const OUTGOING_OK = new Set(['recipient_name_unclear', 'unknown_recipient_account']);
  let outgoing = false;
  if (senderCategory && status === 'needs_review' && !cls.category && blocking.length && blocking.every((r) => OUTGOING_OK.has(r)) && (resolved.recipient_name || resolved.recipient_account_last4 || resolved.recipient_iban)) {
    status = 'other_recipient';
    outgoing = true;
  }
  const out = [...new Set(reasons)].filter((r) => !(outgoing && OUTGOING_OK.has(r)));
  return { status, reasons: out, outgoing };
}

// الدالة الرئيسية
async function extractReceipt(input) {
  const started = Date.now();
  const ctx = {
    started,
    limits: { ...LIMITS, ...(input.limits || {}) },
    timings: {},
    warnings: [],
    document: {},
    referenceDate: input.receivedAt ? String(input.receivedAt).slice(0, 10) : null,
  };
  const recipients = input.recipients || [];
  const timezone = input.timezone || 'Asia/Riyadh';
  const cands = new Candidates();
  const raw = { pdf_text: null, ocr_text: null, message_text: input.caption || input.text || null };
  let file = null;
  let textForSignals = '';
  let pdfCands = null;
  let ocrCands = null;
  let nameQuality = 1;
  let profile = null;

  // ===== المرحلة 1: التعرف على المستند =====
  let kind = input.kind;
  if (input.buffer) {
    if (input.buffer.length > ctx.limits.maxFileBytes) {
      return { ok: false, error: 'file_too_large', status: 'failed', review_reasons: ['file_too_large'] };
    }
    const sniff = sniffFileType(input.buffer);
    file = { ...sniff, sha256: sha256(input.buffer), size: input.buffer.length };
    kind = sniff.kind === 'unknown' ? kind : sniff.kind;
    if (sniff.kind === 'unknown') ctx.warnings.push('unknown_file_type');
  } else kind = 'text';

  try {
    if (kind === 'text') {
      textForSignals = cleanText(input.text || '');
      const t = parseTextual(textForSignals, { referenceDate: ctx.referenceDate, srcTag: 'message' });
      cands.merge(t.cands);
      ctx.document.text_source = 'message';
    } else if (kind === 'pdf') {
      // ===== المرحلة 3: PDF =====
      const { extractPdfText } = require('../pdf/pdfText');
      let pdf = null;
      try {
        const t0 = Date.now();
        pdf = await extractPdfText(input.buffer, { maxPages: ctx.limits.maxPdfPages });
        ctx.timings.pdf_text = Date.now() - t0;
        file.pageCount = pdf.pageCount;
      } catch (err) {
        ctx.warnings.push(pdf === null && /password/i.test(err.message) ? 'pdf_encrypted' : 'pdf_text_failed');
      }
      const segs = pdf ? pdf.pages.flatMap((p) => p.segments.map((s) => ({ ...s, page: p.page, quality: arabicTextQuality(s.text) }))) : [];
      const pdfUsable = pdf && pdf.charCount >= 25;
      if (pdfUsable) {
        raw.pdf_text = segmentsToText(segs);
        textForSignals = raw.pdf_text;
        const st = parseStructured(segs, { referenceDate: ctx.referenceDate, srcTag: 'pdf_text' });
        pdfCands = st.cands;
        const tx = parseTextual(raw.pdf_text, { referenceDate: ctx.referenceDate, srcTag: 'pdf_lines', baseConf: 0.55 });
        cands.merge(st.cands);
        cands.merge(tx.cands);
        ctx.document.text_source = 'pdf_text';
        ctx.document.text_quality = Number(pdf.quality.toFixed(3));
        ctx.document.dot_repair = pdf.repairStats;
      }
      // OCR للصفحات عند ضعف النص أو غيابه، أو للتحقق من الأسماء غير المكتملة
      const recipName = pdfCands && pdfCands.best('recipient_name');
      const needOcr =
        !pdfUsable ||
        pdf.quality < 0.9 ||
        !pdfCands.has('amount') ||
        (recipName && arabicTextQuality(recipName.value) < 0.97) ||
        input.forceOcr;
      if (needOcr && input.allowOcr !== false) {
        const { renderPdfPages } = require('../pdf/render');
        const t0 = Date.now();
        const pages = await renderPdfPages(input.buffer, { maxPages: ctx.limits.maxOcrPages, dpi: 200 });
        ctx.timings.pdf_render = Date.now() - t0;
        ocrCands = new Candidates();
        const ocrTexts = [];
        for (const pg of pages) {
          const results = await ocrImageVariants(pg.png, ctx, { label: `p${pg.page}`, page: pg.page });
          if (!results[0]) continue;
          ocrTexts.push(results[0].ocr.text);
          ocrCands.merge(results[0].probe.cands, { weight: pdfUsable ? 0.9 : 1 });
          if (results[1]) ocrCands.merge(results[1].probe.cands, { weight: 0.8 });
          ctx.document.ocr_confidence = Number(results[0].ocr.meanConfidence.toFixed(1));
          // PDF بلا طبقة نص (صورة داخل PDF): نفس مرحلة إعادة قراءة سطر المبلغ المستخدمة للصور
          if (!pdfUsable && pg.page === 1) {
            const vals = ocrCands.has('amount') ? ocrCands.all('amount') : [];
            if (!vals.length || vals[0].confidence < 0.85 || vals.length > 1) await readAmountLine(results, ocrCands, ctx);
          }
        }
        raw.ocr_text = ocrTexts.join('\n\f\n');
        const tx = parseTextual(raw.ocr_text, { referenceDate: ctx.referenceDate, srcTag: 'ocr_lines', baseConf: 0.5 });
        ocrCands.merge(tx.cands);
        cands.merge(ocrCands);
        if (pdfCands) crossValidateNames(pdfCands, ocrCands, cands);
        if (!pdfUsable) {
          textForSignals = raw.ocr_text;
          ctx.document.text_source = 'pdf_ocr';
        } else ctx.document.text_source = 'pdf_text+ocr';
      }
      if (input.caption) cands.merge(parseTextual(input.caption, { referenceDate: ctx.referenceDate, srcTag: 'caption', baseConf: 0.4 }).cands);
    } else if (kind === 'image') {
      // ===== المرحلتان 2 و4: تحسين الصورة + OCR متعدد النسخ =====
      const { dHash } = require('../ocr/preprocess');
      file.dhash = await dHash(input.buffer);
      const results = await ocrImageVariants(input.buffer, ctx, { label: 'img' });
      ocrCands = new Candidates();
      if (results[0]) {
        ocrCands.merge(results[0].probe.cands);
        for (const r of results.slice(1)) ocrCands.merge(r.probe.cands, { weight: 0.85 });
        // سطور مصححة الاتجاه، وكل محاولة تصوّت كنص حر أيضًا (الأفضل بوزن كامل) — ضروري لرسائل SMS
        raw.ocr_text = results[0].segments.length ? results[0].segments.map((x) => x.text).join('\n') : results[0].ocr.text;
        results.forEach((r, i) => {
          if (r.tx) ocrCands.merge(r.tx.cands, { weight: i === 0 ? 1 : 0.85 });
        });
        ctx.document.ocr_confidence = Number(results[0].ocr.meanConfidence.toFixed(1));
        ctx.document.best_variant = results[0].variant;
        // المبلغ غير مؤكد (مفقود أو ضعيف أو تتنافس عليه قيم مختلفة): نعيد قراءة سطره وحده
        const amountVals = ocrCands.has('amount') ? ocrCands.all('amount') : [];
        if (!amountVals.length || amountVals[0].confidence < 0.85 || amountVals.length > 1) {
          await readAmountLine(results, ocrCands, ctx);
        }
      }
      cands.merge(ocrCands);
      textForSignals = raw.ocr_text || '';
      ctx.document.text_source = 'ocr';
      if (input.caption) cands.merge(parseTextual(input.caption, { referenceDate: ctx.referenceDate, srcTag: 'caption', baseConf: 0.45 }).cands);
    } else {
      return { ok: false, error: 'unsupported_file', status: 'invalid', review_reasons: ['unsupported_file_type'], file };
    }
  } catch (err) {
    log.error('فشل التفريغ المحلي', err);
    return { ok: false, error: err.message || 'extraction_failed', status: 'failed', review_reasons: ['extraction_error'], file, timings: ctx.timings };
  }

  // ===== المرحلة 5: ملف تعريف البنك =====
  profile = detectProfile(textForSignals);
  if (profile) profile.apply(cands, textForSignals);
  const st = detectStatus(textForSignals);
  if (st && st !== 'completed') cands.add('transaction_status', st, 0.9, 'keywords');
  // نص OCR فقط: كلمة رفض/إلغاء بنقاط مزاحة. تُسجَّل الحالة ويذهب الإيصال للمراجعة (لا يُحتسب ولا يُفقد)
  if (!st && ctx.document.text_source === 'ocr') {
    const sk = detectStatusSkeleton(textForSignals);
    if (sk) {
      cands.add('transaction_status', sk, 0.6, 'keywords_skeleton');
      ctx.document.status_from_skeleton = sk;
    }
  }

  // ===== المرحلة 7: نموذج الرؤية (اختياري وبموافقة صريحة) =====
  let resolved = cands.resolve();
  let visionInfo = null;
  if (input.vision && typeof input.vision.maybeRun === 'function') {
    try {
      visionInfo = await input.vision.maybeRun({ kind, buffer: input.buffer, text: input.text, mime: file && file.mime, resolved, cands });
      if (visionInfo && visionInfo.cands) {
        cands.merge(visionInfo.cands);
        resolved = cands.resolve();
      }
    } catch (err) {
      ctx.warnings.push('vision_failed');
      visionInfo = { used: false, error: err.message };
    }
  }

  // ===== المرحلة 8: التحقق =====
  if (resolved.recipient_name) {
    nameQuality = arabicTextQuality(resolved.recipient_name.value) * Math.min(1, resolved.recipient_name.confidence + 0.15);
  }
  // لقطة فيها أكثر من رسالة بنكية: كل رسالة حوالة مستقلة. الرئيسية = الصادرة الوحيدة (أو الأولى)،
  // والبقية تُعاد في extra_transfers ليُنشأ لكل منها إيصال مستقل.
  const blocks = splitTransferBlocks(textForSignals);
  let extraBlocks = [];
  if (blocks.length >= 2) {
    const parsed = blocks
      .map((b) => ({ ...b, r: parseTextual(b.text, { referenceDate: ctx.referenceDate, srcTag: 'sms_block', baseConf: 0.95 }).cands.resolve() }))
      .filter((b) => b.r.amount);
    if (parsed.length >= 2) {
      const outs = parsed.filter((b) => b.out);
      const main = outs.length === 1 ? outs[0] : parsed[0];
      applyBlock(resolved, main.r, `sms_block:${main.index + 1}/${blocks.length}`);
      ctx.document.transfer_block = { index: main.index, count: blocks.length };
      extraBlocks = parsed.filter((b) => b !== main);
    } else if (parsed.length === 1) {
      applyBlock(resolved, parsed[0].r, `sms_block:${parsed[0].index + 1}/${blocks.length}`);
      ctx.document.transfer_block = { index: parsed[0].index, count: blocks.length };
    }
  }
  if (!resolved.currency && resolved.amount) resolved.currency = { value: 'SAR', confidence: 0.5, source: 'default_sa' };
  // رمز الريال الجديد (⃁) يُقرأ رقمًا قبل المبلغ: إن رأت إحدى القراءات «3 10.00» منفصلين فالبديل «310.00» أثر للرمز لا مبلغ آخر
  riyalGlyphArtifact(resolved.amount);
  // المبلغ لا يساوي الرسوم أو الرصيد
  if (resolved.amount && resolved.fees && resolved.amount.value === resolved.fees.value && resolved.amount.confidence < 0.9) {
    resolved.amount.conflict = true;
  }
  if (!resolved.recipient_account_last4) {
    const l4 = last4Of(resolved.recipient_iban?.value || resolved.recipient_account?.value);
    if (l4) resolved.recipient_account_last4 = { value: l4, confidence: 0.95, source: 'derived' };
  }

  const receiptScore = receiptLikelihood(textForSignals, resolved);
  const isReceipt = receiptScore >= 0.4 || (resolved.amount && (resolved.recipient_name || resolved.recipient_account_last4));

  // ===== المرحلة 9: التصنيف =====
  const cls = classify(resolved, recipients, { nameQuality, settings: input.classificationSettings || {} });
  // المرسل: هل خرجت الحوالة من أحد المسجلين؟ (أدلة قوية فقط)
  const senderCls = classifySender(resolved, recipients);
  const decision = decideStatus({ isReceipt, receiptScore, cls, resolved, warnings: ctx.warnings, statusFromSkeleton: ctx.document.status_from_skeleton || null, senderCategory: senderCls.category });
  // حوالة صادرة من أحد المسجلين لجهة خارجية (مختص، مصروف...) ليست حالة شاذة: «لجهة خارجية» لا «مراجعة»
  if (decision.outgoing) cls.category = 'other';

  const lang = detectLanguage(textForSignals);
  const val = (f) => (resolved[f] ? resolved[f].value : null);
  const amount = val('amount');
  const registry = recipients.find((r) => r.key === cls.category);
  // عند تأكيد الحساب نعرض الاسم الكامل المسجل ونحفظ الاسم المستخرج كما هو
  let recipientName = val('recipient_name');
  if (registry && registry.full_name && ['exact_recipient_iban', 'exact_recipient_account', 'masked_account_with_name'].includes(cls.reason)) {
    recipientName = registry.full_name;
  }
  const record = {
    is_receipt: Boolean(isReceipt),
    sender_name: val('sender_name'),
    recipient_name: recipientName,
    recipient_name_raw: val('recipient_name') || val('recipient_name_masked'),
    recipient_category: cls.category,
    sender_category: senderCls.category,
    amount,
    amount_minor: amount ? toMinorUnits(amount) : null,
    currency: val('currency') || (amount ? 'SAR' : null),
    fees: val('fees'),
    balance: val('balance'),
    transaction_date: val('transaction_date'),
    transaction_time: val('transaction_time'),
    transaction_at: val('transaction_date') ? localToIso(val('transaction_date'), val('transaction_time'), timezone) : null,
    sender_bank: val('sender_bank'),
    recipient_bank: val('recipient_bank'),
    sender_account: val('sender_account'),
    recipient_account: val('recipient_account'),
    sender_iban: val('sender_iban'),
    recipient_iban: val('recipient_iban'),
    sender_account_last4: val('sender_account_last4'),
    recipient_account_last4: val('recipient_account_last4'),
    reference_number: val('reference_number'),
    transaction_type: val('transaction_type'),
    transaction_status: val('transaction_status'),
    description: val('description'),
    classification_reason: cls.reason,
    status: decision.status,
    needs_review: decision.status === 'needs_review',
    review_reasons: decision.reasons,
    suggested_categories: cls.suggestions,
    extraction_method: visionInfo && visionInfo.used ? (visionInfo.mode === 'VISION_ONLY' ? 'vision' : 'hybrid') : 'local',
  };

  // الحوالات الأخرى في نفس اللقطة: سجل مستقل لكل منها
  const extraTransfers = extraBlocks.map((b) => {
    const r2 = {};
    for (const k of ['transaction_date', 'transaction_time', 'sender_bank', 'recipient_bank']) if (resolved[k]) r2[k] = resolved[k];
    applyBlock(r2, b.r, `sms_block:${b.index + 1}/${blocks.length}`);
    if (!r2.currency) r2.currency = { value: 'SAR', confidence: 0.5, source: 'default_sa' };
    // قرينة السياق: حساب هذه الحوالة هو حساب الإرسال في الحوالة الرئيسية المؤكدة لنفس الشخص
    const strongMain = ['exact_recipient_iban', 'exact_recipient_account', 'masked_account_with_name', 'full_name_match'].includes(cls.reason) && cls.status === 'auto_classified';
    const ctxCat = strongMain && r2.recipient_account_last4 && resolved.sender_account_last4 && r2.recipient_account_last4.value === resolved.sender_account_last4.value ? cls.category : null;
    const c2 = classify(r2, recipients, { nameQuality: 1, settings: input.classificationSettings || {}, contextCategory: ctxCat });
    if (ctxCat && !c2.category && !c2.suggestions.length) c2.suggestions = [ctxCat];
    const s2 = classifySender(r2, recipients);
    const d2 = decideStatus({ isReceipt: true, receiptScore: 1, cls: c2, resolved: r2, warnings: [], senderCategory: s2.category });
    if (d2.outgoing) c2.category = 'other';
    const v2 = (f) => (r2[f] ? r2[f].value : null);
    const a2 = v2('amount');
    return {
      block_index: b.index,
      direction: b.out ? 'outgoing' : 'incoming',
      text: b.text.trim(),
      fields: r2,
      record: {
        ...record,
        sender_name: v2('sender_name'),
        recipient_name: v2('recipient_name'),
        recipient_name_raw: v2('recipient_name') || v2('recipient_name_masked'),
        recipient_category: c2.category,
        sender_category: s2.category,
        amount: a2,
        amount_minor: a2 ? toMinorUnits(a2) : null,
        currency: v2('currency') || 'SAR',
        fees: null,
        balance: null,
        transaction_date: v2('transaction_date'),
        transaction_time: v2('transaction_time'),
        transaction_at: v2('transaction_date') ? localToIso(v2('transaction_date'), v2('transaction_time'), timezone) : null,
        sender_account: null,
        recipient_account: v2('recipient_account'),
        sender_iban: null,
        recipient_iban: v2('recipient_iban'),
        sender_account_last4: v2('sender_account_last4'),
        recipient_account_last4: v2('recipient_account_last4'),
        reference_number: null,
        transaction_status: v2('transaction_status'),
        classification_reason: c2.reason,
        status: d2.status,
        needs_review: d2.status === 'needs_review',
        review_reasons: d2.reasons,
        suggested_categories: c2.suggestions,
      },
      classification: c2,
      sender_classification: s2,
    };
  });

  const fieldConfidence = {};
  const fieldSources = {};
  for (const [k, v] of Object.entries(resolved)) {
    fieldConfidence[k] = v.confidence;
    fieldSources[k] = v.source;
  }

  return {
    ok: true,
    engine_version: ENGINE_VERSION,
    file,
    kind,
    is_receipt: Boolean(isReceipt),
    receipt_score: Number(receiptScore.toFixed(3)),
    record,
    fields: resolved,
    field_confidence: fieldConfidence,
    field_sources: fieldSources,
    classification: cls,
    sender_classification: senderCls,
    status: decision.status,
    review_reasons: decision.reasons,
    document: { ...ctx.document, ...lang, bank_profile: profile ? profile.id : null },
    vision: visionInfo ? { used: Boolean(visionInfo.used), model: visionInfo.model || null, reason: visionInfo.reason || null, error: visionInfo.error || null } : { used: false },
    raw,
    warnings: ctx.warnings,
    timings: { ...ctx.timings, total: Date.now() - started },
    display_amount: amount ? formatAmount(amount, record.currency) : null,
    extra_transfers: extraTransfers,
  };
}

module.exports = { extractReceipt, segmentsToText, ENGINE_VERSION, LIMITS, normalizeForMatch, parseAmountReading };
