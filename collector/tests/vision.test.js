'use strict';

// نموذج الرؤية: لا يعمل دون مفتاح وموافقة، ويرفض أي قيمة بلا دليل أو غير صالحة (بلا اتصال خارجي)
const test = require('node:test');
const assert = require('node:assert/strict');
const { effectiveMode, validateToCandidates, createVisionHook } = require('../src/vision/openrouter');

test('الوضع الافتراضي محلي فقط: بلا مفتاح صالح أو بلا موافقة', async () => {
  for (const n of ['OPENROUTER_API_KEY', 'VISION_MODEL', 'VISION_API_KEYS', 'GEMINI_API_KEY']) delete process.env[n];
  assert.equal(effectiveMode(true), 'LOCAL_ONLY');
  process.env.VISION_API_KEYS = 'not-a-known-key-format';
  assert.equal(effectiveMode(true), 'LOCAL_ONLY', 'صيغة مفتاح غير معروفة لا تُفعّل شيئًا');
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-test-key-not-real-000000';
  assert.equal(effectiveMode(false), 'LOCAL_ONLY', 'بلا موافقة يبقى محليًا');
  assert.equal(effectiveMode(true), 'HYBRID', 'اسم النموذج يُختار تلقائيًا من قائمة المزود');
  const hook = createVisionHook({ consent: false });
  const r = await hook.maybeRun({ kind: 'image', buffer: Buffer.from('x'), resolved: {} });
  assert.equal(r.used, false);
  for (const n of ['OPENROUTER_API_KEY', 'VISION_API_KEYS']) delete process.env[n];
});

test('التحقق من مخرجات النموذج: لا قيم بلا دليل، آيبان يجتاز mod-97، مبالغ صالحة فقط', () => {
  const v = validateToCandidates(
    {
      is_receipt: true,
      amount: { value: '1,250.75', evidence: 'المبلغ 1,250.75 SAR', confidence: 0.9 },
      fees: { value: '0', evidence: 'الرسوم 0', confidence: 0.9 },
      recipient_name: { value: 'عائشة عبدالله حمد الغامدي', evidence: '', confidence: 0.9 },
      recipient_iban: { value: 'SA0000000000000000000000', evidence: 'IBAN', confidence: 0.9 },
      recipient_account: { value: '****0121', evidence: 'لحساب ****0121', confidence: 0.8 },
      transaction_date: { value: '2026-02-30', evidence: '30/02', confidence: 0.8 },
      sender_name: { value: 'سالم خالد', evidence: 'من سالم خالد', confidence: 0.8 },
    },
    'test-model'
  );
  const res = v.cands.resolve();
  assert.equal(res.amount.value, '1250.75');
  assert.equal(res.recipient_name, undefined, 'رُفض لعدم وجود دليل');
  assert.equal(res.recipient_iban, undefined, 'رُفض لفشل التحقق');
  assert.equal(res.recipient_account_last4.value, '0121');
  assert.equal(res.transaction_date, undefined, 'تاريخ غير موجود');
  assert.equal(res.sender_name.value, 'سالم خالد');
  assert.ok(v.rejected.includes('recipient_name:no_evidence'));
  assert.ok(v.rejected.includes('recipient_iban:checksum'));
  assert.ok(v.rejected.includes('fees:invalid'));
});

test('المفاتيح: التعرف على المزود، والتبديل التلقائي عند انتهاء الحصة أو رفض المفتاح', async () => {
  const P = require('../src/vision/providers');
  P._resetState();
  const gem1 = 'AIzaSyTEST_key_number_one_00000000000';
  const gem2 = 'AIzaSyTEST_key_number_two_00000000000';
  const orKey = 'sk-or-v1-testkey0000000000000000';
  assert.equal(P.detectProvider(gem1), 'gemini');
  assert.equal(P.detectProvider(orKey), 'openrouter');
  assert.equal(P.detectProvider('sk-ant-api03-x'), 'anthropic');
  assert.equal(P.detectProvider('sk-proj-abc'), 'openai');
  assert.equal(P.detectProvider('hello'), null);
  const env = { VISION_API_KEYS: `${gem1}, ${gem2}\n${orKey}`, GEMINI_API_KEY: gem1 };
  assert.equal(P.collectKeys(env).length, 3, 'المكرر يُحذف');
  assert.ok(!JSON.stringify(P.keyStatus(env)).includes(gem1), 'المفتاح لا يظهر كاملًا');

  // مزود وهمي: المفتاح الأول انتهت حصته، الثاني مرفوض، الثالث يعمل
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const key = (opts.headers['x-goog-api-key'] || opts.headers.Authorization || '').replace('Bearer ', '');
    calls.push({ url: String(url), key });
    const json = (status, body, headers = {}) => ({ ok: status < 400, status, headers: { get: (h) => headers[h.toLowerCase()] || null }, json: async () => body });
    if (/\/models(\?|$)/.test(url) && /googleapis/.test(url)) return json(200, { models: [
      { name: 'models/gemini-9.0-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-9.0-flash-tts', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-9', supportedGenerationMethods: ['embedContent'] },
    ] });
    if (/openrouter\.ai\/api\/v1\/models/.test(url)) return json(200, { data: [
      { id: 'paid/vision', architecture: { input_modalities: ['text', 'image'] }, pricing: { prompt: '0.000001', completion: '0.000002' } },
      { id: 'free/text-only:free', architecture: { input_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } },
      { id: 'free/vl-model:free', architecture: { input_modalities: ['text', 'image'] }, pricing: { prompt: '0', completion: '0' } },
    ] });
    if (key === gem1) return json(429, { error: { message: 'quota' } }, { 'retry-after': '120' });
    if (key === gem2) return json(403, { error: { message: 'API key not valid' } });
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'free/vl-model:free', 'لا يُختار تلقائيًا إلا نموذج صور مجاني');
    return json(200, { model: body.model, choices: [{ message: { content: '```json\n{"is_receipt":true,"amount":{"value":"80.00","evidence":"80.00","confidence":0.9}}\n```' } }] });
  };
  try {
    let t = 1000000;
    const r = await P.runWithRotation({ prompt: 'p', schema: {}, images: [], text: 'x', env, now: () => t });
    assert.equal(r.provider, 'openrouter');
    assert.equal(r.json.amount.value, '80.00');
    assert.deepEqual(P.keyStatus(env, t).map((k) => k.status), ['rate_limited', 'rejected_key', 'ready']);
    // الطلب التالي يتخطى المفتاحين المؤجلين مباشرة
    calls.length = 0;
    await P.runWithRotation({ prompt: 'p', schema: {}, images: [], text: 'x', env, now: () => t + 1000 });
    assert.ok(calls.every((c) => c.key === orKey), 'لا محاولات على المفتاحين المؤجلين');
    // بعد انتهاء مهلة الحصة يعود المفتاح الأول للتجربة
    t += 3 * 60000;
    assert.equal(P.keyStatus(env, t)[0].status, 'ready');
    assert.equal(P.keyStatus(env, t)[1].status, 'rejected_key', 'المرفوض يبقى مستبعدًا ساعات');
    assert.equal(P.pickGeminiModel([{ name: 'models/gemini-9.0-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-9.5-flash-preview', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-9.0-pro', supportedGenerationMethods: ['generateContent'] }]), 'gemini-9.0-flash', 'المستقر يُفضَّل على التجريبي');
  } finally {
    global.fetch = realFetch;
    P._resetState();
  }
});
