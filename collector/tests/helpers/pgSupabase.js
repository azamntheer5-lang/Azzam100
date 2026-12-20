'use strict';

// بديل اختباري لعميل supabase-js ينفّذ الاستعلامات على Postgres محلي حقيقي
// (يغطي فقط الدوال المستخدمة في src/database و src/routes) — للاختبارات التكاملية.
const { Pool } = require('pg');

function ident(name) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`bad identifier ${name}`);
  return `"${name}"`;
}

class Query {
  constructor(pool, table) {
    this.pool = pool;
    this.table = table;
    this.op = 'select';
    this.cols = '*';
    this.where = [];
    this.params = [];
    this.orderBy = [];
    this.lim = null;
    this.singleMode = null;
    this.countMode = null;
    this.head = false;
    this.returning = false;
  }
  p(v) {
    this.params.push(v);
    return `$${this.params.length}`;
  }
  select(cols = '*', opts = {}) {
    if (this.op === 'select') this.cols = cols;
    else this.returning = cols;
    if (opts.count) this.countMode = opts.count;
    if (opts.head) this.head = true;
    return this;
  }
  insert(rows) {
    this.op = 'insert';
    this.rows = Array.isArray(rows) ? rows : [rows];
    return this;
  }
  upsert(rows, opts = {}) {
    this.op = 'upsert';
    this.rows = Array.isArray(rows) ? rows : [rows];
    this.onConflict = opts.onConflict || 'id';
    this.ignoreDuplicates = Boolean(opts.ignoreDuplicates);
    return this;
  }
  update(values) {
    this.op = 'update';
    this.values = values;
    return this;
  }
  delete() {
    this.op = 'delete';
    return this;
  }
  eq(c, v) {
    this.where.push(`${ident(c)} = ${this.p(v)}`);
    return this;
  }
  neq(c, v) {
    this.where.push(`${ident(c)} is distinct from ${this.p(v)}`);
    return this;
  }
  gte(c, v) {
    this.where.push(`${ident(c)} >= ${this.p(v)}`);
    return this;
  }
  lte(c, v) {
    this.where.push(`${ident(c)} <= ${this.p(v)}`);
    return this;
  }
  ilike(c, v) {
    this.where.push(`${ident(c)} ilike ${this.p(v)}`);
    return this;
  }
  in(c, arr) {
    this.where.push(`${ident(c)} = any(${this.p(arr)})`);
    return this;
  }
  is(c, v) {
    this.where.push(`${ident(c)} is ${v === null ? 'null' : v ? 'true' : 'false'}`);
    return this;
  }
  not(c, op, v) {
    if (op === 'is' && v === null) this.where.push(`${ident(c)} is not null`);
    else throw new Error('unsupported not');
    return this;
  }
  order(c, opts = {}) {
    this.orderBy.push(`${ident(c)} ${opts.ascending === false ? 'desc' : 'asc'}`);
    return this;
  }
  limit(n) {
    this.lim = n;
    return this;
  }
  maybeSingle() {
    this.singleMode = 'maybe';
    return this;
  }
  single() {
    this.singleMode = 'one';
    return this;
  }
  build() {
    const t = `public.${ident(this.table)}`;
    const w = this.where.length ? ` where ${this.where.join(' and ')}` : '';
    const ret = this.returning ? ` returning ${this.returning === '*' ? '*' : this.returning.split(',').map((c) => ident(c.trim())).join(',')}` : '';
    if (this.op === 'select') {
      const cols = this.cols === '*' ? '*' : this.cols.split(',').map((c) => ident(c.trim())).join(',');
      if (this.head) return `select count(*)::int as count from ${t}${w}`;
      return `select ${cols} from ${t}${w}${this.orderBy.length ? ` order by ${this.orderBy.join(',')}` : ''}${this.lim ? ` limit ${Number(this.lim)}` : ''}`;
    }
    if (this.op === 'update') {
      const sets = Object.entries(this.values).map(([k, v]) => `${ident(k)} = ${this.p(enc(v))}`);
      return `update ${t} set ${sets.join(',')}${w}${ret}`;
    }
    if (this.op === 'delete') return `delete from ${t}${w}${ret}`;
    const keys = [...new Set(this.rows.flatMap((r) => Object.keys(r)))];
    const vals = this.rows.map((r) => `(${keys.map((k) => (k in r ? this.p(enc(r[k])) : 'default')).join(',')})`);
    let sql = `insert into ${t} (${keys.map(ident).join(',')}) values ${vals.join(',')}`;
    if (this.op === 'upsert') {
      const conflict = this.onConflict.split(',').map((c) => ident(c.trim())).join(',');
      if (this.ignoreDuplicates) sql += ` on conflict (${conflict}) do nothing`;
      else sql += ` on conflict (${conflict}) do update set ${keys.map((k) => `${ident(k)} = excluded.${ident(k)}`).join(',')}`;
    }
    return sql + ret;
  }
  async run() {
    try {
      const sql = this.build();
      const r = await this.pool.query(sql, this.params);
      if (this.head) return { data: null, count: r.rows[0].count, error: null };
      let data = r.rows;
      if (this.singleMode === 'maybe') data = data[0] || null;
      if (this.singleMode === 'one') {
        if (data.length !== 1) return { data: null, error: { message: 'not single', code: 'PGRST116' } };
        data = data[0];
      }
      return { data, error: null };
    } catch (err) {
      return { data: null, error: { message: err.message, code: err.code, details: err.detail } };
    }
  }
  then(res, rej) {
    return this.run().then(res, rej);
  }
}

function enc(v) {
  if (v === undefined) return null;
  if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) return JSON.stringify(v);
  if (Array.isArray(v) && v.some((x) => x && typeof x === 'object')) return JSON.stringify(v);
  return v;
}

function createPgSupabase({ connectionString, storage = new Map(), users = {} }) {
  const pool = new Pool({ connectionString, max: 4 });
  const client = {
    pool,
    storage: {
      _files: storage,
      from() {
        return {
          async upload(path, buf) {
            if (storage.has(path)) return { error: { message: 'The resource already exists' } };
            storage.set(path, Buffer.from(buf));
            return { data: { path }, error: null };
          },
          async download(path) {
            if (!storage.has(path)) return { data: null, error: { message: 'not found' } };
            const b = storage.get(path);
            return { data: { arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }, error: null };
          },
          async createSignedUrl(path, s) {
            return { data: { signedUrl: `signed://${path}?e=${s}` }, error: null };
          },
        };
      },
    },
    auth: {
      async getUser(token) {
        const u = users[token];
        return u ? { data: { user: u }, error: null } : { data: null, error: { message: 'invalid' } };
      },
    },
    from(table) {
      const q = new Query(pool, table);
      // تعامل نتيجة select بعد insert/update/upsert كـ returning
      const origSelect = q.select.bind(q);
      q.select = (cols, opts) => origSelect(cols || '*', opts);
      return q;
    },
    async rpc(fn, args) {
      const keys = Object.keys(args || {});
      const sql = `select * from public.${ident(fn)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(',')})`;
      try {
        const r = await pool.query(sql, keys.map((k) => args[k]));
        if (r.rows.length === 1 && Object.keys(r.rows[0]).length === 1 && fn !== 'claim_ingest_job') return { data: Object.values(r.rows[0])[0], error: null };
        return { data: r.rows.filter((row) => row.id !== null), error: null };
      } catch (err) {
        return { data: null, error: { message: err.message, code: err.code } };
      }
    },
    async end() {
      await pool.end();
    },
  };
  return client;
}

module.exports = { createPgSupabase };
