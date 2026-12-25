// Numbers and wording that reach patients: treatment report, course PDF, IVF summary and PDF.
const test = require('node:test');
const assert = require('node:assert');
const { summarizeAdherence } = require('../vitals/adherence');
const { buildVitalsProgress } = require('../vitals/progress');
const { analyseJourney } = require('../report/journey');
const { valuesFromResults, graphValues, keyForTest } = require('../ivf/lab-values');
const { outcomeKind, pregnancyDatesApply, analyseIvfJourney, narrativeIvf } = require('../ivf/journey-report');
const { buildProgress, cycleEnd } = require('../ivf/progress');
const M = require('../ivf/models');

const day = i => { const d = new Date(2026, 10, 8 + i); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const now = new Date(2026, 11, 25, 22, 0);
// 47 doses due: 18 taken, 9 missed after a reminder, 20 never reminded and never answered
const doses47 = Array.from({ length: 47 }, (_, i) => ({ medicineName: 'Rabitop DSR', scheduledDate: day(i), scheduledTime: '09:00', status: i < 18 ? 'taken' : i < 27 ? 'missed' : 'pending', sentReminder: i < 27 }));

test('18 taken of 47 due is 38%, and doses with no reminder are reported', () => {
  const a = summarizeAdherence(doses47, now);
  assert.deepStrictEqual([a.taken, a.due, a.pct, a.notReminded], [18, 47, 38, 20]);
  const pr = buildVitalsProgress({ patient: { medicines: [{ name: 'Rabitop DSR', active: true, startDate: new Date(2026, 10, 8) }] }, doses: doses47, now });
  assert.ok(pr.report.summary.some(l => l.startsWith('20 of the 29 unconfirmed doses had no WhatsApp reminder')));
});

test('a snoozed dose and its re-created copy count once', () => {
  const a = summarizeAdherence([
    { medicineName: 'X', scheduledDate: day(0), scheduledTime: '09:25', originalTime: '09:00', originalDate: day(0), status: 'taken' },
    { medicineName: 'X', scheduledDate: day(0), scheduledTime: '09:00', status: 'pending' }
  ], now);
  assert.deepStrictEqual([a.taken, a.due], [1, 1]);
});

test('course report: a gap in the calendar breaks a streak and keeps week numbers right', () => {
  const rows = [0, 1, 2, 9, 10].map(i => ({ date: day(i), time: '09:00', outcome: 'taken' }));
  const a = analyseJourney({ rows });
  assert.strictEqual(a.bestStreak, 3);
  assert.deepStrictEqual(a.weeks.map(w => [w.label, w.due]), [['Week 1', 3], ['Week 2', 2]]);
});

test('IVF lab values are converted to the unit the graphs show', () => {
  const v = valuesFromResults([
    { name: 'Estradiol (E2)', value: '3671', unit: 'pmol/L' }, { name: 'Progesterone', value: '31.8', unit: 'nmol/L' },
    { name: 'AMH', value: '14.28', unit: 'pmol/L' }, { name: 'Endometrial thickness', value: '0.9', unit: 'cm' },
    { name: 'Beta-hCG', value: '1,250', unit: 'mIU/mL' }, { name: 'LH', value: '5.2', unit: 'IU/L' }
  ]);
  assert.deepStrictEqual(v, { estradiol: 1000, progesterone: 10, amh: 2, endometriumMm: 9, betaHcg: 1250, lh: 5.2 });
  assert.deepStrictEqual(valuesFromResults([{ name: 'Estradiol', value: '500', unit: 'furlongs' }]), {});
  assert.deepStrictEqual(valuesFromResults([{ name: 'Estradiol', value: '500', unit: '' }]), { estradiol: 500 });
  assert.deepStrictEqual(valuesFromResults([{ name: 'Follicles - left ovary', value: '18', unit: 'mm' }, { name: 'Follicles - right ovary', value: '6', unit: 'count' }]), { follicleCountRight: 6 });
  // values saved before the unit check are corrected when read
  assert.deepStrictEqual(graphValues({ values: { estradiol: 3671, lh: 4 }, results: [{ name: 'Estradiol', value: '3671', unit: 'pmol/L' }] }), { lh: 4, estradiol: 1000 });
  for (const n of ['LH/FSH ratio', 'Right endometrioma', '17-OH Progesterone']) assert.strictEqual(keyForTest(n), '');
});

test('IVF outcome: only a clearly positive note is congratulated', () => {
  for (const o of ['positive', 'beta-hCG positive', 'Pregnant', 'Ongoing pregnancy', 'Heartbeat seen']) assert.strictEqual(outcomeKind(o), 'positive', o);
  for (const o of ['Miscarriage at 7 weeks', 'Ectopic pregnancy', 'Biochemical pregnancy', 'No fetal heartbeat', 'No heartbeat', 'Heartbeat not seen', 'Pregnancy loss', 'Blighted ovum', 'Missed abortion']) {
    assert.strictEqual(outcomeKind(o), 'loss', o); assert.strictEqual(pregnancyDatesApply(o), false, o);
  }
  for (const o of ['negative', 'beta-hCG negative', 'Not pregnant', 'Unsuccessful', 'not positive']) assert.strictEqual(outcomeKind(o), 'negative', o);
  for (const o of ['Positive then miscarriage', 'false positive']) assert.strictEqual(outcomeKind(o), 'other', o);
  assert.strictEqual(pregnancyDatesApply('Positive then miscarriage'), false);
  assert.strictEqual(outcomeKind('cancelled'), 'cancelled');
  assert.strictEqual(outcomeKind(''), null); assert.strictEqual(pregnancyDatesApply(''), true);
  const cycle = { stage: 'closed', status: 'completed', outcome: 'Ectopic pregnancy', createdAt: new Date(2026, 9, 1), stageHistory: [] };
  const input = { cycle, reports: [], medicines: [] };
  assert.ok(!narrativeIvf(input, analyseIvfJourney(input)).join(' ').includes('Congratulations'));
});

test('a closed IVF cycle stops counting on the day it closed; one ovary is not a total', async () => {
  const chain = v => { const c = { sort: () => c, select: () => c, lean: async () => v }; return c; };
  let doseQuery;
  M.IvfDailyLog.find = () => chain([{ logDate: '2026-06-28', vitals: { weightKg: 61 } }, { logDate: '2026-06-30', vitals: { weightKg: 61.4 } }]);
  M.IvfDose.find = q => { doseQuery = q; return chain([{ status: 'taken', scheduledDate: '2026-06-29' }, { status: 'missed', scheduledDate: '2026-06-30' }]); };
  M.IvfReport.find = () => chain([{ reportDate: '2026-06-10', values: { follicleCountLeft: 6, follicleCountRight: 5 } }, { reportDate: '2026-06-12', values: { follicleCountLeft: 7 } }]);
  M.IvfAlert.countDocuments = async () => 0;
  const closedAt = new Date(2026, 5, 30, 12);
  const cycle = { _id: 'x', stage: 'closed', status: 'completed', createdAt: new Date(2026, 5, 1), stageHistory: [{ stage: 'consultation', changedAt: new Date(2026, 5, 1) }, { stage: 'closed', changedAt: closedAt }] };
  const pr = await buildProgress(cycle);
  assert.strictEqual(pr.dayNo, 30);
  assert.strictEqual(+doseQuery.scheduledAt.$lte, +closedAt);
  assert.deepStrictEqual([pr.summary.adherencePct, pr.summary.checkinDays7], [50, 2]);
  assert.deepStrictEqual(pr.labs.follicles.map(p => p.v), [11]);
  assert.strictEqual(cycleEnd({ stage: 'stimulation', status: 'active' }), null);
});
