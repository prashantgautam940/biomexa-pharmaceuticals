// ========== BIOMEXA IVF CARE — LAB & SCAN VALUES ==========
// Turns the result rows of a report into the numbers used by the graphs, the WhatsApp progress
// summary and the journey PDF. Those all print fixed units (estradiol pg/mL, progesterone ng/mL …)
// but labs don't all report in them: 3,671 pmol/L of estradiol is 1,000 pg/mL. The number used to
// be copied over without looking at its unit. Now it is converted, and a value in a unit we don't
// recognise is left out of the graphs (it stays in the report itself) instead of being guessed.
const VALUE_LIMITS = { amh: [0, 50], fsh: [0, 200], lh: [0, 200], estradiol: [0, 20000], progesterone: [0, 500], betaHcg: [0, 500000], follicleCountLeft: [0, 60], follicleCountRight: [0, 60], leadFollicleMm: [0, 40], endometriumMm: [0, 30] };
const RESULT_KEYS = [
  ['fsh', /\bfsh\b|follicle[\s-]*stimulating/i],
  ['amh', /anti[\s-]*m[uü]ll|\bamh\b/i],
  ['lh', /\blh\b|luteini[sz]ing/i],
  ['estradiol', /estradiol|oestradiol|\be2\b/i],
  ['progesterone', /progesterone|\bp4\b/i],
  ['betaHcg', /\bhcg\b|chorionic/i],
  ['endometriumMm', /endometri/i],
  ['leadFollicleMm', /(lead|leading|dominant|largest)\s+follicle/i],
  ['follicleCountLeft', /\bleft\b.*\b(follicles?|afc)\b|\b(follicles?|afc)\b.*\bleft\b/i],
  ['follicleCountRight', /\bright\b.*\b(follicles?|afc)\b|\b(follicles?|afc)\b.*\bright\b/i]
];
// Names that contain one of the words above but are a different test or finding.
const NOT_A_VALUE = /\bratio\b|\blh\s*[/:]\s*fsh\b|\bfsh\s*[/:]\s*lh\b|endometrio(ma|sis|tic)|\b17\b.*progesterone|hydroxy\s*progesterone/i;
const keyForTest = name => NOT_A_VALUE.test(name || '') ? '' : (RESULT_KEYS.find(([, re]) => re.test(name || '')) || [''])[0];

// Multiply by this to get the unit shown to the patient. Molar masses: estradiol 272.4 g/mol,
// progesterone 314.5 g/mol; AMH 1 ng/mL = 7.14 pmol/L.
const IU = { 'miu/ml': 1, 'iu/l': 1, 'u/l': 1, 'mu/ml': 1, 'mlu/ml': 1 };
const MM = { mm: 1, cm: 10 };
const UNIT_FACTORS = {
  amh: { 'ng/ml': 1, 'ug/l': 1, 'pmol/l': 1 / 7.14 },
  fsh: IU, lh: IU, betaHcg: IU,
  estradiol: { 'pg/ml': 1, 'ng/l': 1, 'ng/dl': 10, 'pmol/l': 1 / 3.671, 'nmol/l': 1000 / 3.671 },
  progesterone: { 'ng/ml': 1, 'ug/l': 1, 'ng/dl': 0.01, 'nmol/l': 1 / 3.18 },
  leadFollicleMm: MM, endometriumMm: MM
};
const normUnit = u => String(u || '').toLowerCase().replace(/[µμ]/g, 'u').replace(/mcg/g, 'ug').replace(/[\s.()]/g, '');

function valueOf(r, key) {
  const text = String(r.value).replace(/,/g, '').trim();
  if (/Count/.test(key)) {
    // A plain whole number only: "18 mm" is a follicle's size, not a count; "8-10" isn't one number.
    const m = text.match(/^(\d+)\s*(follicles?|nos?\.?)?$/i);
    return m && !MM[normUnit(r.unit)] ? Number(m[1]) : NaN;
  }
  const m = text.match(/-?\d+(\.\d+)?/);
  if (!m) return NaN;
  const known = UNIT_FACTORS[key] || {};
  const inValue = normUnit(text.slice(m.index + m[0].length));
  const unit = normUnit(r.unit) || (known[inValue] ? inValue : '');
  const factor = unit ? known[unit] : 1; // no unit written: the usual one, as in the blank report rows
  if (!factor) return NaN;
  const n = Number(m[0]) * factor;
  return factor === 1 ? n : Math.round(n * 100) / 100;
}
function valuesFromResults(results) {
  const out = {};
  for (const r of results || []) {
    const key = keyForTest(r.name);
    if (!key || out[key] !== undefined) continue;
    const n = valueOf(r, key), [lo, hi] = VALUE_LIMITS[key];
    if (Number.isFinite(n) && n >= lo && n <= hi) out[key] = n;
  }
  return out;
}
// Values for the graphs. Worked out again from the report's own rows when it has them, so reports
// saved before the unit check are corrected too.
function graphValues(report) {
  const saved = { ...(report.values || {}) }, rows = report.results || [];
  if (!rows.length) return saved;
  for (const r of rows) for (const k of [keyForTest(r.name), r.key]) if (k) delete saved[k];
  return { ...saved, ...valuesFromResults(rows) };
}

module.exports = { VALUE_LIMITS, keyForTest, valuesFromResults, graphValues };
