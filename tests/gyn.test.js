// Gynae Care: pregnancy dating, warning signs and WhatsApp check-in reading.
const test = require('node:test');
const assert = require('node:assert');
const P = require('../gyn/programs');
const { parseCheckinText, checkinDays } = require('../gyn/routes');

test('pregnancy weeks and due date from LMP', () => {
  const p = P.pregnancyDates({ lmpDate: '2026-06-01' }, '2026-12-29');
  assert.strictEqual(p.edd, '2027-03-08');
  assert.strictEqual(p.label, '30w 1d');
  assert.strictEqual(p.trimester, 3);
  assert.strictEqual(p.daysToGo, 69);
});
test('doctor-set due date wins over LMP', () => {
  const p = P.pregnancyDates({ lmpDate: '2026-06-01', eddDate: '2027-03-15' }, '2026-12-29');
  assert.strictEqual(p.edd, '2027-03-15');
  assert.strictEqual(p.weeks, 29);
});
test('no dates, no pregnancy', () => assert.strictEqual(P.pregnancyDates({}, '2026-12-29'), null));

test('severe BP in pregnancy is critical', () => {
  const r = P.evaluateCheckin('antenatal', { bpSystolic: 162, bpDiastolic: 112 }, {}, { gaWeeks: 34 });
  assert.strictEqual(r.severity, 'critical');
});
test('BP 142/92 in pregnancy is high', () => assert.strictEqual(P.evaluateCheckin('antenatal', { bpSystolic: 142, bpDiastolic: 92 }, {}, { gaWeeks: 30 }).severity, 'high'));
test('headache with blurred vision in pregnancy is critical', () => assert.strictEqual(P.evaluateCheckin('antenatal', {}, { headache: true, visionBlur: true }, { gaWeeks: 32 }).severity, 'critical'));
test('no baby movement late in pregnancy is critical, early it is not checked', () => {
  assert.strictEqual(P.evaluateCheckin('antenatal', {}, { fetalMovement: 'none' }, { gaWeeks: 30 }).severity, 'critical');
  assert.strictEqual(P.evaluateCheckin('antenatal', {}, { fetalMovement: 'none' }, { gaWeeks: 14 }).severity, null);
});
test('heavy bleeding: critical in pregnancy, high otherwise', () => {
  assert.strictEqual(P.evaluateCheckin('antenatal', {}, { bleeding: 'heavy' }, { gaWeeks: 10 }).severity, 'critical');
  assert.strictEqual(P.evaluateCheckin('gynae', {}, { bleeding: 'heavy' }, {}).severity, 'high');
});
test('normal readings raise nothing', () => {
  const r = P.evaluateCheckin('antenatal', { bpSystolic: 118, bpDiastolic: 76, sugarFasting: 84, weightKg: 62 }, { fetalMovement: 'normal', painScore: 1 }, { gaWeeks: 26, weight7dAgo: 61.6 });
  assert.deepStrictEqual(r.flags, []); assert.strictEqual(r.severity, null);
});
test('PCOS: no period for 45+ days is watch', () => assert.strictEqual(P.evaluateCheckin('pcos', {}, {}, { daysSincePeriod: 50 }).severity, 'watch'));

test('reads an English WhatsApp check-in', () => {
  const r = parseCheckinText('62 kg, BP 130/85, sugar 92, baby moving less, headache');
  assert.deepStrictEqual(r.vitals, { weightKg: 62, bpSystolic: 130, bpDiastolic: 85, sugarFasting: 92 });
  assert.strictEqual(r.symptoms.fetalMovement, 'reduced');
  assert.strictEqual(r.symptoms.headache, true);
});
test('reads a Hindi WhatsApp check-in', () => {
  const r = parseCheckinText('vajan 64, sir dard, baccha hil raha hai, pair me soojan');
  assert.strictEqual(r.vitals.weightKg, 64);
  assert.strictEqual(r.symptoms.headache, true);
  assert.strictEqual(r.symptoms.fetalMovement, 'normal');
  assert.strictEqual(r.symptoms.swelling, 'feet');
});
test('negations are not symptoms', () => {
  const r = parseCheckinText('no bleeding, no headache, pain 2');
  assert.strictEqual(r.symptoms.bleeding, 'none');
  assert.strictEqual(r.symptoms.headache, undefined);
  assert.strictEqual(r.symptoms.painScore, 2);
});
test('fasting and after-meal sugar are told apart', () => {
  const r = parseCheckinText('fasting 95, pp 142');
  assert.strictEqual(r.vitals.sugarFasting, 95); assert.strictEqual(r.vitals.sugarPostMeal, 142);
});
test('FINE means a normal day', () => { const r = parseCheckinText('fine'); assert.strictEqual(r.symptoms.painScore, 0); assert.strictEqual(r.symptoms.bleeding, 'none'); });
test('period started today', () => assert.strictEqual(parseCheckinText('period started today, pain 4').symptoms.periodToday, true));
test('heavy bleeding with clots', () => assert.strictEqual(parseCheckinText('heavy bleeding with clots').symptoms.bleeding, 'heavy'));
test('every antenatal check has a window', () => { for (const a of P.ANC_SCHEDULE) assert.ok(a.from <= a.to && a.label); });
const { labSeries, labName } = require('../gyn/routes');
test('report test names are grouped', () => {
  assert.strictEqual(labName('Haemoglobin (Hb)'), 'Haemoglobin');
  assert.strictEqual(labName('HEMOGLOBIN'), 'Haemoglobin');
  assert.strictEqual(labName('TSH - Ultrasensitive'), 'TSH');
  assert.strictEqual(labName('Glucose Fasting (FBS)'), 'Fasting sugar');
  assert.strictEqual(labName('HbA1c'), 'HbA1c');
  assert.strictEqual(labName('Serum Prolactin'), 'Prolactin');
});
test('report results become one series per test', () => {
  const s = labSeries([
    { title: 'CBC', reportDate: '2026-10-01', results: [{ name: 'Hemoglobin', value: '9.8', unit: 'g/dL', flag: 'low', refRange: '12-15' }, { name: 'TSH', value: '6.2', unit: 'mIU/L', flag: 'high' }] },
    { title: 'CBC', reportDate: '2026-11-15', results: [{ name: 'Haemoglobin (Hb)', value: '11.4 g/dL', unit: 'g/dL' }] },
    { title: 'Note', reportDate: '2026-11-15', results: [{ name: 'Urine', value: 'nil' }] }
  ]);
  assert.strictEqual(s[0].name, 'Haemoglobin');
  assert.deepStrictEqual(s[0].points.map(p => p.v), [9.8, 11.4]);
  assert.strictEqual(s[0].points[0].flagged, true);
  assert.strictEqual(s.find(x => x.name === 'TSH').points.length, 1);
  assert.ok(!s.find(x => x.name === 'Urine'));
});

test('check-in days never go above 7, and count each day once', () => {
  const daily = Array.from({ length: 20 }, (_, i) => ({ logDate: P.addDays('2026-12-30', -i) }));
  assert.strictEqual(checkinDays(daily, '2026-12-30'), 7);
  assert.strictEqual(checkinDays([{ logDate: '2026-12-30' }, { logDate: '2026-12-30' }, { logDate: '2026-12-24' }, { logDate: '2026-12-23' }], '2026-12-30'), 2);
  assert.strictEqual(checkinDays([], '2026-12-30'), 0);
});
