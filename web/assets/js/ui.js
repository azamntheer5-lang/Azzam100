// عناصر واجهة عامة: نوافذ، تأكيد، إشعارات، نسخ
import { icon } from './icons.js';
import { esc } from './format.js';

const stack = [];

export function openModal({ title, body = '', foot = '', wide = false, onMount, onClose }) {
  const back = document.createElement('div');
  back.className = 'modal-backdrop';
  back.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="modal-head"><h2>${esc(title)}</h2><button class="icon-btn" data-close aria-label="إغلاق">${icon('x')}</button></div>
    <div class="modal-body">${body}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ''}</div>`;
  document.body.appendChild(back);
  document.body.classList.add('scroll-locked');
  const modal = back.querySelector('.modal');
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    back.remove();
    const i = stack.indexOf(close);
    if (i >= 0) stack.splice(i, 1);
    if (!stack.length && !document.querySelector('.viewer')) document.body.classList.remove('scroll-locked');
    if (onClose) onClose();
  };
  stack.push(close);
  back.addEventListener('pointerdown', (e) => {
    if (e.target === back) back.dataset.down = '1';
  });
  back.addEventListener('click', (e) => {
    if (e.target === back && back.dataset.down === '1') close();
    back.dataset.down = '';
  });
  modal.querySelector('[data-close]').addEventListener('click', close);
  if (onMount) onMount(modal, close);
  const first = modal.querySelector('input, select, textarea, button:not([data-close])');
  if (first && window.matchMedia('(pointer: fine)').matches) first.focus({ preventScroll: true });
  return { el: modal, close };
}

export function closeTopModal() {
  const c = stack[stack.length - 1];
  if (c) {
    c();
    return true;
  }
  return false;
}

export function confirmDialog(message, { title = 'تأكيد', okText = 'تأكيد', danger = false, typed = null } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const { el, close } = openModal({
      title,
      body: `<p style="margin:0">${esc(message)}</p>${typed ? `<div class="field"><label>اكتب <b>${esc(typed)}</b> للتأكيد</label><input data-typed autocomplete="off"></div>` : ''}`,
      foot: `<button class="btn" data-no>إلغاء</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-yes ${typed ? 'disabled' : ''}>${esc(okText)}</button>`,
      onClose: () => !done && resolve(false),
    });
    const yes = el.querySelector('[data-yes]');
    if (typed) el.querySelector('[data-typed]').addEventListener('input', (e) => (yes.disabled = e.target.value.trim() !== typed));
    el.querySelector('[data-no]').addEventListener('click', close);
    yes.addEventListener('click', () => {
      done = true;
      resolve(true);
      close();
    });
  });
}

let toastBox = null;
export function toast(message, { action, actionText, ms = 3500 } = {}) {
  if (!toastBox) {
    toastBox = document.createElement('div');
    toastBox.className = 'toasts';
    toastBox.setAttribute('role', 'status');
    toastBox.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastBox);
  }
  const t = document.createElement('div');
  t.className = 'toast';
  t.innerHTML = `<span style="flex:1">${esc(message)}</span>${action ? `<button class="btn btn-sm">${esc(actionText || 'تراجع')}</button>` : ''}`;
  if (action) t.querySelector('button').addEventListener('click', () => {
    action();
    t.remove();
  });
  toastBox.appendChild(t);
  setTimeout(() => t.remove(), action ? ms * 2 : ms);
}

export async function copyText(text) {
  if (text == null || text === '') return;
  try {
    await navigator.clipboard.writeText(String(text));
  } catch {
    const ta = document.createElement('textarea');
    ta.value = String(text);
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast('تم النسخ');
}

// تنبيه صوتي قصير (WebAudio — لا ملفات خارجية)
let audioCtx = null;
export function beep() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.2, audioCtx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.35);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.4);
  } catch {
    /* المتصفح يمنع الصوت قبل تفاعل المستخدم */
  }
}
