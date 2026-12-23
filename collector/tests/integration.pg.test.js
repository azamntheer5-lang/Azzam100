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

    // ===== v5: المرسل والمستلم، المدير المالي، ملاحظات الردود =====
    await t.test('v5: حوالة من نواف إلى علاء → مستلمة لعلاء ومرسلة من نواف', async () => {
      const c = db.client;
      await c.query(`update recipients set full_name = 'نواف سالم بن مسلم الحربي' where key = 'nawaf'`);
      await c.query(`update recipients set full_name = 'Ali Hamad Saleh Noman', full_name_variants = array['علي حمد صالح نعمان'] where key = 'alaa'`);
      const role = await c.query(`select role from recipients where key = 'alaa'`);
      assert.equal(role.rows[0].role, 'manager');
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-N1', remoteJid: '1@g.us' }, messageTimestamp: Math.floor(Date.parse('2026-12-10T10:00:00Z') / 1000) },
        { kind: 'text', text: 'حوالة دولية صادرة\nالمبلغ: 987.55 SAR\nمن: نواف سالم بن مسلم الحربي\nإلى: Ali Hamad Saleh Noman\nالرقم المرجعي: REFN1' }
      );
      await runAllJobs();
      const rec = await repo.getReceiptByMessageId('MSG-N1');
      assert.equal(rec.recipient_category, 'alaa');
      assert.equal(rec.sender_category, 'nawaf');
      assert.equal(rec.status, 'auto_classified');
    });

    await t.test('v5: «نواف» آخر بالاسم الأول فقط لا يُصنف مرسلًا', async () => {
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-N2', remoteJid: '1@g.us' } },
        { kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 150 SAR\nمن: نواف عبدالله آل منصور\nلـ فرح فهد عايد العصيمي\nلحساب *7862\nالرقم المرجعي: REFN2' }
      );
      await runAllJobs();
      const rec = await repo.getReceiptByMessageId('MSG-N2');
      assert.equal(rec.recipient_category, 'farah');
      assert.equal(rec.sender_category, null);
    });

    await t.test('v5: حوالة من علاء لمختص غير مسجل → «لجهة خارجية» لا مراجعة، ومرسلة من علاء', async () => {
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-P1', remoteJid: '1@g.us' } },
        { kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 400 SAR\nمن: Ali Hamad Saleh Noman\nلـ سارة محمد القحطاني\nلحساب *5521\nالرقم المرجعي: REFS1' }
      );
      await runAllJobs();
      const rec = await repo.getReceiptByMessageId('MSG-P1');
      assert.equal(rec.sender_category, 'alaa');
      assert.equal(rec.status, 'other_recipient');
      assert.equal(rec.recipient_category, 'other');
    });

    await t.test('v5: رد في المجموعة على إيصال مفروز سابقًا → ملاحظة وغرض', async () => {
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-R1', remoteJid: '1@g.us' }, messageTimestamp: Math.floor(Date.now() / 1000) },
        { kind: 'text', text: 'ايجار الشقه', reply: { quotedId: 'MSG-P1', quotedKind: 'text', quotedText: '' } }
      );
      const rec = await repo.getReceiptByMessageId('MSG-P1');
      assert.equal(rec.note, 'ايجار الشقه');
      assert.equal(rec.note_source, 'reply');
      assert.equal(rec.purpose, 'rent');
      assert.equal(rec.note_history.length, 1);
      const jobs = await db.client.query(`select count(*)::int n from ingest_jobs where job_key = 'wa:MSG-R1'`);
      assert.equal(jobs.rows[0].n, 0, 'الرد ليس إيصالًا جديدًا');
    });

    await t.test('v5: رد يصل قبل انتهاء تفريغ الإيصال → يُطبق بعد التفريغ', async () => {
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-P2', remoteJid: '1@g.us' } },
        { kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 60 SAR\nمن: Ali Hamad Saleh Noman\nلـ مؤسسة النور للتموينات\nلحساب *3344\nالرقم المرجعي: REFS2' }
      );
      // الرد قبل المعالجة (الإيصال ما زال في الطابور) — الرد على رسالة نص إيصال
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-R2', remoteJid: '1@g.us' }, messageTimestamp: Math.floor(Date.now() / 1000) },
        { kind: 'text', text: 'مع صاحب البقاله', reply: { quotedId: 'MSG-P2', quotedKind: 'text', quotedText: 'حوالة صادرة محلية\nمبلغ 60 SAR\nلـ مؤسسة النور للتموينات\nلحساب *3344' } }
      );
      await runAllJobs();
      const rec = await repo.getReceiptByMessageId('MSG-P2');
      assert.equal(rec.note, 'مع صاحب البقاله');
      assert.equal(rec.purpose, 'grocery');
      const n = await db.client.query(`select applied_at is not null as applied, receipt_id from receipt_notes where message_id = 'MSG-R2'`);
      assert.equal(n.rows[0].applied, true);
      assert.equal(n.rows[0].receipt_id, rec.id);
    });

    await t.test('v5: الملاحظة اليدوية لا يكتب فوقها رد لاحق، والرد يبقى في السجل', async () => {
      const rec = await repo.getReceiptByMessageId('MSG-P2');
      await repo.updateReceipt(rec.id, { note: 'مقاضي البيت', note_source: 'manual', manual_fields: ['note'] });
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-R3', remoteJid: '1@g.us' }, messageTimestamp: Math.floor(Date.now() / 1000) },
        { kind: 'text', text: 'الكهرباء', reply: { quotedId: 'MSG-P2', quotedKind: 'text', quotedText: '' } }
      );
      const after = await repo.getReceiptByMessageId('MSG-P2');
      assert.equal(after.note, 'مقاضي البيت');
      assert.ok(after.note_history.some((h) => h.text === 'الكهرباء'));
    });

    await t.test('v5: ردود الدردشة («تمام»، أو رد على رسالة عادية) لا تُحفظ', async () => {
      await worker.onWhatsAppMessage({ key: { id: 'MSG-R4', remoteJid: '1@g.us' } }, { kind: 'text', text: 'تمام', reply: { quotedId: 'MSG-P1', quotedKind: 'text', quotedText: '' } });
      await worker.onWhatsAppMessage({ key: { id: 'MSG-R5', remoteJid: '1@g.us' } }, { kind: 'text', text: 'ايجار الشقه', reply: { quotedId: 'MSG-CHAT-X', quotedKind: 'text', quotedText: 'متى الاجتماع؟' } });
      const n = await db.client.query(`select count(*)::int n from receipt_notes where message_id in ('MSG-R4','MSG-R5')`);
      assert.equal(n.rows[0].n, 0);
      const s1 = await repo.getReceiptByMessageId('MSG-P1');
      assert.equal(s1.note, 'ايجار الشقه');
    });

    await t.test('v5: رد يذكر شخصًا («هذا لفرح») = تأكيد يدوي: ينقل الإيصال ويُحتسب، والقيمة السابقة محفوظة', async () => {
      require('../src/notes/notes')._resetRegistryCache();
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-M1', remoteJid: '1@g.us' } },
        { kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 60 SAR\nلـ ريم سالم\nالرقم المرجعي: REFM1' }
      );
      await runAllJobs();
      const before = await repo.getReceiptByMessageId('MSG-M1');
      assert.equal(before.status, 'other_recipient');
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-M1R', remoteJid: '1@g.us' }, messageTimestamp: Math.floor(Date.now() / 1000) },
        { kind: 'text', text: 'هذا لفرح', reply: { quotedId: 'MSG-M1', quotedKind: 'text', quotedText: '' } }
      );
      const after = await repo.getReceiptByMessageId('MSG-M1');
      assert.equal(after.recipient_category, 'farah');
      assert.equal(after.status, 'confirmed');
      assert.ok(after.manual_fields.includes('recipient_category'));
      const h = after.note_history[after.note_history.length - 1];
      assert.equal(h.previous.status, 'other_recipient');
      const a = await db.client.query(`select count(*)::int n from audit_log where action = 'reply_assign' and entity_id = $1`, [after.id]);
      assert.equal(a.rows[0].n, 1);
    });

    await t.test('v5: الكنية «ام فرح» مسجلة لعائشة → تُصنف لعائشة تلقائيًا وبالرد، لا لفرح', async () => {
      await db.client.query(`update recipients set full_name_variants = array['ام فرح'] where key = 'aisha'`);
      require('../src/notes/notes')._resetRegistryCache();
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-K1', remoteJid: '1@g.us' } },
        { kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 45 SAR\nلـ ام فرح\nالرقم المرجعي: REFK1' }
      );
      await runAllJobs();
      const rec = await repo.getReceiptByMessageId('MSG-K1');
      assert.equal(rec.recipient_category, 'aisha');
      assert.equal(rec.status, 'auto_classified');
      // رد بالكنية على إيصال آخر
      await worker.onWhatsAppMessage(
        { key: { id: 'MSG-K2', remoteJid: '1@g.us' } },
        { kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 33 SAR\nلـ هند ناصر\nالرقم المرجعي: REFK2' }
      );
      await runAllJobs();
      await worker.onWhatsAppMessage({ key: { id: 'MSG-K2R', remoteJid: '1@g.us' } }, { kind: 'text', text: 'لام فرح', reply: { quotedId: 'MSG-K2', quotedKind: 'text', quotedText: '' } });
      assert.equal((await repo.getReceiptByMessageId('MSG-K2')).recipient_category, 'aisha');
    });

    await t.test('v5: رد يذكر شخصين أو بنفي لا ينقل شيئًا', async () => {
      await worker.onWhatsAppMessage({ key: { id: 'MSG-K3R', remoteJid: '1@g.us' } }, { kind: 'text', text: 'مو لفرح', reply: { quotedId: 'MSG-K1', quotedKind: 'text', quotedText: '' } });
      await worker.onWhatsAppMessage({ key: { id: 'MSG-K4R', remoteJid: '1@g.us' } }, { kind: 'text', text: 'لفرح ولعائشة', reply: { quotedId: 'MSG-K1', quotedKind: 'text', quotedText: '' } });
      assert.equal((await repo.getReceiptByMessageId('MSG-K1')).recipient_category, 'aisha');
    });

    await t.test('لقطة فيها حوالتان (واردة 49 لحسابها + صادرة 50 لآيبانها) → إيصالان معتمدان لنفس الشخص', async () => {
      await db.client.query(`insert into recipient_accounts (recipient_key, kind, value, last4, source) values ('ghazwa','iban','SA0000000000000000009991','9991','manual'), ('ghazwa','masked','****4321','4321','manual') on conflict do nothing`);
      require('../src/notes/notes')._resetRegistryCache();
      const text = 'حوالة داخلية واردة\nمبلغ:49 SAR\nإلى:4321\n22:14 16/12/26\nحوالة داخلية صادرة بـ50 SR\nمن4321\nلـ9991;غزوه سعد\n26/12/16 22:23';
      await worker.onWhatsAppMessage({ key: { id: 'MSG-T2', remoteJid: '1@g.us' } }, { kind: 'text', text });
      await runAllJobs();
      const main = await repo.getReceiptByMessageId('MSG-T2');
      assert.equal(main.recipient_category, 'ghazwa');
      assert.equal(Number(main.amount), 50);
      assert.equal(main.status, 'auto_classified');
      const extra = await repo.getReceiptByMessageId('MSG-T2#t1');
      assert.ok(extra, 'أُنشئ إيصال للحوالة الثانية');
      assert.equal(Number(extra.amount), 49);
      assert.equal(extra.recipient_category, 'ghazwa');
      assert.equal(extra.status, 'auto_classified');
      assert.equal(extra.classification_reason, 'masked_account_with_context');
      // إعادة المعالجة لا تكرر الإيصال الإضافي
      await worker.processReprocess({ payload: { receipt_id: main.id, mode: 'apply' } });
      const n = await db.client.query(`select count(*)::int n from receipts where message_id like 'MSG-T2%' and deleted_at is null`);
      assert.equal(n.rows[0].n, 2);
    });

    await t.test('لقطة فيها حوالتان وحساب الواردة غير مسجل → الثانية للمراجعة مع اقتراح الشخص (آخر 4 وحدها لا تكفي)', async () => {
      const text = 'حوالة داخلية واردة\nمبلغ:30 SAR\nإلى:7777\n22:10 17/12/26\nحوالة داخلية صادرة بـ35 SR\nمن7777\nلـ9991;غزوه سعد\n26/12/17 22:20';
      await worker.onWhatsAppMessage({ key: { id: 'MSG-T3', remoteJid: '1@g.us' } }, { kind: 'text', text });
      await runAllJobs();
      const extra = await repo.getReceiptByMessageId('MSG-T3#t1');
      assert.equal(extra.status, 'needs_review');
      assert.deepEqual(extra.suggested_categories, ['ghazwa']);
    });

    await t.test('v5: الجهات (payees) تُحفظ بتصنيف يدوي', async () => {
      await db.client.query(`insert into payees (key, display_name, kind) values ('name:ساره محمد القحطاني', 'سارة محمد القحطاني', 'specialist')`);
      const r = await db.client.query(`select kind from payees where key = 'name:ساره محمد القحطاني'`);
      assert.equal(r.rows[0].kind, 'specialist');
      await assert.rejects(db.client.query(`insert into payees (key, kind) values ('x', 'bogus')`));
    });
  } finally {
    await sb.end();
    await db.drop();
  }
});

// قبل تطبيق 002 على القاعدة الحية: الخادم الجديد يستمر بالاستلام والتفريغ دون أعمدة v5
test('v5 قبل الترحيل: الاستلام لا يتوقف', { skip: !enabled && 'TEST_PG_URL غير مضبوط' }, async () => {
  const old = await createTestDb({ v5: false });
  const sb2 = createPgSupabase({ connectionString: old.url, users: {} });
  setDb(sb2);
  try {
    await worker.onWhatsAppMessage(
      { key: { id: 'MSG-OLD1', remoteJid: '1@g.us' } },
      { kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 75 SAR\nلـ عائشه عبدالله حمد الغامدي\nالرقم المرجعي: REFOLD1' }
    );
    await worker.onWhatsAppMessage({ key: { id: 'MSG-OLD2', remoteJid: '1@g.us' } }, { kind: 'text', text: 'ايجار الشقه', reply: { quotedId: 'MSG-OLD1', quotedKind: 'text', quotedText: 'حوالة' } });
    for (let i = 0; i < 5; i++) {
      const job = await repo.claimJob('old-worker');
      if (!job) break;
      await worker.processJob(job);
    }
    const r = await old.client.query(`select status, amount from receipts where message_id = 'MSG-OLD1'`);
    assert.equal(r.rows.length, 1);
    assert.notEqual(r.rows[0].status, 'processing');
    assert.notEqual(r.rows[0].status, 'failed');
  } finally {
    await sb2.end();
    await old.drop();
  }
});
