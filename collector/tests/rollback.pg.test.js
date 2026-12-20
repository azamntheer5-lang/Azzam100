'use strict';

// التراجع عن ترحيل v4 ثم إعادة تطبيقه: لا فقدان بيانات، وكود v3 (المفتاح العام) يعود للعمل
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createTestDb } = require('./helpers/pgdb');

const ROOT = path.join(__dirname, '..', '..');
const sql = (f) => fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', f), 'utf8');

test('rollback ثم إعادة الترحيل دون فقدان بيانات', { skip: !process.env.TEST_PG_URL && 'TEST_PG_URL غير مضبوط' }, async () => {
  const db = await createTestDb();
  const c = db.client;
  try {
    await c.query(`insert into public.receipts (message_id, receipt_type, sender_name, amount, recipient_category, status, transaction_date)
                   values ('m-rb-1', 'pdf', 'مرسل', 75, 'aisha', 'confirmed', current_date)`);
    await c.query(`insert into public.whatsapp_auth (id, data) values ('creds', '{"k":1}')`);

    await c.query(sql('001_v4_rollback.sql'));

    // v3: المفتاح العام يقرأ ويُدخل كما كان
    await c.query('set role anon');
    const r = await c.query('select count(*)::int as n from public.receipts');
    assert.equal(r.rows[0].n, 1);
    await c.query(`insert into public.receipts (message_id, receipt_type, sender_name) values ('m-rb-v3', 'text', 'v3 insert')`);
    await c.query('reset role');
    const bucket = await c.query(`select public from storage.buckets where id = 'receipts-media'`);
    assert.equal(bucket.rows[0].public, true);
    const wa = await c.query(`select count(*)::int as n from public.whatsapp_auth where id = 'creds'`);
    assert.equal(wa.rows[0].n, 1, 'جلسة واتساب باقية');

    // إعادة الترحيل بعد التراجع تعمل وتعيد الإغلاق
    await c.query(sql('001_v4_upgrade.sql'));
    const total = await c.query('select count(*)::int as n from public.receipts');
    assert.equal(total.rows[0].n, 2, 'لم يُحذف شيء');
    await c.query('set role anon');
    await assert.rejects(c.query('select 1 from public.receipts limit 1'), /permission denied/);
    await c.query('reset role');
    const b2 = await c.query(`select public from storage.buckets where id = 'receipts-media'`);
    assert.equal(b2.rows[0].public, false);
  } finally {
    await c.query('reset role').catch(() => {});
    await db.drop();
  }
});
