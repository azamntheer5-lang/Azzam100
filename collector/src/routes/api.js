'use strict';

// واجهات الخادم المحمية (للمشرفين فقط) + /health العامة المختصرة
const repo = require('../database/repo');
const { getDb } = require('../database/client');
const { authenticate } = require('../security/auth');
const { applyCors, rateLimit, readJson, send } = require('../security/http');
const { applicablePatch } = require('../jobs/mapping');
const worker = require('../jobs/worker');
const { getConfig, effectiveMode } = require('../vision/openrouter');
const { ENGINE_VERSION } = require('../extraction/pipeline');
const { createLogger } = require('../utils/logger');

const log = createLogger('api');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createHandler({ whatsapp, leader }) {
  const routes = {
    'GET /api/status': async () => {
      const settings = await repo.loadSettings().catch(() => ({}));
      const vcfg = getConfig();
      const wa = whatsapp.publicState();
      return {
        version: ENGINE_VERSION,
        leader: leader(),
        whatsapp: wa,
        qr_svg: wa.status === 'waiting_qr' ? await whatsapp.qrSvg() : null,
        groups: wa.status === 'connected' ? whatsapp.state.groups.map((g) => ({ id: g.id, subject: g.subject, size: g.size, selected: g.id === whatsapp.state.targetGroupJid })) : [],
        worker: worker.metrics,
        jobs: await repo.jobStats().catch(() => null),
        vision: { has_key: Boolean(vcfg.apiKey), model: vcfg.model, providers: vcfg.providers, keys: vcfg.keys, enabled: settings.vision_enabled === true, mode: effectiveMode(settings.vision_enabled === true) },
        memory_mb: Math.round(process.memoryUsage().rss / 1048576),
        uptime_s: Math.round(process.uptime()),
      };
    },

    'POST /api/whatsapp/select-group': async (body, user) => {
      const jid = String(body.jid || '');
      if (!/^[0-9-]+@g\.us$/.test(jid)) throw httpError(400, 'invalid_group');
      const g = await whatsapp.selectGroup(jid);
      await repo.audit(user.email, 'select_group', 'whatsapp', null, { subject: g.subject });
      return { ok: true, group: { id: g.id, subject: g.subject } };
    },

    'POST /api/whatsapp/pair': async (body, user, req) => {
      if (!rateLimit(req, 'pair', 5, 10 * 60000)) throw httpError(429, 'rate_limited');
      const digits = String(body.phone || '').replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) throw httpError(400, 'invalid_phone');
      const r = await whatsapp.requestPairing(digits);
      await repo.audit(user.email, 'pair_request', 'whatsapp', null, { phone_last4: digits.slice(-4) });
      return { ok: true, ...r };
    },

    'POST /api/whatsapp/relink': async (body, user) => {
      if (body.confirm !== 'RELINK') throw httpError(400, 'confirmation_required');
      const n = await whatsapp.relink();
      await repo.audit(user.email, 'relink', 'whatsapp', null, { removed_session_keys: n });
      return { ok: true };
    },

    'POST /api/receipts/reprocess': async (body, user) => {
      const id = String(body.id || '');
      if (!UUID_RE.test(id)) throw httpError(400, 'invalid_id');
      const mode = body.mode === 'apply' ? 'apply' : 'propose';
      await repo.enqueueJob({ jobKey: `reprocess:${id}:${Date.now()}`, type: 'reprocess', payload: { receipt_id: id, mode, actor: user.email }, receiptId: id });
      worker.wake();
      return { ok: true, queued: 1 };
    },

    'POST /api/receipts/reprocess-bulk': async (body, user) => {
      const scope = ['legacy', 'needs_review', 'failed', 'all'].includes(body.scope) ? body.scope : 'legacy';
      const limit = Math.min(500, Math.max(1, Number(body.limit) || 200));
      const db = getDb();
      let q = db.from('receipts').select('id').is('deleted_at', null).order('created_at', { ascending: false }).limit(limit);
      if (scope === 'legacy') q = q.eq('legacy', true);
      if (scope === 'needs_review') q = q.eq('status', 'needs_review');
      if (scope === 'failed') q = q.eq('status', 'failed');
      const rows = repo.check(await q, 'bulk select');
      const stamp = new Date().toISOString().slice(0, 13);
      let queued = 0;
      for (const r of rows) {
        const { created } = await repo.enqueueJob({ jobKey: `reprocess:${r.id}:${stamp}`, type: 'reprocess', payload: { receipt_id: r.id, mode: 'propose', actor: user.email }, receiptId: r.id });
        if (created) queued += 1;
      }
      await repo.audit(user.email, 'reprocess_bulk', 'receipts', null, { scope, queued });
      worker.wake();
      return { ok: true, queued };
    },

    // تصنيف المرسل للإيصالات الموجودة من الحقول المحفوظة (بدون إعادة قراءة الصور)
    // + إعادة تفريغ مباشرة للإيصالات غير المصنفة لمستلم مسجل (مثل حوالة لعلاء قبل إضافته)
    'POST /api/receipts/reclassify-people': async (body, user) => {
      const { classifySender } = require('../classification/classify');
      const db = getDb();
      const sel = await db.from('receipts').select('id,status,sender_name,sender_iban,sender_account,sender_account_last4,sender_category,recipient_category,manual_fields,review_reasons,legacy').is('deleted_at', null).limit(5000);
      if (sel.error && /sender_category/.test(sel.error.message || '')) throw httpError(409, 'apply_migration_002_first');
      const rows = repo.check(sel, 'reclassify select');
      const registry = await repo.loadRegistry();
      let senders = 0;
      let requeued = 0;
      const stamp = new Date().toISOString().slice(0, 16);
      for (const r of rows) {
        if (r.status === 'processing') continue;
        const manual = new Set(r.manual_fields || []);
        if (!manual.has('sender_category')) {
          const sc = classifySender(r, registry);
          if ((sc.category || null) !== (r.sender_category || null)) {
            await repo.updateReceipt(r.id, { sender_category: sc.category });
            senders += 1;
          }
        }
        // حوالات لمستلم لم يكن مسجلًا وقتها: تُعاد معالجتها لتأخذ التصنيف الجديد (لا تمس اليدوي)
        const unassigned = ['other_recipient', 'needs_review'].includes(r.status) && (!r.recipient_category || r.recipient_category === 'other') && !manual.has('recipient_category') && !r.legacy;
        if (unassigned && body.reprocess !== false) {
          const { created } = await repo.enqueueJob({ jobKey: `reprocess:${r.id}:people:${stamp}`, type: 'reprocess', payload: { receipt_id: r.id, mode: 'apply', actor: user.email }, receiptId: r.id });
          if (created) requeued += 1;
        }
      }
      await repo.audit(user.email, 'reclassify_people', 'receipts', null, { senders, requeued });
      worker.wake();
      return { ok: true, scanned: rows.length, senders_updated: senders, reprocess_queued: requeued };
    },

    'POST /api/receipts/apply-proposal': async (body, user) => {
      const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map(String).filter((x) => UUID_RE.test(x)).slice(0, 500);
      if (!ids.length) throw httpError(400, 'invalid_id');
      const override = Array.isArray(body.override_manual) ? body.override_manual.map(String) : [];
      const results = [];
      for (const id of ids) {
        const rec = await repo.getReceipt(id);
        if (!rec || !rec.proposed_extraction) {
          results.push({ id, applied: false, reason: 'no_proposal' });
          continue;
        }
        const { patch, skipped } = applicablePatch(rec, rec.proposed_extraction.patch || {}, { overrideManual: ids.length === 1 ? override : [] });
        if (patch.status !== 'invalid' && patch.status !== 'failed') await worker.applyDedupe(rec, patch);
        const manual = (rec.manual_fields || []).filter((f) => !(ids.length === 1 && override.includes(f)));
        try {
          await repo.updateReceipt(id, { ...patch, manual_fields: manual, legacy: false, proposed_extraction: null, proposed_at: null });
        } catch (err) {
          if (err.code !== '23505') throw err;
          await repo.updateReceipt(id, { ...patch, file_sha256: null, status: 'needs_review', needs_review: true, review_reasons: ['possible_duplicate'], manual_fields: manual, legacy: false, proposed_extraction: null, proposed_at: null });
        }
        await repo.audit(user.email, 'apply_proposal', 'receipts', id, { changes: rec.proposed_extraction.changes, skipped_manual: skipped });
        results.push({ id, applied: true, skipped_manual: skipped });
      }
      return { ok: true, results };
    },

    'POST /api/receipts/discard-proposal': async (body, user) => {
      const id = String(body.id || '');
      if (!UUID_RE.test(id)) throw httpError(400, 'invalid_id');
      await repo.updateReceipt(id, { proposed_extraction: null, proposed_at: null });
      await repo.audit(user.email, 'discard_proposal', 'receipts', id, null);
      return { ok: true };
    },

    'POST /api/jobs/retry': async (body, user) => {
      const db = getDb();
      const rows = repo.check(await db.from('ingest_jobs').select('job_key').in('status', ['failed', 'dead']).limit(200), 'jobs');
      for (const r of rows) await repo.requeueJob(r.job_key);
      await repo.audit(user.email, 'retry_jobs', 'ingest_jobs', null, { count: rows.length });
      worker.wake();
      return { ok: true, requeued: rows.length };
    },
  };

  return async function handle(req, res) {
    applyCors(req, res);
    const path = (req.url || '/').split('?')[0];
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    if (path === '/' || path === '/health') {
      // عامة ومختصرة: لا أسماء مجموعات ولا أرقام
      return send(res, 200, { ok: true, version: ENGINE_VERSION, whatsapp: whatsapp.state.status === 'connected' ? 'connected' : 'not_connected', leader: leader() });
    }
    const route = routes[`${req.method} ${path}`];
    if (!route) return send(res, 404, { ok: false, error: 'not_found' });
    if (!rateLimit(req, 'api', 120, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
    try {
      const user = await authenticate(req);
      if (!user) {
        rateLimit(req, 'auth_fail', 1, 1); // يُحتسب ضمن حد api
        return send(res, 401, { ok: false, error: 'unauthorized' });
      }
      if (!user.admin) return send(res, 403, { ok: false, error: 'forbidden' });
      const body = req.method === 'POST' ? await readJson(req) : {};
      const out = await route(body, user, req);
      return send(res, 200, out);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) log.error(`${req.method} ${path}`, err.message);
      return send(res, status, { ok: false, error: status >= 500 ? 'server_error' : err.message });
    }
  };
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

module.exports = { createHandler };
