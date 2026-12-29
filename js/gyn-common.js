// ========== Biomexa Gynae Care — shared browser helpers (gynae.html, gynae-clinic.html) ==========
// Builds on js/ivf-common.js (IVF.api, esc, toast, readFiles, showFile…) and js/ivf-charts.js.
const GYN = {
  meta: null,
  async loadMeta() { if (!this.meta) this.meta = await IVF.api('/api/gyn/meta'); return this.meta; },
  colors: { s1: '#c2477b', s2: '#7c5cf0' },
  programLabel(k) { return this.meta?.programs?.[k]?.label || k; },
  programShort(k) { return this.meta?.programs?.[k]?.short || k; },
  stageLabel(program, stage) { return (this.meta?.programs?.[program]?.stages || []).find(s => s.key === stage)?.label || stage; },
  stepperHtml(program, stageKey) {
    const stages = (this.meta?.programs?.[program]?.stages || []).filter(s => s.key !== 'closed');
    const idx = stages.findIndex(s => s.key === stageKey);
    return `<div class="stepper" aria-label="Care progress">${stages.map((s, i) =>
      `<div class="step ${i < idx || stageKey === 'closed' ? 'done' : i === idx ? 'current' : ''}"><div class="bar"></div><div class="lbl">${IVF.esc(s.label)}</div></div>`).join('')}</div>`;
  },
  dayLabel(d) { return d ? new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'; },

  // Pregnancy tracker: weeks bar + due date.
  pregnancyHtml(p) {
    if (!p || p.gaDays === null || p.gaDays === undefined) return '';
    const pct = Math.max(0, Math.min(100, Math.round(100 * p.gaDays / 280)));
    return `<div class="gy-preg">
      <div class="gy-preg-top"><div><div class="gy-preg-wk">${IVF.esc(p.label)}</div><div class="small muted">Trimester ${p.trimester || '—'} · due ${this.dayLabel(p.edd)}</div></div>
      <div class="gy-preg-left"><b>${p.daysToGo > 0 ? Math.ceil(p.daysToGo / 7) : 0}</b><span>weeks to go</span></div></div>
      <div class="gy-preg-bar" role="img" aria-label="${pct}% of pregnancy"><i style="width:${pct}%"></i><span style="left:33.3%"></span><span style="left:66.6%"></span></div>
      <div class="gy-preg-scale small muted"><span>1st trimester</span><span>2nd</span><span>3rd</span></div></div>`;
  },
  ancHtml(list, { editable = false } = {}) {
    if (!list || !list.length) return '<div class="empty small">Add the last period date (LMP) or due date to see the pregnancy check schedule.</div>';
    const tag = { done: '<span class="badge b-ok">Done</span>', due: '<span class="badge b-watch">Due now</span>', overdue: '<span class="badge b-high">Overdue</span>', upcoming: '<span class="badge b-neutral">Upcoming</span>' };
    return `<ul class="gy-anc">${list.map(a => `<li class="gy-anc-${a.state}">
      ${editable ? `<label class="check"><input type="checkbox" data-anc="${a.key}" ${a.done ? 'checked' : ''}><span></span></label>` : `<i class="gy-dot"></i>`}
      <div><b>${IVF.esc(a.label)}</b><div class="small muted">${IVF.esc(a.window)}${a.detail ? ' · ' + IVF.esc(a.detail) : ''}</div></div>${tag[a.state] || ''}</li>`).join('')}</ul>`;
  },

  // Progress view: tiles, plain-words changes and graphs for what this patient tracks.
  renderProgress(host, pr, { audience = 'patient', program = 'gynae' } = {}) {
    host.replaceChildren();
    const h = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
    const card = (grid, title, sub, wide) => { const c = h('section', 'pg-card' + (wide ? ' wide' : '')); const hd = h('div', 'pg-card-head'); hd.appendChild(h('h3', '', title)); if (sub) hd.appendChild(h('span', 'pg-card-sub', sub)); c.appendChild(hd); grid.appendChild(c); return c; };
    const empty = (c, t) => c.appendChild(h('div', 'pg-empty', t));
    const S = pr.summary, C = this.colors;
    let stages = [];
    if (pr.pregnancy && pr.pregnancy.edd) {
      const add = (d, n) => { const x = new Date(`${d}T00:00:00`); x.setDate(x.getDate() + n); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
      stages = [{ label: '1st trimester', from: add(pr.pregnancy.edd, -280) }, { label: '2nd trimester', from: add(pr.pregnancy.edd, -182) }, { label: '3rd trimester', from: add(pr.pregnancy.edd, -98) }];
    }
    const base = { range: pr.range, stages };
    const tiles = h('div', 'pg-tiles');
    const tile = (label, value, delta, tone) => { const t = h('div', 'pg-tile'); t.appendChild(h('div', 'pg-tile-label', label)); t.appendChild(h('div', 'pg-tile-value', value)); if (delta) t.appendChild(h('div', 'pg-tile-delta ' + (tone || ''), delta)); tiles.appendChild(t); };
    if (pr.pregnancy?.label) tile('Pregnancy', pr.pregnancy.label, `Due ${this.dayLabel(pr.pregnancy.edd)}`);
    else if (pr.nextPeriod) tile('Next period', this.dayLabel(pr.nextPeriod), 'expected');
    tile('Weight', S.latestWeight !== null ? `${S.latestWeight} kg` : '—', S.latestWeight !== null ? 'latest' : 'No readings yet');
    tile('Medicines taken', S.adherencePct !== null ? `${S.adherencePct}%` : '—', S.adherencePct === null ? 'No doses due yet' : S.adherencePct >= 90 ? 'On track' : 'Some doses missed', S.adherencePct !== null && S.adherencePct < 90 ? 'watch' : 'good');
    tile('Check-ins', `${S.checkinDays7}/7`, 'days, last 7 days', S.checkinDays7 >= 5 ? 'good' : 'watch');
    host.appendChild(tiles);
    const ch = h('section', 'pg-changes'); ch.appendChild(h('h3', '', audience === 'doctor' ? 'Changes since joining' : 'What changed since you joined'));
    const ul = h('ul');
    for (const i of pr.insights) { const li = h('li', 'tone-' + i.tone); li.appendChild(h('span', 'pg-ic', i.icon)); li.appendChild(h('span', '', i.text)); ul.appendChild(li); }
    ch.appendChild(ul); host.appendChild(ch);
    const grid = h('div', 'pg-grid'); host.appendChild(grid);
    const sr = pr.series, has = k => sr[k] && sr[k].length;
    let c = card(grid, 'Weight', 'kg', true);
    has('weight') ? IVFCharts.timeChart(c, { ...base, title: 'Weight', series: [{ name: 'Weight', color: C.s1, points: sr.weight }], unit: 'kg', height: 220 }) : empty(c, 'Weight readings from daily check-ins appear here.');
    c = card(grid, 'Blood pressure', 'mmHg');
    has('bpSystolic') ? IVFCharts.timeChart(c, { ...base, title: 'Blood pressure', series: [{ name: 'Top (systolic)', color: C.s1, points: sr.bpSystolic }, { name: 'Bottom (diastolic)', color: C.s2, points: sr.bpDiastolic || [] }], unit: 'mmHg' }) : empty(c, 'No blood pressure readings yet.');
    c = card(grid, 'Blood sugar', 'mg/dL');
    has('sugarFasting') || has('sugarPostMeal') ? IVFCharts.timeChart(c, { ...base, title: 'Blood sugar', series: [{ name: 'Fasting', color: C.s1, points: sr.sugarFasting || [] }, { name: 'After meal', color: C.s2, points: sr.sugarPostMeal || [] }].filter(s => s.points.length), unit: 'mg/dL' }) : empty(c, 'No sugar readings yet.');
    c = card(grid, 'Pain', '0 = none, 10 = worst');
    has('pain') ? IVFCharts.timeChart(c, { ...base, title: 'Pain', series: [{ name: 'Pain', color: C.s1, points: sr.pain }], yDomain: [0, 10], unit: '/10' }) : empty(c, 'No pain scores yet.');
    if (has('bleeding')) { c = card(grid, 'Bleeding', 'from check-ins'); IVFCharts.timeChart(c, { ...base, title: 'Bleeding', series: [{ name: 'Bleeding', color: C.s1, points: sr.bleeding }], yDomain: [0, 3], yLabels: { 0: 'None', 1: 'Spotting', 2: 'Light', 3: 'Heavy' } }); }
    if (has('temperature')) { c = card(grid, 'Temperature', '°F'); IVFCharts.timeChart(c, { ...base, title: 'Temperature', series: [{ name: 'Temperature', color: C.s1, points: sr.temperature }], unit: '°F' }); }
    if (has('waist')) { c = card(grid, 'Waist', 'cm'); IVFCharts.timeChart(c, { ...base, title: 'Waist', series: [{ name: 'Waist', color: C.s1, points: sr.waist }], unit: 'cm' }); }
    c = card(grid, 'Medicines taken', '% of doses confirmed each day', true);
    pr.adherence.length ? IVFCharts.timeChart(c, { ...base, kind: 'bar', title: 'Medicines taken', series: [{ name: 'Taken', color: C.s1, points: pr.adherence }], yDomain: [0, 100], yLabels: { 0: '0%', 50: '50%', 100: '100%' }, height: 180, tipExtra: p => `${p.taken} of ${p.taken + p.missed} doses taken`, tableExtra: { title: 'Doses', value: p => `${p.taken} of ${p.taken + p.missed}` }, valueFmt: v => v + '%' })
      : empty(c, audience === 'doctor' ? 'Add medicines to start reminders; doses taken show here.' : 'Medicine doses appear here once your doctor adds your medicines.');
    // Report results: a chart per test that has 2+ reports, the latest value for the rest.
    const labs = pr.labs || [];
    const lh = h('div', 'pg-section-title', 'Report results over time'); lh.appendChild(h('span', '', labs.length ? 'From uploaded reports (read by AI, checked by the doctor)' : '')); host.appendChild(lh);
    const lg = h('div', 'pg-grid'); host.appendChild(lg);
    if (!labs.length) empty(card(lg, 'No report results yet', '', true), audience === 'doctor' ? 'Results read from uploaded reports, or typed in when you review one, are plotted here.' : 'When you upload a report, its results (like Hb, TSH or sugar) are plotted here so you can see them change.');
    for (const l of labs.filter(l => l.points.length >= 2)) {
      c = card(lg, l.name, [l.unit, l.refRange && `normal ${l.refRange}`].filter(Boolean).join(' · '));
      IVFCharts.timeChart(c, { ...base, range: { from: l.points[0].date, to: l.points[l.points.length - 1].date > base.range.to ? l.points[l.points.length - 1].date : base.range.to }, title: l.name, series: [{ name: l.name, color: C.s1, points: l.points }], unit: l.unit, height: 170, tipExtra: p => `${p.report}${p.checked ? ' · checked by doctor' : ' · read by AI'}` });
    }
    const singles = labs.filter(l => l.points.length < 2);
    if (singles.length) {
      c = card(lg, 'Latest results', 'a chart appears once there are two reports', true);
      const g = h('div', 'gy-labgrid');
      for (const l of singles) { const p = l.points[l.points.length - 1]; const t = h('div', 'gy-lab' + (p.flagged ? ' flag' : '')); t.appendChild(h('span', 'n', l.name)); t.appendChild(h('b', '', `${p.raw}${l.unit ? ' ' + l.unit : ''}`)); t.appendChild(h('span', 's', p.flagged ? `⚠ ${p.flag}${l.refRange ? ' · normal ' + l.refRange : ''}` : (l.refRange ? 'normal ' + l.refRange : this.dayLabel(p.date)))); g.appendChild(t); }
      c.appendChild(g);
    }
    if (pr.periods && pr.periods.length) {
      c = card(grid, 'Period log', 'start dates', true);
      const list = h('div', 'gy-periods');
      const ps = [...pr.periods].sort((a, b) => a.start < b.start ? 1 : -1);
      ps.forEach((p, i) => { const gap = ps[i + 1] ? Math.round((new Date(p.start) - new Date(ps[i + 1].start)) / 864e5) : null; list.appendChild(h('span', 'chip', `${this.dayLabel(p.start)}${gap ? ` · ${gap}-day cycle` : ''}`)); });
      c.appendChild(list);
    }
  }
};
