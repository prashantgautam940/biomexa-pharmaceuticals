// ========== BIOMEXA — TREATMENT ANALYSIS REPORT (PDF) ==========
// The "End-of-treatment analysis" from the patient/doctor portal as a real PDF, so phones can
// download it (iPhone Safari blocks the browser print dialog that the portal used before).
// Input: the object from vitals/progress.js (buildVitalsProgress) plus the patient.
const path = require('path');
const PDFDocument = require('pdfkit');

const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const LOGO = path.join(__dirname, '..', 'images', 'logo-invoice.png');
const NAVY = '#16336b', GREEN = '#1c9a55', RED = '#d0454c', AMBER = '#d48a10', MUTED = '#5b6b86', LINE = '#dfe5ef', TEXT = '#13213d', SOFT = '#f6f8fc';
const VERDICT = { improved: ['Improved', GREEN], in_range: ['In target', GREEN], unchanged: ['Little change', MUTED], worsened: ['Needs attention', RED], too_few: ['Too few readings', MUTED] };

const fmtD = d => d ? new Date(typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d + 'T12:00:00+05:30' : d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—';
const fmtS = d => d ? new Date(typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d + 'T12:00:00+05:30' : d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) : '—';

function buildVitalsReportPdf({ patient, pr }) {
  const R = pr.report;
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 40, left: 40, right: 40, bottom: 0 }, info: { Title: 'Biomexa treatment analysis', Author: 'Biomexa' } });
    const chunks = [];
    doc.on('data', x => chunks.push(x)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    doc.registerFont('R', path.join(FONT_DIR, 'NotoSans-Regular.ttf'));
    doc.registerFont('B', path.join(FONT_DIR, 'NotoSans-Bold.ttf'));
    const W = doc.page.width, H = doc.page.height, L = 40, Rx = W - 40, CW = Rx - L;
    const txt = (s, x, yy, o = {}) => {
      doc.font(o.bold ? 'B' : 'R').fontSize(o.size || 9.5).fillColor(o.color || TEXT);
      const str = String(s ?? ''); let cx = x;
      if (o.width && o.align === 'right') cx = x + o.width - doc.widthOfString(str);
      if (o.width && o.align === 'center') cx = x + (o.width - doc.widthOfString(str)) / 2;
      doc.text(str, cx, yy, { lineBreak: false });
    };
    const para = (s, x, yy, w, o = {}) => { doc.font(o.bold ? 'B' : 'R').fontSize(o.size || 10).fillColor(o.color || TEXT).text(String(s), x, yy, { width: w, lineGap: 2.5 }); return doc.y; };
    const hOf = (s, w, size = 10) => { doc.font('R').fontSize(size); return doc.heightOfString(String(s), { width: w, lineGap: 2.5 }); };
    let y = 0, pageNo = 1;
    const footer = () => {
      doc.font('R').fontSize(7.5).fillColor(MUTED).text(R.note + '  ·  biomexapharmaceuticals.com', L, H - 46, { width: CW - 40, lineGap: 1 });
      doc.text(`Page ${pageNo++}`, Rx - 40, H - 46, { width: 40, align: 'right', lineBreak: false });
    };
    const need = h => { if (y + h > H - 60) { footer(); doc.addPage(); y = 48; } };
    const section = t => { need(44); y += 8; txt(t, L, y, { bold: true, size: 13, color: NAVY }); y += 22; doc.moveTo(L, y).lineTo(Rx, y).strokeColor(LINE).lineWidth(1).stroke(); y += 10; };
    // simple table: cols [{h, w, align}], rows [[cell, color?]]
    const tableRows = (cols, rows) => {
      need(36);
      let x = L; cols.forEach(c => { txt(c.h, x, y, { bold: true, size: 8, color: MUTED, width: c.w - 6, align: c.align }); x += c.w; });
      y += 15;
      for (const r of rows) {
        const hs = r.map((c, i) => hOf(Array.isArray(c) ? c[0] : c, cols[i].w - 6, 8.8));
        const rh = Math.max(16, ...hs) + 6;
        need(rh);
        x = L;
        r.forEach((c, i) => {
          const [val, col] = Array.isArray(c) ? c : [c, TEXT];
          doc.font(i === 0 ? 'B' : 'R').fontSize(8.8).fillColor(col).text(String(val), x, y, { width: cols[i].w - 6, align: cols[i].align || 'left', lineGap: 1.5 });
          x += cols[i].w;
        });
        y += rh;
        doc.moveTo(L, y - 3).lineTo(Rx, y - 3).strokeColor(LINE).lineWidth(.6).stroke();
      }
      y += 4;
    };

    // line chart: lines [{name, color, pts:[{date,v,flagged}]}], band {lo,hi} (target range)
    const lineChart = (title, unit, lines, band) => {
      const all = lines.flatMap(l => l.pts);
      if (all.length < 2) return;
      const ch = 66;
      need(ch + 44);
      txt(title, L, y, { bold: true, size: 10.5, color: TEXT });
      let lx = Rx; lines.slice().reverse().forEach(l => { const w = doc.font('R').fontSize(8).widthOfString(l.name) + 16; lx -= w; doc.rect(lx, y + 4, 8, 3).fill(l.color); txt(l.name, lx + 11, y + 1, { size: 8, color: MUTED }); });
      y += 18;
      const dates = [...new Set(all.map(p => p.date))].sort();
      const t0 = new Date(dates[0]).getTime(), t1 = Math.max(t0 + 864e5, new Date(dates[dates.length - 1]).getTime());
      let lo = Math.min(...all.map(p => p.v), band ? band.lo : Infinity), hi = Math.max(...all.map(p => p.v), band ? band.hi : -Infinity);
      const pad = (hi - lo) * .12 || 5; lo = Math.floor(lo - pad); hi = Math.ceil(hi + pad);
      const cx0 = L + 34, cw = CW - 34;
      const X = d => cx0 + cw * (new Date(d).getTime() - t0) / (t1 - t0), Y = v => y + ch - ch * (v - lo) / (hi - lo);
      if (band) { doc.rect(cx0, Y(band.hi), cw, Y(band.lo) - Y(band.hi)).fill('#e9f6ee'); txt('target', Rx - 34, Y(band.hi) + 2, { size: 7, color: GREEN }); }
      [lo, Math.round((lo + hi) / 2), hi].forEach(v => { doc.moveTo(cx0, Y(v)).lineTo(Rx, Y(v)).strokeColor(LINE).lineWidth(.5).stroke(); txt(String(v), L, Y(v) - 5, { size: 7.5, color: MUTED }); });
      for (const l of lines) {
        if (l.pts.length > 1) { doc.moveTo(X(l.pts[0].date), Y(l.pts[0].v)); l.pts.slice(1).forEach(p => doc.lineTo(X(p.date), Y(p.v))); doc.strokeColor(l.color).lineWidth(1.8).stroke(); }
        l.pts.forEach(p => doc.circle(X(p.date), Y(p.v), 2.4).fill(p.flagged ? RED : l.color));
      }
      txt(fmtS(dates[0]), cx0, y + ch + 4, { size: 7.5, color: MUTED });
      txt(fmtS(dates[dates.length - 1]), cx0, y + ch + 4, { size: 7.5, color: MUTED, width: cw, align: 'right' });
      if (unit) txt(unit, cx0 + cw / 2 - 20, y + ch + 4, { size: 7.5, color: MUTED });
      y += ch + 22;
    };

    // ---- header
    doc.rect(0, 0, W, 6).fill(GREEN);
    try { doc.image(LOGO, L, 22, { height: 40 }); } catch { txt('BIOMEXA', L, 30, { bold: true, size: 16, color: NAVY }); }
    txt(R.title.toUpperCase(), L, 24, { bold: true, size: 15, color: NAVY, width: CW, align: 'right' });
    txt(`Biomexa  ·  made on ${fmtD(new Date())}`, L, 46, { size: 8.5, color: MUTED, width: CW, align: 'right' });
    y = 80;
    doc.roundedRect(L, y, CW, 54, 8).fillAndStroke(SOFT, LINE);
    txt(patient.name || 'Biomexa patient', L + 14, y + 10, { bold: true, size: 13 });
    txt('+91 ' + String(patient.phone || '').replace(/\D/g, '').slice(-10) + (patient.age ? `  ·  ${patient.age} years` : ''), L + 14, y + 31, { size: 9, color: MUTED });
    txt(`${fmtD(R.period.from)} – ${R.status === 'completed' ? fmtD(R.period.to) : 'today'}`, L, y + 12, { size: 9.5, bold: true, width: CW - 14, align: 'right' });
    txt(`${R.period.days} day${R.period.days === 1 ? '' : 's'}  ·  ${R.status === 'completed' ? 'treatment completed' : 'treatment ongoing'}`, L, y + 31, { size: 9, color: MUTED, width: CW - 14, align: 'right' });
    y += 70;

    // ---- tiles
    const a = R.adherence;
    const tiles = [
      ['Doses taken', a.pct === null ? '—' : a.pct + '%', a.pct === null ? MUTED : a.pct >= 80 ? GREEN : a.pct >= 50 ? AMBER : RED, a.taken + a.missed ? `${a.taken} of ${a.taken + a.missed} confirmed` : 'no doses due yet'],
      ['Readings logged', String(R.totalReadings), NAVY, 'BP, sugar, pulse, temp'],
      ['Danger readings', String(R.flaggedReadings.length), R.flaggedReadings.length ? RED : GREEN, R.flaggedReadings.length ? 'see list below' : 'none in this period'],
      ['Medicines', String(R.medicines.length), NAVY, R.status === 'completed' ? 'course finished' : 'in this treatment']
    ];
    const tw = (CW - 30) / 4;
    tiles.forEach(([k, v, col, s], i) => {
      const x = L + i * (tw + 10);
      doc.roundedRect(x, y, tw, 64, 8).fillAndStroke('#ffffff', LINE);
      txt(k.toUpperCase(), x + 10, y + 9, { bold: true, size: 7.2, color: MUTED });
      txt(v, x + 10, y + 21, { bold: true, size: 19, color: col });
      txt(s, x + 10, y + 48, { size: 7.6, color: MUTED });
    });
    y += 78;

    // ---- summary
    section('Summary');
    for (const l of R.summary) { need(hOf(l, CW - 16) + 6); doc.circle(L + 4, y + 7, 2.5).fill(NAVY); y = para(l, L + 14, y, CW - 16) + 5; }

    // ---- adherence chart (daily % of doses confirmed)
    const pts = (pr.adherence || []).filter(p => p && p.date);
    if (pts.length) {
      section('Medicines taken each day');
      need(120);
      const ch = 64, cx0 = L + 30, cw = CW - 30, bw = Math.max(1.5, Math.min(14, cw / pts.length - 1.5));
      [0, 50, 100].forEach(v => { const yy = y + ch - ch * v / 100; doc.moveTo(cx0, yy).lineTo(Rx, yy).strokeColor(LINE).lineWidth(.6).stroke(); txt(v + '%', L, yy - 5, { size: 7.5, color: MUTED }); });
      pts.forEach((p, i) => {
        const x = cx0 + (i + .5) * (cw / pts.length) - bw / 2, hh = Math.max(1, ch * (p.v || 0) / 100);
        doc.rect(x, y + ch - hh, bw, hh).fill(p.v >= 80 ? GREEN : p.v >= 50 ? AMBER : RED);
      });
      txt(fmtS(pts[0].date), cx0, y + ch + 5, { size: 7.5, color: MUTED });
      txt(fmtS(pts[pts.length - 1].date), cx0, y + ch + 5, { size: 7.5, color: MUTED, width: cw, align: 'right' });
      y += ch + 24;
    }

    // ---- vitals charts
    const S = pr.series || {}, vt = k => (R.vitals.find(v => v.key === k) || {}).target;
    if ((S.bpSystolic || []).length > 1 || (S.glucose || []).length > 1 || (S.heartRate || []).length > 1) {
      section('Your readings over time');
      lineChart('Blood pressure', 'mmHg', [{ name: 'Top (systolic)', color: NAVY, pts: S.bpSystolic || [] }, { name: 'Bottom (diastolic)', color: '#6d8fd0', pts: S.bpDiastolic || [] }], vt('bpSystolic'));
      lineChart('Blood sugar', 'mg/dL', [{ name: 'Sugar', color: '#b5367a', pts: S.glucose || [] }], vt('glucose'));
      lineChart('Pulse', 'beats/min', [{ name: 'Pulse', color: '#d48a10', pts: S.heartRate || [] }], vt('heartRate'));
      need(14); txt('Green band = usual target range.  Red dots = readings in a dangerous range.', L, y - 8, { size: 7.5, color: MUTED }); y += 6;
    }

    // ---- medicines
    if (R.medicines.length) {
      section('Medicines');
      tableRows([{ h: 'Medicine', w: 160 }, { h: 'Dose', w: 90 }, { h: 'Started', w: 85 }, { h: 'Ended', w: 85 }, { h: 'Status', w: CW - 420 }],
        R.medicines.map(m => [m.name, m.dosage || '—', fmtS(m.startDate), m.endDate ? fmtS(m.endDate) : 'Ongoing',
          [m.status === 'stopped' ? 'Stopped early' : m.status === 'completed' ? 'Completed' : 'Ongoing', m.status === 'stopped' ? AMBER : m.status === 'completed' ? GREEN : NAVY]]));
      if (a.pct !== null) { need(18); txt(`Doses confirmed taken: ${a.taken} of ${a.taken + a.missed} (${a.pct}%).`, L, y, { size: 9.5 }); y += 18; }
    }

    // ---- vitals
    section('Vitals analysis');
    tableRows([{ h: 'Vital', w: 115 }, { h: 'Readings', w: 50, align: 'right' }, { h: 'First', w: 72 }, { h: 'Latest', w: 72 }, { h: 'Average', w: 50, align: 'right' }, { h: 'In target', w: 72 }, { h: 'Result', w: CW - 431 }],
      R.vitals.map(v => {
        if (!v.n) return [v.label, '0', '—', '—', '—', '—', ['Not recorded', MUTED]];
        const [vt, col] = VERDICT[v.verdict] || ['—', MUTED];
        return [`${v.label} (${v.unit})`, String(v.n), `${v.first.v} · ${fmtS(v.first.date)}`, `${v.latest.v} · ${fmtS(v.latest.date)}`, String(v.average), `${v.inTargetPct}% (${v.target.lo}–${v.target.hi})`, [vt, col]];
      }));
    const phases = R.vitals.filter(v => v.byPhase && v.byPhase.before && v.byPhase.on);
    if (phases.length) { const s = 'Before vs during treatment (average): ' + phases.map(v => `${v.label} ${v.byPhase.before.avg} → ${v.byPhase.on.avg}`).join(' · '); need(hOf(s, CW, 9.5) + 6); y = para(s, L, y, CW, { size: 9.5 }) + 6; }

    // ---- danger readings
    if (R.flaggedReadings.length) {
      section(`Readings in a dangerous range (${R.flaggedReadings.length})`);
      tableRows([{ h: 'Date', w: 80 }, { h: 'Time', w: 60 }, { h: 'Reason', w: CW - 140 }],
        R.flaggedReadings.slice().reverse().slice(0, 8).map(f => [fmtS(f.date), f.time || '—', [f.reason, RED]]));
      if (R.flaggedReadings.length > 8) { need(16); txt(`…and ${R.flaggedReadings.length - 8} more — all are listed in your Biomexa portal.`, L, y, { size: 8.5, color: MUTED }); y += 16; }
    }

    // ---- next
    section('What to do next');
    const steps = [
      R.status === 'completed' ? 'Show this report to your doctor at your next visit — it covers your whole treatment.' : 'Keep taking your medicines on time and reply TAKEN to each WhatsApp reminder.',
      R.flaggedReadings.length ? 'Some readings were in a dangerous range — please discuss them with your doctor soon.' : 'Contact your doctor straight away if you feel unwell or a reading is very high or low.',
      'Log in any time for your charts and reports: biomexapharmaceuticals.com/login.html'
    ];
    steps.forEach((s, i) => {
      need(hOf(s, CW - 24) + 10);
      doc.circle(L + 8, y + 7, 8).fill(NAVY);
      txt(String(i + 1), L, y + 1.5, { bold: true, size: 9, color: '#ffffff', width: 16, align: 'center' });
      y = para(s, L + 24, y, CW - 24) + 8;
    });
    footer();
    doc.end();
  });
}

module.exports = { buildVitalsReportPdf };
