// خلفية وهمية داخل المتصفح لاختبارات الواجهة (Playwright فقط) — تحاكي واجهة supabase-js
// وتحاكي المحفزات (وقت الخادم للتصفير) والتحديث الفوري بين «جهازين» عبر BroadcastChannel.
(() => {
  const SEED = window.__FAKE_SEED__;
  const db = JSON.parse(JSON.stringify(SEED.tables));
  const bc = new BroadcastChannel('fake-db');
  const listeners = [];
  let session = SEED.session || null;
  const authCbs = [];
  let idSeq = 1000;

  function emit(table, eventType, newRow, oldRow, remote = false) {
    for (const l of listeners) {
      if (l.table === table && (l.event === '*' || l.event === eventType)) setTimeout(() => l.cb({ eventType, new: newRow || {}, old: oldRow || {} }), 0);
    }
    if (!remote) bc.postMessage({ table, eventType, newRow, oldRow });
  }
  bc.onmessage = (e) => {
    const { table, eventType, newRow, oldRow } = e.data;
    const rows = db[table];
    if (eventType === 'INSERT') rows.push(newRow);
    else if (eventType === 'UPDATE') {
      const i = rows.findIndex((r) => (r.id ?? r.key) === (newRow.id ?? newRow.key));
      if (i >= 0) rows[i] = newRow;
      else rows.push(newRow);
    } else if (eventType === 'DELETE') {
      const i = rows.findIndex((r) => (r.id ?? r.key) === (oldRow.id ?? oldRow.key));
      if (i >= 0) rows.splice(i, 1);
    }
    emit(table, eventType, newRow, oldRow, true);
  };

  function pk(table) {
    return ['recipients', 'app_settings', 'payees'].includes(table) ? 'key' : 'id';
  }

  class Q {
    constructor(table) {
      this.table = table;
      this.filters = [];
      this.op = 'select';
      this._order = null;
      this._limit = null;
      this._single = null;
    }
    select() {
      if (this.op === 'select') this.op = 'select';
      return this;
    }
    eq(c, v) {
      this.filters.push((r) => r[c] === v);
      return this;
    }
    in(c, arr) {
      this.filters.push((r) => arr.includes(r[c]));
      return this;
    }
    is(c, v) {
      this.filters.push((r) => (v === null ? r[c] == null : r[c] === v));
      return this;
    }
    not(c, op, v) {
      this.filters.push((r) => r[c] != null);
      return this;
    }
    order(c, o = {}) {
      this._order = [c, o.ascending !== false];
      return this;
    }
    limit(n) {
      this._limit = n;
      return this;
    }
    maybeSingle() {
      this._single = 'maybe';
      return this;
    }
    single() {
      this._single = 'one';
      return this;
    }
    update(p) {
      this.op = 'update';
      this.patch = p;
      return this;
    }
    insert(r) {
      this.op = 'insert';
      this.rows = Array.isArray(r) ? r : [r];
      return this;
    }
    upsert(r) {
      this.op = 'upsert';
      this.rows = Array.isArray(r) ? r : [r];
      return this;
    }
    delete() {
      this.op = 'delete';
      return this;
    }
    match() {
      return (db[this.table] || []).filter((r) => this.filters.every((f) => f(r)));
    }
    async exec() {
      const t = this.table;
      const now = new Date().toISOString();
      if (!db[t]) db[t] = [];
      if (this.op === 'select') {
        let rows = this.match().map((r) => ({ ...r }));
        if (this._order) {
          const [c, asc] = this._order;
          rows.sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (asc ? 1 : -1));
        }
        if (this._limit) rows = rows.slice(0, this._limit);
        if (this._single) return { data: rows[0] || null, error: null };
        return { data: rows, error: null };
      }
      if (this.op === 'update') {
        const out = [];
        for (const r of this.match()) {
          const old = { ...r };
          let p = { ...this.patch };
          if (t === 'period_resets' && p.undone_at) p = { undone_at: now, undone_by: session ? session.user.email : null }; // وقت الخادم
          Object.assign(r, p, t === 'receipts' ? { updated_at: now } : {});
          if (t === 'receipts' && p.deleted_at) r.deleted_at = now;
          out.push(r);
          emit(t, 'UPDATE', { ...r }, old);
        }
        return { data: out, error: null };
      }
      if (this.op === 'insert' || this.op === 'upsert') {
        for (const row of this.rows) {
          const r = { ...row };
          if (t === 'period_resets') {
            r.id = ++idSeq;
            r.reset_at = now; // المحفز في القاعدة يفرض وقت الخادم
            r.created_by = session ? session.user.email : null;
            r.undone_at = null;
          }
          if (!r[pk(t)]) r[pk(t)] = `gen-${++idSeq}`;
          const existing = db[t].find((x) => x[pk(t)] === r[pk(t)]);
          if (existing && this.op === 'upsert') {
            const old = { ...existing };
            Object.assign(existing, r);
            emit(t, 'UPDATE', { ...existing }, old);
          } else {
            db[t].push(r);
            emit(t, 'INSERT', { ...r }, null);
          }
        }
        return { data: null, error: null };
      }
      if (this.op === 'delete') {
        for (const r of this.match()) {
          db[t].splice(db[t].indexOf(r), 1);
          emit(t, 'DELETE', null, r);
        }
        return { data: null, error: null };
      }
      return { data: null, error: null };
    }
    then(res, rej) {
      return this.exec().then(res, rej);
    }
  }

  const client = {
    from: (t) => new Q(t),
    channel() {
      const ch = {
        on(_type, opts, cb) {
          listeners.push({ table: opts.table, event: opts.event, cb });
          return ch;
        },
        subscribe(cb) {
          setTimeout(() => cb && cb('SUBSCRIBED'), 10);
          return ch;
        },
      };
      return ch;
    },
    removeChannel() {},
    storage: {
      from() {
        return {
          async createSignedUrl(path) {
            const f = SEED.files[path];
            return f ? { data: { signedUrl: f }, error: null } : { data: null, error: { message: 'not found' } };
          },
        };
      },
    },
    auth: {
      async getSession() {
        return { data: { session } };
      },
      onAuthStateChange(cb) {
        authCbs.push(cb);
        return { data: { subscription: { unsubscribe() {} } } };
      },
      async signInWithPassword({ email, password }) {
        if (email !== 'owner@example.com' || password !== 'test-password') return { data: null, error: { message: 'Invalid login credentials' } };
        session = { access_token: 'fake-token', user: { id: 'u1', email } };
        authCbs.forEach((cb) => cb('SIGNED_IN', session));
        return { data: { session }, error: null };
      },
      async signOut() {
        session = null;
        authCbs.forEach((cb) => cb('SIGNED_OUT', null));
        return { error: null };
      },
    },
  };
  window.__TEST_BACKEND__ = { client, collectorUrl: 'https://collector.test' };
  window.__FAKE_DB__ = db;
})();
