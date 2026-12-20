'use strict';

// حفظ جلسة واتساب في جدول whatsapp_auth بنفس صيغة المفاتيح المستخدمة سابقًا
// ('creds' و '<type>-<id>') حتى تستمر الجلسة الحالية دون إعادة ربط.
const { getDb } = require('../database/client');
const { createLogger } = require('../utils/logger');

const log = createLogger('wa-auth');

// صفوف إعدادات ليست جزءًا من الجلسة ولا تُحذف أبدًا عند تسجيل الخروج
const PROTECTED_IDS = ['app_config', 'recipient_resets'];
const PROTECTED_PREFIX = 'cfg_';

function isProtectedId(id) {
  return PROTECTED_IDS.includes(id) || String(id).startsWith(PROTECTED_PREFIX);
}

async function useSupabaseAuthState({ BufferJSON, initAuthCreds, proto }) {
  const db = getDb();
  const revive = (v) => JSON.parse(JSON.stringify(v), BufferJSON.reviver);
  const serialize = (v) => JSON.parse(JSON.stringify(v, BufferJSON.replacer));

  async function readData(key) {
    const { data, error } = await db.from('whatsapp_auth').select('data').eq('id', key).maybeSingle();
    if (error) throw new Error(`auth read: ${error.message}`); // لا نبدأ بجلسة جديدة عند خطأ شبكة
    return data ? revive(data.data) : null;
  }

  async function writeData(key, value) {
    const { error } = await db.from('whatsapp_auth').upsert({ id: key, data: serialize(value), updated_at: new Date().toISOString() }, { onConflict: 'id' });
    if (error) log.error(`تعذر حفظ ${key}`, error.message);
  }

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    hadSession: Boolean(creds && creds.me),
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          if (!ids.length) return out;
          const keys = ids.map((id) => `${type}-${id}`);
          const { data, error } = await db.from('whatsapp_auth').select('id, data').in('id', keys);
          if (error) throw new Error(`auth keys: ${error.message}`);
          const byId = new Map((data || []).map((r) => [r.id, r.data]));
          for (const id of ids) {
            const raw = byId.get(`${type}-${id}`);
            if (raw === undefined) continue;
            let value = revive(raw);
            if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
            out[id] = value;
          }
          return out;
        },
        set: async (data) => {
          const upserts = [];
          const deletes = [];
          const now = new Date().toISOString();
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (isProtectedId(key)) continue;
              if (value) upserts.push({ id: key, data: serialize(value), updated_at: now });
              else deletes.push(key);
            }
          }
          for (let i = 0; i < upserts.length; i += 200) {
            const { error } = await db.from('whatsapp_auth').upsert(upserts.slice(i, i + 200), { onConflict: 'id' });
            if (error) log.error('auth batch upsert', error.message);
          }
          if (deletes.length) await db.from('whatsapp_auth').delete().in('id', deletes);
        },
      },
    },
    saveCreds: async () => writeData('creds', creds),
    // حذف بيانات الجلسة فقط (عند تسجيل الخروج من الهاتف أو بطلب صريح من المشرف)
    clearSession: async () => {
      const { data, error } = await db.from('whatsapp_auth').select('id');
      if (error) throw new Error(error.message);
      const ids = (data || []).map((r) => r.id).filter((id) => !isProtectedId(id));
      for (let i = 0; i < ids.length; i += 200) await db.from('whatsapp_auth').delete().in('id', ids.slice(i, i + 200));
      return ids.length;
    },
  };
}

module.exports = { useSupabaseAuthState, isProtectedId };
