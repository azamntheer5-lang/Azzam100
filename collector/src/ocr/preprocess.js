'use strict';

// تحسين الصور قبل OCR باستخدام sharp. الصورة الأصلية لا تُعدّل أبدًا (نعمل على نسخ).
const sharp = require('sharp');

sharp.cache(false);
sharp.concurrency(1);

async function imageInfo(buffer) {
  const img = sharp(buffer, { failOn: 'none' }).rotate();
  const meta = await img.metadata();
  const stats = await img.clone().greyscale().stats();
  const mean = stats.channels?.[0]?.mean ?? 200;
  const stdev = stats.channels?.[0]?.stdev ?? 60;
  // تبديل العرض والارتفاع إذا كانت EXIF تشير إلى دوران 90 درجة
  const rotated = meta.orientation && meta.orientation >= 5;
  return {
    width: rotated ? meta.height : meta.width,
    height: rotated ? meta.width : meta.height,
    format: meta.format,
    pages: meta.pages || 1,
    mean,
    stdev,
    dark: mean < 110,
    lowContrast: stdev < 35,
  };
}

// تقدير زاوية الميلان الصغيرة (±6°) عبر إسقاط الصفوف على نسخة مصغرة ثنائية
// التقدير المعتمد للصور الفاتحة (مجرَّب على إيصالات حقيقية)
async function estimateSkewLegacy(buffer) {
  try {
    const small = await sharp(buffer, { failOn: 'none' }).rotate().greyscale().resize({ width: 500, withoutEnlargement: true }).normalize().png().toBuffer();
    let bestAngle = 0;
    let bestScore = -Infinity;
    for (let a = -6; a <= 6; a += 0.75) {
      const { data, info } = await sharp(small)
        .rotate(a, { background: { r: 255, g: 255, b: 255, alpha: 1 } })
        .threshold(150)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const w = info.width;
      const h = info.height;
      const ch = info.channels;
      const rows = new Float64Array(h);
      for (let y = 0; y < h; y++) {
        let dark = 0;
        for (let x = 0; x < w; x++) if (data[(y * w + x) * ch] < 128) dark++;
        rows[y] = dark;
      }
      let mean = 0;
      for (const r of rows) mean += r;
      mean /= h;
      let v = 0;
      for (const r of rows) v += (r - mean) * (r - mean);
      if (v > bestScore) {
        bestScore = v;
        bestAngle = a;
      }
    }
    return Math.abs(bestAngle) < 0.5 ? 0 : bestAngle;
  } catch (_) {
    return 0;
  }
}

// تقدير الميل بإسقاط الصفوف. في الصور الداكنة نعكس الألوان أولًا حتى نعدّ بكسلات النص لا الخلفية،
// ونتجاهل الحواف (التي تملؤها التدويرة باللون الأبيض)، ولا نقبل زاوية إلا إن تفوقت بوضوح على الصفر
// ولم تكن على حد نطاق البحث (القيمة الحدّية غالبًا أثر جانبي لا ميل حقيقي).
async function estimateSkew(buffer, { dark = false } = {}) {
  try {
    let pipe = sharp(buffer, { failOn: 'none' }).rotate().greyscale();
    if (dark) pipe = pipe.negate({ alpha: false });
    const small = await pipe.resize({ width: 500, withoutEnlargement: true }).normalize().png().toBuffer();
    const MAX = 6;
    const scores = new Map();
    for (let a = -MAX; a <= MAX; a += 0.75) {
      const { data, info } = await sharp(small)
        .rotate(a, { background: { r: 255, g: 255, b: 255, alpha: 1 } })
        .threshold(150)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const w = info.width;
      const h = info.height;
      const ch = info.channels;
      const x0 = Math.floor(w * 0.15);
      const x1 = Math.ceil(w * 0.85);
      const y0 = Math.floor(h * 0.12);
      const y1 = Math.ceil(h * 0.88);
      const rows = [];
      for (let y = y0; y < y1; y++) {
        let n = 0;
        for (let x = x0; x < x1; x++) if (data[(y * w + x) * ch] < 128) n++;
        rows.push(n);
      }
      const mean = rows.reduce((t, r) => t + r, 0) / (rows.length || 1);
      let v = 0;
      for (const r of rows) v += (r - mean) * (r - mean);
      scores.set(a, v / (rows.length || 1));
    }
    let bestAngle = 0;
    let bestScore = -Infinity;
    for (const [a, v] of scores) {
      if (v > bestScore) {
        bestScore = v;
        bestAngle = a;
      }
    }
    const zero = scores.get(0) || 0;
    if (Math.abs(bestAngle) < 0.5) return 0;
    if (Math.abs(bestAngle) >= MAX) return 0;
    if (bestScore < zero * 1.15) return 0;
    return bestAngle;
  } catch (_) {
    return 0;
  }
}

// ينتج نسخًا متعددة للمعالجة؛ يجربها المحرك بالترتيب ويتوقف عند الوصول لجودة كافية
async function buildVariants(buffer, info, { maxWidth = 1700, minWidth = 1200 } = {}) {
  const variants = [];
  const targetWidth = info.width < minWidth ? Math.min(maxWidth, Math.round(info.width * Math.min(2.5, minWidth / info.width + 0.4))) : Math.min(info.width, maxWidth);
  // الصور الفاتحة: التقدير المعتمد سابقًا؛ الداكنة: نعدّ بكسلات النص بعد العكس (وإلا عُدّت الخلفية)
  const skew = info.dark ? await estimateSkew(buffer, { dark: true }) : await estimateSkewLegacy(buffer);
  const base = () => {
    let p = sharp(buffer, { failOn: 'none' }).rotate();
    if (skew) p = p.rotate(skew, { background: { r: 255, g: 255, b: 255, alpha: 1 } });
    return p.flatten({ background: '#ffffff' }).greyscale().resize({ width: targetWidth, kernel: sharp.kernel.lanczos3, withoutEnlargement: false });
  };
  // 0) بسيط: تدرج رمادي وتحجيم معتدل فقط — أفضل نتيجة عمليًا للقطات الشاشة النظيفة
  const plainWidth = Math.max(1100, Math.min(1500, info.width < 1100 ? Math.round(info.width * 1.8) : info.width));
  let plain = sharp(buffer, { failOn: 'none' }).rotate();
  if (skew) plain = plain.rotate(skew, { background: { r: 255, g: 255, b: 255, alpha: 1 } });
  plain = plain.flatten({ background: '#ffffff' }).greyscale();
  // الوضع الداكن (فقاعات الرسائل ولقطات التطبيقات): عكس ثم مدّ التباين وإلا بقي النص رماديًا باهتًا
  if (info.dark) plain = plain.negate({ alpha: false }).normalize();
  variants.push({ name: 'plain', skew, buffer: await plain.resize({ width: plainWidth, kernel: sharp.kernel.lanczos3 }).png().toBuffer() });
  // 1) قياسي: رفع التباين بلطف دون إتلاف النقاط العشرية
  variants.push({ name: 'standard', skew, buffer: await base().normalize().sharpen({ sigma: 0.8 }).png().toBuffer() });
  // 2) الخلفيات الداكنة: عكس الألوان
  if (info.dark) {
    variants.splice(1, 0, { name: 'inverted', skew, buffer: await base().negate({ alpha: false }).normalize().sharpen({ sigma: 0.8 }).png().toBuffer() });
  }
  // 3) إزالة التشويش + تباين أعلى للصور المنخفضة الجودة
  variants.push({
    name: 'denoised',
    skew,
    buffer: await (info.dark ? base().negate({ alpha: false }) : base()).median(3).linear(1.25, -20).normalize().png().toBuffer(),
  });
  // 4) ثنائي (أبيض/أسود) بعتبة متوسطة
  variants.push({
    name: 'binary',
    skew,
    buffer: await (info.dark ? base().negate({ alpha: false }) : base()).normalize().threshold(165).png().toBuffer(),
  });
  return variants;
}

async function rotateBuffer(buffer, angle) {
  return sharp(buffer, { failOn: 'none' }).rotate(angle, { background: '#ffffff' }).png().toBuffer();
}

async function cropRegion(buffer, bbox, pad = 6) {
  const meta = await sharp(buffer).metadata();
  const left = Math.max(0, Math.floor(bbox.x0 - pad));
  const top = Math.max(0, Math.floor(bbox.y0 - pad));
  const width = Math.min(meta.width - left, Math.ceil(bbox.x1 - bbox.x0 + pad * 2));
  const height = Math.min(meta.height - top, Math.ceil(bbox.y1 - bbox.y0 + pad * 2));
  if (width < 4 || height < 4) return null;
  return sharp(buffer).extract({ left, top, width, height }).resize({ height: Math.max(48, height * 2) }).png().toBuffer();
}

// بصمة بصرية (dHash 64-bit) لاكتشاف الصور المتشابهة
async function dHash(buffer) {
  try {
    const { data } = await sharp(buffer, { failOn: 'none' }).rotate().greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
    let bits = '';
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) bits += data[y * 9 + x] > data[y * 9 + x + 1] ? '1' : '0';
    }
    return BigInt('0b' + bits).toString(16).padStart(16, '0');
  } catch (_) {
    return null;
  }
}

function hammingHex(a, b) {
  if (!a || !b) return 64;
  let x = BigInt('0x' + a) ^ BigInt('0x' + b);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

// صورة مصغرة للعرض السريع في الواجهة
async function thumbnail(buffer, width = 360) {
  return sharp(buffer, { failOn: 'none' }).rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();
}

module.exports = { imageInfo, buildVariants, estimateSkew, rotateBuffer, cropRegion, dHash, hammingHex, thumbnail };
