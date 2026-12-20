'use strict';

const { createClient } = require('@supabase/supabase-js');
const config = require('../config');

let client = null;

function getDb() {
  if (client) return client;
  if (!config.supabaseUrl || !config.supabaseServiceKey) {
    throw new Error('SUPABASE_URL و SUPABASE_SERVICE_ROLE_KEY مطلوبة في متغيرات البيئة');
  }
  client = createClient(config.supabaseUrl, config.supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { params: { eventsPerSecond: 2 } },
  });
  return client;
}

// للاختبارات: حقن عميل بديل
function setDb(c) {
  client = c;
}

module.exports = { getDb, setDb };
