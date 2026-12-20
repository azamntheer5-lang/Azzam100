// اختبارات الإجماليات والتصفير (منطق الواجهة المشترك web/assets/js/totals.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { periodStart, periodTotal, lastResets, isCountable, formatMinor, categoryStats } from '../../web/assets/js/totals.js';

const now = new Date('2026-12-20T09:00:00Z'); // الأحد 12:00 بتوقيت الرياض
const R = (o) => ({ status: 'auto_classified', currency_code: 'SAR', received_at: o.transaction_at, ...o });
const rows = [
  R({ id: 1, recipient_category: 'aisha', amount: '75.00', transaction_at: '2026-12-20T06:00:00Z' }),
  R({ id: 2, recipient_category: 'aisha', amount: '0.10', transaction_at: '2026-12-20T07:00:00Z' }),
  R({ id: 3, recipient_category: 'aisha', amount: '0.20', transaction_at: '2026-12-20T07:30:00Z' }),
  R({ id: 4, recipient_category: 'aisha', amount: '500', status: 'needs_review', transaction_at: '2026-12-20T07:00:00Z' }),
  R({ id: 5, recipient_category: 'aisha', amount: '40', transaction_status: 'rejected', transaction_at: '2026-12-20T07:00:00Z' }),
  R({ id: 6, recipient_category: 'aisha', amount: '33', transaction_status: 'pending', transaction_at: '2026-12-20T07:00:00Z' }),
  R({ id: 7, recipient_category: 'aisha', amount: '12', excluded_from_totals: true, transaction_at: '2026-12-20T07:00:00Z' }),
  R({ id: 8, recipient_category: 'aisha', amount: '99', duplicate_of: 1, status: 'duplicate', transaction_at: '2026-12-20T07:00:00Z' }),
  R({ id: 9, recipient_category: 'aisha', amount: '100', currency_code: 'YER', transaction_at: '2026-12-20T07:00:00Z' }),
  R({ id: 10, recipient_category: 'aisha', amount: '20', transaction_at: '2026-12-16T10:00:00Z' }), // الأربعاء الماضي
  R({ id: 11, recipient_category: 'farah', amount: '60', transaction_at: '2026-12-20T07:00:00Z' }),
  R({ id: 12, recipient_category: 'aisha', amount: '15', transaction_at: '2026-12-19T18:00:00Z', received_at: '2026-12-20T08:00:00Z' }), // متأخر: حوالة الأمس وصلت اليوم
];

test('بداية الفترات بتوقيت الرياض، والأسبوع يبدأ الأحد افتراضيًا', () => {
  assert.equal(periodStart(now, 'day').toISOString(), '2026-12-19T21:00:00.000Z');
  assert.equal(periodStart(now, 'week').toISOString(), '2026-12-19T21:00:00.000Z');
  assert.equal(periodStart(now, 'month').toISOString(), '2026-11-30T21:00:00.000Z');
  assert.equal(periodStart(now, 'week', { weekStart: 6 }).toISOString(), '2026-12-18T21:00:00.000Z');
  assert.equal(periodStart(new Date('2026-12-19T22:30:00Z'), 'day', { timeZone: 'Asia/Aden' }).toISOString(), '2026-12-19T21:00:00.000Z');
});

test('المبالغ غير المؤكدة/المرفوضة/المعلقة/المستبعدة/المكررة/العملات الأخرى لا تُحتسب، وبدون أخطاء فاصلة عائمة', () => {
  const t = periodTotal(rows, 'aisha', 'day', { now, policy: 'transaction_date' });
  assert.equal(t.minor, 7530); // 75 + 0.10 + 0.20 = 75.30 بالضبط
  assert.equal(t.count, 3);
  assert.deepEqual(t.otherCurrencies, { YER: 10000 });
  assert.equal(formatMinor(t.minor), '75.30 ر.س');
  assert.equal(isCountable(rows[3]), false);
});

test('سياسة الإيصال المتأخر (اختيارية): حسب تاريخ الحوالة لا يدخل «اليوم» لكنه يدخل الأسبوع/الشهر', () => {
  const policy = 'transaction_date';
  assert.equal(periodTotal(rows, 'aisha', 'day', { now, policy }).minor, 7530);
  assert.equal(periodTotal(rows, 'aisha', 'month', { now, policy }).minor, 7530 + 2000 + 1500);
});

test('الافتراضي: الإيصال يُحتسب في يوم وأسبوع وصوله حتى لو كان تاريخ الحوالة قديمًا', () => {
  assert.equal(periodTotal(rows, 'aisha', 'day', { now }).minor, 7530 + 1500);
  // الحالة المبلّغ عنها: حوالة بتاريخ 2026-12-08 أُرسلت للمجموعة اليوم ← تظهر في اليوم والأسبوع والشهر
  const late = [R({ id: 30, recipient_category: 'aisha', amount: '20.00', transaction_at: '2026-12-08T00:59:00Z', received_at: '2026-12-20T05:14:00Z' })];
  for (const p of ['day', 'week', 'month']) assert.equal(periodTotal(late, 'aisha', p, { now }).minor, 2000, p);
  // ومع تصفير اليوم والأسبوع قبل وصوله ما زال يُحتسب لأنه وصل بعد التصفير
  const resets = lastResets([
    { recipient_key: 'aisha', period: 'day', reset_at: '2026-12-04T05:20:00Z' },
    { recipient_key: 'aisha', period: 'week', reset_at: '2026-12-04T05:20:00Z' },
    { recipient_key: 'aisha', period: 'month', reset_at: '2026-12-19T23:32:00Z' },
  ]);
  for (const p of ['day', 'week', 'month']) assert.equal(periodTotal(late, 'aisha', p, { now, resets }).minor, 2000, p);
});

test('24 تصفير اليوم فقط لا يؤثر على الأسبوع والشهر', () => {
  const resets = lastResets([{ recipient_key: 'aisha', period: 'day', reset_at: '2026-12-20T07:15:00Z' }]);
  assert.equal(periodTotal(rows, 'aisha', 'day', { now, resets }).minor, 20 + 1500); // ما وصل بعد التصفير فقط: 0.20 + الإيصال المتأخر الذي وصل 08:00
  assert.equal(periodTotal(rows, 'aisha', 'week', { now, resets }).minor, periodTotal(rows, 'aisha', 'week', { now }).minor);
  assert.equal(periodTotal(rows, 'aisha', 'month', { now, resets }).minor, periodTotal(rows, 'aisha', 'month', { now }).minor);
});

test('25 تصفير مستلم واحد لا يؤثر على غيره، والتراجع يعيد الإجمالي', () => {
  const list = [{ id: 1, recipient_key: 'aisha', period: 'day', reset_at: '2026-12-20T08:30:00Z' }];
  const resets = lastResets(list);
  assert.equal(periodTotal(rows, 'aisha', 'day', { now, resets }).minor, 0);
  assert.equal(periodTotal(rows, 'farah', 'day', { now, resets }).minor, 6000);
  const undone = lastResets([{ ...list[0], undone_at: '2026-12-20T08:40:00Z' }]);
  assert.equal(periodTotal(rows, 'aisha', 'day', { now, resets: undone }).minor, 7530 + 1500);
});

test('بطاقات المستلمين: «غير الأربعة» و«المراجعة» منفصلة ولا تُحتسب', () => {
  const s = categoryStats([...rows, R({ id: 20, recipient_category: 'other', status: 'other_recipient', amount: '40', transaction_at: '2026-12-20T07:00:00Z' })], { now });
  assert.equal(s.other.count, 1);
  assert.equal(s.review.count, 1);
  assert.equal(s.farah.month_minor, 6000);
});
