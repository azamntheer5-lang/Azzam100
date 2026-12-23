'use strict';

// إنشاء قاعدة اختبار مؤقتة على Postgres محلي وتطبيق المخطط الأصلي ثم ترحيل v4
// يُفعّل فقط عند ضبط TEST_PG_URL (مثال: postgresql://postgres@/postgres?host=/var/tmp/pgv4&port=54329)
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const ROOT = path.join(__dirname, '..', '..', '..');

function urlFor(base, db) {
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
}

async function createTestDb(opts = {}) {
  const base = process.env.TEST_PG_URL;
  if (!base) return null;
  const name = `itest_${Date.now()}_${Math.floor(Math.random() * 1e4)}`;
  const admin = new Client({ connectionString: base });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = urlFor(base, name);
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(fs.readFileSync(path.join(__dirname, 'supabase_stubs.sql'), 'utf8'));
    await c.query(fs.readFileSync(path.join(ROOT, 'supabase', 'schema.sql'), 'utf8'));
    await c.query(fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '001_v4_upgrade.sql'), 'utf8'));
    if (opts.v5 !== false) await c.query(fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '002_people_notes.sql'), 'utf8'));
  } catch (err) {
    await c.end();
    throw err;
  }
  return {
    url,
    client: c,
    async drop() {
      await c.end();
      const a = new Client({ connectionString: base });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
}

module.exports = { createTestDb };
