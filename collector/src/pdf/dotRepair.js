'use strict';

// ترميم الحروف العربية في ملفات PDF التي تُرسم فيها النقاط كمحارف منفصلة
// (مثل إيصالات الراجحي: «ٮ» + «$» = «ب»، «ڡ» + «0» = «ف»).
// تعتمد الطريقة على موضع كل نقطة (إحداثي x) لربطها بالحرف الذي تقع داخله،
// ثم تحديد نوع النقطة (فوق/تحت، واحدة/اثنتان/ثلاث) بالمعايرة من الحروف التي لها احتمال واحد،
// مع خريطة افتراضية مستخلصة من خطوط هذه الإيصالات.

// شكل الحرف بلا نقاط -> الحرف حسب نوع النقطة
const DOT_RULES = {
  'ٮ': { above1: 'ن', above2: 'ت', above3: 'ث', below1: 'ب', below2: 'ي' },
  'ى': { below2: 'ي', above1: 'ن' },
  'ں': { above1: 'ن' },
  'ح': { below1: 'ج', above1: 'خ' },
  'ر': { above1: 'ز' },
  'د': { above1: 'ذ' },
  'س': { above3: 'ش', above1: 'ش', above2: 'ش' },
  'ص': { above1: 'ض' },
  'ط': { above1: 'ظ' },
  'ع': { above1: 'غ' },
  'ڡ': { above1: 'ف', above2: 'ق' },
  'ٯ': { above2: 'ق', above1: 'ف' },
  'ه': { above2: 'ة' },
};

// الخريطة الافتراضية (أُخذت من تحليل خطوط إيصالات الراجحي الحقيقية) وتُعدَّل بالمعايرة لكل ملف
const DEFAULT_MARKER_CLASS = {
  '0': 'above1',
  C: 'above1',
  '3': 'above1',
  '2': 'above2',
  '%': 'above2',
  '$': 'below1',
  '+': 'below1',
  '.': 'below2',
  ',': 'below2',
  '!': 'below2',
};

const ARABIC_RE = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const MARKER_CHAR_RE = /^[!-~]$/;

function baseOf(ch) {
  try {
    return ch.normalize('NFKC');
  } catch (_) {
    return ch;
  }
}

function isMarkerItem(item) {
  return item.str && item.str.length === 1 && MARKER_CHAR_RE.test(item.str) && item.str !== ' ' && item.str !== '*' && Math.abs(item.w) < 0.6;
}

// يفكك عناصر PDF إلى «محارف» مع مواضع تقريبية، ويضع العلامات المضمنة داخل النص كعلامات للحرف السابق
// أشكال الحروف التي قد ترسم نقاطها كمحارف منفصلة
const DOTTABLE_RE = /[\u066E\u06A1\u066F\u06BA\u0649\u062D\u0631\u062F\u0633\u0635\u0637\u0639\u0647\uFE8F-\uFE92\uFEEF-\uFEF0\uFEA1-\uFEA4\uFEAD\uFEAE\uFEA9\uFEAA\uFEB1-\uFEB4\uFEB9-\uFEBC\uFEC1-\uFEC4\uFEC9-\uFECC\uFEE9-\uFEEC]/;
const INLINE_MARKERS = new Set(Object.keys({ '0': 1, C: 1, '3': 1, '2': 1, '%': 1, $: 1, '+': 1, '.': 1, ',': 1, '!': 1 }));

function explodeItem(item) {
  const chars = [...item.str];
  const glyphs = [];
  const markers = [];
  const n = chars.length;
  // العلامات المضمنة لا تشغل عرضًا: نحسب الخطوة على الحروف الحقيقية فقط
  let visible = 0;
  for (let i = 0; i < n; i++) {
    const isInline = i > 0 && INLINE_MARKERS.has(chars[i]) && DOTTABLE_RE.test(chars[i - 1]);
    if (!isInline) visible += 1;
  }
  const step = visible ? item.w / visible : 0;
  let pos = 0;
  const isRtl = item.dir === 'rtl' || ARABIC_RE.test(item.str);
  for (let i = 0; i < n; i++) {
    const ch = chars[i];
    const prev = glyphs[glyphs.length - 1];
    if (INLINE_MARKERS.has(ch) && prev && DOTTABLE_RE.test(prev.ch) && isRtl && n > 1) {
      // علامة مضمنة: تتبع الحرف الذي تخصه في الترتيب المنطقي
      prev.inlineMarkers.push(ch);
      continue;
    }
    // الموضع: في النص RTL يبدأ الحرف الأول من اليمين
    const x0 = isRtl ? item.x + item.w - (pos + 1) * step : item.x + pos * step;
    pos += 1;
    glyphs.push({ ch, x0, x1: x0 + step, y: item.y, font: item.font, inlineMarkers: [], markers: [] });
  }
  return { glyphs, markers };
}

// يربط علامات النقاط الصفرية العرض بالحرف الذي تقع داخله
function attachMarkers(lineItems) {
  const glyphs = [];
  const markers = [];
  for (const it of lineItems) {
    if (isMarkerItem(it)) {
      markers.push({ ch: it.str, x: it.x, font: it.font });
      continue;
    }
    glyphs.push(...explodeItem(it).glyphs);
  }
  for (const mk of markers) {
    let best = null;
    let bestD = Infinity;
    for (const g of glyphs) {
      if (!ARABIC_RE.test(g.ch)) continue;
      // موضع العلامة يقع دائمًا عند بداية رسم الحرف أو داخله (x0 <= x < x1)
      const inside = mk.x >= g.x0 - 0.15 && mk.x < g.x1 - 0.15;
      const d = inside ? 0 : Math.min(Math.abs(mk.x - g.x0), Math.abs(mk.x - g.x1)) + 0.2;
      // نفضّل الحروف بلا نقاط (ٮ ڡ ى ح ...) عند التساوي
      const needs = DOT_RULES[baseOf(g.ch)] ? 0 : 0.6;
      if (d + needs < bestD) {
        bestD = d + needs;
        best = g;
      }
    }
    if (best && bestD <= 2.5) best.markers.push(mk.ch);
  }
  return glyphs;
}

// معايرة: الحروف التي لها احتمال وحيد تكشف نوع العلامة
function calibrate(glyphsByLine) {
  const votes = {};
  for (const glyphs of glyphsByLine) {
    for (const g of glyphs) {
      const marks = [...g.inlineMarkers, ...g.markers];
      if (marks.length !== 1) continue;
      const base = baseOf(g.ch);
      const rules = DOT_RULES[base];
      if (!rules) continue;
      const classes = Object.keys(rules);
      // حروف بشكل واحد للنقاط (ر، ع، د، ص، ط، ه، ى)
      if (['ر', 'ع', 'د', 'ص', 'ط'].includes(base)) {
        const k = `${g.font}|${marks[0]}`;
        votes[k] = votes[k] || {};
        votes[k].above1 = (votes[k].above1 || 0) + 1;
      } else if (base === 'ى') {
        const k = `${g.font}|${marks[0]}`;
        votes[k] = votes[k] || {};
        votes[k].below2 = (votes[k].below2 || 0) + 1;
      } else if (classes.length === 1) {
        const k = `${g.font}|${marks[0]}`;
        votes[k] = votes[k] || {};
        votes[k][classes[0]] = (votes[k][classes[0]] || 0) + 1;
      }
    }
  }
  const map = {};
  for (const [k, v] of Object.entries(votes)) {
    const ranked = Object.entries(v).sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((acc, [, n]) => acc + n, 0);
    const [cls, n] = ranked[0] || [];
    // نعتمد المعايرة فقط عند وجود دليلين على الأقل واتفاق واضح، وإلا نستخدم الخريطة الافتراضية
    if (cls && n >= 2 && n / total >= 0.75) map[k] = cls;
  }
  return map;
}

function decodeGlyph(g, calib, stats) {
  const marks = [...g.inlineMarkers, ...g.markers];
  const base = baseOf(g.ch);
  if (!marks.length) {
    if (DOT_RULES[base] && /[ٮڡٯں]/.test(base)) stats.unresolved += 1;
    return base;
  }
  const rules = DOT_RULES[base];
  if (!rules) {
    stats.orphanMarkers += marks.length;
    return base; // علامة على حرف لا يحتاج نقاطًا (مثل الشكل المنقوط أصلًا) — نتجاهلها
  }
  const mk = marks[0];
  const cls = calib[`${g.font}|${mk}`] || DEFAULT_MARKER_CLASS[mk];
  if (cls && rules[cls]) {
    stats.repaired += 1;
    return rules[cls];
  }
  // علامة غير معروفة: نختار الاحتمال الأشهر للحرف
  const fallbackOrder = ['below2', 'below1', 'above1', 'above2', 'above3'];
  for (const c of fallbackOrder) {
    if (rules[c]) {
      stats.guessed += 1;
      return rules[c];
    }
  }
  return base;
}

function debugCalibration(glyphsByLine) { return calibrate(glyphsByLine); }

module.exports = { debugCalibration, DOT_RULES, DEFAULT_MARKER_CLASS, attachMarkers, calibrate, decodeGlyph, isMarkerItem, ARABIC_RE };
