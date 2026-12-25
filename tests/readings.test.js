// What patients type → what is saved. A wrong guess here becomes a wrong chart and a wrong alert.
const test = require('node:test');
const assert = require('node:assert');
const { parseVitalsFromText: parse } = require('../vitals/parse');
const { parseCheckinText } = require('../ivf/routes');

const cases = [
  ['120/80(BP) 98.6(Temp) 72(Pulse) 110(Sugar)', { bpSystolic: 120, bpDiastolic: 80, temperature: 98.6, heartRate: 72, glucose: 110 }],
  ['120/80 98.6 72 110', { bpSystolic: 120, bpDiastolic: 80, temperature: 98.6, heartRate: 72, glucose: 110 }],
  ['120/80 99 72 110', { bpSystolic: 120, bpDiastolic: 80, temperature: 99, heartRate: 72, glucose: 110 }],
  ['120/80 72 110', { bpSystolic: 120, bpDiastolic: 80, heartRate: 72, glucose: 110 }],
  ['BP 120/80, pulse 72', { bpSystolic: 120, bpDiastolic: 80, heartRate: 72 }],
  ['sugar 110', { glucose: 110 }], ['Sugar:110', { glucose: 110 }], ['sugar110', { glucose: 110 }],
  ['sugar is 250', { glucose: 250 }], ['sugar level 180', { glucose: 180 }], ['sugar - 180', { glucose: 180 }], ['my sugar today was 320', { glucose: 320 }],
  ['110 sugar', { glucose: 110 }], ['72 pulse 110 sugar', { heartRate: 72, glucose: 110 }], ['pulse 72 sugar 110', { heartRate: 72, glucose: 110 }],
  ['BP 130 80', { bpSystolic: 130, bpDiastolic: 80 }], ['bp 130-80', { bpSystolic: 130, bpDiastolic: 80 }], ['B.P. 150 by 95', { bpSystolic: 150, bpDiastolic: 95 }], ['bp is 140 over 90 pulse 80', { bpSystolic: 140, bpDiastolic: 90, heartRate: 80 }],
  ['temp 99', { temperature: 99 }], ['fever 101', { temperature: 101 }], ['37.2C', { temperature: 99 }], ['98,6 temp', { temperature: 98.6 }], ['98.6 pulse 72', { temperature: 98.6, heartRate: 72 }],
  ['sugar 7.8 mmol', { glucose: 140 }], ['110 mg/dl', { glucose: 110 }], ['72 bpm', { heartRate: 72 }],
  ['sugar 1100', { glucose: 1100 }],          // whole number kept, so the typo check can reject it
  ['took at 10:30, BP 120/80', { bpSystolic: 120, bpDiastolic: 80 }], ['took 2 tablets at 9 am sugar 140', { glucose: 140 }], ['25/12/2026 sugar 140', { glucose: 140 }],
  ['शुगर 180', { glucose: 180 }], ['BP 130/85 aur sugar 160', { bpSystolic: 130, bpDiastolic: 85, glucose: 160 }],
  ['sugar 110, no fever', { glucose: 110 }],
  // not clear → nothing is guessed
  ['250', {}], ['99 110', {}], ['72 pulse 110', {}], ['ok thanks', {}], ['120/80 72', { bpSystolic: 120, bpDiastolic: 80 }]
];
for (const [text, want] of cases) test(`reads "${text}"`, () => assert.deepStrictEqual({ ...parse(text) }, want));

test('numbers it cannot place are reported back', () => {
  assert.deepStrictEqual(parse('250').unread, ['250']);
  assert.deepStrictEqual(parse('120/80 72').unread, ['72']);
  assert.deepStrictEqual(parse('72 pulse 110').unread, ['72', '110']);
});
test('fasting and after-food sugar are both kept; the one needing attention is the main one', () => {
  for (const t of ['fasting sugar 110 pp sugar 180', 'sugar 110/180', 'fasting 110, pp 180']) { const r = parse(t); assert.deepStrictEqual([r.glucose, r.otherSugars], [180, [110]], t); }
  assert.strictEqual(parse('fasting 60, pp 180').glucose, 60);
});

test('IVF check-in messages', () => {
  const v = t => parseCheckinText(t).vitals;
  assert.deepStrictEqual(v('61.5 kg, pain 3, bloating mild, temp 98.6'), { weightKg: 61.5, temperatureF: 98.6 });
  assert.deepStrictEqual(v('61,5 kg'), { weightKg: 61.5 });
  assert.deepStrictEqual(v('weight 1615'), {});
  assert.deepStrictEqual(v('weight 135 lbs'), { weightKg: 61.2 });
  assert.deepStrictEqual(v('waist 32 inch'), { abdominalGirthCm: 81.3 });
  assert.deepStrictEqual(v('pain 10/10, BP 118/76'), { bpSystolic: 118, bpDiastolic: 76 });
  assert.deepStrictEqual(v('temp 37.2'), { temperatureF: 99 });
  assert.strictEqual(parseCheckinText('vajan 61.5, dard 4').symptoms.painScore, 4);
});
