'use strict';

// إدارة محرك Tesseract (عربي + إنجليزي) بعامل واحد يعاد استخدامه ويُغلق بعد الخمول لتوفير ذاكرة Render.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLogger } = require('../utils/logger');

const log = createLogger('ocr');
let Tesseract = null;
try {
  Tesseract = require('tesseract.js');
} catch (_) {
  Tesseract = null;
}

const IDLE_MS = Number(process.env.OCR_IDLE_MS || 4 * 60 * 1000);
let worker = null;
let workerLangs = null;
let idleTimer = null;
let chain = Promise.resolve();

function prepareLangDir() {
  const dir = path.join(os.tmpdir(), 'receipts-tessdata');
  fs.mkdirSync(dir, { recursive: true });
  for (const lang of ['ara', 'eng']) {
    const dest = path.join(dir, `${lang}.traineddata.gz`);
    if (fs.existsSync(dest)) continue;
    try {
      const pkgDir = path.dirname(require.resolve(`@tesseract.js-data/${lang}/package.json`));
      const src = path.join(pkgDir, '4.0.0_best_int', `${lang}.traineddata.gz`);
      fs.copyFileSync(src, dest);
    } catch (err) {
      log.warn(`لم يتم العثور على بيانات اللغة ${lang} محليًا؛ سيُحمّل من الإنترنت`, err.message);
      return null;
    }
  }
  return dir;
}

async function getWorker(langs = 'ara+eng') {
  if (!Tesseract) throw new Error('tesseract_unavailable');
  if (worker && workerLangs === langs) return worker;
  if (worker) await terminate();
  const langPath = prepareLangDir();
  const opts = { logger: () => {}, cachePath: path.join(os.tmpdir(), 'tesseract-cache') };
  if (langPath) {
    opts.langPath = langPath;
    opts.gzip = true;
  }
  worker = await Tesseract.createWorker(langs.split('+'), 1, opts);
  workerLangs = langs;
  return worker;
}

function armIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    terminate().catch(() => {});
  }, IDLE_MS);
  if (idleTimer.unref) idleTimer.unref();
}

async function terminate() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  const w = worker;
  worker = null;
  workerLangs = null;
  if (w) {
    try {
      await w.terminate();
    } catch (_) {}
  }
}

const AR = /[\u0600-\u06FF]/;
function orderWords(words) {
  const ar = words.filter((w) => AR.test(w.text)).length;
  const lat = words.length - ar;
  if (ar < lat) return [...words].sort((a, b) => a.bbox.x0 - b.bbox.x0);
  const desc = [...words].sort((a, b) => b.bbox.x1 - a.bbox.x1);
  const out = [];
  let i = 0;
  while (i < desc.length) {
    if (AR.test(desc[i].text)) {
      out.push(desc[i]);
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < desc.length && !AR.test(desc[j + 1].text)) j++;
    out.push(...desc.slice(i, j + 1).reverse());
    i = j + 1;
  }
  return out;
}

// تحويل نتيجة Tesseract إلى مقاطع (نص + إحداثيات) مشابهة لمخرجات PDF
function toSegments(data) {
  const segments = [];
  const words = [];
  for (const block of data.blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const lw = (line.words || []).filter((w) => w.text && w.text.trim());
        if (!lw.length) continue;
        const lineH = Math.max(8, line.bbox.y1 - line.bbox.y0);
        // تقسيم السطر إلى مقاطع حسب الفجوات الأفقية الكبيرة (الأعمدة)
        const byX = [...lw].sort((a, b) => a.bbox.x0 - b.bbox.x0);
        const groups = [];
        for (const w of byX) {
          const g = groups[groups.length - 1];
          if (g && w.bbox.x0 - g.x1 <= lineH * 1.6) {
            g.words.push(w);
            g.x1 = Math.max(g.x1, w.bbox.x1);
          } else groups.push({ words: [w], x0: w.bbox.x0, x1: w.bbox.x1 });
        }
        for (const g of groups) {
          // ترتيب القراءة حسب المواقع: العربي من اليمين لليسار، مع إبقاء المقاطع اللاتينية/الرقمية بترتيبها
          const ordered = orderWords(g.words);
          const text = ordered.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
          const conf = ordered.reduce((a, w) => a + (w.confidence || 0), 0) / ordered.length;
          const y0 = Math.min(...ordered.map((w) => w.bbox.y0));
          const y1 = Math.max(...ordered.map((w) => w.bbox.y1));
          segments.push({ text, bbox: { x0: g.x0, x1: g.x1, y0, y1 }, fontSize: y1 - y0, confidence: conf, source: 'ocr' });
        }
        for (const w of lw) words.push({ text: w.text, confidence: w.confidence, bbox: w.bbox });
      }
    }
  }
  return { segments, words };
}

// تشغيل OCR على صورة (Buffer) — بالتتابع عبر طابور واحد
function recognize(buffer, { langs = 'ara+eng', psm = '3', whitelist = null } = {}) {
  const job = chain.then(async () => {
    const w = await getWorker(langs);
    await w.setParameters({
      tessedit_pageseg_mode: String(psm),
      preserve_interword_spaces: '1',
      user_defined_dpi: '300',
      tessedit_char_whitelist: whitelist || '',
    });
    const started = Date.now();
    const { data } = await w.recognize(buffer, {}, { blocks: true, text: true });
    armIdle();
    const { segments, words } = toSegments(data);
    const confs = words.map((x) => x.confidence || 0);
    return {
      text: (data.text || '').trim(),
      segments,
      words,
      meanConfidence: confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : 0,
      ms: Date.now() - started,
    };
  });
  chain = job.catch(() => {});
  return job;
}

// قراءة منطقة صغيرة كأرقام فقط (مبالغ/حسابات)
async function recognizeDigits(buffer) {
  return recognize(buffer, { psm: '7', whitelist: '0123456789.,*SA ' });
}

module.exports = { recognize, recognizeDigits, terminate, available: () => Boolean(Tesseract) };
