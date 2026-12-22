'use strict';

// مزودو نماذج الرؤية ومجمع المفاتيح.
// - يقبل أي عدد من المفاتيح من أي مزود مدعوم، ويتعرف على المزود من شكل المفتاح نفسه.
// - يبدّل بين المفاتيح تلقائيًا: مفتاح انتهت حصته (429) يُؤجَّل، ومفتاح مرفوض (401/403) يُستبعد مؤقتًا.
// - اسم النموذج: إن لم يُحدَّد صراحة يُختار من قائمة نماذج المزود نفسه (لا نخمّن أسماء)،
//   وفي OpenRouter لا يُختار تلقائيًا إلا نموذج مجاني (سعره صفر) حتى لا تُفرض تكلفة دون قصد.
// - المفاتيح لا تُسجَّل في السجلات ولا تُعاد للواجهة إلا مقنّعة.

const { createLogger } = require('../utils/logger');

const log = createLogger('vision');

const PROVIDERS = ['openrouter', 'gemini', 'openai', 'anthropic'];

function detectProvider(key) {
  const k = String(key || '').trim();
  if (/^sk-or-/.test(k)) return 'openrouter';
  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(k)) return 'gemini';
  if (/^sk-ant-/.test(k)) return 'anthropic';
  if (/^sk-/.test(k)) return 'openai';
  return null;
}

function maskKey(key) {
  const k = String(key || '');
  if (k.length < 12) return '••••';
  return `${k.slice(0, 5)}…${k.slice(-4)}`;
}

function splitKeys(v) {
  return String(v || '')
    .split(/[\s,;]+/)
    .map((x) => x.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

// كل المفاتيح من متغيرات البيئة: VISION_API_KEYS (عدة مفاتيح مفصولة بفاصلة أو سطر) + المتغيرات المعتادة لكل مزود
function collectKeys(env = process.env) {
  const names = [
    'VISION_API_KEYS', 'VISION_API_KEY',
    'GEMINI_API_KEYS', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
    'OPENROUTER_API_KEYS', 'OPENROUTER_API_KEY',
    'OPENAI_API_KEYS', 'OPENAI_API_KEY',
    'ANTHROPIC_API_KEYS', 'ANTHROPIC_API_KEY',
  ];
  const seen = new Set();
  const out = [];
  for (const n of names) {
    for (const key of splitKeys(env[n])) {
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, provider: detectProvider(key), masked: maskKey(key) });
    }
  }
  return out;
}

// اسم نموذج صريح لكل مزود (اختياري). VISION_MODEL القديم يُنسب لمزوده من شكل الاسم.
function explicitModel(provider, env = process.env) {
  const per = (env[`VISION_MODEL_${provider.toUpperCase()}`] || '').trim();
  if (per) return per;
  const generic = (env.VISION_MODEL || '').trim();
  if (!generic) return '';
  if (generic.includes('/')) return provider === 'openrouter' ? generic : '';
  if (/^(models\/)?gemini/i.test(generic)) return provider === 'gemini' ? generic.replace(/^models\//, '') : '';
  if (/^claude/i.test(generic)) return provider === 'anthropic' ? generic : '';
  if (/^(gpt|o\d|chatgpt)/i.test(generic)) return provider === 'openai' ? generic : '';
  return '';
}

class HttpError extends Error {
  constructor(provider, status, message, retryAfterMs) {
    super(`${provider}_http_${status}${message ? `: ${String(message).slice(0, 160)}` : ''}`);
    this.status = status;
    this.retryAfterMs = retryAfterMs || null;
  }
}

async function http(provider, url, { method = 'GET', headers = {}, body, timeoutMs = 45000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const ra = Number(res.headers.get('retry-after'));
      const msg = data?.error?.message || data?.error?.type || data?.message || '';
      throw new HttpError(provider, res.status, msg, Number.isFinite(ra) && ra > 0 ? ra * 1000 : null);
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') throw new HttpError(provider, 408, 'timeout');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- اختيار النموذج من قائمة المزود ----------

const versionOf = (s) => (String(s).match(/(\d+(?:\.\d+)?)/) || [0, 0])[1] * 1;

function pickGeminiModel(models) {
  const ok = (models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter((n) => /^gemini-/.test(n) && !/(tts|image|live|embed|audio|native|thinking|robotics|computer)/i.test(n));
  const rank = (n) => [/flash/.test(n) && !/lite/.test(n) ? 2 : /flash/.test(n) ? 1 : 0, /(preview|exp)/.test(n) ? 0 : 1, versionOf(n.replace(/^gemini-/, ''))];
  ok.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i];
    return a.length - b.length;
  });
  return ok[0] || null;
}

function pickOpenRouterModel(models) {
  const free = (models || []).filter((m) => {
    const mods = m.architecture?.input_modalities || [];
    const p = m.pricing || {};
    return mods.includes('image') && Number(p.prompt) === 0 && Number(p.completion) === 0 && Number(p.image || 0) === 0;
  });
  const rank = (m) => (/gemini/i.test(m.id) ? 3 : /qwen.*vl|vl/i.test(m.id) ? 2 : 1) * 1e7 + Math.min(Number(m.context_length) || 0, 9e6);
  free.sort((a, b) => rank(b) - rank(a));
  return free[0] ? free[0].id : null;
}

function pickOpenAIModel(models) {
  const ok = (models || [])
    .filter((m) => /^gpt-/.test(m.id) && !/(audio|realtime|tts|transcribe|search|image|instruct|codex|oss)/i.test(m.id) && !/-\d{4}-\d{2}-\d{2}$/.test(m.id));
  const rank = (m) => (/mini/.test(m.id) && !/nano/.test(m.id) ? 2 : /nano/.test(m.id) ? 0 : 1) * 1e11 + (Number(m.created) || 0);
  ok.sort((a, b) => rank(b) - rank(a));
  return ok[0] ? ok[0].id : null;
}

function pickAnthropicModel(models) {
  const ok = (models || []).filter((m) => /^claude-/.test(m.id));
  const t = (m) => Date.parse(m.created_at || 0) || 0;
  const rank = (m) => (/haiku/.test(m.id) ? 2 : /sonnet/.test(m.id) ? 1 : 0) * 1e13 + t(m);
  ok.sort((a, b) => rank(b) - rank(a));
  return ok[0] ? ok[0].id : null;
}

async function discoverModel(provider, key, timeoutMs) {
  if (provider === 'gemini') {
    const d = await http(provider, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key }, timeoutMs });
    return pickGeminiModel(d.models);
  }
  if (provider === 'openrouter') {
    const d = await http(provider, 'https://openrouter.ai/api/v1/models', { headers: { Authorization: `Bearer ${key}` }, timeoutMs });
    return pickOpenRouterModel(d.data);
  }
  if (provider === 'openai') {
    const d = await http(provider, 'https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${key}` }, timeoutMs });
    return pickOpenAIModel(d.data);
  }
  if (provider === 'anthropic') {
    const d = await http(provider, 'https://api.anthropic.com/v1/models?limit=100', { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, timeoutMs });
    return pickAnthropicModel(d.data);
  }
  return null;
}

// ---------- الاستدعاء لكل مزود (المخرج: نص JSON) ----------

function parseJsonText(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try {
    return JSON.parse(s);
  } catch {
    const m = s.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error('invalid_json_output');
  }
}

async function callProvider({ provider, key, model, prompt, schema, images, text, timeoutMs }) {
  const userText = text ? `${prompt}\n\nنص الإيصال:\n${text.slice(0, 6000)}` : prompt;
  if (provider === 'openrouter' || provider === 'openai') {
    const content = [{ type: 'text', text: userText }];
    for (const img of images) content.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.buffer.toString('base64')}` } });
    const body = { model, messages: [{ role: 'user', content }], response_format: { type: 'json_schema', json_schema: schema } };
    // بعض نماذج OpenAI الحديثة ترفض temperature غير الافتراضية؛ نضبطها فقط عبر OpenRouter
    if (provider === 'openrouter') body.temperature = 0;
    let url = 'https://api.openai.com/v1/chat/completions';
    const headers = { Authorization: `Bearer ${key}` };
    if (provider === 'openrouter') {
      url = 'https://openrouter.ai/api/v1/chat/completions';
      headers['X-Title'] = 'Receipts Manager';
      // عدم السماح للمزودين الذين يحتفظون بالبيانات للتدريب
      body.provider = { data_collection: 'deny', require_parameters: true };
    }
    const d = await http(provider, url, { method: 'POST', headers, body, timeoutMs });
    return { json: parseJsonText(d?.choices?.[0]?.message?.content), usage: d.usage || null, model: d.model || model };
  }
  if (provider === 'gemini') {
    const parts = [{ text: userText }];
    for (const img of images) parts.push({ inline_data: { mime_type: img.mime, data: img.buffer.toString('base64') } });
    const body = { contents: [{ role: 'user', parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } };
    const d = await http(provider, `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': key }, body, timeoutMs });
    const raw = (d?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    if (!raw) throw new HttpError(provider, 502, d?.promptFeedback?.blockReason || 'empty_response');
    return { json: parseJsonText(raw), usage: d.usageMetadata || null, model };
  }
  if (provider === 'anthropic') {
    const content = [];
    for (const img of images) content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.buffer.toString('base64') } });
    content.push({ type: 'text', text: `${userText}\n\nأعد JSON فقط دون أي نص آخر.` });
    const d = await http(provider, 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: { model, max_tokens: 2500, temperature: 0, messages: [{ role: 'user', content }] },
      timeoutMs,
    });
    const raw = (d?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    return { json: parseJsonText(raw), usage: d.usage || null, model: d.model || model };
  }
  throw new Error('unsupported_provider');
}

// ---------- مجمع المفاتيح مع التبديل التلقائي ----------

const state = new Map(); // key -> { until, reason, model, modelAt, failures, okCount, lastError }
const MODEL_TTL_MS = 24 * 3600 * 1000;

function st(key) {
  if (!state.has(key)) state.set(key, { until: 0, reason: null, model: null, modelAt: 0, failures: 0, okCount: 0, lastError: null });
  return state.get(key);
}

let cursor = 0;

function usableKeys(env = process.env) {
  return collectKeys(env).filter((k) => k.provider);
}

function keyStatus(env = process.env, now = Date.now()) {
  return collectKeys(env).map((k) => {
    const s = state.get(k.key);
    let status = 'ready';
    if (!k.provider) status = 'unknown_format';
    else if (s && s.until > now) status = s.reason || 'cooldown';
    return { provider: k.provider, key: k.masked, status, model: (s && s.model) || explicitModel(k.provider || 'x', env) || null, ok: s ? s.okCount : 0, last_error: s ? s.lastError : null };
  });
}

// يجرب المفاتيح بالتناوب حتى ينجح أحدها؛ يتخطى المؤجَّل منها
async function runWithRotation({ prompt, schema, images, text, timeoutMs = 45000, env = process.env, now = () => Date.now() }) {
  const keys = usableKeys(env);
  if (!keys.length) throw new Error('no_usable_api_key');
  const start = cursor++ % keys.length;
  const order = keys.slice(start).concat(keys.slice(0, start));
  const ready = order.filter((k) => st(k.key).until <= now());
  // إن كانت كلها مؤجلة نجرب أقربها انتهاءً بدل التوقف التام
  const tries = ready.length ? ready : [order.slice().sort((a, b) => st(a.key).until - st(b.key).until)[0]];
  let lastErr = null;
  for (const k of tries) {
    const s = st(k.key);
    try {
      let model = explicitModel(k.provider, env);
      if (!model) {
        if (!s.model || now() - s.modelAt > MODEL_TTL_MS) {
          s.model = await discoverModel(k.provider, k.key, Math.min(timeoutMs, 20000));
          s.modelAt = now();
        }
        model = s.model;
      }
      if (!model) {
        s.until = now() + 6 * 3600 * 1000;
        s.reason = k.provider === 'openrouter' ? 'no_free_vision_model' : 'no_vision_model';
        s.lastError = s.reason;
        lastErr = new Error(s.reason);
        continue;
      }
      const r = await callProvider({ provider: k.provider, key: k.key, model, prompt, schema, images, text, timeoutMs });
      s.failures = 0;
      s.okCount += 1;
      s.lastError = null;
      s.reason = null;
      return { ...r, provider: k.provider, key: k.masked };
    } catch (err) {
      lastErr = err;
      s.failures += 1;
      s.lastError = String(err.message || err).slice(0, 160);
      const code = err.status || 0;
      if (code === 401 || code === 403) {
        s.until = now() + 6 * 3600 * 1000;
        s.reason = 'rejected_key';
      } else if (code === 429) {
        s.until = now() + Math.max(err.retryAfterMs || 0, 60000 * Math.min(s.failures, 10));
        s.reason = 'rate_limited';
      } else if (code === 404 || code === 400) {
        // نموذج غير موجود أو لا يقبل الطلب: نعيد اختيار النموذج في المرة القادمة
        s.model = null;
        s.until = now() + 10 * 60000;
        s.reason = 'model_error';
      } else {
        s.until = now() + 30000;
        s.reason = 'temporary_error';
      }
      log.warn(`فشل مفتاح ${k.provider} ${k.masked}، التبديل للتالي`, s.lastError);
    }
  }
  throw lastErr || new Error('all_keys_failed');
}

function _resetState() {
  state.clear();
  cursor = 0;
}

module.exports = {
  PROVIDERS,
  detectProvider,
  maskKey,
  collectKeys,
  usableKeys,
  explicitModel,
  keyStatus,
  runWithRotation,
  pickGeminiModel,
  pickOpenRouterModel,
  pickOpenAIModel,
  pickAnthropicModel,
  parseJsonText,
  _resetState,
};
