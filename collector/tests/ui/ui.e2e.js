'use strict';

// اختبارات الواجهة الفعلية (web/) في Chromium مع خلفية وهمية وبيانات تركيبية + لقطات شاشة
// التشغيل: npm run test:ui   (اللقطات في docs/screenshots/)
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');

const ROOT = path.join(__dirname, '..', '..', '..');
const SHOTS = path.join(ROOT, 'docs', 'screenshots');
const results = [];

function serve() {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg', '.pdf': 'application/pdf', '.json': 'application/json' };
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/web/index.html';
    const f = path.join(ROOT, path.normalize(p));
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

function seed(base) {
  const now = Date.now();
  const iso = (minAgo) => new Date(now - minAgo * 60000).toISOString();
  const fx = (n) => `${base}/collector/tests/fixtures/synthetic/${n}`;
  const today = new Date(now + 3 * 3600000).toISOString().slice(0, 10);
  const base0 = { legacy: false, needs_review: false, review_reasons: [], suggested_categories: [], manual_fields: [], excluded_from_totals: false, deleted_at: null, duplicate_of: null, currency_code: 'SAR', acknowledged_at: iso(1), extraction_method: 'local', field_sources: {}, proposed_at: null, transaction_status: null };
  // دقائق منذ منتصف ليل الرياض: إيصال «وصل اليوم» يجب أن يبقى اليوم مهما كانت ساعة تشغيل الاختبار
  const riyadhNow = new Date(now + 3 * 3600000);
  const sinceMidnight = riyadhNow.getUTCHours() * 60 + riyadhNow.getUTCMinutes();
  const todayMin = (m) => Math.max(1, Math.min(m, sinceMidnight - 1));
  const rec = (o) => ({ ...base0, ...o, received_at: o.received_at || iso(o.min || 5), created_at: o.received_at || iso(o.min || 5), transaction_at: o.transaction_at || iso((o.min || 5) + 1), transaction_date: o.transaction_date || today, amount_minor: Math.round(Number(o.amount) * 100) });
  const receipts = [
    rec({ id: 'r1', receipt_type: 'pdf', status: 'auto_classified', recipient_category: 'aisha', amount: '75.00', sender_name: 'سالم خالد العتيبي', recipient_name: 'عائشة عبدالله حمد الغامدي', recipient_account_last4: '0121', sender_bank: 'مصرف الراجحي', reference_number: 'TST2612110001', transaction_time: '23:00', file_path: 'originals/r1.pdf', page_count: 1, field_confidence: { amount: 0.95, recipient_name: 0.9, transaction_date: 0.9 }, min: 30 }),
    rec({ id: 'r2', receipt_type: 'pdf', status: 'auto_classified', recipient_category: 'farah', amount: '1250.75', fees: '0.58', sender_name: null, recipient_name: 'فرح فهد عايد العصيمي', recipient_account_last4: '7862', sender_bank: 'مصرف الإنماء', file_path: 'originals/r2.pdf', field_confidence: { amount: 0.92, transaction_date: 0.9 }, min: 60 }),
    rec({ id: 'r3', receipt_type: 'image', status: 'auto_classified', recipient_category: 'ghazwa', amount: '20.00', sender_name: 'مسفر الدوسري', recipient_name: 'عزوة عويض المطيري', recipient_account_last4: '1880', sender_bank: 'مصرف الراجحي', file_path: 'originals/r3.jpg', field_confidence: { amount: 0.88, recipient_name: 0.62, transaction_date: 0.8 }, min: 90 }),
    rec({ id: 'r4', receipt_type: 'image', status: 'other_recipient', recipient_category: 'other', amount: '40.00', sender_name: 'فرح فهد عايد العصيمي', recipient_name_raw: 'ماجد سعيد القحطاني', recipient_account_last4: '5555', sender_bank: 'مصرف الراجحي', file_path: 'originals/r4.png', acknowledged_at: null, account_full: true, recipient_account: '000000000000000005555', field_confidence: { amount: 0.9 }, min: 3 }),
    rec({ id: 'r5', receipt_type: 'text', status: 'needs_review', needs_review: true, review_reasons: ['last4_only'], suggested_categories: ['aisha'], recipient_category: null, amount: '20.00', recipient_name_raw: null, recipient_account_last4: '0121', raw_text: 'حوالة صادرة محلية\nمبلغ 20 SAR\nلحساب *0121', acknowledged_at: null, field_confidence: { amount: 0.85 }, min: 8 }),
    rec({ id: 'r6', receipt_type: 'pdf', status: 'auto_classified', recipient_category: 'aisha', amount: '60.00', transaction_status: 'rejected', review_reasons: ['transaction_rejected'], sender_name: 'خالد علي', recipient_name: 'عائشة عبدالله حمد الغامدي', file_path: 'originals/r6.pdf', field_confidence: { amount: 0.95 }, min: 120 }),
    rec({ id: 'r7', receipt_type: 'pdf', status: 'auto_classified', recipient_category: 'ghazwa', amount: '30.00', sender_name: 'ضحى نافع', recipient_name: 'غزوه عويض المطيري', file_path: 'originals/r7.pdf', page_count: 2, field_confidence: { amount: 0.95 }, min: todayMin(200), transaction_at: iso(60 * 24 * 3), transaction_date: new Date(now - 3 * 86400000 + 3 * 3600000).toISOString().slice(0, 10) }),
  ];
  return {
    session: null,
    files: { 'originals/r1.pdf': fx('rajhi_aisha_75.pdf'), 'originals/r2.pdf': fx('farah_account_only_1250.pdf'), 'originals/r3.jpg': fx('lowquality_ghazwa_20.jpg'), 'originals/r4.png': fx('outsider_40.png'), 'originals/r6.pdf': fx('rejected_60.pdf'), 'originals/r7.pdf': fx('multipage_ghazwa.pdf') },
    tables: {
      receipts,
      recipients: [
        { key: 'ghazwa', display_name: 'غزوى', full_name: null, full_name_variants: [], aliases: ['غزوى', 'غزوة', 'عزوة'], sort_order: 1, allow_alias_only: false },
        { key: 'farah', display_name: 'فرح', full_name: 'فرح فهد عايد العصيمي', full_name_variants: [], aliases: ['فرح'], sort_order: 2, allow_alias_only: false },
        { key: 'aisha', display_name: 'عائشة', full_name: 'عائشة عبدالله حمد الغامدي', full_name_variants: [], aliases: ['عائشة', 'عائشه'], sort_order: 3, allow_alias_only: false },
        { key: 'nawaf', display_name: 'نواف', full_name: null, full_name_variants: [], aliases: ['نواف'], sort_order: 4, allow_alias_only: false },
      ],
      recipient_accounts: [
        { id: 'a1', recipient_key: 'aisha', kind: 'account', value: '000000000000000000121', last4: '0121', confirmed: true, source: 'seed', created_at: iso(1000) },
        { id: 'a2', recipient_key: 'farah', kind: 'account', value: '000000000000000007862', last4: '7862', confirmed: true, source: 'seed', created_at: iso(1000) },
        { id: 'a3', recipient_key: 'ghazwa', kind: 'iban', value: 'SA9280000000000000001880', last4: '1880', confirmed: true, source: 'seed', created_at: iso(1000) },
      ],
      period_resets: [],
      app_settings: [
        { key: 'timezone', value: 'Asia/Riyadh' },
        { key: 'week_start', value: 0 },
        { key: 'vision_enabled', value: false },
      ],
      system_status: [
        { id: 'whatsapp', data: { status: 'connected', target_group_name: 'إيصالات (تجريبية)' }, updated_at: iso(1) },
        { id: 'collector', data: { at: new Date().toISOString(), leader: true }, updated_at: iso(0) },
      ],
      audit_log: [],
    },
  };
}

async function check(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`✔ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`✖ ${name}\n   ${err.message}`);
  }
}

async function newPage(browser, base, data, opts = {}) {
  const ctx = opts.ctx || (await browser.newContext({ locale: 'ar-SA', timezoneId: 'Asia/Riyadh', ...(opts.device || { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 }) }));
  await ctx.route('https://collector.test/**', (route) => {
    const u = new URL(route.request().url());
    const body = u.pathname === '/api/status'
      ? { version: '4.0.0', whatsapp: { status: 'connected', account: '•••7274', target_group_name: 'إيصالات (تجريبية)', target_group_configured: true }, qr_svg: null, groups: [{ id: '1@g.us', subject: 'إيصالات (تجريبية)', size: 12, selected: true }], jobs: { pending: 0, processing: 0, failed: 0, dead: 0 }, vision: { has_key: false, model: 'google/gemini-3.8-flash', enabled: false, mode: 'LOCAL_ONLY' }, memory_mb: 210 }
      : { ok: true, queued: 1 };
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/favicon/.test(m.text()) && errors.push(m.text()));
  await page.addInitScript((d) => {
    window.__FAKE_SEED__ = d;
  }, data);
  await page.addInitScript({ path: path.join(__dirname, 'fake-backend.js') });
  await page.goto(`${base}/`);
  page.errors = errors;
  return { page, ctx };
}

// الدخول مباشر بلا شاشة تسجيل (بطلب المالك)
async function login(page) {
  await page.waitForSelector('.recipients');
}

const dayCard = (page) => page.locator('.pcard').nth(0).locator('.amount');
const weekCard = (page) => page.locator('.pcard').nth(1).locator('.amount');

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  const data = seed(base);

  // 28: الدخول مطلوب
  const { page: p1, ctx: c1 } = await newPage(browser, base, data);
  await check('اللوحة تفتح مباشرة بدون صفحة تسجيل دخول ولا زر خروج', async () => {
    await p1.waitForSelector('.recipients');
    assert.equal(await p1.locator('#login-form').count(), 0);
    assert.equal(await p1.locator('[data-act="logout"]').count(), 0);
  });

  await check('لوحة التحكم: البطاقات والإجماليات المؤكدة فقط وتنبيه «غير الأربعة»', async () => {
    await login(p1);
    await p1.waitForSelector('.alert-banner');
    const aishaCard = p1.locator('.rcard[data-key="aisha"] .total');
    assert.match(await aishaCard.textContent(), /75\.00/); // الحوالة المرفوضة (60) لا تُحتسب
    assert.match(await dayCard(p1).textContent(), /1,375\.75|1375\.75/); // كل ما وصل اليوم: 75 + 1250.75 + 20 + 30 (حوالة غزوى المؤرخة 12-17 وصلت اليوم) — بدون المرفوضة
    await p1.waitForTimeout(800);
    await p1.screenshot({ path: path.join(SHOTS, 'dashboard-desktop.png'), fullPage: true });
  });

  await check('29 ضغط مطوّل على PDF يفتح المعاينة وتبقى مفتوحة بعد الرفع وعند الضغط على الإيصال، وتُغلق بـ Escape', async () => {
    const thumb = p1.locator('.thumb[data-preview="r1"]');
    await thumb.scrollIntoViewIfNeeded();
    const box = await thumb.boundingBox();
    await p1.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await p1.mouse.down();
    await p1.waitForTimeout(650);
    await p1.mouse.up();
    await p1.waitForSelector('.viewer canvas.page', { timeout: 10000 });
    await p1.waitForTimeout(300);
    assert.equal(await p1.locator('.viewer').count(), 1, 'بقيت مفتوحة بعد رفع الإصبع');
    const cb = await p1.locator('.viewer canvas.page').first().boundingBox();
    await p1.mouse.click(cb.x + cb.width / 2, cb.y + cb.height / 2);
    await p1.waitForTimeout(400);
    assert.equal(await p1.locator('.viewer').count(), 1, 'الضغط على الإيصال لا يغلقها');
    const before = await p1.locator('.viewer-content').getAttribute('style');
    await p1.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2);
    await p1.mouse.wheel(0, -30);
    await p1.waitForTimeout(100);
    assert.notEqual(await p1.locator('.viewer-content').getAttribute('style'), before, 'التكبير يعمل');
    assert.equal(await p1.evaluate(() => document.body.classList.contains('scroll-locked')), true, 'قفل تمرير الخلفية');
    await p1.screenshot({ path: path.join(SHOTS, 'preview-pdf-desktop.png') });
    await p1.keyboard.press('Escape');
    await p1.waitForTimeout(200);
    assert.equal(await p1.locator('.viewer').count(), 0);
  });

  await check('ضغط قصير لا يفتح المعاينة، والتمرير يلغي الضغط المطوّل', async () => {
    const thumb = p1.locator('.thumb[data-preview="r1"]');
    const box = await thumb.boundingBox();
    await p1.mouse.move(box.x + 20, box.y + 20);
    await p1.mouse.down();
    await p1.waitForTimeout(150);
    await p1.mouse.up();
    await p1.waitForTimeout(500);
    assert.equal(await p1.locator('.viewer').count(), 0);
    await p1.mouse.down();
    await p1.mouse.move(box.x + 20, box.y + 60, { steps: 4 });
    await p1.waitForTimeout(600);
    await p1.mouse.up();
    assert.equal(await p1.locator('.viewer').count(), 0);
  });

  await check('معاينة الصورة: الإغلاق بالضغط خارج الإيصال', async () => {
    const thumb = p1.locator('.thumb[data-preview="r3"]');
    await thumb.scrollIntoViewIfNeeded();
    const box = await thumb.boundingBox();
    await p1.mouse.move(box.x + 30, box.y + 30);
    await p1.mouse.down();
    await p1.waitForTimeout(600);
    await p1.mouse.up();
    await p1.waitForSelector('.viewer img');
    await p1.waitForTimeout(300);
    const stage = await p1.locator('.viewer-stage').boundingBox();
    await p1.mouse.click(stage.x + 8, stage.y + stage.height - 8);
    await p1.waitForTimeout(300);
    assert.equal(await p1.locator('.viewer').count(), 0);
  });

  // 26: جهازان
  // الجهاز الثاني: صفحة مستقلة بجلسة دخول خاصة بها، تستقبل التغييرات عبر قناة التحديث الفوري
  const { page: p2 } = await newPage(browser, base, data, { ctx: c1 });
  await login(p2);

  await check('26أ نقل إيصال «غير الأربعة» إلى فرح + التعلّم بالموافقة فقط + يظهر فورًا في الجهاز الثاني', async () => {
    await p1.locator('.alert-banner [data-to="farah"]').click();
    await p1.waitForSelector('.modal');
    assert.match(await p1.locator('.modal h2').textContent(), /تعلّم/);
    assert.equal(await p1.locator('.modal input[type=checkbox]:checked').count(), 0, 'لا شيء محدد افتراضيًا');
    await p1.screenshot({ path: path.join(SHOTS, 'learn-prompt.png') });
    await p1.locator('.modal [data-no]').click();
    await p1.waitForTimeout(300);
    assert.equal(await p1.locator('.alert-banner').count(), 0);
    // الجهاز الثاني استلم التغيير
    await p2.waitForFunction(() => !document.querySelector('.alert-banner'), null, { timeout: 5000 });
  });

  await check('24 + 26ب تصفير «اليوم» لعائشة فقط لا يمس الأسبوع، ويظهر فورًا في الجهاز الثاني', async () => {
    await p1.locator('.rcard[data-key="aisha"]').click();
    await p2.locator('.rcard[data-key="aisha"]').click();
    const weekBefore = await weekCard(p1).textContent();
    await p1.locator('[data-act="reset"][data-period="day"]').click();
    await p1.locator('.modal [data-yes]').click();
    await p1.waitForFunction(() => /0\.00/.test(document.querySelectorAll('.pcard .amount')[0].textContent));
    assert.equal(await weekCard(p1).textContent(), weekBefore);
    await p2.waitForFunction(() => /0\.00/.test(document.querySelectorAll('.pcard .amount')[0].textContent), null, { timeout: 5000 });
    await p1.screenshot({ path: path.join(SHOTS, 'after-reset-aisha-day.png'), fullPage: false });
  });

  await check('25 تصفير مستلم واحد لا يؤثر على فرح، والتراجع يعيد الإجمالي', async () => {
    await p1.locator('.rcard[data-key="farah"]').click();
    assert.match(await dayCard(p1).textContent(), /1,290\.75/); // 1250.75 + 40 المنقول لها سابقًا — لم يتأثر بتصفير عائشة
    await p1.locator('.rcard[data-key="aisha"]').click();
    await p1.locator('[data-act="undo-reset"][data-period="day"]').click();
    await p1.locator('.modal [data-yes]').click();
    await p1.waitForFunction(() => /75\.00/.test(document.querySelectorAll('.pcard .amount')[0].textContent));
  });

  await check('تعديل يدوي يُحفظ ويُعلَّم كحقل يدوي ويبرز الحقل غير المؤكد', async () => {
    await p1.locator('.rcard[data-key="ghazwa"]').click();
    await p1.locator('.receipt[data-id="r3"] [data-act="edit"]').click();
    await p1.waitForSelector('.modal .field.uncertain');
    await p1.screenshot({ path: path.join(SHOTS, 'edit-dialog.png') });
    await p1.fill('#e-recipient_name', 'غزوى عويض المطيري');
    await p1.locator('.modal [data-save]').click();
    await p1.waitForTimeout(400);
    const mf = await p1.evaluate(() => window.__FAKE_DB__.receipts.find((r) => r.id === 'r3').manual_fields);
    assert.ok(mf.includes('recipient_name'));
    if (await p1.locator('.modal').count()) await p1.locator('.modal [data-no]').click();
  });

  await check('المراجعة: السبب ظاهر ونقل سريع', async () => {
    await p1.locator('.rcard[data-key="review"]').click();
    await p1.waitForSelector('.receipt[data-id="r5"] .reasons');
    assert.match(await p1.locator('.receipt[data-id="r5"] .reasons').textContent(), /آخر 4 أرقام/);
    await p1.screenshot({ path: path.join(SHOTS, 'review-tab.png') });
  });

  await check('الحذف مع التأكيد والاستعادة', async () => {
    await p1.locator('.rcard[data-key="aisha"]').click();
    await p1.locator('.receipt[data-id="r6"] [data-act="more"]').click();
    await p1.locator('.modal [data-m="delete"]').click();
    await p1.locator('.modal [data-yes]').click();
    await p1.waitForTimeout(300);
    assert.equal(await p1.locator('.receipt[data-id="r6"]').count(), 0);
    await p1.locator('.toast button', { hasText: 'استعادة' }).click();
    await p1.waitForSelector('.receipt[data-id="r6"]');
  });

  await check('الإعدادات: المستلمون والحسابات المقنعة وواتساب', async () => {
    await p1.locator('[data-act="settings"]').click();
    await p1.waitForSelector('[data-rkey="nawaf"]');
    await p1.screenshot({ path: path.join(SHOTS, 'settings-recipients.png') });
    await p1.locator('[data-tab="whatsapp"]').click();
    await p1.waitForSelector('text=وضع القراءة فقط');
    await p1.locator('[data-tab="ai"]').click();
    await p1.waitForSelector('text=LOCAL_ONLY');
    await p1.screenshot({ path: path.join(SHOTS, 'settings-ai.png') });
    await p1.keyboard.press('Escape');
  });

  await check('الوضع الليلي', async () => {
    await p1.locator('.rcard[data-key="aisha"]').click();
    await p1.locator('[data-act="theme"]').click();
    await p1.waitForTimeout(500);
    await p1.screenshot({ path: path.join(SHOTS, 'dashboard-dark.png') });
    await p1.locator('[data-act="theme"]').click();
  });

  // 30: شاشة صغيرة
  for (const [name, device] of [
    ['30 جوال 320px بدون تمرير أفقي', { viewport: { width: 320, height: 640 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }],
    ['جوال 390px (iPhone 14)', devices['iPhone 14']],
  ]) {
    await check(name, async () => {
      const { page } = await newPage(browser, base, data, { device });
      await login(page);
      await page.waitForTimeout(800);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 0, `تمرير أفقي ${overflow}px`);
      const w = device.viewport.width;
      await page.screenshot({ path: path.join(SHOTS, `dashboard-mobile-${w}.png`), fullPage: true });
      // البطاقة أفقية: الصورة يمين والبيانات يسار
      const t = await page.locator('.receipt').first().locator('.thumb').boundingBox();
      const b = await page.locator('.receipt').first().locator('.rbody').boundingBox();
      assert.ok(t.x > b.x, 'الصورة على اليمين');
      if (w === 320) {
        const thumb = page.locator('.thumb[data-preview="r1"]');
        await thumb.scrollIntoViewIfNeeded();
        const box = await thumb.boundingBox();
        await page.mouse.move(box.x + 20, box.y + 20);
        await page.mouse.down();
        await page.waitForTimeout(600);
        await page.mouse.up();
        await page.waitForSelector('.viewer canvas.page', { timeout: 10000 });
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(SHOTS, 'preview-pdf-mobile-320.png') });
        await page.keyboard.press('Escape');
      }
      assert.deepEqual(page.errors, []);
    });
  }

  // ===== v5: المرسل والمستلم، المدير المالي «علاء»، المختصون، الملاحظات =====
  const v5 = seed(base);
  const R5 = (o) => ({ ...v5.tables.receipts[0], id: o.id, file_path: null, receipt_type: 'text', raw_text: 'حوالة', reference_number: null, recipient_account_last4: null, sender_account_last4: null, transaction_status: null, field_confidence: { amount: 0.95 }, note: null, note_source: null, purpose: null, sender_category: null, ...o, amount_minor: Math.round(Number(o.amount) * 100) });
  v5.tables.recipients.forEach((r) => (r.role = 'member'));
  v5.tables.recipients.push({ key: 'alaa', display_name: 'علاء', full_name: 'Ali Hamad Saleh Noman', full_name_variants: [], aliases: ['علاء'], sort_order: 5, allow_alias_only: false, role: 'manager' });
  v5.tables.payees = [];
  v5.tables.receipts.push(
    R5({ id: 'n1', status: 'auto_classified', recipient_category: 'alaa', sender_category: 'nawaf', amount: '987.55', sender_name: 'نواف سالم الحربي', recipient_name: 'Ali Hamad Saleh Noman' }),
    R5({ id: 's1', status: 'other_recipient', recipient_category: 'other', sender_category: 'alaa', amount: '400.00', sender_name: 'Ali Hamad Saleh Noman', recipient_name: 'سارة محمد القحطاني', recipient_account_last4: '5521', note: 'جلسات شهر 12', note_source: 'reply', purpose: 'specialist' }),
    R5({ id: 's2', status: 'other_recipient', recipient_category: 'other', sender_category: 'alaa', amount: '250.50', sender_name: 'Ali Hamad Saleh Noman', recipient_name: 'ساره محمد القحطانى' }),
    R5({ id: 's3', status: 'other_recipient', recipient_category: 'other', sender_category: 'alaa', amount: '60.00', sender_name: 'Ali Hamad Saleh Noman', recipient_name: 'مؤسسة النور للتموينات', note: 'مع صاحب البقاله', note_source: 'reply', purpose: 'grocery' }),
    R5({ id: 's4', status: 'other_recipient', recipient_category: 'other', sender_category: 'alaa', amount: '3000.00', sender_name: 'Ali Hamad Saleh Noman', recipient_name: 'خالد سعد الحربي', note: 'ايجار الشقه', note_source: 'reply', purpose: 'rent' }),
    R5({ id: 's5', status: 'auto_classified', recipient_category: 'farah', sender_category: 'alaa', amount: '100.00', sender_name: 'Ali Hamad Saleh Noman', recipient_name: 'فرح فهد عايد العصيمي' }),
    R5({ id: 's6', status: 'other_recipient', recipient_category: 'other', sender_category: 'alaa', amount: '999.00', sender_name: 'Ali Hamad Saleh Noman', recipient_name: 'سارة محمد القحطاني', transaction_status: 'rejected' })
  );
  const { page: p5, ctx: c5 } = await newPage(browser, base, v5);
  await login(p5);

  await check('v5: بطاقة لكل شخص فيها المستلم والمرسل، وعلاء «المدير المالي»', async () => {
    assert.equal(await p5.locator('.rcard[data-key="alaa"] .role').innerText(), 'المدير المالي');
    assert.match(await p5.locator('.rcard[data-key="alaa"] .total').innerText(), /987\.55/);
    // علاء أرسل 400 + 250.50 + 60 + 3000 + 100 = 3,810.50 (المرفوضة لا تُحتسب)
    assert.match(await p5.locator('.rcard[data-key="alaa"] .sent-line').innerText(), /3,810\.50/);
    assert.match(await p5.locator('.rcard[data-key="nawaf"] .sent-line').innerText(), /987\.55/);
    // فرح استلمت 100 من علاء + إيصالها الأصلي
    assert.match(await p5.locator('.rcard[data-key="farah"] .total').innerText(), /1,350\.75/);
    // حوالات علاء للخارج لا تظهر كتنبيه «مستلم ليس من الفريق»
    const banner = await p5.locator('.alert-banner').innerText().catch(() => '');
    assert.ok(!/سارة|الحربي|التموينات/.test(banner), banner);
  });

  await check('v5: الضغط على الشخص يظهر «المستلمة» و«المرسلة»، ونواف مرسل والمستلم علاء', async () => {
    await p5.locator('.rcard[data-key="nawaf"]').click();
    await p5.waitForSelector('.dcard.sent');
    await p5.locator('.dcard.sent').click();
    assert.match(await p5.locator('.dcard.sent .amount').innerText(), /987\.55/);
    const titles = await p5.locator('.receipt .badge').allInnerTexts();
    assert.ok(titles.some((t) => /علاء/.test(t)) && titles.some((t) => /من نواف/.test(t)), titles.join('|'));
    await p5.locator('.rcard[data-key="nawaf"]').click(); // إلغاء الاختيار
  });

  await check('v5: علاء ← المرسلة ← المختصون ← المختص ← إيصالاته (مع الإجماليات)', async () => {
    await p5.locator('.rcard[data-key="alaa"]').click();
    await p5.locator('.dcard.sent').click();
    await p5.waitForSelector('.bcard');
    const spec = p5.locator('.bcard[data-kind="specialist"]');
    assert.match(await spec.innerText(), /650\.50/);
    assert.match(await spec.innerText(), /1 مختص/);
    assert.match(await p5.locator('.bcard[data-kind="expense"]').innerText(), /3,060\.00/);
    assert.match(await p5.locator('.bcard[data-kind="team"]').innerText(), /100\.00/);
    await p5.screenshot({ path: path.join(SHOTS, 'v5-alaa-sent-buckets.png'), fullPage: true });
    await spec.click();
    await p5.waitForSelector('.payee');
    assert.equal(await p5.locator('.payee').count(), 1, 'سارة/ساره بصيغتين = مختصة واحدة');
    assert.match(await p5.locator('.payee').first().innerText(), /650\.50/);
    await p5.locator('.payee-main').first().click();
    await p5.waitForTimeout(200);
    assert.equal(await p5.locator('.list .receipt').count(), 3, 'إيصالان محتسبان + المرفوض (يظهر ولا يُحتسب)');
    assert.match(await p5.locator('.crumbs').innerText(), /علاء.*المرسلة.*المختصين.*سارة/s);
    await p5.screenshot({ path: path.join(SHOTS, 'v5-alaa-specialist-receipts.png'), fullPage: true });
  });

  await check('v5: تغيير نوع الجهة بزر واحد يُحفظ ويحدّث الإجماليات', async () => {
    await p5.locator('.kind-switch [data-kind="expense"]').first().click();
    await p5.waitForTimeout(200);
    const saved = await p5.evaluate(() => window.__APP_STATE__.payees.map((p) => p.kind));
    assert.deepEqual(saved, ['expense']);
    await p5.locator('.crumb[data-level="dir"]').click();
    assert.match(await p5.locator('.bcard[data-kind="specialist"]').innerText(), /0\.00/);
    assert.match(await p5.locator('.bcard[data-kind="expense"]').innerText(), /3,710\.50/);
    // إعادة
    await p5.locator('.bcard[data-kind="expense"]').click();
    const sara = p5.locator('.payee', { hasText: 'القحطان' });
    await sara.locator('[data-kind="specialist"]').click();
    await p5.locator('.crumb[data-level="dir"]').click();
    assert.match(await p5.locator('.bcard[data-kind="specialist"]').innerText(), /650\.50/);
  });

  await check('v5: الملاحظة (رد في المجموعة) تظهر على الإيصال، والتعديل اليدوي يُحفظ', async () => {
    await p5.locator('.bcard[data-kind="expense"]').click();
    const rent = p5.locator('.receipt', { hasText: 'ايجار الشقه' });
    assert.match(await rent.locator('.note').innerText(), /رد في المجموعة/);
    assert.match(await rent.innerText(), /إيجار/);
    await p5.locator('.receipt[data-id="s3"] [data-act="edit"]').click();
    await p5.fill('#e-note', 'مقاضي البيت');
    await p5.click('[data-save]');
    await p5.waitForTimeout(300);
    const r = await p5.evaluate(() => window.__APP_STATE__.receipts.find((x) => x.id === 's3'));
    assert.equal(r.note, 'مقاضي البيت');
    assert.equal(r.note_source, 'manual');
    assert.ok(r.manual_fields.includes('note'));
    assert.equal(r.status, 'other_recipient', 'الحوالة الصادرة تبقى «لجهة خارجية» ولا تتحول للمراجعة');
    assert.deepEqual(p5.errors, []);
  });
  await check('v5: إضافة شخص جديد (مثل رائد) من تنبيه «مستلم جديد»: بطاقة + حساب + الإيصال ينتقل إليه', async () => {
    const banner = p5.locator('.alert-banner');
    const before = await p5.locator('.rcard').count();
    await banner.locator('[data-act="add-person"]').first().click();
    await p5.waitForSelector('#np-display');
    assert.ok((await p5.inputValue('#np-full')).length > 3, 'الاسم الكامل مقترح من الإيصال');
    await p5.fill('#np-display', 'رائد');
    await p5.fill('#np-alias', 'ابو سعد');
    await p5.screenshot({ path: path.join(SHOTS, 'v5-add-person.png') });
    await p5.click('[data-save]');
    await p5.waitForTimeout(400);
    assert.equal(await p5.locator('.rcard').count(), before + 1);
    const st = await p5.evaluate(() => window.__APP_STATE__);
    const raed = st.recipients.find((r) => r.display_name === 'رائد');
    assert.ok(raed, 'أُضيف');
    assert.deepEqual(raed.full_name_variants, ['ابو سعد']);
    assert.ok(st.accounts.some((a) => a.recipient_key === raed.key && a.last4 === '5555'), 'حُفظ آخر 4 له');
    const moved = st.receipts.filter((r) => r.recipient_category === raed.key);
    assert.equal(moved.length, 1);
    assert.equal(moved[0].status, 'confirmed');
    assert.match(await p5.locator(`.rcard[data-key="${raed.key}"] .total`).innerText(), /40\.00/);
    assert.equal(await p5.locator('.alert-banner').count(), 0, 'اختفى التنبيه');
    // ومن الإعدادات
    await p5.click('[data-act="settings"]');
    await p5.waitForSelector('[data-add-person]');
    await p5.click('[data-add-person]');
    await p5.fill('#np-display', 'محمد عبده');
    await p5.click('[data-save]');
    await p5.waitForTimeout(300);
    assert.ok((await p5.evaluate(() => window.__APP_STATE__.recipients.map((r) => r.display_name))).includes('محمد عبده'));
    await p5.keyboard.press('Escape');
    assert.deepEqual(p5.errors, []);
  });
  await c5.close();

  await check('لا أخطاء JavaScript في الصفحة', async () => {
    assert.deepEqual(p1.errors, []);
    assert.deepEqual(p2.errors, []);
  });

  await browser.close();
  server.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\nالنتيجة: ${results.length - failed.length}/${results.length} نجح`);
  fs.writeFileSync(path.join(SHOTS, 'ui-results.json'), JSON.stringify(results, null, 2));
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
