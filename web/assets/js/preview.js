// المعاينة الكبيرة: ضغط مطوّل ~450ms، تبقى مفتوحة بعد رفع الإصبع، تكبير بإصبعين وسحب،
// صفحات PDF داخل الموقع عبر PDF.js، قفل تمرير الخلفية، إغلاق بالضغط خارج المستند أو Escape.
import { icon } from './icons.js';

const LONG_PRESS_MS = 450;
const MOVE_CANCEL_PX = 10;
let pdfjsPromise = null;

export function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../vendor/pdf.min.mjs').then((m) => {
      m.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
      return m;
    });
  }
  return pdfjsPromise;
}

export async function renderPdfThumb(url, canvas, width = 240) {
  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({ url, isEvalSupported: false }).promise;
  try {
    const page = await doc.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = (width * (window.devicePixelRatio || 1)) / vp1.width;
    const vp = page.getViewport({ scale });
    canvas.width = vp.width;
    canvas.height = vp.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    return doc.numPages;
  } finally {
    doc.destroy();
  }
}

// ربط الضغط المطوّل بعنصر
export function bindLongPress(el, onLongPress) {
  let timer = null;
  let start = null;
  let fired = false;
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
    el.classList.remove('pressing');
  };
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('dragstart', (e) => e.preventDefault());
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    fired = false;
    start = { x: e.clientX, y: e.clientY };
    el.classList.add('pressing');
    timer = setTimeout(() => {
      timer = null;
      fired = true;
      el.classList.remove('pressing');
      if (navigator.vibrate) navigator.vibrate(12);
      onLongPress({ pointerId: e.pointerId });
    }, LONG_PRESS_MS);
  });
  el.addEventListener('pointermove', (e) => {
    if (!timer || !start) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > MOVE_CANCEL_PX) cancel(); // بدأ التمرير
  });
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
  el.addEventListener('pointerleave', cancel);
  el.addEventListener('click', (e) => {
    if (fired) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
  // لوحة المفاتيح: Enter/Space يفتح المعاينة
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onLongPress({});
    }
  });
}

let current = null;

export function closeViewer() {
  if (!current) return;
  current.destroy();
  current = null;
}

export function isViewerOpen() {
  return Boolean(current);
}

// source: { kind: 'image'|'pdf'|'text', url, text, title }
export async function openViewer(source, { openedByPress = false } = {}) {
  closeViewer();
  const root = document.createElement('div');
  root.className = 'viewer';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'معاينة الإيصال');
  root.innerHTML = `
    <div class="viewer-bar">
      <button class="icon-btn" data-act="close" aria-label="إغلاق">${icon('x')}</button>
      <div class="title"></div>
      <button class="icon-btn" data-act="out" aria-label="تصغير">${icon('zoom-out')}</button>
      <button class="icon-btn" data-act="in" aria-label="تكبير">${icon('zoom-in')}</button>
      <button class="icon-btn" data-act="fit" aria-label="ملاءمة">${icon('maximize')}</button>
    </div>
    <div class="viewer-stage"><div class="viewer-content"></div><div class="viewer-hint">قرّب بإصبعين، اسحب للتنقل، اضغط خارج الإيصال للإغلاق</div></div>`;
  root.querySelector('.title').textContent = source.title || '';
  document.body.appendChild(root);
  const scrollY = window.scrollY;
  document.body.classList.add('scroll-locked');
  const stage = root.querySelector('.viewer-stage');
  const content = root.querySelector('.viewer-content');

  const st = { s: 1, x: 0, y: 0, w: 1, h: 1 };
  const apply = () => {
    content.style.transform = `translate(${st.x}px, ${st.y}px) scale(${st.s})`;
  };
  const fit = () => {
    const r = stage.getBoundingClientRect();
    st.w = content.scrollWidth || 1;
    st.h = content.scrollHeight || 1;
    const s = Math.min((r.width - 24) / st.w, (r.height - 24) / st.h, 2);
    const fitWidth = Math.min((r.width - 24) / st.w, 2);
    // مستند طويل (عدة صفحات): نلائم العرض ونبدأ من الأعلى
    st.s = st.h * fitWidth > r.height * 1.4 ? fitWidth : s;
    st.x = (r.width - st.w * st.s) / 2;
    st.y = st.h * st.s < r.height ? (r.height - st.h * st.s) / 2 : 12;
    apply();
  };
  const zoomAt = (factor, cx, cy) => {
    const ns = Math.min(8, Math.max(0.2, st.s * factor));
    const k = ns / st.s;
    st.x = cx - (cx - st.x) * k;
    st.y = cy - (cy - st.y) * k;
    st.s = ns;
    apply();
  };

  // تحميل المحتوى
  try {
    if (source.kind === 'image') {
      const img = new Image();
      img.alt = 'صورة الإيصال الأصلية';
      img.draggable = false;
      await new Promise((res, rej) => {
        img.onload = res;
        img.onerror = () => rej(new Error('تعذر تحميل الصورة'));
        img.src = source.url;
      });
      content.appendChild(img);
    } else if (source.kind === 'pdf') {
      const pdfjs = await loadPdfjs();
      const doc = await pdfjs.getDocument({ url: source.url, isEvalSupported: false }).promise;
      const pages = Math.min(doc.numPages, 10);
      const target = Math.min(1400, Math.max(700, window.innerWidth * (window.devicePixelRatio || 1)));
      for (let i = 1; i <= pages; i++) {
        const page = await doc.getPage(i);
        const vp1 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: target / vp1.width });
        const c = document.createElement('canvas');
        c.className = 'page';
        c.width = vp.width;
        c.height = vp.height;
        c.style.width = `${Math.round(vp.width / (window.devicePixelRatio || 1))}px`;
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        content.appendChild(c);
        if (i === 1) fit();
      }
      doc.destroy();
    } else {
      const d = document.createElement('div');
      d.className = 'textdoc';
      d.textContent = source.text || '';
      content.appendChild(d);
    }
  } catch (err) {
    const d = document.createElement('div');
    d.className = 'textdoc';
    d.textContent = `تعذر عرض الملف: ${err.message}`;
    content.appendChild(d);
  }
  fit();

  // الإيماءات
  const pointers = new Map();
  let pinch = null;
  let pan = null;
  let tap = null;
  let ignoreUntilDown = openedByPress; // رفع الإصبع بعد الضغط المطوّل لا يغلق المعاينة
  let lastTap = 0;

  const onDown = (e) => {
    ignoreUntilDown = false;
    stage.setPointerCapture && stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      pan = { x: e.clientX, y: e.clientY, sx: st.x, sy: st.y };
      tap = { x: e.clientX, y: e.clientY, t: Date.now(), target: e.target };
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), s: st.s, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, sx: st.x, sy: st.y };
      tap = null;
      pan = null;
    }
  };
  const onMove = (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const r = stage.getBoundingClientRect();
    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const ns = Math.min(8, Math.max(0.2, pinch.s * (d / pinch.d)));
      const cx = (a.x + b.x) / 2 - r.left;
      const cy = (a.y + b.y) / 2 - r.top;
      const k = ns / pinch.s;
      st.x = cx - (pinch.cx - r.left - pinch.sx) * k;
      st.y = cy - (pinch.cy - r.top - pinch.sy) * k;
      st.s = ns;
      apply();
    } else if (pan) {
      st.x = pan.sx + (e.clientX - pan.x);
      st.y = pan.sy + (e.clientY - pan.y);
      if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 8) tap = null;
      apply();
    }
  };
  const onUp = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) {
      const [p] = [...pointers.values()];
      pan = { x: p.x, y: p.y, sx: st.x, sy: st.y };
    }
    if (pointers.size === 0) pan = null;
    if (ignoreUntilDown || !tap || e.type === 'pointercancel') return;
    if (Date.now() - tap.t > 500) return;
    // نقرة: داخل الإيصال = لا شيء (أو تكبير مزدوج)، خارجه = إغلاق
    const cr = content.getBoundingClientRect();
    const inside = e.clientX >= cr.left && e.clientX <= cr.right && e.clientY >= cr.top && e.clientY <= cr.bottom;
    if (!inside) return closeViewer();
    const now = Date.now();
    if (now - lastTap < 300) {
      const r = stage.getBoundingClientRect();
      zoomAt(st.s < 1.5 ? 2 : 0.5, e.clientX - r.left, e.clientY - r.top);
      lastTap = 0;
    } else lastTap = now;
    tap = null;
  };
  const onWheel = (e) => {
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    if (e.ctrlKey || Math.abs(e.deltaY) < 40) zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
    else {
      st.y -= e.deltaY;
      st.x -= e.deltaX;
      apply();
    }
  };
  const onKey = (e) => {
    if (e.key === 'Escape') closeViewer();
    if (e.key === '+' || e.key === '=') zoomAt(1.25, stage.clientWidth / 2, stage.clientHeight / 2);
    if (e.key === '-') zoomAt(0.8, stage.clientWidth / 2, stage.clientHeight / 2);
  };
  const block = (e) => e.preventDefault();
  stage.addEventListener('pointerdown', onDown);
  stage.addEventListener('pointermove', onMove);
  stage.addEventListener('pointerup', onUp);
  stage.addEventListener('pointercancel', onUp);
  stage.addEventListener('wheel', onWheel, { passive: false });
  root.addEventListener('contextmenu', block);
  root.addEventListener('touchmove', block, { passive: false });
  document.addEventListener('keydown', onKey);
  const onResize = () => fit();
  window.addEventListener('resize', onResize);
  root.querySelector('[data-act="close"]').addEventListener('click', () => closeViewer());
  root.querySelector('[data-act="in"]').addEventListener('click', () => zoomAt(1.3, stage.clientWidth / 2, stage.clientHeight / 2));
  root.querySelector('[data-act="out"]').addEventListener('click', () => zoomAt(1 / 1.3, stage.clientWidth / 2, stage.clientHeight / 2));
  root.querySelector('[data-act="fit"]').addEventListener('click', fit);
  root.querySelector('[data-act="close"]').focus({ preventScroll: true });

  current = {
    root,
    destroy() {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      root.remove();
      document.body.classList.remove('scroll-locked');
      window.scrollTo(0, scrollY);
    },
  };
  return current;
}
