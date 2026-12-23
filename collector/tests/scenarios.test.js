'use strict';

// سيناريوهات الاختبار الإلزامية (بيانات تركيبية فقط — لا بيانات حقيقية في المستودع)
// تشغيل: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { extractReceipt } = require('../src/extraction/pipeline');
const { classify } = require('../src/classification/classify');
const { normalizeAmountString, findAmountsInLine } = require('../src/utils/money');
const { cleanPersonName } = require('../src/utils/text');
const { attachMarkers, calibrate, decodeGlyph } = require('../src/pdf/dotRepair');
const { assessDuplicate } = require('../src/dedupe/dedupe');
const { extractionToPatch, applicablePatch, diffPatch } = require('../src/jobs/mapping');
const { isReceiptLikeText, describeMessage } = require('../src/whatsapp/messages');
const { readOnlySocket } = require('../src/whatsapp/readonly');
const { isProtectedId } = require('../src/whatsapp/authState');

const FIX = path.join(__dirname, 'fixtures', 'synthetic');
const ACC = JSON.parse(fs.readFileSync(path.join(FIX, 'accounts.json'), 'utf8'));

// سجل المستلمين (حسابات تركيبية)
const REGISTRY = [
  { key: 'ghazwa', display_name: 'غزوى', aliases: ['غزوى', 'غزوة', 'غزوه', 'غزوا', 'عزوه', 'عزوة'], accounts: [{ kind: 'iban', value: ACC.ghazwaIban, confirmed: true }] },
  { key: 'farah', display_name: 'فرح', full_name: 'فرح فهد عايد العصيمي', aliases: ['فرح'], accounts: [{ kind: 'account', value: ACC.farah, confirmed: true }] },
  { key: 'aisha', display_name: 'عائشة', full_name: 'عائشة عبدالله حمد الغامدي', aliases: ['عائشة', 'عائشه', 'عايشة', 'عايشه'], accounts: [{ kind: 'account', value: ACC.aisha, confirmed: true }] },
  { key: 'nawaf', display_name: 'نواف', aliases: ['نواف'], accounts: [] },
];

const run = (input) => extractReceipt({ recipients: REGISTRY, receivedAt: '2026-12-18T00:00:00Z', ...input });
const file = (n) => fs.readFileSync(path.join(FIX, n));

test.after(async () => {
  await require('../src/ocr/tesseract').terminate();
});

test('01 إيصال الراجحي 75 ريال لعائشة (PDF نصي)', async () => {
  const r = await run({ buffer: file('rajhi_aisha_75.pdf') });
  assert.equal(r.record.amount, '75.00');
  assert.equal(r.record.recipient_category, 'aisha');
  assert.equal(r.status, 'auto_classified');
  assert.equal(r.record.recipient_name, 'عائشة عبدالله حمد الغامدي');
  assert.equal(r.record.transaction_date, '2026-12-11');
});

test('02 اسم عربي مقلوب ومنقوط بمحارف منفصلة يُرمَّم ويصنف بالحساب', () => {
  // محاكاة بنية خط الراجحي: «ٮ» بلا نقاط + علامة «$» (نقطة تحت) = «ب»، «ڡ» + «0» = «ف»
  const items = [
    { str: 'ﻋٮ', x: 100, w: 12, y: 0, font: 'F1' },
    { str: '$', x: 100.5, w: 0, y: 0, font: 'F1' },
    { str: 'ﺪ', x: 112, w: 6, y: 0, font: 'F1' },
  ];
  const glyphs = attachMarkers(items);
  const stats = { repaired: 0, guessed: 0, unresolved: 0, orphanMarkers: 0 };
  const calib = calibrate([glyphs]);
  const decoded = glyphs.map((g) => decodeGlyph(g, calib, stats)).join('');
  assert.ok(decoded.includes('ب'), `decoded=${decoded}`);
  // التصنيف يعتمد على الحساب الكامل حتى لو بقي الاسم مشوهًا
  const cls = classify({ recipient_name: { value: 'يدما', confidence: 0.4 }, recipient_account: { value: ACC.aisha, confidence: 0.95 } }, REGISTRY, { nameQuality: 0.3 });
  assert.equal(cls.category, 'aisha');
  assert.equal(cls.reason, 'exact_recipient_account');
});

test('03 حروف لاتينية دخيلة في الاسم تُزال ولا يُخترع الناقص', async () => {
  assert.equal(cleanPersonName('فرح فهد wle العصيميTo'), 'فرح فهد العصيمي');
  const r = await run({ kind: 'text', text: `تحويل مبلغ 60 ريال\nالمستفيد: فرح فهد wle العصيميTo\nحساب المستفيد: ${ACC.farah}` });
  assert.equal(r.record.recipient_category, 'farah');
  assert.equal(r.record.recipient_name, 'فرح فهد عايد العصيمي', 'الاسم الكامل من السجل بعد تأكيد الحساب');
  assert.ok(!/wle|To/.test(r.record.recipient_name_raw || ''));
});

test('04 غزوى مكتوبة «عزوة» مع الآيبان', async () => {
  const r = await run({ kind: 'text', text: `تحويل مبلغ 20 ريال\nالى: عزوة عويض المطيري\nآيبان المستفيد: ${ACC.ghazwaIban}` });
  assert.equal(r.record.recipient_category, 'ghazwa');
  assert.equal(r.status, 'auto_classified');
});

test('05 فرح بالحساب فقط دون اسم + 1,250.75 + رسوم ورصيد منفصلة (PDF)', async () => {
  const r = await run({ buffer: file('farah_account_only_1250.pdf') });
  assert.equal(r.record.recipient_category, 'farah');
  assert.equal(r.record.amount, '1250.75');
  assert.equal(r.record.fees, '0.58');
  assert.equal(r.record.balance, '9876.10');
});

test('06 نواف: بلا حساب → مراجعة، وبعد إضافة اسمه الكامل من الإعدادات → تصنيف', () => {
  const fields = { recipient_name: { value: 'نواف سعد الحربي', confidence: 0.9 }, amount: { value: '50.00', confidence: 0.9 } };
  const before = classify(fields, REGISTRY, { nameQuality: 1 });
  assert.notEqual(before.status, 'auto_classified');
  const reg2 = REGISTRY.map((r) => (r.key === 'nawaf' ? { ...r, full_name: 'نواف سعد الحربي' } : r));
  const after = classify(fields, reg2, { nameQuality: 1 });
  assert.equal(after.category, 'nawaf');
  assert.equal(after.status, 'auto_classified');
});

test('07 مستلم خارجي → «غير الأربعة» (وصورة PNG عبر OCR)', async () => {
  const r = await run({ buffer: file('outsider_40.png') });
  assert.equal(r.record.amount, '40.00');
  assert.equal(r.record.recipient_category, 'other');
  assert.equal(r.status, 'other_recipient');
});

test('08 أحد الأربعة كمرسل فقط لا يُصنف له', async () => {
  const r = await run({ kind: 'text', text: `تحويل مبلغ 40 ريال\nمن: فرح فهد عايد العصيمي\nالى: ماجد سعيد القحطاني\nحساب المستفيد: ${ACC.outsider}` });
  assert.notEqual(r.record.recipient_category, 'farah');
  assert.equal(r.classification.sender_is_registered, 'farah');
});

test('09 فرح مرسلة وعائشة مستلمة → عائشة فقط', async () => {
  const r = await run({ kind: 'text', text: `تحويل مبلغ 90 ريال\nمن: فرح فهد عايد العصيمي\nالى: عائشة عبدالله حمد الغامدي\nحساب المستفيد: ${ACC.aisha}` });
  assert.equal(r.record.recipient_category, 'aisha');
});

test('10-11 صيغ المبالغ: 1,250.75 والأرقام العربية والفواصل العربية', () => {
  assert.equal(normalizeAmountString('1,250.75'), '1250.75');
  assert.equal(normalizeAmountString('١٢٥٫٥٠'), '125.50');
  assert.equal(normalizeAmountString('١٬٢٥٠٫٧٥'), '1250.75');
  assert.equal(normalizeAmountString('75'), '75.00');
  for (const s of ['75 SAR', '75 SR', '75 ر.س', '٧٥ ريال']) {
    const a = findAmountsInLine(s);
    assert.equal(a[0] && a[0].value, '75.00', s);
  }
  // رقم الحساب والمرجع ليسا مبلغًا
  assert.equal(findAmountsInLine('رقم الحساب 012340010006081234567').length, 0);
});

test('12 المبلغ + الرسوم + الرصيد: المبلغ لا يختلط بالرسوم', async () => {
  const r = await run({ kind: 'text', text: 'حوالة صادرة محلية\nمبلغ 75 SAR\nرسوم: 0.58 SAR\nالرصيد 1,250.75 SAR\nلـ عائشه عبدالله حمد الغامدي\nلحساب *0121' });
  assert.equal(r.record.amount, '75.00');
  assert.equal(r.record.fees, '0.58');
  assert.equal(r.record.balance, '1250.75');
});

test('13 صورة منخفضة الجودة: لا مبلغ خاطئ ولا تصنيف خاطئ', async () => {
  const r = await run({ buffer: file('lowquality_ghazwa_20.jpg') });
  if (r.status === 'auto_classified') {
    assert.equal(r.record.amount, '20.00');
    assert.equal(r.record.recipient_category, 'ghazwa');
  } else {
    assert.ok(['needs_review'].includes(r.status), r.status);
    assert.ok(!r.record.recipient_category || r.record.recipient_category === 'ghazwa');
  }
});

test('14-15 PDF نصي و PDF ممسوح ضوئيًا يعطيان نفس النتيجة', async () => {
  const a = await run({ buffer: file('rajhi_aisha_75.pdf') });
  const b = await run({ buffer: file('scanned_aisha_75.pdf') });
  assert.equal(a.document.text_source, 'pdf_text');
  assert.ok(String(b.document.text_source).includes('ocr'), b.document.text_source);
  assert.equal(b.record.amount, '75.00');
  assert.equal(b.record.recipient_category, 'aisha');
});

test('16 PDF متعدد الصفحات', async () => {
  const r = await run({ buffer: file('multipage_ghazwa.pdf') });
  assert.equal(r.file.pageCount, 2);
  assert.equal(r.record.amount, '30.00');
  assert.equal(r.record.recipient_category, 'ghazwa');
});

test('17 إيصال نصي (رسالة SMS)', async () => {
  const r = await run({ kind: 'text', text: `حوالة داخلية صادرة بـSR 60\nمن3816\nلـ7862;فرح فهد العصيمي\n26/12/12 22:03` });
  assert.equal(r.record.amount, '60.00');
  assert.equal(r.record.recipient_category, 'farah');
  assert.equal(r.record.transaction_date, '2026-12-12');
  assert.ok(isReceiptLikeText('حوالة داخلية صادرة بـSR 60\nلـ7862;فرح'));
  assert.ok(!isReceiptLikeText('السلام عليكم ورحمة الله'));
});

test('18 التكرار: نفس الملف / نفس المرجع / نفس الحوالة بصيغتين', () => {
  const base = { id: 'a', amount_minor: 7500, currency_code: 'SAR', transaction_at: '2026-12-11T20:00:00Z', recipient_account_last4: '0121', recipient_category: 'aisha', sender_name: 'سالم خالد العتيبي' };
  assert.equal(assessDuplicate({ id: 'b', file_sha256: 'x' }, [{ id: 'a', file_sha256: 'x' }]).decision, 'duplicate');
  assert.equal(assessDuplicate({ id: 'b', reference_number: 'TST-2612', amount_minor: 7500 }, [{ id: 'a', reference_number: 'TST2612', amount_minor: 7500 }]).decision, 'duplicate');
  assert.equal(assessDuplicate({ ...base, id: 'b', receipt_type: 'image' }, [{ ...base, receipt_type: 'pdf' }]).decision, 'duplicate');
});

test('19 نفس المبلغ والتاريخ لكن حوالتان مختلفتان ليستا تكرارًا', () => {
  const a = { id: 'a', amount_minor: 5000, transaction_at: '2026-12-16T09:00:00Z', reference_number: 'TST2612160001', recipient_category: 'farah' };
  assert.equal(assessDuplicate({ ...a, id: 'b', reference_number: 'TST2612160002' }, [a]).decision, 'unique');
  // نفس المبلغ في يوم واحد دون وقت → ليس تكرارًا
  assert.equal(assessDuplicate({ id: 'c', amount_minor: 5000, transaction_at: null }, [a]).decision, 'unique');
  // نفس المبلغ والدقيقة لكن دليل المرسل ناقص → مراجعة لا إخفاء
  assert.equal(assessDuplicate({ id: 'd', amount_minor: 5000, transaction_at: '2026-12-16T09:00:30Z', recipient_category: 'farah' }, [{ ...a, reference_number: null }]).decision, 'possible_duplicate');
});

test('20 حوالة مرفوضة: تُعرف ولا تُحتسب', async () => {
  const r = await run({ buffer: file('rejected_60.pdf') });
  assert.equal(r.record.transaction_status, 'rejected');
  assert.ok(r.review_reasons.includes('transaction_rejected'));
});

test('21 حوالة معلقة', async () => {
  const r = await run({ kind: 'text', text: `تحويل مبلغ 70 ريال\nالى: عائشة عبدالله حمد الغامدي\nحساب المستفيد: ${ACC.aisha}\nحالة العملية: قيد المعالجة` });
  assert.equal(r.record.transaction_status, 'pending');
});

test('22 بعد إعادة التشغيل: معرف الرسالة يمنع التكرار (انظر integration.pg.test.js) + الجلسة محمية', () => {
  assert.equal(isProtectedId('app_config'), true);
  assert.equal(isProtectedId('recipient_resets'), true);
  assert.equal(isProtectedId('creds'), false);
});

test('23 الانقطاع: وضع القراءة فقط وتصفية المجموعة ونوع الرسائل', () => {
  const s = readOnlySocket({ sendMessage() {}, readMessages() {}, groupMetadata: () => 'ok' });
  assert.throws(() => s.sendMessage('x', { text: 'y' }), /read_only_guard/);
  assert.throws(() => s.readMessages([]), /read_only_guard/);
  assert.equal(s.groupMetadata(), 'ok');
  assert.equal(describeMessage({ message: { reactionMessage: { text: 'x' } } }), null);
  assert.equal(describeMessage({ message: { documentMessage: { mimetype: 'application/pdf', fileName: 'r.pdf' } } }).kind, 'pdf');
  assert.equal(describeMessage({ message: { ephemeralMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } } } }).kind, 'image');
});

test('27 إعادة التفريغ بعد تعديل يدوي لا تكتب فوقه', () => {
  const current = { amount: '80.00', recipient_category: 'aisha', manual_fields: ['amount'] };
  const patch = { amount: '75.00', recipient_category: 'aisha', amount_numeric: 75 };
  const { patch: p, skipped } = applicablePatch(current, patch);
  assert.equal(p.amount, undefined);
  assert.equal(p.amount_numeric, undefined);
  assert.deepEqual(skipped, ['amount']);
  assert.deepEqual(Object.keys(diffPatch(current, patch)), ['amount']);
  const forced = applicablePatch(current, patch, { overrideManual: ['amount'] });
  assert.equal(forced.patch.amount, '75.00');
});

test('mapping: الحقول المفقودة null وليست قيمًا مخترعة', async () => {
  const r = await run({ kind: 'text', text: 'تحويل مبلغ 15 ريال\nالى: شخص ما' });
  const p = extractionToPatch(r);
  assert.equal(p.reference_number, null);
  assert.equal(p.recipient_iban, null);
  assert.equal(p.transaction_date, null);
});

test('المبالغ في الصور: رمز الريال المقروء رقمًا، والصفر لا يُقبل أبدًا', () => {
  const { parseAmountReading } = require('../src/extraction/pipeline');
  const { Candidates } = require('../src/extraction/candidates');
  // رمز الريال الجديد يُقرأ «3» أو «1» أو «#» قبل المبلغ
  assert.deepEqual(findAmountsInLine('3 80.00').map((a) => a.value), ['80.00']);
  assert.deepEqual(findAmountsInLine('1 120.00').map((a) => a.value), ['120.00']);
  assert.equal(parseAmountReading('#120.00'), '120.00');
  assert.equal(parseAmountReading('£120.00'), '120.00');
  assert.equal(parseAmountReading('8 0 .00'), null, 'غامضة (رقم أم رمز؟): لا صوت بدل صوت خاطئ');
  assert.equal(parseAmountReading('#80 00'), '80.00');
  assert.equal(parseAmountReading('3 20'), null, 'ملتبسة (320 أم 20؟): لا صوت');
  assert.equal(parseAmountReading('1 1 20'), null, 'لا يتحول 120 إلى 20');
  assert.equal(parseAmountReading('3 80 00'), '80.00');
  assert.equal(parseAmountReading('SR ب1,250.75'), '1250.75');
  assert.equal(parseAmountReading('3 00'), null, 'الكسور وحدها ليست مبلغًا');
  assert.equal(parseAmountReading('00'), null);
  // مبلغ الحوالة الصفري يُرفض من كل المصادر
  const c = new Candidates();
  c.add('amount', '0.00', 0.9, 'ocr:x', '00');
  c.add('fees', '0.00', 0.9, 'ocr:x', 'الرسوم 0');
  assert.equal(c.has('amount'), false);
  assert.equal(c.has('fees'), true, 'رسوم صفرية مقبولة');
});

test('إعادة التفريغ: الأصل لا يصير نسخة مكررة من نفسه، و«120» = «120.00» ليس تعارضًا', () => {
  const { assessDuplicate } = require('../src/dedupe/dedupe');
  const { diffPatch } = require('../src/jobs/mapping');
  const img = { id: 'img', reference_number: 'CS0261212-10PXFPUPX6', amount: '80.00' };
  const pdf = { id: 'pdf', reference_number: 'CS0261212-10PXFPUPX6', amount: '80.00', duplicate_of: 'img' };
  assert.equal(assessDuplicate(img, [pdf]).decision, 'unique');
  assert.deepEqual(assessDuplicate({ ...pdf, duplicate_of: null }, [img]), { decision: 'duplicate', of: 'img', reason: 'same_reference' });
  assert.deepEqual(diffPatch({ amount: 120 }, { amount: '120.00' }), {});
  assert.ok(diffPatch({ amount: 120 }, { amount: '20.00' }).amount);
});

test('لقطات رسائل SMS: أخطاء OCR الشائعة في النص الحر', () => {
  const { parseTextual, detectStatusSkeleton } = require('../src/parsers/textual');
  const r = (t) => parseTextual(t).cands.resolve();
  // ضياع التطويل: «ل4401:الاسم» = «لـ4401;الاسم»، و«ب50» تسمية مبلغ
  const a = r('حوالة داخلية صادرة ب50 SR\nمن7704\nل4401:هند القحطاني\n26/12/10 14:05');
  assert.equal(a.amount.value, '50.00');
  assert.equal(a.recipient_account_last4.value, '4401');
  assert.equal(a.recipient_name.value, 'هند القحطاني');
  assert.equal(a.sender_account_last4.value, '7704');
  // ضياع «لـ» كلها داخل رسالة تحويل
  assert.equal(r('حوالة داخلية صادرة SR 50\nمن7704\n(4401:هند القحطاني').recipient_account_last4.value, '4401');
  // خارج رسائل التحويل لا يُقرأ «XXXX:اسم» مستلمًا
  assert.equal(r('شراء عبر نقاط البيع\nبـ50 SR\n4401:هند القحطاني').recipient_name, undefined);
  // «الحساب:» و«Account:» تتبع الطرف المذكور قبلها
  const b = r('Outgoing local transfer\nFrom: ****7704\nTo: ريم ناصر\nAccount: ****6603');
  assert.equal(b.recipient_account_last4.value, '6603');
  assert.equal(b.sender_account_last4.value, '7704');
  // «To:» مقروءة «0:» بعد سطر المرسل مباشرة
  assert.equal(r('From: ****8805\n0: هند سالم القحطاني').recipient_name.value, 'هند سالم القحطاني');
  // نقاط مزاحة: «تم رفض» → «بم رقص» تُكتشف بهيكل الكلمة، ولا إنذار على رسالة عادية
  assert.equal(detectStatusSkeleton('بم رقص الجوالة الداحلية'), 'rejected');
  assert.equal(detectStatusSkeleton('تم الغاء العملية'), 'cancelled');
  assert.equal(detectStatusSkeleton('حوالة داخلية صادرة ب50 نوره خالد'), null);
});

test('التصنيف: اسم مبتور يشبه مسجلًا لا يُحكم بأنه «مستلم آخر»', () => {
  const { classify } = require('../src/classification/classify');
  const reg = [
    { key: 'hind', display_name: 'هند', full_name: 'هند عبدالله سالم القحطاني', aliases: ['هند'], accounts: [{ kind: 'account', value: '000000000000004401', last4: '4401', confirmed: true }] },
  ];
  const partial = classify({ recipient_name: { value: 'عبدالله سالم القحطاني', confidence: 0.9 } }, reg);
  assert.equal(partial.status, 'needs_review');
  assert.deepEqual(partial.suggestions, ['hind']);
  const other = classify({ recipient_name: { value: 'ساره محمد القحطاني', confidence: 0.9 } }, reg);
  assert.equal(other.status, 'other_recipient');
  // قراءة بديلة للاسم تساند آخر 4 أرقام لنفس الشخص فقط
  const alt = classify({ recipient_name: { value: 'ى ح عبدالله', confidence: 0.7, alternatives: [{ value: 'هند القحطاني', confidence: 0.62 }] }, recipient_account_last4: { value: '4401', confidence: 0.9 } }, reg);
  assert.equal(alt.category, 'hind');
  const altOnly = classify({ recipient_name: { value: 'ى ح', confidence: 0.7, alternatives: [{ value: 'هند القحطاني', confidence: 0.62 }] } }, reg);
  assert.notEqual(altOnly.status, 'auto_classified', 'البديل وحده بلا رقم حساب لا يصنّف');
});
