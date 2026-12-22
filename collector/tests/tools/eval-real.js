'use strict';
// تقييم المحرك على عينات حقيقية محفوظة محليًا خارج المستودع (لا تُرفع إلى GitHub لاحتوائها بيانات شخصية).
// الاستخدام: REAL_SAMPLES_DIR=/path/to/dir node tests/tools/eval-real.js
// يتوقع الملف ground_truth.json و registry.json داخل المجلد.
const fs = require('fs');
const path = require('path');
const { extractReceipt } = require('../../src/extraction/pipeline');
const { normalizeForMatch } = require('../../src/utils/text');

const dir = process.env.REAL_SAMPLES_DIR || process.argv[2];
if (!dir) {
  console.error('حدد REAL_SAMPLES_DIR');
  process.exit(2);
}
const cases = JSON.parse(fs.readFileSync(path.join(dir, process.env.GT_FILE || 'ground_truth.json'), 'utf8'));
const registry = JSON.parse(fs.readFileSync(path.join(dir, process.env.REGISTRY_FILE || 'registry.json'), 'utf8'));
const eq = (a, b) => normalizeForMatch(a || '') === normalizeForMatch(b || '');

(async () => {
  const stats = { n: 0, amount: 0, sender: 0, senderN: 0, recipient: 0, cls: 0, wrongCls: 0, review: 0, ms: [], rss: 0 };
  const rows = [];
  for (const c of cases) {
    const input = { receivedAt: c.received_at, recipients: registry };
    if (c.kind === 'text') Object.assign(input, { kind: 'text', text: c.text });
    else Object.assign(input, { buffer: fs.readFileSync(path.join(dir, c.file)) });
    const t0 = Date.now();
    const r = await extractReceipt(input);
    const ms = Date.now() - t0;
    stats.ms.push(ms);
    stats.rss = Math.max(stats.rss, process.memoryUsage().rss);
    const e = c.expected;
    const rec = r.record || {};
    stats.n++;
    const okAmount = rec.amount === e.amount;
    const okSender = e.sender ? eq(rec.sender_name, e.sender) : true;
    if (e.sender) stats.senderN++;
    const okRecip = eq(rec.recipient_name_raw, e.recipient_raw);
    const okCls = rec.recipient_category === e.category && r.status === 'auto_classified';
    const wrong = rec.recipient_category && rec.recipient_category !== e.category;
    stats.amount += okAmount ? 1 : 0;
    stats.sender += e.sender && okSender ? 1 : 0;
    stats.recipient += okRecip ? 1 : 0;
    stats.cls += okCls ? 1 : 0;
    stats.wrongCls += wrong ? 1 : 0;
    stats.review += r.status === 'needs_review' ? 1 : 0;
    rows.push({ id: c.id.slice(0, 8), kind: c.kind, ms, amount: `${rec.amount}${okAmount ? '' : ' ✗'}`, sender: `${rec.sender_name}${okSender ? '' : ' ✗'}`, recipient: `${rec.recipient_name_raw}${okRecip ? '' : ' ✗'}`, cls: `${rec.recipient_category}/${r.status}${okCls ? '' : ' ✗'} ${rec.classification_reason || ''} ${(r.review_reasons || []).join(',')}`, date: `${rec.transaction_date} ${rec.transaction_time}${rec.transaction_date === e.date && rec.transaction_time === e.time ? '' : ' ✗'}` });
  }
  for (const row of rows) console.log(JSON.stringify(row));
  const pct = (a, b) => `${((100 * a) / (b || 1)).toFixed(1)}% (${a}/${b})`;
  const avg = stats.ms.reduce((a, b) => a + b, 0) / stats.ms.length;
  console.log('\n== النتائج ==');
  console.log('دقة المبلغ:', pct(stats.amount, stats.n));
  console.log('دقة المرسل:', pct(stats.sender, stats.senderN));
  console.log('دقة المستلم (الاسم المستخرج):', pct(stats.recipient, stats.n));
  console.log('دقة التصنيف التلقائي:', pct(stats.cls, stats.n));
  console.log('تصنيف خاطئ:', pct(stats.wrongCls, stats.n));
  console.log('نسبة المراجعة:', pct(stats.review, stats.n));
  console.log('متوسط زمن المعالجة (ms):', Math.round(avg), ' أقصى ذاكرة RSS (MB):', Math.round(stats.rss / 1048576));
  const ocr = require('../../src/ocr/tesseract');
  await ocr.terminate();
})();
