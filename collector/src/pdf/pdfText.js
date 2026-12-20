'use strict';

const path = require('path');
const { attachMarkers, calibrate, decodeGlyph, ARABIC_RE } = require('./dotRepair');
const { arabicTextQuality, cleanText } = require('../utils/text');

let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));
const STANDARD_FONTS = path.join(PDFJS_DIR, 'standard_fonts') + path.sep;
const CMAPS = path.join(PDFJS_DIR, 'cmaps') + path.sep;

async function openPdf(buffer) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(buffer.buffer ? buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) : buffer);
  const task = pdfjs.getDocument({
    data,
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false,
    standardFontDataUrl: STANDARD_FONTS,
    cMapUrl: CMAPS,
    cMapPacked: true,
    verbosity: 0,
  });
  return task.promise;
}

const LTR_RE = /[A-Za-z0-9]/;

function isLtrChar(ch) {
  return LTR_RE.test(ch);
}

// تكوين نص منطقي من حروف مرتبة مكانيًا مع احترام اتجاه المقاطع (أرقام وإنجليزي داخل عربي)
function composeSegment(glyphs, fontSize) {
  const arabicCount = glyphs.filter((g) => ARABIC_RE.test(g.text)).length;
  const latinCount = glyphs.filter((g) => isLtrChar(g.text)).length;
  const rtl = arabicCount >= latinCount && arabicCount > 0;
  const solid = glyphs.filter((g) => g.text !== ' ');
  // المسافة الصريحة تُعتمد فقط إذا كانت هناك فجوة فعلية بين الحرفين المجاورين (وإلا فهي أثر جانبي لرسم النقاط)
  const kept = glyphs.filter((g) => {
    if (g.text !== ' ') return true;
    const cx = (g.x0 + g.x1) / 2;
    const left = solid.filter((o) => o.x1 <= cx + 0.6).sort((a, b) => b.x1 - a.x1)[0];
    const right = solid.filter((o) => o.x0 >= cx - 0.6).sort((a, b) => a.x0 - b.x0)[0];
    if (!left || !right) return false;
    return right.x0 - left.x1 > 1.2;
  });
  const sorted = [...kept].sort((a, b) => (rtl ? b.x0 - a.x0 : a.x0 - b.x0));
  const gapSpace = Math.max(3, fontSize * 0.5);
  // إدراج المسافات حسب الفجوات المكانية
  const seq = [];
  for (let i = 0; i < sorted.length; i++) {
    const g = sorted[i];
    if (i > 0) {
      const p = sorted[i - 1];
      const gap = rtl ? p.x0 - g.x1 : g.x0 - p.x1;
      if (gap > gapSpace && g.text !== ' ' && p.text !== ' ') seq.push({ text: ' ', x0: g.x1, x1: g.x1 });
    }
    seq.push(g);
  }
  if (!rtl) {
    // نص لاتيني غالب: نعكس المقاطع العربية الداخلية فقط
    return reverseRuns(seq, (t) => ARABIC_RE.test(t)).map((g) => g.text).join('');
  }
  return reverseRuns(seq, (t) => isLtrChar(t) || /[.,:\/\-*%#+]/.test(t)).map((g) => g.text).join('');
}

// يعكس ترتيب كل مقطع متصل تحقق عناصره الشرط (مع السماح بمسافات داخلية بين عناصره)
function reverseRuns(seq, pred) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    if (!pred(seq[i].text)) {
      out.push(seq[i]);
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < seq.length && (pred(seq[j + 1].text) || (seq[j + 1].text === ' ' && j + 2 < seq.length && pred(seq[j + 2].text)))) j++;
    out.push(...seq.slice(i, j + 1).reverse());
    i = j + 1;
  }
  return out;
}

function groupLines(items) {
  const sorted = [...items].sort((a, b) => b.y - a.y);
  const lines = [];
  for (const it of sorted) {
    const tol = Math.max(2, Math.min(it.h || 10, 20) * 0.3);
    let line = lines.find((l) => Math.abs(l.y - it.y) <= tol);
    if (!line) {
      line = { y: it.y, h: it.h || 10, items: [] };
      lines.push(line);
    }
    line.items.push(it);
    if (it.h > line.h && it.str.trim()) line.h = it.h;
  }
  return lines.sort((a, b) => b.y - a.y);
}

// استخراج نص كل صفحة مع المواضع ثم ترميم النقاط
async function extractPdfText(buffer, { maxPages = 5 } = {}) {
  const doc = await openPdf(buffer);
  const pageCount = doc.numPages;
  const pages = [];
  const repairStats = { repaired: 0, guessed: 0, unresolved: 0, orphanMarkers: 0 };
  try {
    for (let p = 1; p <= Math.min(pageCount, maxPages); p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent({ disableNormalization: true });
      const items = [];
      for (const it of tc.items) {
        if (!it.str) continue;
        const [a, , , d, e, f] = it.transform;
        const hh = it.height || Math.abs(d) || Math.abs(a) || 10;
        // مسافات صفرية العرض (أثر جانبي لرسم النقاط) أو عريضة جدًا (تجسير بين أعمدة) لا تمثل مسافة كلمة
        if (!it.str.trim() && (it.width < 0.1 || it.width > hh * 0.6)) continue;
        items.push({
          str: it.str,
          x: e,
          y: f,
          w: it.width,
          h: it.height || Math.abs(d) || Math.abs(a) || 10,
          font: it.fontName,
          dir: it.dir,
        });
      }
      const lines = groupLines(items);
      const glyphLines = lines.map((l) => attachMarkers(l.items));
      pages.push({ page: p, width: vp.width, height: vp.height, lines, glyphLines });
      page.cleanup();
    }
    // معايرة نوع النقاط على مستوى المستند كله
    const calib = calibrate(pages.flatMap((pg) => pg.glyphLines));
    for (const pg of pages) {
      pg.outLines = [];
      pg.glyphLines.forEach((glyphs, idx) => {
        const line = pg.lines[idx];
        const decoded = glyphs.map((g) => ({ text: decodeGlyph(g, calib, repairStats), x0: g.x0, x1: g.x1 }));
        // تقسيم السطر إلى مقاطع حسب الفجوات الأفقية الكبيرة
        const byX = decoded.filter((g) => g.text !== '').sort((a, b) => a.x0 - b.x0);
        const segs = [];
        const bigGap = Math.max(10, line.h * 1.1);
        const scriptOf = (t) => (ARABIC_RE.test(t) ? 'ar' : /[A-Za-z]/.test(t) ? 'en' : null);
        for (const g of byX) {
          const last = segs[segs.length - 1];
          const gap = last ? g.x0 - last.x1 : Infinity;
          const sc = scriptOf(g.text);
          // فصل المقطع عند تغيّر اللغة مع وجود فجوة واضحة (مثل: alrajhi bank beneficiary | لمستفيد مصرف الراجحي)
          const scriptBreak = last && sc && last.script && sc !== last.script && gap > line.h * 0.3;
          if (last && gap <= bigGap && !scriptBreak) {
            if (sc) last.script = sc;
            last.glyphs.push(g);
            last.x1 = Math.max(last.x1, g.x1);
          } else if (g.text.trim()) {
            segs.push({ glyphs: [g], x0: g.x0, x1: g.x1, script: scriptOf(g.text) });
          }
        }
        const top = pg.height - line.y - line.h;
        for (const s of segs) {
          const text = cleanText(composeSegment(s.glyphs, line.h));
          if (!text) continue;
          pg.outLines.push({
            text,
            bbox: { x0: s.x0, x1: s.x1, y0: Math.max(0, top), y1: Math.max(0, top) + line.h },
            fontSize: line.h,
            source: 'pdf_text',
          });
        }
      });
      delete pg.glyphLines;
      delete pg.lines;
    }
  } finally {
    try {
      await doc.destroy();
    } catch (_) {}
  }
  const allText = pages.flatMap((p) => p.outLines.map((l) => l.text)).join('\n');
  return {
    pageCount,
    pages: pages.map((p) => ({ page: p.page, width: p.width, height: p.height, segments: p.outLines })),
    text: allText,
    quality: allText.trim() ? arabicTextQuality(allText) : 0,
    charCount: allText.replace(/\s/g, '').length,
    repairStats,
  };
}

module.exports = { extractPdfText, openPdf, loadPdfjs };
