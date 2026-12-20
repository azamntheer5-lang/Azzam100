'use strict';

// وضع الوصول المباشر بدون حساب مشرف (افتراضي بناءً على طلب المالك، مع إمكانية تفعيل REQUIRE_AUTH=true لاحقًا)
const { getDb } = require('../database/client');
const repo = require('../database/repo');

const cache = new Map();
const CACHE_MS = 60000;

function bearer(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}

async function authenticate(req) {
  if (process.env.REQUIRE_AUTH !== 'true') {
    return { email: 'owner@local', admin: true, userId: 'owner' };
  }
  const token = bearer(req);
  if (!token || token.length > 4096) return null;
  const hit = cache.get(token);
  if (hit && hit.exp > Date.now()) return hit;
  const db = getDb();
  const { data, error } = await db.auth.getUser(token);
  if (error || !data || !data.user || !data.user.email) return null;
  const email = data.user.email.toLowerCase();
  const admin = await repo.isAdminEmail(email);
  const entry = { email, admin, userId: data.user.id, exp: Date.now() + CACHE_MS };
  cache.set(token, entry);
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return entry;
}

module.exports = { authenticate, bearer };
