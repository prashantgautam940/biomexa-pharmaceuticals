// ========== BIOMEXA — READING VITALS FROM A WHATSAPP MESSAGE ==========
// Turns "BP 130/85, sugar 180" or "120/80 98.6 72 110" into numbers. One rule above all: never
// guess. The old version took any number it couldn't place as a pulse, so "sugar is 250" was saved
// as pulse 250 and "BP 130 80" as pulse 130 + sugar 80 — wrong charts, wrong alerts, and dangerous
// sugar nobody saw. Now a number is saved only when its name (before or after it), its unit, or
// the exact four-reading order we ask for says what it is. Everything else comes back in `unread`
// so the patient is asked. Plausibility (typos) is still decided afterwards by cleanVitals().
const { toFahrenheit } = require('./calibration');

const SUGAR = 'blood sugar|sugar|glucose|fasting|random|ppbs|fbs|rbs|pp|bs';
const LABEL = { temp: 'temperature|temp|tmp|fever', pulse: 'heart ?rate|heart ?beat|pulse|hr', sugar: SUGAR, bp: 'blood pressure|bp' };
const kindOf = w => Object.keys(LABEL).find(k => new RegExp(`^(?:${LABEL[k]})$`).test(w));
const TOKEN = new RegExp(`(\\d+(?:\\.\\d+)?)|\\b(${LABEL.bp}|${LABEL.temp}|${LABEL.pulse}|${SUGAR})\\b`, 'g');

function normalise(raw) {
  return String(raw || '').toLowerCase()
    .replace(/[०-९]/g, d => String(d.charCodeAt(0) - 0x0966))
    .replace(/शुगर|शूगर/g, ' sugar ').replace(/बीपी|बी\.?पी\.?/g, ' bp ').replace(/पल्स|नाड़ी|धड़कन/g, ' pulse ').replace(/बुखार|तापमान/g, ' temp ')
    .replace(/\bb\.\s?p\.?/g, 'bp').replace(/\b(shugar|suger|sugr|suagr)\b/g, 'sugar').replace(/\b(bukhar|bukhaar)\b/g, 'temp').replace(/\b(nabz|nadi|dhadkan)\b/g, 'pulse')
    .replace(/(sugar|glucose|pulse|temp|bp|hr)(?=\d)/g, '$1 ')
    .replace(/(\d{2,3}),(\d)(?!\d)/g, '$1.$2')                                    // 98,6 → 98.6
    // times, dates, tablets and durations are not readings
    .replace(/\b\d{1,2}[:.]\d{2}\s*[ap]\.?m\b\.?|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*[ap]\.?m\b\.?/g, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
    .replace(/\b\d+\s*(?:tab(?:let)?s?|cap(?:sule)?s?|pills?|goli|doses?|days?|din|hours?|hrs?|min(?:ute)?s?|weeks?|months?|years?|yrs?|units?|mg(?![/%]))\b/g, ' ');
}

// Text right after a number → what the number is, if a unit says so.
function unitOf(after) {
  if (/^\s*mmol/.test(after)) return { kind: 'sugar', mmol: true };
  if (/^\s*(?:mg\s*\/\s*dl|mg\s*%|mgdl)/.test(after)) return { kind: 'sugar' };
  if (/^\s*(?:bpm|beats)/.test(after)) return { kind: 'pulse' };
  const t = after.match(/^\s*(?:°\s*|degrees?\s*)?([fc])(?![a-z])/) || after.match(/^\s*(?:°|degrees?\b)()/);
  return t ? { kind: 'temp', unit: t[1] || '' } : null;
}

function parseVitalsFromText(raw) {
  const out = {}, sugars = [], unread = [];
  let text = normalise(raw);

  // "sugar 110/180" (fasting / after food) is two sugars, not a BP.
  text = text.replace(new RegExp(`\\b(${SUGAR})([^\\d,;]{0,14}?)(\\d{2,3})\\s*/\\s*(\\d{2,3})(?!\\d)`, 'g'), (m, l, gap, a, b) => /\bbp\b|pressure/.test(gap) ? m : ` , sugar ${a} , sugar ${b} , `);

  // ---- blood pressure: a pair with "/", or two numbers after the word BP
  const setBp = (a, b) => { if (out.bpSystolic === undefined) { out.bpSystolic = +a; out.bpDiastolic = +b; } else unread.push(`${a}/${b}`); return ' , '; };
  const okPair = (a, b) => +a >= 60 && +a <= 260 && +b >= 30 && +b <= 160 && +a > +b;
  const PAIR = /(?:\b(?:bp|blood pressure)\b[^\d,;]{0,14})?(?<!\d)(\d{2,3})\s*\/\s*(\d{2,3})(?!\d)(?:\s*\(?\s*(?:bp|blood pressure)\b\s*\)?(?!\s*\d))?/g;
  const pairs = [...text.matchAll(PAIR)];
  if (pairs.length) {
    const good = pairs.find(p => okPair(p[1], p[2])) || pairs[0];
    out.bpSystolic = +good[1]; out.bpDiastolic = +good[2];
    text = text.replace(PAIR, (m, a, b, i) => { if (i !== good.index && !(+a === out.bpSystolic && +b === out.bpDiastolic)) unread.push(`${a}/${b}`); return ' , '; });
  } else {
    text = text.replace(/\b(?:bp|blood pressure)\b[^\d,;]{0,14}(\d{2,3})\s*(?:-|by|over|and|&|\\|\||,|\s)\s*(\d{2,3})(?![\d.])(?!\s*\(?\s*(?:pulse|bpm|sugar|temp|hr\b|glucose)[^\d,;]*(?:$|[,;]))/, (m, a, b) => +a > +b ? setBp(a, b) : m);
  }

  // ---- everything else, one clause at a time
  const bare = [];
  const save = (kind, n, u = {}) => {
    if (kind === 'sugar') sugars.push(u.mmol ? Math.round(n * 18) : n);
    else if (kind === 'temp') { if (out.temperature === undefined) { const f = toFahrenheit(n, u.unit || ''); out.temperature = f === null ? n : f; } else unread.push(String(n)); }
    else if (kind === 'pulse') { if (out.heartRate === undefined) out.heartRate = n; else unread.push(String(n)); }
    else if (kind === 'bp') { if (out.bpSystolic === undefined) out.bpSystolic = n; else unread.push(String(n)); }
  };
  for (const clause of text.split(/[,;\n&+]|\band\b|\baur\b|\.\s/)) {
    const toks = [...clause.matchAll(TOKEN)].map(m => m[1] !== undefined
      ? { n: Number(m[1]), dec: m[1].includes('.'), i: m.index, end: m.index + m[0].length }
      : { kind: kindOf(m[2]), i: m.index, end: m.index + m[0].length });
    // units first; then "fasting sugar" / "sugar fasting" is one label
    for (const t of toks) if (t.n !== undefined) { const u = unitOf(clause.slice(t.end)); if (u) { t.u = u; } }
    const list = toks.filter((t, k) => !(t.kind && toks[k + 1] && toks[k + 1].kind === t.kind));
    const nums = list.filter(t => t.n !== undefined), labels = list.filter(t => t.kind);
    const touching = (a, b) => /^[\s(:=\-]*$/.test(clause.slice(a.end, b.i));
    const after = list.length >= 2 && list[0].n !== undefined && list[list.length - 1].kind && list.every((t, k) => (k % 2 === 0) === (t.n !== undefined));
    list.forEach((t, k) => {
      if (t.n === undefined || t.done) return;
      const prev = list[k - 1], next = list[k + 1];
      if (after) { if (next && touching(t, next)) t.as = next.kind; }
      else if (prev && prev.kind) t.as = prev.kind;
      else if (next && next.kind && touching(t, next) && !(list[k + 2] && list[k + 2].n !== undefined)) t.as = next.kind;
      // "98.6 pulse 72": a decimal in the body-temperature range with no name is the temperature
      if (!t.as && !t.u && t.dec && toFahrenheit(t.n, '') !== null) t.as = 'temp';
      // "72 pulse 110": the name could belong to either number
      if (!t.as && !t.u && next && next.kind && touching(t, next)) { t.unclear = true; if (list[k + 2] && !list[k + 2].u) list[k + 2].unclear = true; }
    });
    for (const t of nums) {
      if (t.u && (!t.as || t.as === t.u.kind)) save(t.u.kind, t.n, t.u);
      else if (t.unclear) unread.push(String(t.n));
      else if (t.as) save(t.as, t.n);
      else if (labels.length) unread.push(String(t.n));
      else bare.push(t.n);
    }
  }

  // ---- numbers with no names at all: only the order we ask for, "BP Temp Pulse Sugar"
  if (bare.length) {
    const named = out.heartRate !== undefined || sugars.length;
    const tempLike = toFahrenheit(bare[0], '') !== null;
    if (!named && bare.length === 3 && out.temperature === undefined && tempLike) { save('temp', bare[0]); save('pulse', bare[1]); save('sugar', bare[2]); }
    else if (!named && bare.length === 2 && (out.temperature !== undefined || !tempLike) && (out.bpSystolic !== undefined || out.temperature !== undefined)) { save('pulse', bare[0]); save('sugar', bare[1]); }
    else unread.push(...bare.map(String));
  }

  // Two sugars in one message (fasting + after food): all are saved; the one needing attention
  // most is the main reading, so the danger check always sees it.
  if (sugars.length) {
    const low = Math.min(...sugars), main = low < 70 ? low : Math.max(...sugars);
    out.glucose = main;
    const rest = sugars.slice(); rest.splice(rest.indexOf(main), 1);
    if (rest.length) Object.defineProperty(out, 'otherSugars', { value: rest, enumerable: false });
  }
  Object.defineProperty(out, 'unread', { value: unread, enumerable: false });
  return out;
}

module.exports = { parseVitalsFromText };
