'use strict';

// توليد إيصالات تركيبية (بيانات وهمية بالكامل) كصور وPDF عبر Chromium لاختبارات المحرك.
// الاستخدام: node tests/fixtures/generate.js  → tests/fixtures/synthetic/
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const OUT = path.join(__dirname, 'synthetic');
// حسابات وهمية (ليست حسابات حقيقية)
const ACC = {
  aisha: '000000000000000000121',
  farah: '000000000000000007862',
  ghazwaIban: 'SA9280000000000000001880', // آيبان تركيبي صالح (mod-97)
  outsider: '000000000000000005555',
};

const FONT_DIR = path.join(__dirname, '..', '..', '..', 'web', 'assets', 'fonts');
const fontFace = [400, 700]
  .map((w) => `@font-face{font-family:'Plex';font-weight:${w};src:url(data:font/woff2;base64,${fs.readFileSync(path.join(FONT_DIR, `plex-arabic-${w}.woff2`)).toString('base64')}) format('woff2')}
@font-face{font-family:'PlexL';font-weight:${w};src:url(data:font/woff2;base64,${fs.readFileSync(path.join(FONT_DIR, `plex-latin-${w}.woff2`)).toString('base64')}) format('woff2')}`)
  .join('\n');

function receiptHtml({ bank = 'مصرف الراجحي', title = 'تحويل داخلي', rows, footer = '', degrade = false }) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>${fontFace}
    body{margin:0;font-family:'PlexL','Plex',sans-serif;background:${degrade ? '#d9d9d9' : '#fff'};color:#111}
    .r{width:560px;padding:28px 32px;box-sizing:border-box}
    h1{font-size:26px;margin:0 0 4px} h2{font-size:18px;margin:0 0 18px;color:#444;font-weight:500}
    .row{display:flex;justify-content:space-between;gap:12px;padding:11px 0;border-bottom:1px solid #ddd;font-size:20px}
    .row .l{color:#555} .row .v{font-weight:700;direction:auto;text-align:left}
    .f{margin-top:16px;font-size:15px;color:#555}
  </style></head><body><div class="r"><h1>${bank}</h1><h2>${title}</h2>
  ${rows.map(([l, v]) => `<div class="row"><span class="l">${l}</span><span class="v">${v}</span></div>`).join('')}
  <div class="f">${footer}</div></div></body></html>`;
}

const CASES = [
  {
    id: 'rajhi_aisha_75',
    kinds: ['pdf', 'png'],
    html: receiptHtml({
      rows: [
        ['المبلغ', '75.00 SAR'],
        ['من', 'سالم خالد العتيبي'],
        ['إلى', 'عائشة عبدالله حمد الغامدي'],
        ['حساب المستفيد', ACC.aisha],
        ['التاريخ', '2026/12/11 23:00'],
        ['الرقم المرجعي', 'TST2612110001'],
      ],
      footer: 'لمستفيد مصرف الراجحي',
    }),
  },
  {
    id: 'farah_account_only_1250',
    kinds: ['pdf'],
    html: receiptHtml({
      bank: 'مصرف الإنماء',
      title: 'حوالة محلية',
      rows: [
        ['المبلغ', '1,250.75 ريال'],
        ['الرسوم', '0.58 ريال'],
        ['الرصيد المتاح', '9,876.10 ريال'],
        ['حساب المستفيد', ACC.farah],
        ['التاريخ', '2026/12/12 10:47'],
        ['الرقم المرجعي', 'TST2612120002'],
      ],
    }),
  },
  {
    id: 'outsider_40',
    kinds: ['png'],
    html: receiptHtml({
      rows: [
        ['المبلغ', '40.00 SAR'],
        ['من', 'فرح فهد عايد العصيمي'],
        ['إلى', 'ماجد سعيد القحطاني'],
        ['حساب المستفيد', ACC.outsider],
        ['التاريخ', '2026/12/14 02:49'],
        ['الرقم المرجعي', 'TST2612140003'],
      ],
    }),
  },
  {
    id: 'rejected_60',
    kinds: ['pdf'],
    html: receiptHtml({
      title: 'حالة العملية: مرفوضة',
      rows: [
        ['المبلغ', '60.00 SAR'],
        ['إلى', 'عائشة عبدالله حمد الغامدي'],
        ['حساب المستفيد', ACC.aisha],
        ['الحالة', 'مرفوضة'],
        ['التاريخ', '2026/12/15 09:10'],
      ],
    }),
  },
  {
    id: 'multipage_ghazwa',
    kinds: ['pdf-multi'],
    html: receiptHtml({
      bank: 'البنك الأهلي السعودي',
      rows: [
        ['المبلغ', '30.00 SAR'],
        ['إلى', 'غزوه عويض المطيري'],
        ['آيبان المستفيد', ACC.ghazwaIban],
        ['التاريخ', '2026/12/17 23:26'],
        ['الرقم المرجعي', 'TST2612170004'],
      ],
    }),
  },
  {
    id: 'lowquality_ghazwa_20',
    kinds: ['png-degraded'],
    html: receiptHtml({
      degrade: true,
      rows: [
        ['المبلغ', '20.00 SAR'],
        ['إلى', 'عزوة عويض المطيري'],
        ['آيبان المستفيد', ACC.ghazwaIban],
        ['التاريخ', '2026/12/17 21:43'],
      ],
    }),
  },
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 560, height: 700 }, deviceScaleFactor: 2 });
  for (const c of CASES) {
    await page.setContent(c.html);
    for (const k of c.kinds) {
      if (k === 'pdf') await page.pdf({ path: path.join(OUT, `${c.id}.pdf`), width: '560px', height: '700px', printBackground: true });
      if (k === 'png') await page.screenshot({ path: path.join(OUT, `${c.id}.png`), fullPage: true });
      if (k === 'png-degraded') {
        const buf = await page.screenshot({ fullPage: true });
        const sharp = require('sharp');
        await sharp(buf).resize({ width: 620 }).blur(0.9).modulate({ brightness: 0.92 }).linear(0.75, 30).jpeg({ quality: 38 }).toFile(path.join(OUT, `${c.id}.jpg`));
      }
      if (k === 'pdf-multi') {
        await page.setContent(c.html.replace('</body>', '<div style="page-break-before:always;padding:40px;font-size:18px">صفحة 2: الشروط والأحكام — هذه الصفحة لا تحتوي بيانات الحوالة.</div></body>'));
        await page.pdf({ path: path.join(OUT, `${c.id}.pdf`), width: '560px', height: '700px', printBackground: true });
      }
    }
  }
  // PDF ممسوح ضوئيًا (صورة فقط بلا طبقة نص)
  const img = fs.readFileSync(path.join(OUT, 'rajhi_aisha_75.png')).toString('base64');
  await page.setContent(`<html><body style="margin:0"><img src="data:image/png;base64,${img}" style="width:560px"></body></html>`);
  await page.pdf({ path: path.join(OUT, 'scanned_aisha_75.pdf'), width: '560px', height: '700px', printBackground: true });
  await browser.close();
  fs.writeFileSync(path.join(OUT, 'accounts.json'), JSON.stringify(ACC, null, 2));
  console.log('fixtures:', fs.readdirSync(OUT).join(', '));
})();
