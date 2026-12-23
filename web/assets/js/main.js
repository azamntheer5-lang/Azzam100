// لوحة «إدارة الحوالات» — v4
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, COLLECTOR_URL, BUCKET } from './config.js';
import { icon } from './icons.js?v=5.0';
import { esc, maskAccount, CATEGORY_LABELS, STATUS_LABELS, TX_STATUS, REASONS, FIELD_LABELS, sourceLabel, fmtDateTime, fmtDate, timeAgo, amountText, toCsv, NA, UNCLEAR } from './format.js?v=5.0';
import { RECIPIENT_KEYS, PERIODS, lastResets, formatMinor, isCountable, minorOf, categoryStats } from './totals.js?v=5.0';
import { isCountableSent, directionTotal, resetKey, sentGroups, bucketTotals, payeeKeyOf, BUCKETS, PURPOSE_LABELS, KIND_LABELS } from './people.js?v=5.0';
import { openModal, confirmDialog, toast, copyText, beep, closeTopModal } from './ui.js';
import { bindLongPress, openViewer, closeViewer, isViewerOpen, renderPdfThumb } from './preview.js';

// ===== الاتصال بالخلفية =====
const TEST = window.__TEST_BACKEND__ || null; // يُحقن فقط في اختبارات Playwright
const sb = TEST ? TEST.client : window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
const collectorUrl = TEST ? TEST.collectorUrl : COLLECTOR_URL;

const LIST_COLUMNS =
  'id,message_id,receipt_type,status,legacy,sender_name,recipient_name,recipient_name_raw,recipient_category,classification_reason,needs_review,review_reasons,suggested_categories,amount,amount_minor,currency_code,fees,balance,transaction_date,transaction_time,transaction_at,received_at,created_at,sender_bank,recipient_bank,recipient_account,recipient_iban,recipient_account_last4,sender_account_last4,reference_number,transaction_type,transaction_status,field_confidence,field_sources,manual_fields,excluded_from_totals,deleted_at,duplicate_of,duplicate_reason,file_path,mime_type,page_count,proposed_at,acknowledged_at,raw_text,extraction_method,quality_score,updated_at';
// أعمدة v5 (بعد ترحيل 002): إن لم تكن موجودة تعمل اللوحة كما كانت
const V5_COLUMNS = ',sender_category,note,note_source,note_at,note_history,purpose,sender_iban,sender_account';
function listColumns() {
  return S.v5 ? LIST_COLUMNS + V5_COLUMNS : LIST_COLUMNS;
}

const S = {
  session: null,
  receipts: [],
  recipients: [],
  accounts: [],
  resets: [],
  settings: { timezone: 'Asia/Riyadh', week_start: 0, late_receipt_policy: 'received_date', vision_enabled: false },
  system: {},
  realtime: 'connecting',
  lastSync: null,
  selected: null, // مفتاح شخص | other | review | null (الكل)
  dir: 'received', // received | sent — للشخص المختار
  bucket: null, // specialist | expense | team | other — تفصيل المرسلة (للمدير المالي)
  payee: null, // مفتاح الجهة المستلمة المختارة
  payees: [],
  v5: true,
  filters: { q: '', from: '', to: '', bank: '', type: '', status: '', sort: 'received_desc', showFilters: false },
  limit: 30,
  prefs: JSON.parse(localStorage.getItem('prefs.v4') || '{}'),
};
const signed = new Map(); // path -> { url, exp }
const notified = new Set(JSON.parse(localStorage.getItem('notified.v4') || '[]'));

function savePrefs() {
  localStorage.setItem('prefs.v4', JSON.stringify(S.prefs));
}
function tz() {
  return S.settings.timezone || 'Asia/Riyadh';
}
function totalsOpts() {
  return { now: new Date(), timeZone: tz(), weekStart: Number(S.settings.week_start ?? 0), resets: lastResets(S.resets), policy: S.settings.late_receipt_policy || 'received_date' };
}
// الأشخاص المسجلون (الفريق + المدير المالي) من قاعدة البيانات، لا قائمة ثابتة
function peopleKeys() {
  const act = S.recipients.filter((r) => r.is_active !== false).map((r) => r.key);
  return act.length ? act : RECIPIENT_KEYS;
}
function isManager(key) {
  const r = S.recipients.find((x) => x.key === key);
  return Boolean(r && r.role === 'manager');
}
function memberKeys() {
  return peopleKeys().filter((k) => !isManager(k));
}
function payeesMap() {
  return Object.fromEntries(S.payees.map((p) => [p.key, p]));
}
function recipientLabel(key) {
  const r = S.recipients.find((x) => x.key === key);
  return (r && r.display_name) || CATEGORY_LABELS[key] || key || UNCLEAR;
}

// ===== الثيم =====
function applyTheme() {
  const t = S.prefs.theme || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = t;
}
applyTheme();

// ===== واجهة الخادم (Render) =====
async function api(path, body) {
  const token = S.session && S.session.access_token;
  const res = await fetch(`${collectorUrl}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

// ===== تحميل البيانات =====
async function q(promise, what) {
  const { data, error } = await promise;
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
}

async function loadAll() {
  const [receipts, recipients, accounts, resets, settings, system, payees] = await Promise.all([
    loadReceipts(),
    q(sb.from('recipients').select('*').order('sort_order'), 'recipients'),
    q(sb.from('recipient_accounts').select('*').order('created_at'), 'recipient_accounts'),
    q(sb.from('period_resets').select('*').order('reset_at', { ascending: false }).limit(500), 'period_resets'),
    q(sb.from('app_settings').select('key,value,updated_by'), 'app_settings'),
    q(sb.from('system_status').select('*'), 'system_status'),
    sb.from('payees').select('*').then((r) => (r.error ? [] : r.data || [])),
  ]);
  S.payees = payees;
  S.receipts = receipts;
  S.recipients = recipients;
  S.accounts = accounts;
  S.resets = resets;
  for (const r of settings) {
    // القيمة التي زرعها الترحيل (بلا updated_by) ليست اختيارًا من المالك: نبقي الافتراضي (وقت الوصول)
    if (r.key === 'late_receipt_policy' && !r.updated_by) continue;
    S.settings[r.key] = r.value;
  }
  for (const r of system) S.system[r.id] = { ...r.data, updated_at: r.updated_at };
  S.lastSync = new Date().toISOString();
}

async function loadReceipts() {
  const { data, error } = await sb.from('receipts').select(listColumns()).order('received_at', { ascending: false }).limit(2000);
  if (error && S.v5 && /does not exist|column/i.test(error.message || '')) {
    S.v5 = false; // ترحيل 002 لم يُطبق بعد
    return loadReceipts();
  }
  if (error) throw new Error(`receipts: ${error.message}`);
  // إيصال مربوط بأصل (duplicate_of) هو نسخة مكررة مهما كانت حالته المخزنة — لا يظهر كحوالة مستقلة
  return (data || []).map(normDup);
}
function normDup(r) {
  return r && r.duplicate_of && r.status !== 'duplicate' && !r.deleted_at ? { ...r, status: 'duplicate', _dup_fixed: true } : r;
}

async function refreshReceipt(id) {
  const { data: row } = await sb.from('receipts').select(listColumns()).eq('id', id).maybeSingle();
  const data = normDup(row);
  const i = S.receipts.findIndex((r) => r.id === id);
  if (data) {
    if (i >= 0) S.receipts[i] = data;
    else S.receipts.unshift(data);
  } else if (i >= 0) S.receipts.splice(i, 1);
}

let channel = null;
let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function subscribe() {
  if (channel) sb.removeChannel(channel);
  channel = sb
    .channel('dashboard-v4')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'receipts' }, async (p) => {
      const id = (p.new && p.new.id) || (p.old && p.old.id);
      if (id) await refreshReceipt(id);
      S.lastSync = new Date().toISOString();
      if (p.eventType !== 'DELETE') maybeAlert(S.receipts.find((r) => r.id === id));
      scheduleRender();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'period_resets' }, async () => {
      S.resets = await q(sb.from('period_resets').select('*').order('reset_at', { ascending: false }).limit(500), 'resets');
      S.lastSync = new Date().toISOString();
      scheduleRender();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'recipients' }, async () => {
      S.recipients = await q(sb.from('recipients').select('*').order('sort_order'), 'recipients');
      scheduleRender();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'payees' }, async () => {
      const r = await sb.from('payees').select('*');
      if (!r.error) S.payees = r.data || [];
      scheduleRender();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'recipient_accounts' }, async () => {
      S.accounts = await q(sb.from('recipient_accounts').select('*').order('created_at'), 'accounts');
      scheduleRender();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'app_settings' }, (p) => {
      if (p.new && p.new.key) S.settings[p.new.key] = p.new.value;
      scheduleRender();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'system_status' }, (p) => {
      if (p.new && p.new.id) S.system[p.new.id] = { ...p.new.data, updated_at: p.new.updated_at };
      scheduleRender();
    })
    .subscribe((status) => {
      S.realtime = status === 'SUBSCRIBED' ? 'live' : status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED' ? 'down' : 'connecting';
      if (status === 'SUBSCRIBED') loadAll().then(scheduleRender).catch(() => {}); // مزامنة ما فات أثناء الانقطاع
      scheduleRender();
    });
}

// ===== التنبيهات =====
function maybeAlert(r) {
  if (!r || r.acknowledged_at || notified.has(r.id)) return;
  const isOther = r.status === 'other_recipient' && !r.sender_category; // حوالة صادرة من الفريق ليست حالة شاذة
  const isReview = r.status === 'needs_review';
  if (!isOther && !isReview) return;
  notified.add(r.id);
  localStorage.setItem('notified.v4', JSON.stringify([...notified].slice(-500)));
  if (S.prefs.sound) beep();
  if (S.prefs.browserNotify && 'Notification' in window && Notification.permission === 'granted' && document.hidden) {
    new Notification(isOther ? 'إيصال لمستلم آخر' : 'إيصال بحاجة للمراجعة', { body: `${amountText(r.amount, r.currency_code) || UNCLEAR} — ${r.recipient_name_raw || r.recipient_name || UNCLEAR}`, tag: r.id });
  }
}

function updateTitleBadge(stats) {
  const n = stats.other.new + stats.review.new;
  document.title = n ? `(${n}) إدارة الحوالات` : 'إدارة الحوالات';
}

// ===== الفلترة =====
function inSelected(r) {
  const s = S.selected;
  if (S.filters.status === 'deleted') return Boolean(r.deleted_at);
  if (r.deleted_at) return false;
  if (!s) return true;
  if (s === 'review') return ['needs_review', 'failed', 'processing'].includes(r.status) || Boolean(r.proposed_at);
  if (s === 'other') return (r.status === 'other_recipient' || (r.recipient_category === 'other' && r.status !== 'needs_review')) && !r.sender_category;
  if (S.dir === 'sent') {
    if (r.sender_category !== s || ['duplicate', 'invalid', 'processing'].includes(r.status)) return false;
    if (S.payee) return payeeKeyOf(r, peopleKeys()) === S.payee;
    if (S.bucket) return (currentKinds.get(payeeKeyOf(r, peopleKeys())) || 'other') === S.bucket;
    return true;
  }
  return r.recipient_category === s && !['needs_review', 'failed', 'processing', 'other_recipient'].includes(r.status);
}

// نوع كل جهة في العرض الحالي (يُحسب مرة لكل رسم)
let currentKinds = new Map();
let currentGroups = [];

function filtered() {
  const f = S.filters;
  const needle = f.q.trim().toLowerCase().replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
  let rows = S.receipts.filter(inSelected);
  if (needle) {
    rows = rows.filter((r) =>
      [r.sender_name, r.recipient_name, r.recipient_name_raw, r.reference_number, r.amount, r.sender_bank, r.recipient_bank, r.recipient_account_last4, r.note, r.purpose && PURPOSE_LABELS[r.purpose], r.raw_text && r.raw_text.slice(0, 300)]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(needle))
    );
  }
  if (f.from) rows = rows.filter((r) => (r.transaction_date || (r.received_at || '').slice(0, 10)) >= f.from);
  if (f.to) rows = rows.filter((r) => (r.transaction_date || (r.received_at || '').slice(0, 10)) <= f.to);
  if (f.bank) rows = rows.filter((r) => r.sender_bank === f.bank || r.recipient_bank === f.bank);
  if (f.type) rows = rows.filter((r) => r.receipt_type === f.type);
  if (f.status && f.status !== 'deleted') rows = rows.filter((r) => r.status === f.status);
  const by = {
    received_desc: (a, b) => new Date(b.received_at || b.created_at) - new Date(a.received_at || a.created_at),
    received_asc: (a, b) => new Date(a.received_at || a.created_at) - new Date(b.received_at || b.created_at),
    tx_desc: (a, b) => new Date(b.transaction_at || 0) - new Date(a.transaction_at || 0),
    amount_desc: (a, b) => (minorOf(b) || 0) - (minorOf(a) || 0),
    amount_asc: (a, b) => (minorOf(a) || 0) - (minorOf(b) || 0),
  }[f.sort];
  return rows.sort(by);
}

// ===== الروابط الموقعة للأصل الخاص =====
async function signedUrlFor(path, { download = false } = {}) {
  if (!path) return null;
  const c = signed.get(path);
  if (!download && c && c.exp > Date.now() + 30000) return c.url;
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 600, download ? { download: true } : undefined);
  if (error) throw new Error(error.message);
  if (!download) signed.set(path, { url: data.signedUrl, exp: Date.now() + 600000 });
  return data.signedUrl;
}

// ===== الرسم =====
const app = document.getElementById('app');

function chip(cls, text, title = '') {
  return `<span class="chip ${cls}" title="${esc(title)}"><span class="led"></span>${esc(text)}</span>`;
}

function headerHtml() {
  const wa = S.system.whatsapp || {};
  const col = S.system.collector || {};
  const waTxt = { connected: 'واتساب متصل', waiting_qr: 'بانتظار الربط', connecting: 'جارٍ الاتصال', disconnected: 'واتساب منقطع', logged_out: 'خرج من واتساب', replaced: 'جلسة أخرى نشطة', stopped: 'واتساب متوقف' }[wa.status] || 'واتساب غير معروف';
  const waCls = wa.status === 'connected' ? 'ok' : ['waiting_qr', 'connecting', 'replaced'].includes(wa.status) ? 'warn' : 'bad';
  const colAge = col.at ? (Date.now() - new Date(col.at).getTime()) / 1000 : Infinity;
  const colCls = colAge < 180 ? 'ok' : colAge < 900 ? 'warn' : 'bad';
  const colTxt = colAge < 180 ? 'الخادم يعمل' : col.at ? `آخر نبضة ${timeAgo(col.at)}` : 'الخادم غير معروف';
  const rtCls = S.realtime === 'live' ? 'ok' : S.realtime === 'down' ? 'bad' : 'warn';
  const rtTxt = S.realtime === 'live' ? 'مزامنة فورية' : S.realtime === 'down' ? 'المزامنة متوقفة' : 'جارٍ المزامنة';
  return `<header class="topbar">
    <div class="topbar-inner">
      <div class="brand"><div class="brand-mark">${icon('wallet', 20)}</div><div style="min-width:0"><h1>إدارة الحوالات</h1><div class="sub">آخر تحديث: <span class="num" id="last-sync">${esc(S.lastSync ? timeAgo(S.lastSync) : '—')}</span></div></div></div>
      <div class="top-actions">
        <button class="icon-btn" data-act="refresh" aria-label="تحديث" title="تحديث">${icon('refresh-cw')}</button>
        <button class="icon-btn" data-act="theme" aria-label="الوضع الليلي" title="الوضع الليلي">${icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon')}</button>
        <button class="icon-btn" data-act="settings" aria-label="الإعدادات" title="الإعدادات">${icon('settings')}${wa.status && wa.status !== 'connected' ? '<span class="dot"></span>' : ''}</button>
      </div>
    </div>
    <div class="status-row">${chip(waCls, waTxt, wa.target_group_name ? `المجموعة: ${wa.target_group_name}` : '')}${chip(colCls, colTxt)}${chip(rtCls, rtTxt)}</div>
  </header>`;
}

function bannerHtml(stats) {
  const others = S.receipts.filter((r) => !r.deleted_at && r.status === 'other_recipient' && !r.acknowledged_at && !r.sender_category);
  if (!others.length) return '';
  const r = others[0];
  return `<section class="alert-banner" role="alert">
    ${icon('triangle-alert', 20)}
    <div class="grow">
      <b>${others.length === 1 ? 'وصل إيصال لمستلم ليس من الفريق' : `وصلت ${others.length} إيصالات لمستلمين ليسوا من الفريق`}</b>
      <div class="muted">${esc(amountText(r.amount, r.currency_code) || UNCLEAR)} — ${esc(r.recipient_name_raw || r.recipient_name || UNCLEAR)}${r.recipient_account_last4 ? ` — حساب ••${esc(r.recipient_account_last4)}` : ''}</div>
      <div class="actions">
        ${peopleKeys().map((k) => `<button class="btn btn-sm" data-act="move" data-id="${r.id}" data-to="${k}">نقل إلى ${esc(recipientLabel(k))}</button>`).join('')}
        <button class="btn btn-sm btn-primary" data-act="add-person" data-id="${r.id}">${icon('user-plus', 14)} إضافة كشخص جديد</button>
        <button class="btn btn-sm btn-ghost" data-act="ack" data-id="${r.id}">${icon('check', 14)} تأكيد أنه لغيرهم</button>
        ${others.length > 1 ? `<button class="btn btn-sm btn-ghost" data-act="select" data-key="other">عرض الكل</button>` : ''}
      </div>
    </div>
  </section>`;
}

function recipientCardsHtml(stats) {
  const opts = totalsOpts();
  const cards = peopleKeys().map((k) => {
    const st = stats[k] || { new: 0, count: 0 };
    const rec = directionTotal(S.receipts, k, 'received', 'month', opts);
    const sent = directionTotal(S.receipts, k, 'sent', 'month', opts);
    const mgr = isManager(k);
    return `<button class="rcard ${mgr ? 'manager' : ''}" data-act="select" data-key="${k}" aria-pressed="${S.selected === k}">
      ${st.new ? `<span class="badge-new num">${st.new}</span>` : ''}
      <div class="name">${icon(mgr ? 'briefcase' : 'user', 16)}${esc(recipientLabel(k))}${mgr ? '<span class="role">المدير المالي</span>' : ''}</div>
      <div class="total num" title="المستلم هذا الشهر">${esc(formatMinor(rec.minor))}</div>
      <div class="meta">${icon('arrow-down-left', 12)} مستلم هذا الشهر · ${rec.count} إيصال</div>
      ${S.v5 ? `<div class="sent-line" title="المرسل هذا الشهر">${icon('arrow-up-right', 12)} مرسل <b class="num">${esc(formatMinor(sent.minor))}</b> · ${sent.count}</div>` : ''}
    </button>`;
  });
  cards.push(`<button class="rcard other" data-act="select" data-key="other" aria-pressed="${S.selected === 'other'}">
      ${stats.other.new ? `<span class="badge-new num">${stats.other.new}</span>` : ''}
      <div class="name">${icon('users', 16)}خارج الفريق</div>
      <div class="total num">${esc(formatMinor(stats.other.minor))}</div>
      <div class="meta">${stats.other.count} إيصال · غير محتسب</div></button>`);
  cards.push(`<button class="rcard review" data-act="select" data-key="review" aria-pressed="${S.selected === 'review'}">
      ${stats.review.new ? `<span class="badge-new num">${stats.review.new}</span>` : ''}
      <div class="name">${icon('circle-alert', 16)}بحاجة للمراجعة</div>
      <div class="total num">${stats.review.count}</div>
      <div class="meta">غير محتسب حتى التأكيد</div></button>`);
  return `<section><div class="section-title"><span>الفريق</span>${S.selected ? `<button class="btn btn-sm btn-ghost" data-act="select" data-key="">عرض الكل</button>` : ''}</div><div class="recipients">${cards.join('')}</div></section>`;
}

// عند اختيار شخص: بطاقتا «المستلمة» و«المرسلة»
function directionHtml() {
  const key = peopleKeys().includes(S.selected) ? S.selected : null;
  if (!key) return '';
  if (!S.v5) return '';
  const opts = totalsOpts();
  const card = (dir) => {
    const m = directionTotal(S.receipts, key, dir, 'month', opts);
    const all = S.receipts.filter((r) => (dir === 'sent' ? r.sender_category === key && isCountableSent(r) : r.recipient_category === key && isCountable(r)));
    const allMinor = all.filter((r) => (r.currency_code || 'SAR') === 'SAR').reduce((a, r) => a + (minorOf(r) || 0), 0);
    return `<button class="dcard ${dir}" data-act="dir" data-dir="${dir}" aria-pressed="${S.dir === dir}">
      <div class="label">${icon(dir === 'sent' ? 'arrow-up-right' : 'arrow-down-left', 16)}${dir === 'sent' ? 'المرسلة' : 'المستلمة'}</div>
      <div class="amount num">${esc(formatMinor(m.minor))}</div>
      <div class="small">هذا الشهر · ${m.count} إيصال</div>
      <div class="small">كل الفترات: <span class="num">${esc(formatMinor(allMinor))}</span> · ${all.length}</div>
    </button>`;
  };
  return `<section><div class="dir-tabs">${card('received')}${card('sent')}</div></section>`;
}

// تفصيل «المرسلة»: للمدير المالي حسب النوع (المختصون، المصروفات، الفريق)، ولكل جهة إجماليها وإيصالاتها
function crumbsHtml(key) {
  const parts = [`<button class="crumb" data-act="crumb" data-level="person">${esc(recipientLabel(key))}</button>`, `<button class="crumb" data-act="crumb" data-level="dir">المرسلة</button>`];
  if (S.bucket) parts.push(`<button class="crumb" data-act="crumb" data-level="bucket">${esc((BUCKETS.find((b) => b.kind === S.bucket) || {}).label || S.bucket)}</button>`);
  if (S.payee) {
    const g = currentGroups.find((x) => x.key === S.payee);
    parts.push(`<span class="crumb on">${esc(g ? g.name : '…')}</span>`);
  }
  return `<nav class="crumbs" aria-label="المسار">${parts.join(`<span class="sep">${icon('chevron-left', 12)}</span>`)}</nav>`;
}

function payeeRowHtml(g, { canKind }) {
  const src = { manual: 'يدوي', note: 'من الملاحظة', auto: 'تلقائي', team: '' }[g.kindSource] || '';
  return `<div class="payee ${S.payee === g.key ? 'on' : ''}">
    <button class="payee-main" data-act="payee" data-key="${esc(g.key)}">
      <div class="pname">${icon(g.kind === 'team' ? 'users' : g.kind === 'specialist' ? 'user' : g.kind === 'expense' ? 'wallet' : 'circle-help', 15)}<span>${esc(g.name)}</span>${g.last4 ? `<span class="muted num">•••• ${esc(g.last4)}</span>` : ''}</div>
      <div class="pamount num">${esc(formatMinor(g.minor))}</div>
      <div class="small">${g.count} إيصال محتسب${g.total > g.count ? ` · ${g.total - g.count} غير محتسب` : ''}${g.purpose ? ` · ${esc(PURPOSE_LABELS[g.purpose] || g.purpose)}` : ''}${g.last ? ` · آخر حوالة ${esc(fmtDate(new Date(g.last).toISOString(), tz()))}` : ''}</div>
    </button>
    ${canKind && g.kind !== 'team' ? `<div class="kind-switch" role="group" aria-label="نوع الجهة">${['specialist', 'expense', 'other'].map((k) => `<button class="btn btn-sm ${g.kind === k ? 'on' : ''}" data-act="payee-kind" data-key="${esc(g.key)}" data-kind="${k}" aria-pressed="${g.kind === k}" title="${g.kind === k && src ? `الحالي (${src})` : ''}">${esc(KIND_LABELS[k])}</button>`).join('')}</div>` : ''}
  </div>`;
}

function sentExplorerHtml() {
  const key = peopleKeys().includes(S.selected) ? S.selected : null;
  if (!key || S.dir !== 'sent' || !S.v5) return '';
  const mgr = isManager(key);
  const groups = currentGroups;
  let body = '';
  if (mgr && !S.bucket) {
    const t = bucketTotals(groups);
    body = `<div class="buckets">${BUCKETS.filter((b) => b.kind !== 'other' || t.other.payees)
      .map(
        (b) => `<button class="bcard ${b.kind === 'specialist' ? 'main' : ''}" data-act="bucket" data-kind="${b.kind}">
        <div class="label">${icon(b.kind === 'specialist' ? 'user' : b.kind === 'expense' ? 'wallet' : b.kind === 'team' ? 'users' : 'circle-help', 16)}${esc(b.label)}</div>
        <div class="amount num">${esc(formatMinor(t[b.kind].minor))}</div>
        <div class="small">${t[b.kind].payees} ${b.kind === 'specialist' ? 'مختص' : 'جهة'} · ${t[b.kind].count} إيصال</div>
      </button>`
      )
      .join('')}</div>`;
  } else {
    const list = mgr ? groups.filter((g) => g.kind === S.bucket) : groups;
    body = list.length ? `<div class="payees">${list.map((g) => payeeRowHtml(g, { canKind: mgr })).join('')}</div>` : `<div class="empty">${icon('list', 24)}<div>لا توجد حوالات هنا</div></div>`;
  }
  const hint = mgr ? '<p class="muted" style="font-size:12px;margin:6px 0 0">النوع يُستنتج من الملاحظة (رد على الإيصال في المجموعة) أو من الاسم، ويمكنك تغييره بزر واحد ويُحفظ لكل حوالات نفس الجهة.</p>' : '';
  const dated = S.filters.from || S.filters.to ? ` <span class="muted" style="font-weight:500">(${esc(S.filters.from || '…')} ← ${esc(S.filters.to || '…')})</span>` : ' <span class="muted" style="font-weight:500">(كل الفترات)</span>';
  const title = S.bucket ? esc((BUCKETS.find((b) => b.kind === S.bucket) || {}).label) : mgr ? 'تفصيل المرسلة' : 'الجهات المستلمة';
  return `<section>${crumbsHtml(key)}<div class="section-title"><span>${title}${dated}</span></div>${body}${hint}</section>`;
}

const PERIOD_LABEL = { day: 'اليوم', week: 'الأسبوع', month: 'الشهر' };

function periodCardsHtml() {
  const key = peopleKeys().includes(S.selected) ? S.selected : null;
  if (S.selected && !key) return '';
  const opts = totalsOpts();
  const dir = key && S.v5 ? S.dir : 'received';
  const rkey = key ? resetKey(key, dir) : null;
  const cards = PERIODS.map((p) => {
    let minor = 0;
    let count = 0;
    let start = null;
    let resetAt = null;
    let others = {};
    for (const k of key ? [key] : memberKeys()) {
      const t = directionTotal(S.receipts, k, dir, p, opts);
      minor += t.minor;
      count += t.count;
      start = t.start;
      if (key) resetAt = t.resetAt;
      for (const [c, v] of Object.entries(t.otherCurrencies)) others[c] = (others[c] || 0) + v;
    }
    const otherTxt = Object.entries(others).map(([c, v]) => formatMinor(v, c)).join(' + ');
    return `<div class="pcard">
      <div class="label">${icon(p === 'day' ? 'clock' : 'calendar', 15)}${PERIOD_LABEL[p]}</div>
      <div class="amount num" data-copy="${esc(formatMinor(minor))}">${esc(formatMinor(minor))}</div>
      <div class="small">${count} إيصال${otherTxt ? ` · عملات أخرى: ${esc(otherTxt)}` : ''}</div>
      <div class="small">بداية الفترة: ${esc(fmtDate(start, tz()))}</div>
      ${key ? `<div class="small">آخر تصفير: ${resetAt ? esc(fmtDateTime(resetAt.toISOString(), tz())) : 'لا يوجد'}</div>
      <div class="row"><button class="btn btn-sm" data-act="reset" data-key="${rkey}" data-period="${p}">${icon('rotate-ccw', 14)} تصفير</button>${resetAt ? `<button class="btn btn-sm btn-ghost" data-act="undo-reset" data-key="${rkey}" data-period="${p}">${icon('undo-2', 14)} تراجع</button>` : ''}</div>` : ''}
    </div>`;
  });
  const title = key ? `${dir === 'sent' ? 'المرسل من' : 'إجماليات'} ${esc(recipientLabel(key))}` : 'إجماليات الفريق';
  return `<section><div class="section-title"><span>${title} <span class="muted" style="font-weight:500">(المؤكدة فقط)</span></span></div><div class="periods">${cards.join('')}</div></section>`;
}

function toolbarHtml() {
  const f = S.filters;
  const banks = [...new Set(S.receipts.flatMap((r) => [r.sender_bank, r.recipient_bank]).filter(Boolean))].sort();
  return `<section>
    <div class="toolbar">
      <label class="search">${icon('search', 18)}<span class="sr-only">بحث</span><input id="q" type="search" placeholder="بحث بالمرسل أو المبلغ أو المرجع" value="${esc(f.q)}" autocomplete="off"></label>
      <button class="icon-btn" data-act="toggle-filters" aria-label="الفلاتر" aria-expanded="${f.showFilters}">${icon('sliders-horizontal')}${f.from || f.to || f.bank || f.type || f.status ? '<span class="dot"></span>' : ''}</button>
      <button class="icon-btn" data-act="export" aria-label="تصدير CSV" title="تصدير CSV">${icon('file-down')}</button>
    </div>
    <div class="filters ${f.showFilters ? '' : 'hidden'}">
      <div class="field"><label for="f-from">من تاريخ</label><input id="f-from" type="date" value="${esc(f.from)}"></div>
      <div class="field"><label for="f-to">إلى تاريخ</label><input id="f-to" type="date" value="${esc(f.to)}"></div>
      <div class="field"><label for="f-bank">البنك</label><select id="f-bank"><option value="">الكل</option>${banks.map((b) => `<option ${b === f.bank ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select></div>
      <div class="field"><label for="f-type">نوع المستند</label><select id="f-type"><option value="">الكل</option><option value="image" ${f.type === 'image' ? 'selected' : ''}>صورة</option><option value="pdf" ${f.type === 'pdf' ? 'selected' : ''}>PDF</option><option value="text" ${f.type === 'text' ? 'selected' : ''}>نص</option></select></div>
      <div class="field"><label for="f-status">حالة التفريغ</label><select id="f-status"><option value="">الكل</option>${Object.entries(STATUS_LABELS).map(([k, v]) => `<option value="${k}" ${f.status === k ? 'selected' : ''}>${v.t}</option>`).join('')}<option value="deleted" ${f.status === 'deleted' ? 'selected' : ''}>المحذوفة</option></select></div>
      <div class="field"><label for="f-sort">الترتيب</label><select id="f-sort">${[
        ['received_desc', 'الأحدث وصولًا'],
        ['received_asc', 'الأقدم وصولًا'],
        ['tx_desc', 'تاريخ الحوالة'],
        ['amount_desc', 'المبلغ: الأعلى'],
        ['amount_asc', 'المبلغ: الأقل'],
      ].map(([v, t]) => `<option value="${v}" ${f.sort === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
      <div class="field" style="justify-content:flex-end"><button class="btn" data-act="clear-filters">${icon('x', 16)} مسح الفلاتر</button></div>
    </div>
  </section>`;
}

function conf(r, f) {
  const c = r.field_confidence && r.field_confidence[f];
  return typeof c === 'number' ? c : null;
}
function isUncertain(r, f) {
  if ((r.manual_fields || []).includes(f)) return false;
  const c = conf(r, f);
  return c != null && c < 0.75;
}

function kvRow(r, label, field, value, { mask = false } = {}) {
  if (value == null || value === '') return `<dt>${esc(label)}</dt><dd class="na">${NA}</dd>`;
  const shown = mask ? maskAccount(value) : value;
  const unc = isUncertain(r, field);
  return `<dt>${esc(label)}</dt><dd class="${unc ? 'uncertain' : ''}" data-copy="${esc(value)}" title="${unc ? 'قراءة غير مؤكدة — اضغط تعديل للتصحيح' : 'اضغط للنسخ'}">${esc(shown)}</dd>`;
}

function receiptHtml(r) {
  const st = r.status === 'other_recipient' && r.sender_category ? { t: 'صادرة لجهة خارجية', c: 'navy' } : STATUS_LABELS[r.status] || { t: r.status, c: '' };
  const countable = isCountable(r) || isCountableSent(r);
  const amt = amountText(r.amount, r.currency_code);
  const isOther = r.status === 'other_recipient' && !r.sender_category;
  const isReview = ['needs_review', 'failed'].includes(r.status);
  const people = peopleKeys();
  const cls = ['receipt', !r.acknowledged_at && (isOther || isReview) ? 'is-new' : '', isOther ? 'is-other' : '', isReview ? 'is-review' : '', r.deleted_at ? 'is-deleted' : ''].join(' ');
  const kindIcon = { image: 'image', pdf: 'file-text', text: 'message-square-text' }[r.receipt_type] || 'file-text';
  const kindTxt = { image: 'صورة', pdf: 'PDF', text: 'نص' }[r.receipt_type] || '';
  const reasons = (r.review_reasons || []).map((x) => REASONS[x] || x);
  const when = r.transaction_date ? `${r.transaction_date}${r.transaction_time ? ` ${r.transaction_time}` : ''}` : null;
  const method = r.extraction_method === 'hybrid' ? 'محلي + رؤية' : r.extraction_method === 'vision' ? 'نموذج رؤية' : r.extraction_method === 'legacy_v3' ? 'النسخة السابقة' : 'محلي';
  const avgConf = r.field_confidence ? ['amount', 'recipient_name', 'transaction_date'].map((f) => conf(r, f)).filter((x) => x != null) : [];
  const quality = avgConf.length ? Math.round((avgConf.reduce((a, b) => a + b, 0) / avgConf.length) * 100) : null;
  return `<article class="${cls}" data-id="${r.id}">
    <div class="thumb" tabindex="0" role="button" aria-label="معاينة الإيصال (اضغط مطولًا)" data-preview="${r.id}">
      ${r.receipt_type === 'text' ? `<div class="text-thumb">${esc((r.raw_text || '').slice(0, 220))}</div>` : `<div class="muted">${icon('loader-circle', 18, 'spin')}</div>`}
      <span class="kind">${icon(kindIcon, 11)}${kindTxt}${r.page_count > 1 ? ` · ${r.page_count} ص` : ''}</span>
      <span class="hold"></span>
    </div>
    <div class="rbody">
      <div class="rhead">
        <div style="min-width:0">
          <div class="ramount num ${!amt ? 'uncounted' : isUncertain(r, 'amount') ? 'uncertain' : countable ? '' : 'uncounted'}" ${amt ? `data-copy="${esc(r.amount)}"` : ''} title="اضغط للنسخ">${esc(amt || UNCLEAR)}</div>
          <div class="badges">
            <span class="badge ${st.c}">${esc(st.t)}</span>
            ${people.includes(r.recipient_category) ? `<span class="badge navy" title="المستلم">${icon('arrow-down-left', 11)} ${esc(recipientLabel(r.recipient_category))}</span>` : ''}
            ${people.includes(r.sender_category) ? `<span class="badge" title="المرسل">${icon('arrow-up-right', 11)} من ${esc(recipientLabel(r.sender_category))}</span>` : ''}
            ${r.purpose ? `<span class="badge orange">${esc(PURPOSE_LABELS[r.purpose] || r.purpose)}</span>` : ''}
            ${r.transaction_status && r.transaction_status !== 'completed' ? `<span class="badge red">${esc(TX_STATUS[r.transaction_status] || r.transaction_status)}</span>` : ''}
            ${r.excluded_from_totals ? `<span class="badge">${icon('eye-off', 11)} مستبعد</span>` : ''}
            ${r.proposed_at ? `<span class="badge orange">${icon('sparkles', 11)} مقترح تحديث</span>` : ''}
            ${r.legacy ? `<span class="badge">قديم</span>` : ''}
            ${countable ? '' : r.status === 'auto_classified' || r.status === 'confirmed' ? '<span class="badge">غير محتسب</span>' : ''}
          </div>
        </div>
      </div>
      <dl class="kv">
        ${kvRow(r, 'المرسل', 'sender_name', r.sender_name)}
        ${kvRow(r, 'المستلم', 'recipient_name', r.recipient_name || r.recipient_name_raw)}
        ${kvRow(r, 'التاريخ', 'transaction_date', when)}
        ${kvRow(r, 'البنك', 'sender_bank', r.sender_bank)}
        ${r.recipient_account_last4 ? kvRow(r, 'حساب المستلم', 'recipient_account_last4', `•••• ${r.recipient_account_last4}`) : ''}
        ${r.reference_number ? kvRow(r, 'المرجع', 'reference_number', r.reference_number) : ''}
        ${r.fees ? kvRow(r, 'الرسوم', 'fees', amountText(r.fees, r.currency_code)) : ''}
      </dl>
      ${r.note ? `<div class="note" title="${esc(r.note_source === 'reply' ? 'رد على الإيصال في المجموعة' : r.note_source === 'caption' ? 'تعليق الصورة عند الإرسال' : 'ملاحظة يدوية')}">${icon('sticky-note', 13)}<span>${esc(r.note)}</span><span class="muted">${esc(r.note_source === 'reply' ? 'رد في المجموعة' : r.note_source === 'caption' ? 'تعليق الصورة' : 'يدوي')}</span></div>` : ''}
      ${reasons.length ? `<div class="reasons">${icon('circle-alert', 13)} ${esc(reasons.join('، '))}</div>` : ''}
      <div class="muted" style="font-size:11px">وصل ${esc(timeAgo(r.received_at || r.created_at))} · ${esc(method)}${quality != null ? ` · ثقة ${quality}%` : ''}</div>
      ${isOther || isReview ? `<div class="quick-move">${people.map((k) => `<button class="btn btn-sm" data-act="move" data-id="${r.id}" data-to="${k}">${esc(recipientLabel(k))}</button>`).join('')}${isReview ? `<button class="btn btn-sm" data-act="move" data-id="${r.id}" data-to="other">غيرهم</button>` : ''}<button class="btn btn-sm" data-act="add-person" data-id="${r.id}" title="إضافة المستلم كشخص جديد له بطاقة">${icon('user-plus', 14)} شخص جديد</button></div>` : ''}
      <div class="ractions">
        <button class="btn btn-sm" data-act="edit" data-id="${r.id}">${icon('pencil', 14)} تعديل</button>
        <button class="btn btn-sm" data-act="details" data-id="${r.id}">${icon('info', 14)} التفاصيل</button>
        <button class="btn btn-sm" data-act="more" data-id="${r.id}" aria-label="المزيد">${icon('ellipsis-vertical', 14)}</button>
      </div>
    </div>
  </article>`;
}

function listHtml(rows) {
  if (!rows.length) return `<div class="empty">${icon('list', 28)}<div>لا توجد إيصالات هنا</div></div>`;
  return `<div class="list">${rows.slice(0, S.limit).map(receiptHtml).join('')}</div>${rows.length > S.limit ? `<div class="more"><button class="btn" data-act="more-rows">عرض المزيد (${rows.length - S.limit})</button></div>` : ''}`;
}

function listTitle() {
  if (!S.selected) return 'كل الإيصالات';
  if (!peopleKeys().includes(S.selected)) return CATEGORY_LABELS[S.selected] || recipientLabel(S.selected);
  if (S.dir !== 'sent') return `إيصالات ${recipientLabel(S.selected)}${S.v5 ? ' المستلمة' : ''}`;
  if (S.payee) {
    const g = currentGroups.find((x) => x.key === S.payee);
    return `حوالات ${recipientLabel(S.selected)} إلى ${g ? g.name : '…'}`;
  }
  if (S.bucket) return `${(BUCKETS.find((b) => b.kind === S.bucket) || {}).label || ''} — ${recipientLabel(S.selected)}`;
  return `إيصالات مرسلة من ${recipientLabel(S.selected)}`;
}

function render() {
  if (!S.session) return;
  const stats = categoryStats(S.receipts.map((r) => ({ ...r, proposed_extraction_flag: Boolean(r.proposed_at) })), { ...totalsOpts(), keys: peopleKeys() });
  updateTitleBadge(stats);
  // جهات «المرسلة» للشخص المختار (مقيدة بفلتر التاريخ إن وُجد)
  if (peopleKeys().includes(S.selected) && S.dir === 'sent') {
    const inRange = (r) => {
      const d = r.transaction_date || (r.received_at || '').slice(0, 10);
      return (!S.filters.from || d >= S.filters.from) && (!S.filters.to || d <= S.filters.to);
    };
    currentGroups = sentGroups(S.receipts.filter(inRange), S.selected, { peopleKeys: peopleKeys(), payees: payeesMap(), labelOf: recipientLabel });
    currentKinds = new Map(currentGroups.map((g) => [g.key, g.kind]));
  } else {
    currentGroups = [];
    currentKinds = new Map();
  }
  const rows = filtered();
  const qFocused = document.activeElement && document.activeElement.id === 'q';
  const caret = qFocused ? document.activeElement.selectionStart : null;
  app.innerHTML = `${headerHtml()}<main>${bannerHtml(stats)}${recipientCardsHtml(stats)}${directionHtml()}${periodCardsHtml()}${sentExplorerHtml()}${toolbarHtml()}<section><div class="section-title"><span>${esc(listTitle())} <span class="muted num">(${rows.length})</span></span>${S.selected && (stats[S.selected] || {}).new ? `<button class="btn btn-sm btn-ghost" data-act="ack-all">${icon('check', 14)} تعليم الكل كمقروء</button>` : ''}</div>${listHtml(rows)}</section></main>`;
  if (qFocused) {
    const inp = document.getElementById('q');
    inp.focus();
    inp.setSelectionRange(caret, caret);
  }
  hydrateThumbs();
}

// الصور المصغرة تُحمّل عند ظهورها فقط
let thumbObserver = null;
function hydrateThumbs() {
  if (thumbObserver) thumbObserver.disconnect();
  thumbObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        thumbObserver.unobserve(e.target);
        loadThumb(e.target);
      }
    },
    { rootMargin: '200px' }
  );
  document.querySelectorAll('.thumb[data-preview]').forEach((el) => {
    const r = S.receipts.find((x) => x.id === el.dataset.preview);
    bindLongPress(el, (ev) => preview(r, ev));
    if (r && r.receipt_type !== 'text') thumbObserver.observe(el);
  });
}

async function loadThumb(el) {
  const r = S.receipts.find((x) => x.id === el.dataset.preview);
  if (!r || !r.file_path) {
    el.querySelector('.muted') && (el.querySelector('.muted').innerHTML = icon('circle-help', 18));
    return;
  }
  try {
    const url = await signedUrlFor(r.file_path);
    const holder = el.querySelector('.muted');
    if (r.receipt_type === 'pdf') {
      const c = document.createElement('canvas');
      await renderPdfThumb(url, c, el.clientWidth || 120);
      holder ? holder.replaceWith(c) : el.prepend(c);
    } else {
      const img = new Image();
      img.alt = '';
      img.decoding = 'async';
      img.draggable = false;
      img.src = url;
      holder ? holder.replaceWith(img) : el.prepend(img);
    }
  } catch {
    const holder = el.querySelector('.muted');
    if (holder) holder.innerHTML = icon('circle-x', 18);
  }
}

async function preview(r, ev = {}) {
  if (!r) return;
  try {
    if (r.receipt_type === 'text') return openViewer({ kind: 'text', text: r.raw_text, title: 'نص الإيصال' }, { openedByPress: Boolean(ev.pointerId !== undefined) });
    const url = await signedUrlFor(r.file_path);
    await openViewer({ kind: r.receipt_type === 'pdf' ? 'pdf' : 'image', url, title: `${amountText(r.amount, r.currency_code) || ''} ${r.sender_name || ''}` }, { openedByPress: ev.pointerId !== undefined });
  } catch (err) {
    toast(`تعذر فتح المعاينة: ${err.message}`);
  }
}

// ===== الإجراءات =====
async function updateReceipt(id, patch, { quiet = false } = {}) {
  const { error } = await sb.from('receipts').update(patch).eq('id', id);
  if (error) {
    toast(`تعذر الحفظ: ${error.message}`);
    throw error;
  }
  await refreshReceipt(id);
  if (!quiet) toast('تم الحفظ');
  render();
}

function addManual(r, fields) {
  return [...new Set([...(r.manual_fields || []), ...fields])];
}

async function moveReceipt(id, to) {
  const r = S.receipts.find((x) => x.id === id);
  if (!r) return;
  const before = { recipient_category: r.recipient_category, status: r.status, needs_review: r.needs_review, manual_fields: r.manual_fields, acknowledged_at: r.acknowledged_at };
  const patch = to === 'other'
    ? { recipient_category: 'other', status: 'other_recipient', needs_review: false, acknowledged_at: new Date().toISOString(), manual_fields: addManual(r, ['recipient_category', 'status']) }
    : { recipient_category: to, status: 'confirmed', needs_review: false, acknowledged_at: new Date().toISOString(), manual_fields: addManual(r, ['recipient_category', 'status']) };
  await updateReceipt(id, patch, { quiet: true });
  toast(to === 'other' ? 'نُقل إلى «خارج الفريق»' : `نُقل إلى ${recipientLabel(to)}`, { action: () => updateReceipt(id, before), actionText: 'تراجع' });
  if (to !== 'other') offerLearning(S.receipts.find((x) => x.id === id), to);
}

// التعلم من التصحيح: لا قاعدة جديدة دون تأكيد صريح
function offerLearning(r, key) {
  if (!r) return;
  const known = S.accounts.filter((a) => a.recipient_key === key);
  const candidates = [];
  const add = (kind, value, label) => {
    if (!value) return;
    const v = String(value).replace(/\s/g, '');
    if (known.some((a) => a.value.replace(/\s/g, '') === v)) return;
    if (S.accounts.some((a) => a.value.replace(/\s/g, '') === v && a.recipient_key !== key)) return; // مسجل لمستلم آخر
    candidates.push({ kind, value: v, label });
  };
  add('iban', r.recipient_iban, 'الآيبان');
  add('account', r.recipient_account, 'رقم الحساب');
  const rawName = r.recipient_name_raw || r.recipient_name;
  // لا نحفظ عنوان حقل («تاريخ إنشاء الأمر») كاسم
  const name = rawName && !LABEL_LIKE.test(` ${rawName} `) ? rawName : null;
  const rec = S.recipients.find((x) => x.key === key);
  const nameKnown = rec && [rec.full_name, ...(rec.full_name_variants || [])].filter(Boolean).some((n) => n === name);
  if (!candidates.length && (!name || nameKnown || /\*/.test(name || ''))) return;
  const { el, close } = openModal({
    title: `تعلّم من هذا التصحيح؟`,
    body: `<p style="margin:0">هل تريد حفظ هذه البيانات لـ <b>${esc(recipientLabel(key))}</b> حتى تُصنف الإيصالات المشابهة تلقائيًا؟ لن يُحفظ شيء دون موافقتك.</p>
      ${candidates.map((c, i) => `<label class="switch"><span>${esc(c.label)}: <span class="num">${esc(maskAccount(c.value))}</span></span><input type="checkbox" data-i="${i}"></label>`).join('')}
      ${name && !nameKnown && !/\*/.test(name) ? `<label class="switch"><span>صيغة الاسم: ${esc(name)}</span><input type="checkbox" data-name></label>` : ''}`,
    foot: `<button class="btn" data-no>لا، شكرًا</button><button class="btn btn-primary" data-yes>حفظ المحدد</button>`,
  });
  el.querySelector('[data-no]').addEventListener('click', close);
  el.querySelector('[data-yes]').addEventListener('click', async () => {
    try {
      for (const cb of el.querySelectorAll('input[data-i]:checked')) {
        const c = candidates[Number(cb.dataset.i)];
        const { error } = await sb.from('recipient_accounts').insert({ recipient_key: key, kind: c.kind, value: c.value, last4: c.value.slice(-4), confirmed: true, source: 'learned', created_by: S.session.user.email });
        if (error) throw error;
      }
      const nameCb = el.querySelector('input[data-name]');
      if (nameCb && nameCb.checked && rec) {
        const variants = [...new Set([...(rec.full_name_variants || []), name])];
        const { error } = await sb.from('recipients').update({ full_name_variants: variants, updated_at: new Date().toISOString() }).eq('key', key);
        if (error) throw error;
      }
      toast('تم الحفظ — سيُستخدم في التصنيف القادم');
      close();
    } catch (err) {
      toast(`تعذر الحفظ: ${err.message}`);
    }
  });
}

const EDIT_FIELDS = [
  ['amount', 'المبلغ', 'text', 'decimal'],
  ['currency_code', 'العملة', 'select', ['SAR', 'YER', 'USD', 'AED', 'EUR']],
  ['fees', 'الرسوم', 'text', 'decimal'],
  ['sender_name', 'المرسل', 'text'],
  ['recipient_name', 'المستلم', 'text'],
  ['transaction_date', 'التاريخ', 'date'],
  ['transaction_time', 'الوقت', 'time'],
  ['sender_bank', 'بنك المرسل', 'text'],
  ['recipient_bank', 'بنك المستلم', 'text'],
  ['recipient_account_last4', 'آخر 4 من حساب المستلم', 'text', 'numeric'],
  ['reference_number', 'الرقم المرجعي', 'text'],
  ['transaction_status', 'حالة الحوالة', 'select', ['', 'completed', 'pending', 'rejected', 'cancelled']],
  ['description', 'الوصف', 'text'],
];

function editDialog(r) {
  const fieldHtml = ([f, label, type, extra]) => {
    const v = r[f] ?? '';
    const unc = isUncertain(r, f);
    const c = conf(r, f);
    let input;
    if (type === 'select') input = `<select id="e-${f}">${extra.map((o) => `<option value="${o}" ${String(v) === o ? 'selected' : ''}>${o ? esc(TX_STATUS[o] || o) : '—'}</option>`).join('')}</select>`;
    else input = `<input id="e-${f}" type="${type}" value="${esc(v)}" ${extra ? `inputmode="${extra}"` : ''} autocomplete="off">`;
    return `<div class="field ${unc ? 'uncertain' : ''}"><label for="e-${f}">${esc(label)}</label>${input}${unc ? `<span class="hint">قراءة غير مؤكدة (${Math.round(c * 100)}%) — راجعها</span>` : ''}</div>`;
  };
  const { el, close } = openModal({
    title: 'تعديل الإيصال',
    body: `<div class="grid2"><div class="field"><label for="e-cat">المستلم (التصنيف)</label><select id="e-cat">${[...peopleKeys(), 'other'].map((k) => `<option value="${k}" ${r.recipient_category === k ? 'selected' : ''}>${esc(k === 'other' ? 'خارج الفريق' : recipientLabel(k))}</option>`).join('')}<option value="" ${!r.recipient_category ? 'selected' : ''}>غير محدد</option></select></div>
      ${S.v5 ? `<div class="field"><label for="e-scat">المرسل من الفريق</label><select id="e-scat"><option value="" ${!r.sender_category ? 'selected' : ''}>ليس من الفريق / غير معروف</option>${peopleKeys().map((k) => `<option value="${k}" ${r.sender_category === k ? 'selected' : ''}>${esc(recipientLabel(k))}</option>`).join('')}</select></div>` : ''}</div>
      ${S.v5 ? `<div class="grid2"><div class="field"><label for="e-note">ملاحظة (الغرض)</label><input id="e-note" value="${esc(r.note || '')}" placeholder="مثال: ايجار الشقة، البقالة، الكهرباء"></div>
      <div class="field"><label for="e-purpose">الغرض</label><select id="e-purpose"><option value="">—</option>${Object.entries(PURPOSE_LABELS).map(([k, v]) => `<option value="${k}" ${r.purpose === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div></div>` : ''}
      <div class="grid2">${EDIT_FIELDS.map(fieldHtml).join('')}</div>
      <label class="switch"><span>اعتماد الإيصال كمؤكد (يُحتسب في الإجماليات)</span><input type="checkbox" id="e-confirm" ${r.status === 'confirmed' || r.status === 'auto_classified' ? 'checked' : ''}></label>
      <p class="muted" style="margin:0;font-size:12px">الحقول التي تعدلها تُحمى من الكتابة عليها عند إعادة التفريغ، ويُسجل التعديل في سجل العمليات.</p>`,
    foot: `<button class="btn" data-no>إلغاء</button><button class="btn btn-primary" data-save>${icon('check', 16)} حفظ</button>`,
  });
  el.querySelector('[data-no]').addEventListener('click', close);
  el.querySelector('[data-save]').addEventListener('click', async () => {
    const patch = {};
    const changed = [];
    for (const [f] of EDIT_FIELDS) {
      let v = el.querySelector(`#e-${f}`).value.trim();
      if (f === 'amount' || f === 'fees') {
        v = v.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[٫]/g, '.').replace(/[,٬\s]/g, '');
        if (v && !/^\d+(\.\d{1,2})?$/.test(v)) return toast(`قيمة ${f === 'amount' ? 'المبلغ' : 'الرسوم'} غير صحيحة`);
      }
      if (f === 'recipient_account_last4' && v && !/^\d{4}$/.test(v)) return toast('آخر 4 أرقام يجب أن تكون 4 أرقام');
      const nv = v === '' ? null : v;
      const ov = r[f] == null || r[f] === '' ? null : String(r[f]);
      if ((nv ?? null) !== (ov ?? null) && !(f === 'amount' && nv && ov && Number(nv) === Number(ov))) {
        patch[f] = nv;
        changed.push(f);
      }
    }
    const cat = el.querySelector('#e-cat').value || null;
    if (cat !== (r.recipient_category || null)) {
      patch.recipient_category = cat;
      changed.push('recipient_category');
    }
    if (S.v5) {
      const scat = el.querySelector('#e-scat').value || null;
      if (scat !== (r.sender_category || null)) {
        patch.sender_category = scat;
        changed.push('sender_category');
      }
      const note = el.querySelector('#e-note').value.trim() || null;
      if (note !== (r.note || null)) {
        const at = new Date().toISOString();
        patch.note = note;
        patch.note_source = note ? 'manual' : null;
        patch.note_at = note ? at : null;
        patch.note_history = [...(Array.isArray(r.note_history) ? r.note_history : []), { text: note || '(حُذفت الملاحظة)', source: 'manual', at }].slice(-50);
        changed.push('note');
      }
      const purpose = el.querySelector('#e-purpose').value || null;
      if (purpose !== (r.purpose || null)) {
        patch.purpose = purpose;
        changed.push('purpose');
      }
    }
    const confirmOn = el.querySelector('#e-confirm').checked;
    const outgoing = cat === 'other' && (patch.sender_category !== undefined ? patch.sender_category : r.sender_category);
    if (confirmOn && peopleKeys().includes(cat)) {
      patch.status = 'confirmed';
      patch.needs_review = false;
      changed.push('status');
    } else if (cat === 'other') {
      patch.status = 'other_recipient';
      patch.needs_review = false;
      changed.push('status');
    } else if (!confirmOn && ['confirmed', 'auto_classified'].includes(r.status) && !outgoing) {
      patch.status = 'needs_review';
      patch.needs_review = true;
      changed.push('status');
    }
    if (patch.transaction_date !== undefined || patch.transaction_time !== undefined) {
      const d = patch.transaction_date !== undefined ? patch.transaction_date : r.transaction_date;
      const t = patch.transaction_time !== undefined ? patch.transaction_time : r.transaction_time;
      patch.transaction_at = d ? new Date(`${d}T${t || '12:00'}:00+03:00`).toISOString() : null;
    }
    if (!changed.length) return close();
    patch.manual_fields = addManual(r, changed);
    patch.acknowledged_at = new Date().toISOString();
    try {
      await updateReceipt(r.id, patch);
      close();
      if (patch.recipient_category && peopleKeys().includes(patch.recipient_category)) offerLearning(S.receipts.find((x) => x.id === r.id), patch.recipient_category);
    } catch {
      /* رسالة الخطأ ظهرت */
    }
  });
}

async function detailsDialog(id) {
  const { data: r, error } = await sb.from('receipts').select('*').eq('id', id).maybeSingle();
  if (error || !r) return toast('تعذر تحميل التفاصيل');
  const audit = await sb.from('audit_log').select('*').eq('entity', 'receipts').eq('entity_id', id).order('at', { ascending: false }).limit(30);
  const fields = Object.keys(FIELD_LABELS).filter((f) => f !== 'status');
  const rows = fields
    .map((f) => {
      let v = r[f];
      if (['sender_account', 'recipient_account', 'sender_iban', 'recipient_iban'].includes(f) && v) v = S.prefs.showFull ? v : maskAccount(v);
      if (f === 'transaction_status' && v) v = TX_STATUS[v] || v;
      if (f === 'recipient_category' && v) v = recipientLabel(v);
      const c = r.field_confidence && r.field_confidence[f];
      const manual = (r.manual_fields || []).includes(f);
      return `<tr><th>${esc(FIELD_LABELS[f])}</th><td ${v != null && v !== '' ? `data-copy="${esc(r[f])}" style="cursor:copy"` : ''}>${v == null || v === '' ? `<span class="muted">${NA}</span>` : esc(v)}</td><td class="muted">${manual ? 'يدوي' : esc(sourceLabel(r.field_sources && r.field_sources[f]))}${c != null && !manual ? ` · ${Math.round(c * 100)}%` : ''}</td></tr>`;
    })
    .join('');
  const p = r.proposed_extraction;
  const proposal = p
    ? `<div class="box"><b>${icon('sparkles', 15)} مقترح من إعادة التفريغ (${esc(fmtDateTime(p.at, tz()))})</b>
      ${Object.keys(p.changes || {}).length ? `<table class="table">${Object.entries(p.changes).map(([f, ch]) => `<tr><th>${esc(FIELD_LABELS[f] || f)}${(p.manual_conflicts || []).includes(f) ? ' <span class="badge orange">معدل يدويًا</span>' : ''}</th><td><span class="diff-from">${esc(ch.from ?? '—')}</span> ← <span class="diff-to">${esc(ch.to ?? '—')}</span></td></tr>`).join('')}</table>` : '<div class="muted">لا تغييرات في الحقول.</div>'}
      ${(p.manual_conflicts || []).length ? `<label class="switch"><span>استبدال الحقول المعدلة يدويًا أيضًا</span><input type="checkbox" id="ov-manual"></label>` : ''}
      <div class="row" style="display:flex;gap:6px;margin-top:8px"><button class="btn btn-primary btn-sm" data-act2="apply">${icon('check', 14)} تطبيق</button><button class="btn btn-sm" data-act2="discard">تجاهل</button></div></div>`
    : '';
  const raw = r.raw_extraction && r.raw_extraction.raw ? [r.raw_extraction.raw.pdf_text, r.raw_extraction.raw.ocr_text, r.raw_extraction.raw.message_text].filter(Boolean).join('\n────────\n') : r.raw_text;
  const { el } = openModal({
    title: 'تفاصيل الإيصال',
    wide: true,
    body: `${proposal}
      <div class="badges"><span class="badge ${(STATUS_LABELS[r.status] || {}).c || ''}">${esc((STATUS_LABELS[r.status] || {}).t || r.status)}</span>${r.classification_reason ? `<span class="badge">سبب التصنيف: ${esc(r.classification_reason)}</span>` : ''}${r.duplicate_reason ? `<span class="badge">${esc(r.duplicate_reason)}</span>` : ''}${r.extraction_version ? `<span class="badge">المحرك ${esc(r.extraction_version)}</span>` : ''}</div>
      ${(r.review_reasons || []).length ? `<div class="reasons">${esc(r.review_reasons.map((x) => REASONS[x] || x).join('، '))}</div>` : ''}
      <table class="table"><tr><th>الحقل</th><th>القيمة</th><th>المصدر والثقة</th></tr>${rows}</table>
      <label class="switch"><span>إظهار أرقام الحسابات كاملة</span><input type="checkbox" id="show-full" ${S.prefs.showFull ? 'checked' : ''}></label>
      <details><summary>النص الخام المستخرج</summary><div class="raw box">${esc(raw || NA)}</div></details>
      <details><summary>سجل التعديلات (${(audit.data || []).length})</summary>${(audit.data || []).map((a) => `<div class="acct"><span class="grow">${esc(a.action)} — ${esc(Object.keys(a.details || {}).map((k) => FIELD_LABELS[k] || k).join('، '))}</span><span class="muted">${esc(a.actor || '')} · ${esc(fmtDateTime(a.at, tz()))}</span></div>`).join('') || '<div class="muted">لا توجد تعديلات.</div>'}</details>
      <div class="muted" style="font-size:12px">وصل: ${esc(fmtDateTime(r.received_at || r.created_at, tz()))} · معرف الرسالة مخفي للخصوصية</div>`,
    foot: `<button class="btn" data-act2="reextract">${icon('refresh-cw', 15)} إعادة التفريغ</button><button class="btn" data-act2="download">${icon('download', 15)} تنزيل الأصل</button><button class="btn btn-primary" data-act2="edit">${icon('pencil', 15)} تعديل</button>`,
    onMount: (m, close) => {
      m.addEventListener('click', async (e) => {
        const c = e.target.closest('[data-copy]');
        if (c) return copyText(c.dataset.copy);
        const b = e.target.closest('[data-act2]');
        if (!b) return;
        const act = b.dataset.act2;
        if (act === 'edit') {
          close();
          editDialog(S.receipts.find((x) => x.id === id) || r);
        } else if (act === 'download') downloadOriginal(r);
        else if (act === 'reextract') reextract(id);
        else if (act === 'apply' || act === 'discard') {
          try {
            if (act === 'apply') {
              const ov = m.querySelector('#ov-manual');
              await api('/api/receipts/apply-proposal', { id, override_manual: ov && ov.checked ? p.manual_conflicts : [] });
              toast('طُبق المقترح');
            } else {
              await api('/api/receipts/discard-proposal', { id });
              toast('تم تجاهل المقترح');
            }
            await refreshReceipt(id);
            render();
            close();
          } catch (err) {
            toast(`تعذر التنفيذ: ${err.message}`);
          }
        }
      });
    },
  });
  el.querySelector('#show-full').addEventListener('change', (e) => {
    S.prefs.showFull = e.target.checked;
    savePrefs();
    closeTopModal();
    detailsDialog(id);
  });
}

async function downloadOriginal(r) {
  if (!r.file_path) return toast(r.receipt_type === 'text' ? 'إيصال نصي — لا يوجد ملف' : 'الملف الأصلي غير متوفر');
  try {
    const url = await signedUrlFor(r.file_path, { download: true });
    const a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';
    a.click();
  } catch (err) {
    toast(`تعذر التنزيل: ${err.message}`);
  }
}

async function reextract(id) {
  try {
    await api('/api/receipts/reprocess', { id, mode: 'propose' });
    toast('أُرسل لإعادة التفريغ — سيظهر «مقترح تحديث» عند الانتهاء');
  } catch (err) {
    toast(`تعذر الإرسال للخادم: ${err.message}`);
  }
}

function moreMenu(id) {
  const r = S.receipts.find((x) => x.id === id);
  if (!r) return;
  const { el, close } = openModal({
    title: 'إجراءات',
    body: `<div style="display:flex;flex-direction:column;gap:8px">
      <button class="btn" data-m="preview">${icon('eye', 16)} معاينة</button>
      <div class="box"><div class="muted" style="font-size:12px;margin-bottom:6px">نقل إلى</div><div class="quick-move">${peopleKeys().map((k) => `<button class="btn btn-sm" data-m="move" data-to="${k}">${esc(recipientLabel(k))}</button>`).join('')}<button class="btn btn-sm" data-m="move" data-to="other">خارج الفريق</button></div></div>
      <button class="btn" data-m="reextract">${icon('refresh-cw', 16)} إعادة التفريغ</button>
      <button class="btn" data-m="download">${icon('download', 16)} تنزيل الأصل</button>
      <button class="btn" data-m="exclude">${icon(r.excluded_from_totals ? 'eye' : 'eye-off', 16)} ${r.excluded_from_totals ? 'إرجاعه للإجماليات' : 'استبعاده من الإجماليات'}</button>
      ${!r.acknowledged_at ? `<button class="btn" data-m="ack">${icon('check', 16)} تعليم كمقروء</button>` : ''}
      ${r.deleted_at ? `<button class="btn" data-m="restore">${icon('undo-2', 16)} استعادة</button>` : `<button class="btn btn-danger" data-m="delete">${icon('trash-2', 16)} حذف</button>`}
    </div>`,
  });
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-m]');
    if (!b) return;
    const m = b.dataset.m;
    close();
    if (m === 'preview') preview(r);
    if (m === 'move') moveReceipt(id, b.dataset.to);
    if (m === 'reextract') reextract(id);
    if (m === 'download') downloadOriginal(r);
    if (m === 'exclude') updateReceipt(id, { excluded_from_totals: !r.excluded_from_totals });
    if (m === 'ack') updateReceipt(id, { acknowledged_at: new Date().toISOString() }, { quiet: true });
    if (m === 'restore') updateReceipt(id, { deleted_at: null });
    if (m === 'delete') {
      if (await confirmDialog('سيُخفى الإيصال ويُستبعد من الإجماليات. يمكن استعادته لاحقًا من فلتر «المحذوفة».', { title: 'حذف الإيصال', okText: 'حذف', danger: true })) {
        await updateReceipt(id, { deleted_at: new Date().toISOString() }, { quiet: true });
        toast('حُذف الإيصال', { action: () => updateReceipt(id, { deleted_at: null }), actionText: 'استعادة' });
      }
    }
  });
}

// إضافة شخص جديد (بطاقة) يدويًا — من تنبيه «مستلم جديد» أو من الإيصال أو من الإعدادات
// من إيصال: يُقترح الاسم ورقم الحساب، ويُنقل الإيصال إليه مؤكدًا
function addPersonDialog(r = null) {
  const name = r ? String(r.recipient_name || r.recipient_name_raw || '').trim() : '';
  const short = name.split(/\s+/).slice(0, name.split(/\s+/).length > 2 ? 2 : 1).join(' ');
  const iban = r && /^SA\d{22}$/.test(String(r.recipient_iban || '').replace(/\s/g, '')) ? String(r.recipient_iban).replace(/\s/g, '') : null;
  const acct = r && String(r.recipient_account || '').replace(/\D/g, '').length >= 8 ? String(r.recipient_account).replace(/\D/g, '') : null;
  const last4 = r && r.recipient_account_last4 ? String(r.recipient_account_last4) : null;
  const accTxt = iban ? `آيبان ${maskAccount(iban)}` : acct ? `حساب ${maskAccount(acct)}` : last4 ? `آخر 4 أرقام •••• ${last4}` : null;
  const { el, close } = openModal({
    title: 'إضافة شخص جديد',
    body: `<div class="grid2">
        <div class="field"><label for="np-display">الاسم على البطاقة</label><input id="np-display" value="${esc(short)}" placeholder="مثال: رائد" autocomplete="off"></div>
        <div class="field"><label for="np-full">الاسم الكامل (للتصنيف التلقائي)</label><input id="np-full" value="${esc(name)}" placeholder="كما يظهر في الإيصالات" autocomplete="off"></div>
        <div class="field"><label for="np-alias">أسماء أو كنى أخرى (افصل بفاصلة) — مثال: ام فرح</label><input id="np-alias" autocomplete="off"></div>
        ${S.v5 ? `<div class="field"><label for="np-role">الدور</label><select id="np-role"><option value="member">عضو في الفريق</option><option value="manager">المدير المالي</option></select></div>` : ''}
      </div>
      ${accTxt ? `<label class="switch"><span>حفظ ${esc(accTxt)} له (يُصنف به تلقائيًا مستقبلًا)</span><input type="checkbox" id="np-acc" checked></label>` : ''}
      ${r ? `<label class="switch"><span>نقل هذا الإيصال إليه واعتماده (${esc(amountText(r.amount, r.currency_code) || UNCLEAR)})</span><input type="checkbox" id="np-move" checked></label>` : ''}
      <p class="muted" style="margin:0;font-size:12px">تظهر له بطاقة بالمستلم والمرسل فورًا. لا تُحذف أي بيانات، ويمكن تعديله أو إخفاؤه من الإعدادات.</p>`,
    foot: `<button class="btn" data-no>إلغاء</button><button class="btn btn-primary" data-save>${icon('user-plus', 16)} إضافة</button>`,
  });
  el.querySelector('[data-no]').addEventListener('click', close);
  el.querySelector('[data-save]').addEventListener('click', async () => {
    const display = el.querySelector('#np-display').value.trim();
    const full = el.querySelector('#np-full').value.trim() || null;
    if (!display) return toast('اكتب الاسم على البطاقة');
    if (S.recipients.some((x) => (x.display_name || '').trim() === display)) return toast('يوجد شخص بنفس الاسم');
    const variants = el.querySelector('#np-alias').value.split(/[،,]/).map((x) => x.trim()).filter(Boolean);
    const key = `p${Date.now().toString(36)}`;
    const row = { key, display_name: display, full_name: full, full_name_variants: variants, aliases: [display.split(/\s+/)[0]].filter((a) => a.length >= 3 && !/^(محمد|احمد|أحمد|عبدالله|عبد)$/.test(a)), sort_order: Math.max(0, ...S.recipients.map((x) => Number(x.sort_order) || 0)) + 1, is_active: true };
    if (S.v5) row.role = el.querySelector('#np-role').value;
    const { error } = await sb.from('recipients').insert(row);
    if (error) return toast(`تعذر الإضافة: ${error.message}`);
    const accOn = el.querySelector('#np-acc') && el.querySelector('#np-acc').checked;
    if (accOn) {
      const acc = iban ? { kind: 'iban', value: iban, last4: iban.slice(-4) } : acct ? { kind: 'account', value: acct, last4: acct.slice(-4) } : { kind: 'masked', value: `****${last4}#${key}`, last4 };
      const ar = await sb.from('recipient_accounts').insert({ recipient_key: key, ...acc, confirmed: true, source: 'manual', created_by: S.session.user.email, note: r ? 'من إيصال' : null });
      if (ar.error) toast(`أُضيف الشخص، وتعذر حفظ الحساب: ${ar.error.message}`);
    }
    S.recipients = await q(sb.from('recipients').select('*').order('sort_order'), 'recipients');
    S.accounts = await q(sb.from('recipient_accounts').select('*').order('created_at'), 'accounts');
    close();
    if (r && el.querySelector('#np-move') && el.querySelector('#np-move').checked) {
      await updateReceipt(r.id, { recipient_category: key, status: r.amount ? 'confirmed' : 'needs_review', needs_review: !r.amount, acknowledged_at: new Date().toISOString(), manual_fields: addManual(r, ['recipient_category', 'status']) }, { quiet: true });
    }
    render();
    toast(`أُضيف «${display}»`);
  });
}

const LABEL_LIKE = /\s(?:تاريخ|رقم|مبلغ|المبلغ|حساب|الحساب|ايبان|آيبان|مرجع|المرجع|رسوم|الرسوم|الحالة|حالة|نوع|العملية|عملية|بنك|البنك|المستفيد|مستفيد|المرسل|المستلم|إنشاء|انشاء|الأمر|الامر|تحويل|حوالة|iban|amount|date|account|reference)\s/i;

function resetLabel(key) {
  const [k, d] = String(key).split('~');
  return d === 'sent' ? `${recipientLabel(k)} (المرسلة)` : recipientLabel(k);
}

// تغيير نوع جهة (مختص/مصروف/غير محدد) — يُحفظ ويطبق على كل حوالاتها
async function setPayeeKind(key, kind) {
  if (!S.v5) return toast('طبّق ترحيل قاعدة البيانات 002 أولًا');
  const g = currentGroups.find((x) => x.key === key);
  const row = { key, display_name: g ? g.name : null, kind, updated_at: new Date().toISOString(), updated_by: S.session.user.email };
  const { error } = await sb.from('payees').upsert(row, { onConflict: 'key' });
  if (error) return toast(`تعذر الحفظ: ${error.message}`);
  const i = S.payees.findIndex((p) => p.key === key);
  if (i >= 0) S.payees[i] = { ...S.payees[i], ...row };
  else S.payees.push(row);
  render();
  toast(`«${g ? g.name : ''}» = ${KIND_LABELS[kind]}`);
}

async function doReset(key, period) {
  const ok = await confirmDialog(`تصفير عداد «${PERIOD_LABEL[period]}» لـ ${resetLabel(key)} فقط. لن تُحذف أي إيصالات، ولن تتأثر الفترات أو الأشخاص الآخرون.`, { title: 'تأكيد التصفير', okText: 'تصفير' });
  if (!ok) return;
  const { error } = await sb.from('period_resets').insert({ recipient_key: key, period });
  if (error) return toast(`تعذر التصفير: ${error.message}`);
  S.resets = await q(sb.from('period_resets').select('*').order('reset_at', { ascending: false }).limit(500), 'resets');
  render();
  toast('تم التصفير (بوقت الخادم)');
}

async function undoReset(key, period) {
  const last = lastResets(S.resets)[`${key}:${period}`];
  if (!last) return;
  if (!(await confirmDialog(`التراجع عن آخر تصفير لـ «${PERIOD_LABEL[period]}» (${fmtDateTime(last.reset_at, tz())})؟`, { okText: 'تراجع' }))) return;
  const { error } = await sb.from('period_resets').update({ undone_at: new Date().toISOString() }).eq('id', last.id);
  if (error) return toast(`تعذر التراجع: ${error.message}`);
  S.resets = await q(sb.from('period_resets').select('*').order('reset_at', { ascending: false }).limit(500), 'resets');
  render();
}

function exportCsv() {
  const rows = filtered();
  const csv = toCsv(rows, [
    { label: 'تاريخ الحوالة', get: (r) => r.transaction_date },
    { label: 'الوقت', get: (r) => r.transaction_time },
    { label: 'المبلغ', get: (r) => r.amount },
    { label: 'العملة', get: (r) => r.currency_code },
    { label: 'الرسوم', get: (r) => r.fees },
    { label: 'المرسل', get: (r) => r.sender_name },
    { label: 'المستلم', get: (r) => r.recipient_name || r.recipient_name_raw },
    { label: 'التصنيف', get: (r) => (r.recipient_category ? recipientLabel(r.recipient_category) : '') },
    { label: 'الحالة', get: (r) => (STATUS_LABELS[r.status] || {}).t || r.status },
    { label: 'محتسب', get: (r) => (isCountable(r) ? 'نعم' : 'لا') },
    { label: 'المرسل من الفريق', get: (r) => (r.sender_category ? recipientLabel(r.sender_category) : '') },
    { label: 'محتسب كمرسل', get: (r) => (isCountableSent(r) ? 'نعم' : 'لا') },
    { label: 'الملاحظة', get: (r) => r.note || '' },
    { label: 'الغرض', get: (r) => (r.purpose ? PURPOSE_LABELS[r.purpose] || r.purpose : '') },
    { label: 'بنك المرسل', get: (r) => r.sender_bank },
    { label: 'بنك المستلم', get: (r) => r.recipient_bank },
    { label: 'آخر 4 للمستلم', get: (r) => r.recipient_account_last4 },
    { label: 'المرجع', get: (r) => r.reference_number },
    { label: 'نوع المستند', get: (r) => r.receipt_type },
    { label: 'وقت الوصول', get: (r) => r.received_at || r.created_at },
  ]);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `receipts-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ===== الإعدادات =====
async function settingsDialog(tab = 'recipients') {
  const tabs = [
    ['recipients', 'المستلمون'],
    ['whatsapp', 'واتساب'],
    ['general', 'عام'],
    ['alerts', 'التنبيهات'],
    ['ai', 'الذكاء الاصطناعي'],
    ['data', 'البيانات'],
    ['log', 'السجل'],
  ];
  const { el, close } = openModal({ title: 'الإعدادات', wide: true, body: `<div class="tabs" role="tablist">${tabs.map(([k, t]) => `<button class="tab" role="tab" data-tab="${k}" aria-selected="${k === tab}">${t}</button>`).join('')}</div><div id="tab-body"></div>` });
  const body = el.querySelector('#tab-body');
  const show = async (k) => {
    el.querySelectorAll('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === k)));
    body.innerHTML = `<div class="muted">${icon('loader-circle', 16, 'spin')} جارٍ التحميل…</div>`;
    try {
      await SETTINGS_TABS[k](body, { close });
    } catch (err) {
      body.innerHTML = `<div class="error">${esc(err.message)}</div>`;
    }
  };
  el.querySelector('.tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) show(b.dataset.tab);
  });
  show(tab);
}

const SETTINGS_TABS = {
  async recipients(body) {
    const draw = () => {
      body.innerHTML = S.recipients
        .map((r) => {
          const accs = S.accounts.filter((a) => a.recipient_key === r.key);
          return `<div class="box" data-rkey="${r.key}" style="margin-bottom:10px">
            <div class="grid2">
              <div class="field"><label>الاسم المختصر</label><input data-f="display_name" value="${esc(r.display_name)}"></div>
              <div class="field"><label>الاسم الكامل</label><input data-f="full_name" value="${esc(r.full_name || '')}" placeholder="${NA}"></div>
              <div class="field"><label>صيغ أخرى للاسم وكنى تُصنف مباشرة (افصل بفاصلة) — مثال: ام فرح</label><input data-f="full_name_variants" value="${esc((r.full_name_variants || []).join('، '))}"></div>
              <div class="field"><label>أسماء بديلة (افصل بفاصلة)</label><input data-f="aliases" value="${esc((r.aliases || []).join('، '))}"></div>
              <div class="field"><label>البنك</label><input data-f="bank" value="${esc(r.bank || '')}"></div>
              <div class="field"><label>ملاحظات</label><input data-f="notes" value="${esc(r.notes || '')}"></div>
              ${'role' in r ? `<div class="field"><label>الدور</label><select data-f="role"><option value="member" ${r.role !== 'manager' ? 'selected' : ''}>عضو في الفريق</option><option value="manager" ${r.role === 'manager' ? 'selected' : ''}>المدير المالي (تفصيل المرسل إلى المختصين)</option></select></div>` : ''}
            </div>
            <label class="switch"><span>السماح بالتصنيف بالاسم المختصر وحده (غير مستحسن)</span><input type="checkbox" data-f="allow_alias_only" ${r.allow_alias_only ? 'checked' : ''}></label>
            <div style="margin-top:8px"><b style="font-size:13px">الحسابات</b>
              ${accs.map((a) => `<div class="acct"><span class="badge ${a.confirmed ? 'green' : 'orange'}">${a.confirmed ? 'مؤكد' : 'مقترح'}</span><span class="grow num" title="${esc(a.value)}">${esc(a.kind === 'iban' ? 'IBAN' : a.kind === 'masked' ? 'مقنع' : 'حساب')} ${esc(S.prefs.showFull ? a.value : maskAccount(a.value))}</span><span class="muted" style="font-size:11px">${esc(a.source)}${a.note ? ` · ${esc(a.note)}` : ''}</span>${a.confirmed ? '' : `<button class="btn btn-sm" data-acc-confirm="${a.id}">تأكيد</button>`}<button class="icon-btn" data-acc-del="${a.id}" aria-label="حذف الحساب">${icon('trash-2', 15)}</button></div>`).join('') || `<div class="muted" style="font-size:13px">لا توجد حسابات مسجلة — التصنيف سيعتمد على الاسم الكامل وسيرسل الحالات غير المؤكدة للمراجعة.</div>`}
              <div class="grid2" style="margin-top:8px">
                <div class="field"><label>نوع</label><select data-new="kind"><option value="iban">IBAN</option><option value="account">رقم حساب</option></select></div>
                <div class="field"><label>الرقم</label><input data-new="value" inputmode="text" autocomplete="off" placeholder="SA… أو رقم الحساب"></div>
              </div>
              <button class="btn btn-sm" data-acc-add style="margin-top:6px">${icon('plus', 14)} إضافة حساب</button>
            </div>
            <div style="margin-top:10px;display:flex;justify-content:flex-end"><button class="btn btn-primary btn-sm" data-save-r>${icon('check', 14)} حفظ ${esc(r.display_name)}</button></div>
          </div>`;
        })
        .join('');
    };
    const drawAll = () => {
      draw();
      body.insertAdjacentHTML('afterbegin', `<div style="display:flex;justify-content:flex-end;margin-bottom:10px"><button class="btn btn-primary btn-sm" data-add-person>${icon('user-plus', 14)} إضافة شخص</button></div>`);
    };
    drawAll();
    body.onclick = async (e) => {
      if (e.target.closest('[data-add-person]')) return addPersonDialog(null);
      const box = e.target.closest('[data-rkey]');
      if (!box) return;
      const key = box.dataset.rkey;
      const split = (v) => v.split(/[،,]/).map((s) => s.trim()).filter(Boolean);
      try {
        if (e.target.closest('[data-save-r]')) {
          const g = (f) => box.querySelector(`[data-f="${f}"]`);
          const patch = {
            display_name: g('display_name').value.trim() || recipientLabel(key),
            full_name: g('full_name').value.trim() || null,
            full_name_variants: split(g('full_name_variants').value),
            aliases: split(g('aliases').value),
            bank: g('bank').value.trim() || null,
            notes: g('notes').value.trim() || null,
            allow_alias_only: g('allow_alias_only').checked,
            updated_at: new Date().toISOString(),
          };
          if (g('role')) patch.role = g('role').value;
          const { error } = await sb.from('recipients').update(patch).eq('key', key);
          if (error) throw error;
          S.recipients = await q(sb.from('recipients').select('*').order('sort_order'), 'recipients');
          toast('تم حفظ بيانات المستلم');
          render();
        } else if (e.target.closest('[data-acc-add]')) {
          const kind = box.querySelector('[data-new="kind"]').value;
          let value = box.querySelector('[data-new="value"]').value.replace(/[\s-]/g, '').toUpperCase();
          if (kind === 'iban' && !/^SA\d{22}$/.test(value)) return toast('الآيبان السعودي يتكون من SA و22 رقمًا');
          if (kind === 'account' && !/^\d{8,24}$/.test(value)) return toast('رقم الحساب يجب أن يكون من 8 إلى 24 رقمًا');
          if (kind === 'iban' && !ibanValid(value) && !(await confirmDialog('رقم الآيبان لا يجتاز التحقق (mod-97) وقد يكون فيه خطأ. حفظه مع ذلك؟', { okText: 'حفظ' }))) return;
          const { error } = await sb.from('recipient_accounts').insert({ recipient_key: key, kind, value, last4: value.slice(-4), confirmed: true, source: 'manual', created_by: S.session.user.email });
          if (error) throw error;
          S.accounts = await q(sb.from('recipient_accounts').select('*').order('created_at'), 'accounts');
          toast('أُضيف الحساب');
          draw();
        } else if (e.target.closest('[data-acc-del]')) {
          if (!(await confirmDialog('حذف هذا الحساب من سجل المستلم؟ لن تتأثر الإيصالات المحفوظة.', { danger: true, okText: 'حذف' }))) return;
          const { error } = await sb.from('recipient_accounts').delete().eq('id', e.target.closest('[data-acc-del]').dataset.accDel);
          if (error) throw error;
          S.accounts = await q(sb.from('recipient_accounts').select('*').order('created_at'), 'accounts');
          draw();
        } else if (e.target.closest('[data-acc-confirm]')) {
          const { error } = await sb.from('recipient_accounts').update({ confirmed: true }).eq('id', e.target.closest('[data-acc-confirm]').dataset.accConfirm);
          if (error) throw error;
          S.accounts = await q(sb.from('recipient_accounts').select('*').order('created_at'), 'accounts');
          draw();
        }
      } catch (err) {
        toast(`تعذر الحفظ: ${err.message}`);
      }
    };
  },

  async whatsapp(body) {
    let st;
    try {
      st = await api('/api/status');
    } catch (err) {
      body.innerHTML = `<div class="box"><b>تعذر الوصول إلى الخادم</b><div class="muted">${esc(err.message)} — قد يكون الخادم في وضع السكون (Render المجاني). أعد المحاولة بعد دقيقة.</div></div>`;
      return;
    }
    const wa = st.whatsapp || {};
    body.innerHTML = `<div class="box">
        <div class="switch"><span>الحالة</span><b>${esc(wa.status || '—')}</b></div>
        <div class="switch"><span>الحساب المربوط</span><span class="num">${esc(wa.account || '—')}</span></div>
        <div class="switch"><span>المجموعة</span><span>${esc(wa.target_group_name || (wa.target_group_configured ? 'محددة' : 'غير محددة'))}</span></div>
        <div class="switch"><span>آخر رسالة</span><span>${esc(wa.last_message_at ? timeAgo(wa.last_message_at) : '—')}</span></div>
        <div class="switch"><span>المهام: بالانتظار / فاشلة</span><span class="num">${st.jobs ? `${st.jobs.pending} / ${st.jobs.failed + st.jobs.dead}` : '—'}</span></div>
        <div class="switch"><span>ذاكرة الخادم</span><span class="num">${st.memory_mb} MB</span></div>
        <div class="muted" style="font-size:12px;margin-top:6px">${icon('shield-check', 14)} وضع القراءة فقط: لا إرسال ولا ردود ولا تعليم كمقروء، ومجموعة واحدة فقط.</div>
      </div>
      ${st.qr_svg ? `<div class="box" style="text-align:center"><b>امسح الرمز من واتساب ← الأجهزة المرتبطة</b><div class="qr" style="margin-top:8px">${st.qr_svg}</div></div>` : ''}
      ${wa.status !== 'connected' ? `<div class="box"><b>الربط برقم الهاتف</b><div class="grid2" style="margin-top:6px"><div class="field"><label>الرقم مع رمز الدولة</label><input id="pair-phone" inputmode="numeric" placeholder="9677xxxxxxxx"></div><div class="field" style="justify-content:flex-end"><button class="btn" id="pair-btn">${icon('link', 15)} طلب كود الربط</button></div></div><div id="pair-out" class="num" style="font-size:22px;font-weight:700;text-align:center"></div></div>` : ''}
      ${st.groups.length ? `<div class="box"><b>اختيار المجموعة المصدر</b>${st.groups.map((g) => `<div class="acct"><span class="grow">${esc(g.subject)} <span class="muted">(${g.size})</span></span>${g.selected ? '<span class="badge green">المحددة</span>' : `<button class="btn btn-sm" data-group="${esc(g.id)}">اختيار</button>`}</div>`).join('')}</div>` : ''}
      <div class="box"><b>إعادة الربط</b><div class="muted" style="font-size:13px">يحذف بيانات جلسة واتساب الحالية فقط (تبقى الإيصالات والإعدادات) ويعرض رمز QR جديدًا. استخدمه فقط عند الخروج من الهاتف.</div><button class="btn btn-danger btn-sm" id="relink" style="margin-top:6px">إعادة الربط</button></div>`;
    body.onclick = async (e) => {
      try {
        if (e.target.closest('#pair-btn')) {
          const r = await api('/api/whatsapp/pair', { phone: body.querySelector('#pair-phone').value });
          body.querySelector('#pair-out').textContent = r.already_connected ? 'متصل بالفعل' : r.code || '';
        } else if (e.target.closest('[data-group]')) {
          await api('/api/whatsapp/select-group', { jid: e.target.closest('[data-group]').dataset.group });
          toast('تم تحديد المجموعة');
          SETTINGS_TABS.whatsapp(body);
        } else if (e.target.closest('#relink')) {
          if (!(await confirmDialog('سيتم فصل جلسة واتساب الحالية وستحتاج لمسح رمز QR جديد.', { danger: true, okText: 'إعادة الربط', typed: 'RELINK' }))) return;
          await api('/api/whatsapp/relink', { confirm: 'RELINK' });
          toast('جارٍ إنشاء جلسة جديدة…');
          setTimeout(() => SETTINGS_TABS.whatsapp(body), 4000);
        }
      } catch (err) {
        toast(`تعذر التنفيذ: ${err.message}`);
      }
    };
  },

  async general(body) {
    const zones = ['Asia/Riyadh', 'Asia/Aden', 'Asia/Dubai', 'Africa/Cairo', 'Europe/Istanbul'];
    const days = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
    body.innerHTML = `<div class="grid2">
      <div class="field"><label>المنطقة الزمنية</label><select id="s-tz">${zones.map((z) => `<option ${z === tz() ? 'selected' : ''}>${z}</option>`).join('')}</select></div>
      <div class="field"><label>بداية الأسبوع</label><select id="s-ws">${days.map((d, i) => `<option value="${i}" ${Number(S.settings.week_start) === i ? 'selected' : ''}>${d}</option>`).join('')}</select></div>
      <div class="field"><label>سياسة الإيصالات المتأخرة</label><select id="s-late"><option value="received_date" ${S.settings.late_receipt_policy !== 'transaction_date' ? 'selected' : ''}>حسب وقت وصول الإيصال (الافتراضي)</option><option value="transaction_date" ${S.settings.late_receipt_policy === 'transaction_date' ? 'selected' : ''}>حسب تاريخ الحوالة المكتوب في الإيصال</option></select></div>
    </div>
    <div class="box muted" style="font-size:13px">حسب تاريخ الحوالة: إيصال حوالة الأمس الذي يصل اليوم يُحتسب في إجمالي الأمس (وفي الأسبوع والشهر إن كان ضمنهما) ولا يُضاف إلى «اليوم». وفي كل الحالات: الإيصال الذي وصل قبل آخر تصفير لا يعود للعداد بعده.</div>
    <div style="display:flex;justify-content:flex-end"><button class="btn btn-primary" id="s-save">${icon('check', 16)} حفظ</button></div>`;
    body.querySelector('#s-save').onclick = async () => {
      try {
        for (const [key, value] of [
          ['timezone', body.querySelector('#s-tz').value],
          ['week_start', Number(body.querySelector('#s-ws').value)],
          ['late_receipt_policy', body.querySelector('#s-late').value],
        ]) {
          const { error } = await sb.from('app_settings').upsert({ key, value, updated_at: new Date().toISOString(), updated_by: S.session.user.email });
          if (error) throw error;
          S.settings[key] = value;
        }
        toast('تم حفظ الإعدادات');
        render();
      } catch (err) {
        toast(`تعذر الحفظ: ${err.message}`);
      }
    };
  },

  async alerts(body) {
    const perm = 'Notification' in window ? Notification.permission : 'unsupported';
    body.innerHTML = `<label class="switch"><span>${icon('volume-2', 16)} صوت عند وصول إيصال لمستلم خارج الفريق أو بحاجة للمراجعة</span><input type="checkbox" id="a-sound" ${S.prefs.sound ? 'checked' : ''}></label>
      <label class="switch"><span>${icon('bell', 16)} إشعارات المتصفح (عندما تكون الصفحة في الخلفية)</span><input type="checkbox" id="a-notify" ${S.prefs.browserNotify ? 'checked' : ''} ${perm === 'unsupported' ? 'disabled' : ''}></label>
      <div class="muted" style="font-size:12px">حالة إذن الإشعارات: ${esc({ granted: 'مسموح', denied: 'مرفوض (غيّره من إعدادات المتصفح)', default: 'لم يُطلب بعد', unsupported: 'غير مدعوم' }[perm])}. التنبيه لا يتكرر لنفس الإيصال بعد إعادة التحميل.</div>
      <button class="btn btn-sm" id="a-test">${icon('volume-2', 14)} تجربة الصوت</button>`;
    body.querySelector('#a-sound').onchange = (e) => {
      S.prefs.sound = e.target.checked;
      savePrefs();
      if (e.target.checked) beep();
    };
    body.querySelector('#a-test').onclick = beep;
    body.querySelector('#a-notify').onchange = async (e) => {
      if (e.target.checked && Notification.permission !== 'granted') {
        const p = await Notification.requestPermission();
        if (p !== 'granted') {
          e.target.checked = false;
          toast('لم يُسمح بالإشعارات');
        }
      }
      S.prefs.browserNotify = e.target.checked;
      savePrefs();
    };
  },

  async ai(body) {
    let st = null;
    try {
      st = await api('/api/status');
    } catch {
      /* الخادم غير متاح */
    }
    const v = st ? st.vision : null;
    body.innerHTML = `<div class="box"><b>${icon('bot', 16)} نموذج الرؤية (اختياري)</b>
      <p class="muted" style="font-size:13px;margin:6px 0">الوضع الافتراضي محلي بالكامل (LOCAL_ONLY): لا تُرسل أي صورة أو PDF لأي جهة خارجية. عند التفعيل يُستخدم النموذج فقط للحقول غير المؤكدة (HYBRID)، يقبل الخادم مفاتيح Gemini أو OpenRouter أو OpenAI أو Anthropic، ويبدّل بينها تلقائيًا عند انتهاء الحصة أو رفض المفتاح. قد يُحتسب الاستخدام على حسابك لدى المزود، والطبقة المجانية في Gemini قد تستخدم البيانات لتحسين خدماتها.</p>
      <div class="switch"><span>المفاتيح على الخادم</span><b>${v ? (v.has_key ? `${(v.keys || []).length} (${esc((v.providers || []).join('، '))})` : 'لا يوجد') : 'غير معروف'}</b></div>
      ${(v && v.keys ? v.keys : []).map((k) => `<div class="switch"><span class="num" dir="ltr">${esc(k.provider || '؟')} ${esc(k.key)}</span><span class="muted">${esc({ ready: 'جاهز', rate_limited: 'انتهت الحصة مؤقتًا', rejected_key: 'مرفوض', unknown_format: 'صيغة غير معروفة', model_error: 'خطأ نموذج', temporary_error: 'خطأ مؤقت', no_vision_model: 'لا نموذج صور', no_free_vision_model: 'لا نموذج مجاني' }[k.status] || k.status)}${k.model ? ` · ${esc(k.model)}` : ''}</span></div>`).join('')}
      <div class="switch"><span>الوضع الفعلي الآن</span><b>${esc(v ? v.mode : '—')}</b></div>
      <label class="switch"><span>أوافق على إرسال صور الإيصالات غير الواضحة إلى نموذج الرؤية</span><input type="checkbox" id="ai-on" ${S.settings.vision_enabled === true ? 'checked' : ''}></label>
      ${v && !v.has_key ? '<div class="muted" style="font-size:12px">لن يعمل حتى يُضاف مفتاح في متغيرات بيئة Render: VISION_API_KEYS (مفتاح أو عدة مفاتيح مفصولة بفاصلة) أو GEMINI_API_KEY.</div>' : ''}</div>`;
    body.querySelector('#ai-on').onchange = async (e) => {
      const on = e.target.checked;
      if (on && !(await confirmDialog('سيتم إرسال صور/ملفات الإيصالات غير الواضحة فقط إلى مزود خارجي (صاحب المفتاح: Gemini أو OpenRouter أو غيره) لاستخراج الحقول. هل توافق؟', { okText: 'أوافق' }))) {
        e.target.checked = false;
        return;
      }
      const { error } = await sb.from('app_settings').upsert({ key: 'vision_enabled', value: on, updated_at: new Date().toISOString(), updated_by: S.session.user.email });
      if (error) {
        e.target.checked = !on;
        return toast(`تعذر الحفظ: ${error.message}`);
      }
      S.settings.vision_enabled = on;
      toast(on ? 'تم التفعيل' : 'تم الإيقاف — المعالجة محلية فقط');
    };
  },

  async data(body) {
    const proposals = S.receipts.filter((r) => r.proposed_at && !r.deleted_at);
    const legacy = S.receipts.filter((r) => r.legacy && !r.deleted_at).length;
    body.innerHTML = `<div class="box"><b>إعادة معالجة الإيصالات</b>
        <p class="muted" style="font-size:13px;margin:6px 0">تُعاد قراءة الإيصالات بالمحرك الجديد وتظهر النتيجة «مقترحًا» تراجعه قبل التطبيق. التعديلات اليدوية لا تُستبدل إلا بموافقتك.</p>
        <div class="grid2"><div class="field"><label>النطاق</label><select id="bulk-scope"><option value="legacy">الإيصالات القديمة (${legacy})</option><option value="needs_review">بحاجة للمراجعة</option><option value="failed">الفاشلة</option><option value="all">الكل (آخر 500)</option></select></div>
        <div class="field" style="justify-content:flex-end"><button class="btn" id="bulk-run">${icon('refresh-cw', 15)} بدء إعادة المعالجة</button></div></div></div>
      <div class="box"><b>المقترحات الجاهزة: ${proposals.length}</b>
        <p class="muted" style="font-size:13px;margin:6px 0">راجع كل مقترح من «التفاصيل» أو طبّق كل المقترحات الخالية من تعارض مع تعديل يدوي.</p>
        <button class="btn btn-primary btn-sm" id="apply-all" ${proposals.length ? '' : 'disabled'}>${icon('list-checks', 15)} تطبيق المقترحات الآمنة</button></div>
      <div class="box"><b>المهام الفاشلة</b><div style="margin-top:6px"><button class="btn btn-sm" id="retry-jobs">${icon('rotate-ccw', 14)} إعادة المحاولة</button></div></div>
      <div class="box"><b>تصدير</b><div style="margin-top:6px"><button class="btn btn-sm" id="exp">${icon('file-down', 14)} تصدير CSV (حسب الفلتر الحالي)</button></div></div>`;
    body.onclick = async (e) => {
      try {
        if (e.target.closest('#bulk-run')) {
          const r = await api('/api/receipts/reprocess-bulk', { scope: body.querySelector('#bulk-scope').value });
          toast(`أُضيف ${r.queued} إيصال لطابور إعادة المعالجة`);
        } else if (e.target.closest('#apply-all')) {
          const { data } = await sb.from('receipts').select('id,proposed_extraction').not('proposed_at', 'is', null).is('deleted_at', null);
          const safe = (data || []).filter((r) => r.proposed_extraction && !(r.proposed_extraction.manual_conflicts || []).length).map((r) => r.id);
          if (!safe.length) return toast('لا توجد مقترحات خالية من التعارض');
          if (!(await confirmDialog(`تطبيق ${safe.length} مقترح؟ (المقترحات المتعارضة مع تعديل يدوي تبقى للمراجعة)`, { okText: 'تطبيق' }))) return;
          const r = await api('/api/receipts/apply-proposal', { ids: safe });
          toast(`طُبق ${r.results.filter((x) => x.applied).length} مقترح`);
          await loadAll();
          render();
        } else if (e.target.closest('#retry-jobs')) {
          const r = await api('/api/jobs/retry', {});
          toast(`أُعيدت ${r.requeued} مهمة للطابور`);
        } else if (e.target.closest('#exp')) exportCsv();
      } catch (err) {
        toast(`تعذر التنفيذ: ${err.message}`);
      }
    };
  },

  async log(body) {
    const audit = await q(sb.from('audit_log').select('*').order('at', { ascending: false }).limit(100), 'audit');
    body.innerHTML = `<div class="box"><b>سجل التصفير</b>${S.resets.slice(0, 50).map((r) => `<div class="acct"><span class="grow">${esc(recipientLabel(r.recipient_key))} · ${PERIOD_LABEL[r.period]}</span><span class="muted">${esc(fmtDateTime(r.reset_at, tz()))} · ${esc(r.created_by || '')}${r.undone_at ? ' · <b>متراجع عنه</b>' : ''}</span></div>`).join('') || '<div class="muted">لا يوجد</div>'}</div>
      <div class="box"><b>سجل العمليات</b>${audit.map((a) => `<div class="acct"><span class="grow">${esc(a.action)} · ${esc(a.entity || '')} ${a.details ? `<span class="muted">${esc(Object.keys(a.details).slice(0, 4).map((k) => FIELD_LABELS[k] || k).join('، '))}</span>` : ''}</span><span class="muted">${esc(a.actor || '')} · ${esc(fmtDateTime(a.at, tz()))}</span></div>`).join('') || '<div class="muted">لا يوجد</div>'}</div>`;
  },
};

function ibanValid(iban) {
  const s = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of s) {
    const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

// ===== الأحداث =====
app.addEventListener('click', async (e) => {
  const copy = e.target.closest('[data-copy]');
  if (copy && !e.target.closest('button')) return copyText(copy.dataset.copy);
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  const id = b.dataset.id;
  if (act === 'select') {
    S.selected = b.dataset.key ? (S.selected === b.dataset.key ? null : b.dataset.key) : null;
    S.dir = 'received';
    S.bucket = null;
    S.payee = null;
    S.limit = 30;
    render();
  } else if (act === 'dir') {
    S.dir = b.dataset.dir === 'sent' ? 'sent' : 'received';
    S.bucket = null;
    S.payee = null;
    S.limit = 30;
    render();
  } else if (act === 'bucket') {
    S.bucket = b.dataset.kind;
    S.payee = null;
    S.limit = 30;
    render();
  } else if (act === 'payee') {
    S.payee = S.payee === b.dataset.key ? null : b.dataset.key;
    S.limit = 30;
    render();
    const list = document.querySelector('.list');
    if (S.payee && list) list.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else if (act === 'crumb') {
    const lvl = b.dataset.level;
    if (lvl === 'person') S.dir = 'received';
    if (lvl === 'person' || lvl === 'dir') S.bucket = null;
    S.payee = null;
    render();
  } else if (act === 'add-person') {
    addPersonDialog(id ? S.receipts.find((r) => r.id === id) : null);
  } else if (act === 'payee-kind') {
    setPayeeKind(b.dataset.key, b.dataset.kind);
  } else if (act === 'refresh') {
    b.querySelector('svg').classList.add('spin');
    try {
      await loadAll();
      render();
      toast('تم التحديث');
    } catch (err) {
      toast(err.message);
    }
  } else if (act === 'theme') {
    S.prefs.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    savePrefs();
    applyTheme();
    render();
  } else if (act === 'settings') settingsDialog();
  else if (act === 'move') moveReceipt(id, b.dataset.to);
  else if (act === 'ack') updateReceipt(id, { acknowledged_at: new Date().toISOString() }, { quiet: true });
  else if (act === 'ack-all') {
    const ids = filtered().filter((r) => !r.acknowledged_at).map((r) => r.id);
    if (ids.length) {
      const { error } = await sb.from('receipts').update({ acknowledged_at: new Date().toISOString() }).in('id', ids);
      if (error) return toast(error.message);
      await loadAll();
      render();
    }
  } else if (act === 'edit') editDialog(S.receipts.find((r) => r.id === id));
  else if (act === 'details') detailsDialog(id);
  else if (act === 'more') moreMenu(id);
  else if (act === 'reset') doReset(b.dataset.key, b.dataset.period);
  else if (act === 'undo-reset') undoReset(b.dataset.key, b.dataset.period);
  else if (act === 'toggle-filters') {
    S.filters.showFilters = !S.filters.showFilters;
    render();
  } else if (act === 'clear-filters') {
    S.filters = { ...S.filters, q: '', from: '', to: '', bank: '', type: '', status: '' };
    render();
  } else if (act === 'export') exportCsv();
  else if (act === 'more-rows') {
    S.limit += 30;
    render();
  }
});

let searchTimer = null;
app.addEventListener('input', (e) => {
  if (e.target.id === 'q') {
    S.filters.q = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(render, 200);
  }
});
app.addEventListener('change', (e) => {
  const map = { 'f-from': 'from', 'f-to': 'to', 'f-bank': 'bank', 'f-type': 'type', 'f-status': 'status', 'f-sort': 'sort' };
  if (map[e.target.id]) {
    S.filters[map[e.target.id]] = e.target.value;
    S.limit = 30;
    render();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !isViewerOpen()) closeTopModal();
});
setInterval(() => {
  const el = document.getElementById('last-sync');
  if (el && S.lastSync) el.textContent = timeAgo(S.lastSync);
}, 30000);

// ===== التشغيل (دخول مباشر بلا شاشة تسجيل — بطلب المالك) =====
async function startApp(session) {
  S.session = session;
  app.innerHTML = `<div class="login"><div class="muted">${icon('loader-circle', 22, 'spin')} جارٍ تحميل البيانات…</div></div>`;
  try {
    await loadAll();
  } catch (err) {
    app.innerHTML = `<div class="login"><div class="login-card"><div class="brand"><div class="brand-mark">${icon('wallet', 20)}</div><h1>إدارة الحوالات</h1></div><div class="error">تعذر تحميل البيانات: ${esc(err.message)}</div><button class="btn btn-primary" type="button" id="btn-retry-load">إعادة المحاولة</button></div></div>`;
    const rb = document.getElementById('btn-retry-load');
    if (rb) rb.addEventListener('click', () => startApp(session));
    return;
  }
  // لا تنبيهات صوتية لما كان موجودًا قبل فتح الصفحة
  for (const r of S.receipts) if (['other_recipient', 'needs_review'].includes(r.status)) notified.add(r.id);
  render();
  subscribe();
}

// الدخول المباشر للوحة بدون شاشة حساب مشرف (بناءً على طلب المالك)
startApp({ access_token: 'direct-owner-access', user: { id: 'owner', email: 'owner@local' } });

if (TEST) window.__APP_STATE__ = S;
