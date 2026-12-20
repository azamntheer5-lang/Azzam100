'use strict';

// حماية جلسة واتساب أثناء النشر: النسخة الجديدة لا تتصل بواتساب قبل انتهاء مهلة الإقلاع
const test = require('node:test');
const assert = require('node:assert/strict');

test('واتساب يبدأ بعد مهلة الإقلاع فقط وبعد الحصول على القفل', async () => {
  process.env.SUPABASE_URL = 'http://127.0.0.1:9';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-placeholder';
  process.env.WHATSAPP_START_DELAY_MS = '1500';
  process.env.PORT = '0';

  const repo = require('../src/database/repo');
  const whatsapp = require('../src/whatsapp/client');
  const worker = require('../src/jobs/worker');
  let startedAt = null;
  repo.acquireLease = async () => true;
  repo.releaseLease = async () => {};
  repo.setSystemStatus = async () => {};
  whatsapp.start = async () => {
    startedAt = Date.now();
  };
  whatsapp.stop = async () => {};
  worker.start = () => {};
  worker.stop = () => {};

  const t0 = Date.now();
  const { main } = require('../src/app');
  await main();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(startedAt, null, 'لم يبدأ واتساب فورًا');
  await new Promise((r) => setTimeout(r, 1600));
  assert.ok(startedAt, 'بدأ بعد المهلة');
  assert.ok(startedAt - t0 >= 1400, `بدأ بعد ${startedAt - t0}ms`);
  process.emit('SIGTERM');
  await new Promise((r) => setTimeout(r, 100));
});
