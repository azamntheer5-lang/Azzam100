'use strict';

const { openPdf } = require('./pdfText');

let canvasMod = null;
function getCanvas() {
  if (canvasMod === null) {
    try {
      canvasMod = require('@napi-rs/canvas');
    } catch (_) {
      canvasMod = false;
    }
  }
  return canvasMod || null;
}

class NodeCanvasFactory {
  create(width, height) {
    const { createCanvas } = getCanvas();
    const canvas = createCanvas(Math.max(1, Math.floor(width)), Math.max(1, Math.floor(height)));
    return { canvas, context: canvas.getContext('2d') };
  }
  reset(cc, width, height) {
    cc.canvas.width = Math.max(1, Math.floor(width));
    cc.canvas.height = Math.max(1, Math.floor(height));
  }
  destroy(cc) {
    cc.canvas.width = 0;
    cc.canvas.height = 0;
    cc.canvas = null;
    cc.context = null;
  }
}

// تحويل صفحات PDF إلى صور PNG عالية الدقة (للـ OCR أو للعرض)
// dpi الافتراضي 200 كافٍ لقراءة الأسماء العربية؛ نحدّ أكبر بُعد لتوفير الذاكرة
async function renderPdfPages(buffer, { dpi = 200, maxPages = 3, maxSide = 2400 } = {}) {
  const canvasLib = getCanvas();
  if (!canvasLib) throw new Error('canvas_unavailable');
  const doc = await openPdf(buffer);
  const out = [];
  try {
    const n = Math.min(doc.numPages, maxPages);
    for (let p = 1; p <= n; p++) {
      const page = await doc.getPage(p);
      const base = page.getViewport({ scale: 1 });
      let scale = dpi / 72;
      const longest = Math.max(base.width, base.height) * scale;
      if (longest > maxSide) scale = maxSide / Math.max(base.width, base.height);
      const viewport = page.getViewport({ scale });
      const factory = new NodeCanvasFactory();
      const cc = factory.create(viewport.width, viewport.height);
      cc.context.fillStyle = '#ffffff';
      cc.context.fillRect(0, 0, cc.canvas.width, cc.canvas.height);
      await page.render({ canvasContext: cc.context, viewport, canvasFactory: factory }).promise;
      const png = cc.canvas.toBuffer('image/png');
      out.push({ page: p, png, width: cc.canvas.width, height: cc.canvas.height, scale });
      factory.destroy(cc);
      page.cleanup();
    }
  } finally {
    try {
      await doc.destroy();
    } catch (_) {}
  }
  return out;
}

module.exports = { renderPdfPages };
