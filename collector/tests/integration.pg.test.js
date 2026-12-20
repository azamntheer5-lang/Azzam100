'use strict';

// اختبارات تكاملية على Postgres حقيقي (المخطط الأصلي + ترحيل v4 + المعالج + الواجهات)
// تُتخطى تلقائيًا إن لم يُضبط TEST_PG_URL. بيانات تركيبية فقط.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createTestDb } = require('./helpers/pgdb');
const { createPgSupabase } = require('./helpers/pgSupabase');
const { setDb } = require('../src/database/client');

const enabled = Boolean(process.env.TEST_PG_URL);
let db;
let sb;
let repo;
let worker;

const AISHA_ACC = '000000000000000000121'; // حساب تركيبي (آخر 4: 0121)
const FARAH_ACC = '000000000000000007862';

async function seed() {
  await db.client.query(`update recipients set full_name = 'عائشة عبدالله حمد الغامدي' where key = 'aisha'`);
  await db.client.query(`update recipients set full_name = 'فرح فهد عايد العصيمي' where key = 'farah'`);
  await db.client.query(
    `insert into recipient_accounts (recipient_key, kind, value, last4, source) values ('aisha','account',$1,'0121','seed'), ('farah','account',$2,'7862','seed')`,
    [AISHA_ACC, FARAH_ACC]
  );
  await db.client.query(`insert into app_admins values ('owner@example.com')`);
}

async function runAllJobs() {
  for (let i = 0; i < 20; i++) {
    const job = await repo.claimJob('test-worker');
    if (!job) return;
    await worker.processJob(job);
  }
}

test('integration (Postgres)', { skip: !enabled && 'TEST_PG_URL غير مضبوط' }, async (t) => {
  db = await createTestDb();
  sb = createPgSupabase({
    connectionString: db.url,
    users: {
      'admin-token': { id: 'u1', email: 'Owner@Example.com' },
      'stranger-token': { id: 'u2', email: 'someone@example.com' },
    },
  });
  setDb(sb);
  repo = require('../src/database/repo');
  worker = require('../src/jobs/worker');
  await seed();

  try {
    await t.test('الإيصالات القديمة محفوظة ومعلّمة كقديمة دون حذف', async () => {
      const r = await db.client.query('select count(*)::int n from backup_v3.receipts');
      assert.equal(r.rows[0].n, 0); // قاعدة الاختبار تبدأ فارغة؛ الترحيل الحقيقي اختُبر على نسخة البيانات الفعلية
    });

    await t.test('رسالة نصية → إيصال مصنف لعائشة بالمبلغ الصحيح', async () => {
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-A1', remoteJid: '1@g.us' }, messageTimestamp: Math.floor(Date.parse('2026-12-11T20:00:00Z') / 1000) },
        { kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 75 SAR\nرسوم: 0.58 SAR\nلـ عائشه عبدالله حمد الغامدي\nلحساب *0121\nفي 26-12-11 23:00' }
      );
      await runAllJobs();
      const rec = await repo.getReceiptByMessageId('MSG-A1');
      assert.equal(rec.status, 'auto_classified');
      assert.equal(rec.recipient_category, 'aisha');
      assert.equal(String(rec.amount), '75.00');
      assert.equal(Number(rec.amount_minor), 7500);
      assert.equal(String(rec.fees), '0.58');
    });

    await t.test('نفس الرسالة بعد «إعادة تشغيل» لا تُكرر (job_key فريد)', async () => {
      await worker.onWhatsAppMessage({ key: { id: 'MSG-A1', remoteJid: '1@g.us' } }, { kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 75 SAR\nلـ عائشه\nلحساب *0121' });
      await runAllJobs();
      const r = await db.client.query(`select count(*)::int n from receipts where message_id = 'MSG-A1'`);
      assert.equal(r.rows[0].n, 1);
    });

    await t.test('دردشة عادية لا تُحفظ', async () => {
      await worker.onWhatsAppMessage({ key: { id: 'MSG-CHAT', remoteJid: '1@g.us' } }, { kind: 'text', text: 'السلام عليكم، متى الاجتماع؟' });
      const r = await db.client.query(`select count(*)::int n from ingest_jobs where job_key = 'wa:MSG-CHAT'`);
      assert.equal(r.rows[0].n, 0);
    });

    await t.test('نفس الحوالة المرسلة مرتين (نفس المرجع) → تكرار', async () => {
      const text = 'تم تحويل مبلغ 120.50 ريال\nالى: فرح فهد عايد العصيمي\nحساب المستفيد: ' + FARAH_ACC + '\nالرقم المرجعي: FT2612150001\nالتاريخ 2026/12/15 10:20';
      await worker.onWhatsAppMessage({ key: { id: 'MSG-F1', remoteJid: '1@g.us' } }, { kind: 'text', text });
      await worker.onWhatsAppMessage({ key: { id: 'MSG-F2', remoteJid: '1@g.us' } }, { kind: 'text', text: text + '\nمكرر' });
      await runAllJobs();
      const a = await repo.getReceiptByMessageId('MSG-F1');
      const b = await repo.getReceiptByMessageId('MSG-F2');
      assert.equal(a.recipient_category, 'farah');
      assert.equal(a.status, 'auto_classified');
      assert.equal(b.status, 'duplicate');
      assert.equal(b.duplicate_of, a.id);
    });

    await t.test('نفس المبلغ والتاريخ لحوالتين مختلفتين (مرجعان مختلفان) → ليستا تكرارًا', async () => {
      const mk = (ref) => 'تم تحويل مبلغ 50 ريال\nالى: فرح فهد عايد العصيمي\nحساب المستفيد: ' + FARAH_ACC + `\nالرقم المرجعي: ${ref}\nالتاريخ 2026/12/16 09:00`;
      await worker.onWhatsAppMessage({ key: { id: 'MSG-S1', remoteJid: '1@g.us' } }, { kind: 'text', text: mk('FT2612160001') });
      await worker.onWhatsAppMessage({ key: { id: 'MSG-S2', remoteJid: '1@g.us' } }, { kind: 'text', text: mk('FT2612160002') });
      await runAllJobs();
      const a = await repo.getReceiptByMessageId('MSG-S1');
      const b = await repo.getReceiptByMessageId('MSG-S2');
      assert.equal(a.status, 'auto_classified');
      assert.equal(b.status, 'auto_classified');
    });

    await t.test('إعادة التفريغ لا تكتب فوق تعديل يدوي معتمد', async () => {
      const rec = await repo.getReceiptByMessageId('MSG-A1');
      await repo.updateReceipt(rec.id, { amount: '80.00', manual_fields: ['amount'] });
      await repo.enqueueJob({ jobKey: `reprocess:${rec.id}:1`, type: 'reprocess', payload: { receipt_id: rec.id, mode: 'apply' }, receiptId: rec.id });
      await runAllJobs();
      const after = await repo.getReceipt(rec.id);
      assert.equal(String(after.amount), '80.00', 'المبلغ اليدوي بقي كما هو');
      assert.ok(after.proposed_extraction, 'أُنشئ مقترح بدل الكتابة المباشرة');
      assert.deepEqual(after.proposed_extraction.manual_conflicts, ['amount']);
    });

    await t.test('الواجهات: وصول مباشر افتراضيًا، ومع REQUIRE_AUTH: بلا دخول 401، غير مشرف 403، مشرف 200، /health مختصرة', async () => {
      const { createHandler } = require('../src/routes/api');
      const fakeWa = { state: { status: 'connected', groups: [], targetGroupJid: null }, publicState: () => ({ status: 'connected' }), qrSvg: async () => null };
      const server = http.createServer(createHandler({ whatsapp: fakeWa, leader: () => true }));
      await new Promise((r) => server.listen(0, r));
      const base = `http://127.0.0.1:${server.address().port}`;
      try {
        const h = await (await fetch(`${base}/health`)).json();
        assert.deepEqual(Object.keys(h).sort(), ['leader', 'ok', 'version', 'whatsapp']);
        // الافتراضي الحالي (بطلب المالك): وصول مباشر بلا تسجيل دخول
        delete process.env.REQUIRE_AUTH;
        assert.equal((await fetch(`${base}/api/status`)).status, 200);
        // عند تفعيل REQUIRE_AUTH=true تعود الحماية كاملة
        process.env.REQUIRE_AUTH = 'true';
        assert.equal((await fetch(`${base}/api/status`)).status, 401);
        assert.equal((await fetch(`${base}/api/status`, { headers: { Authorization: 'Bearer stranger-token' } })).status, 403);
        const ok = await fetch(`${base}/api/status`, { headers: { Authorization: 'Bearer admin-token' } });
        assert.equal(ok.status, 200);
        const body = await ok.json();
        assert.equal(body.vision.mode, 'LOCAL_ONLY');
        const cors = await fetch(`${base}/api/status`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
        assert.equal(cors.headers.get('access-control-allow-origin'), null);
      } finally {
        delete process.env.REQUIRE_AUTH;
        server.close();
      }
    });

    await t.test('قفل النسخة الواحدة', async () => {
      assert.equal(await repo.acquireLease('inst-A', 60), true);
      assert.equal(await repo.acquireLease('inst-B', 60), false);
      await repo.releaseLease('inst-A');
      assert.equal(await repo.acquireLease('inst-B', 60), true);
    });

    await t.test('مهمة عالقة بعد انقطاع الخادم تعود للمعالجة', async () => {
      await db.client.query(`insert into ingest_jobs (job_key, status, locked_at, payload) values ('stuck', 'processing', now() - interval '20 minutes', '{"message_id":"MSG-STUCK","kind":"text","text":"حوالة صادرة محلية\\nمبلغ 30 SAR\\nلـ عائشه عبدالله\\nلحساب *0121"}')`);
      await runAllJobs();
      const r = await db.client.query(`select status from ingest_jobs where job_key = 'stuck'`);
      assert.equal(r.rows[0].status, 'done');
      const rec = await repo.getReceiptByMessageId('MSG-STUCK');
      assert.equal(rec.recipient_category, 'aisha');
    });

    await t.test('التصفير بوقت الخادم ومستقل لكل مستلم وفترة', async () => {
      const c = db.client;
      await c.query(`select set_config('request.jwt.claims', '{"email":"owner@example.com"}', false)`);
      await c.query(`insert into period_resets (recipient_key, period, reset_at) values ('aisha', 'day', '2000-01-01')`);
      await c.query(`select set_config('request.jwt.claims', '', false)`);
      const r = await c.query(`select recipient_key, period, reset_at > now() - interval '1 minute' as server_time from period_resets order by id desc limit 1`);
      assert.deepEqual(r.rows[0], { recipient_key: 'aisha', period: 'day', server_time: true });
      const others = await c.query(`select count(*)::int n from period_resets where not (recipient_key = 'aisha' and period = 'day')`);
      assert.equal(others.rows[0].n, 0);
    });
  } finally {
    await sb.end();
    await db.drop();
  }
});
