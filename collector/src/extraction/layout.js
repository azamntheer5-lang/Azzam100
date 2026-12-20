'use strict';

// تحليل بنية الإيصال: ربط كل قيمة بالتسمية الخاصة بها حسب المواقع (نفس الصف يمينًا/يسارًا، أو تحتها مباشرة)
const { matchLabel } = require('./labels');

function geom(s) {
  const { x0, x1, y0, y1 } = s.bbox;
  return { x0, x1, y0, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, h: Math.max(6, y1 - y0), w: Math.max(1, x1 - x0) };
}

function associate(segments) {
  const items = segments.map((s, idx) => {
    const lab = matchLabel(s.text);
    return { ...s, idx, g: geom(s), label: lab };
  });
  const labels = items.filter((s) => s.label && !s.label.rest);
  const assignments = [];

  for (const it of items) {
    if (it.label && !it.label.rest) continue;
    if (it.label && it.label.rest) {
      // «التسمية: القيمة» في نفس المقطع
      assignments.push({ field: it.label.field, text: it.label.rest, seg: it, relation: 'inline', score: 0 });
      continue;
    }
    const v = it.g;
    let best = null;
    // 1) نفس الصف: التسمية يمين القيمة (عربي) أو يسارها (إنجليزي)
    for (const L of labels) {
      if ((L.page || 1) !== (it.page || 1)) continue;
      const l = L.g;
      const dy = Math.abs(l.cy - v.cy);
      const tol = 1.75 * Math.max(l.h, v.h);
      if (dy > tol) continue;
      let score;
      if (l.x0 >= v.x1 - 3) score = dy * 2 + (l.x0 - v.x1) * 0.12;
      else if (l.x1 <= v.x0 + 3) score = dy * 2 + (v.x0 - l.x1) * 0.12 + 12;
      else continue;
      if (!best || score < best.score) best = { L, score, relation: 'row' };
    }
    // 2) القيمة تحت التسمية مباشرة (تخطيط عمودي مثل تطبيق برق)
    if (!best) {
      for (const L of labels) {
        if ((L.page || 1) !== (it.page || 1)) continue;
        const l = L.g;
        const gap = v.y0 - l.y1;
        if (gap < -3 || gap > 2.6 * Math.max(l.h, v.h)) continue;
        const overlap = Math.min(l.x1, v.x1) - Math.max(l.x0, v.x0);
        const aligned = Math.abs(l.x1 - v.x1) < Math.max(25, v.w * 0.3) || Math.abs(l.x0 - v.x0) < Math.max(25, v.w * 0.3);
        if (overlap <= 0 && !aligned) continue;
        // لا توجد تسمية أخرى بين التسمية والقيمة
        const between = labels.some((o) => o !== L && o.g.cy > l.cy && o.g.cy < v.cy && Math.min(o.g.x1, v.x1) - Math.max(o.g.x0, v.x0) > 0);
        if (between) continue;
        const score = 100 + gap;
        if (!best || score < best.score) best = { L, score, relation: 'below' };
      }
    }
    if (best) assignments.push({ field: best.L.label.field, text: it.text, seg: it, label: best.L, relation: best.relation, score: best.score });
  }

  // تجميع القيم حسب الحقل وترتيبها من أعلى لأسفل
  const byField = {};
  for (const a of assignments) {
    (byField[a.field] = byField[a.field] || []).push(a);
  }
  for (const f of Object.keys(byField)) {
    byField[f].sort((a, b) => a.seg.g.cy - b.seg.g.cy || b.seg.g.x1 - a.seg.g.x1);
  }
  return { byField, labels, items, assignments };
}

module.exports = { associate };
