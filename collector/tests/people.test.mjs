// اختبارات المرسل/المستلم والجهات (web/assets/js/people.js) — بيانات تركيبية
import test from 'node:test';
import assert from 'node:assert/strict';
import { isCountableSent, directionTotal, sentGroups, bucketTotals, payeeKeyOf, payeeKind, resetKey } from '../../web/assets/js/people.js';

const now = new Date('2026-12-20T09:00:00Z');
const R = (o) => ({ status: 'auto_classified', currency_code: 'SAR', received_at: '2026-12-20T07:00:00Z', ...o });
const PEOPLE = ['ghazwa', 'farah', 'aisha', 'nawaf', 'alaa'];
const rows = [
  // نواف → علاء: مستلمة لعلاء ومرسلة من نواف
  R({ id: 1, sender_category: 'nawaf', recipient_category: 'alaa', amount: '987.55', recipient_name: 'Ali Hamad' }),
  // علاء → مختصة (اسم شخص) مرتين بصيغتين للاسم
  R({ id: 2, sender_category: 'alaa', recipient_category: 'other', status: 'other_recipient', amount: '400', recipient_name: 'سارة محمد القحطاني', recipient_account_last4: '5521' }),
  R({ id: 3, sender_category: 'alaa', recipient_category: 'other', status: 'other_recipient', amount: '250.50', recipient_name: 'ساره محمد القحطانى' }),
  // علاء → بقالة (ملاحظة رد) وإيجار (اسم شخص لكن الملاحظة تقول إيجار)
  R({ id: 4, sender_category: 'alaa', recipient_category: 'other', status: 'other_recipient', amount: '60', recipient_name: 'مؤسسة النور للتموينات' }),
  R({ id: 5, sender_category: 'alaa', recipient_category: 'other', status: 'other_recipient', amount: '3000', recipient_name: 'خالد سعد الحربي', purpose: 'rent', note: 'ايجار الشقه' }),
  // علاء → فرح (من الفريق)
  R({ id: 6, sender_category: 'alaa', recipient_category: 'farah', amount: '100', recipient_name: 'فرح' }),
  // لا تُحتسب: مرفوضة، مراجعة، مكررة، محذوفة
  R({ id: 7, sender_category: 'alaa', recipient_category: 'other', status: 'other_recipient', amount: '999', recipient_name: 'سارة محمد القحطاني', transaction_status: 'rejected' }),
  R({ id: 8, sender_category: 'alaa', status: 'needs_review', amount: '777', recipient_name: 'سارة محمد القحطاني' }),
  R({ id: 9, sender_category: 'alaa', status: 'duplicate', duplicate_of: 2, amount: '400', recipient_name: 'سارة محمد القحطاني' }),
  R({ id: 10, sender_category: 'alaa', status: 'other_recipient', amount: '50', recipient_name: 'سارة محمد القحطاني', deleted_at: '2026-12-20T08:00:00Z' }),
];

test('المرسلة والمستلمة لكل شخص', () => {
  assert.equal(directionTotal(rows, 'alaa', 'received', 'month', { now }).minor, 98755);
  assert.equal(directionTotal(rows, 'nawaf', 'sent', 'month', { now }).minor, 98755);
  assert.equal(directionTotal(rows, 'nawaf', 'received', 'month', { now }).minor, 0);
  // علاء أرسل: 400 + 250.50 + 60 + 3000 + 100 = 3810.50 (المرفوضة والمراجعة والمكررة والمحذوفة لا تُحتسب)
  assert.equal(directionTotal(rows, 'alaa', 'sent', 'month', { now }).minor, 381050);
  assert.equal(isCountableSent(rows[7]), false);
  assert.equal(isCountableSent(rows[6]), false);
});

test('تصفير المرسلة مستقل عن المستلمة', () => {
  const resets = { [`${resetKey('alaa', 'sent')}:month`]: { reset_at: '2026-12-20T08:00:00Z' } };
  assert.equal(directionTotal(rows, 'alaa', 'sent', 'month', { now, resets }).minor, 0);
  assert.equal(directionTotal(rows, 'alaa', 'received', 'month', { now, resets }).minor, 98755);
});

test('تجميع الجهات: صيغ الاسم تتوحد، والنوع من الملاحظة أو الاسم أو التصنيف اليدوي', () => {
  const g = sentGroups(rows, 'alaa', { peopleKeys: PEOPLE, labelOf: (k) => k });
  const sara = g.find((x) => x.name.includes('القحطان'));
  assert.equal(sara.count, 2, 'سارة/ساره بصيغتين = جهة واحدة');
  assert.equal(sara.minor, 65050);
  assert.equal(sara.kind, 'specialist');
  assert.equal(g.find((x) => x.name.includes('النور')).kind, 'expense');
  const rent = g.find((x) => x.name.includes('الحربي'));
  assert.equal(rent.kind, 'expense');
  assert.equal(rent.purpose, 'rent');
  assert.equal(g.find((x) => x.key === 'team:farah').kind, 'team');
  const b = bucketTotals(g);
  assert.equal(b.specialist.minor, 65050);
  assert.equal(b.expense.minor, 306000);
  assert.equal(b.team.minor, 10000);
  // تصنيف يدوي يتقدم: الحربي «مختص»
  const g2 = sentGroups(rows, 'alaa', { peopleKeys: PEOPLE, payees: { [rent.key]: { kind: 'specialist' } } });
  assert.equal(g2.find((x) => x.key === rent.key).kind, 'specialist');
  assert.equal(payeeKind({ key: rent.key, name: 'x', rows: [] }, { [rent.key]: { kind: 'expense' } }).source, 'manual');
});

test('هوية الجهة: الآيبان ثم الحساب ثم الاسم', () => {
  assert.equal(payeeKeyOf({ recipient_iban: 'SA03 8000 0000 6080 1016 7519' }), 'iban:SA0380000000608010167519');
  assert.equal(payeeKeyOf({ recipient_account: '1234-5678-9012', recipient_name: 'x' }), 'acct:123456789012');
  assert.equal(payeeKeyOf({ recipient_name: 'أحمد  علي' }), 'name:احمد علي');
  assert.equal(payeeKeyOf({ recipient_account_last4: '9988' }), 'last4:9988');
  assert.equal(payeeKeyOf({ recipient_category: 'farah', recipient_name: 'x' }, PEOPLE), 'team:farah');
});
