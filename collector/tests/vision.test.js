'use strict';

// نموذج الرؤية: لا يعمل دون مفتاح وموافقة، ويرفض أي قيمة بلا دليل أو غير صالحة (بلا اتصال خارجي)
const test = require('node:test');
const assert = require('node:assert/strict');
const { effectiveMode, validateToCandidates, createVisionHook } = require('../src/vision/openrouter');

test('الوضع الافتراضي محلي فقط: بلا مفتاح أو بلا موافقة', async () => {
  delete process.env.OPENROUTER_API_KEY;
  assert.equal(effectiveMode(true), 'LOCAL_ONLY');
  process.env.OPENROUTER_API_KEY = 'test-key-not-real';
  assert.equal(effectiveMode(false), 'LOCAL_ONLY');
  delete process.env.VISION_MODEL;
  assert.equal(effectiveMode(true), 'LOCAL_ONLY', 'بلا اسم نموذج صريح يبقى محليًا');
  process.env.VISION_MODEL = 'vendor/some-model';
  assert.equal(effectiveMode(true), 'HYBRID');
  const hook = createVisionHook({ consent: false });
  const r = await hook.maybeRun({ kind: 'image', buffer: Buffer.from('x'), resolved: {} });
  assert.equal(r.used, false);
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.VISION_MODEL;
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
