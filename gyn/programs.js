// ========== BIOMEXA GYNAE CARE — CARE PROGRAMMES ==========
// The three kinds of patients a gynaecologist follows between visits. Each programme decides
// which questions the daily check-in asks, which warning signs raise an alert, which automatic
// care reminders go out, and which health tips the clinic can send.
//
// Clinical content here is deliberately conservative and phrased as prompts to "ask your doctor":
// the platform reminds and flags, the gynaecologist decides.

const PROGRAMS = {
  antenatal: {
    key: 'antenatal', label: 'Pregnancy care', short: 'Pregnancy',
    desc: 'Antenatal care: weeks of pregnancy, BP, sugar, baby movements, visit and test reminders.',
    stages: [
      { key: 'first_trimester', label: 'First trimester (up to 13 weeks)' },
      { key: 'second_trimester', label: 'Second trimester (14–27 weeks)' },
      { key: 'third_trimester', label: 'Third trimester (28 weeks to delivery)' },
      { key: 'postnatal', label: 'After delivery' },
      { key: 'closed', label: 'Care completed' }
    ],
    // Fields the check-in shows (the web form and the WhatsApp prompt use the same list).
    fields: ['weightKg', 'bpSystolic', 'bpDiastolic', 'sugarFasting', 'sugarPostMeal', 'temperatureF', 'painScore', 'bleeding', 'fetalMovement', 'swelling', 'headache', 'visionBlur', 'leakingFluid', 'nausea', 'breathlessness', 'mood'],
    prompt: '*62 kg, BP 118/76, sugar 92, baby moving well*'
  },
  pcos: {
    key: 'pcos', label: 'PCOS & fertility work-up', short: 'PCOS / fertility',
    desc: 'Periods, weight, sugar and medicines for PCOS, irregular cycles or trying to conceive.',
    stages: [
      { key: 'evaluation', label: 'Evaluation & tests' },
      { key: 'treatment', label: 'Treatment & lifestyle' },
      { key: 'trying_to_conceive', label: 'Trying to conceive' },
      { key: 'maintenance', label: 'Maintenance' },
      { key: 'closed', label: 'Care completed' }
    ],
    fields: ['weightKg', 'waistCm', 'sugarFasting', 'bpSystolic', 'bpDiastolic', 'periodToday', 'bleeding', 'painScore', 'mood'],
    prompt: '*68 kg, period started today, pain 3*'
  },
  gynae: {
    key: 'gynae', label: 'General gynaecology', short: 'Gynae care',
    desc: 'Periods, pain, infections, menopause or after a procedure: symptoms, medicines and follow-ups.',
    stages: [
      { key: 'evaluation', label: 'Evaluation & tests' },
      { key: 'treatment', label: 'On treatment' },
      { key: 'post_procedure', label: 'After a procedure' },
      { key: 'follow_up', label: 'Follow-up' },
      { key: 'closed', label: 'Care completed' }
    ],
    fields: ['painScore', 'bleeding', 'discharge', 'urineBurning', 'temperatureF', 'hotFlushes', 'weightKg', 'bpSystolic', 'bpDiastolic', 'mood'],
    prompt: '*pain 2, light bleeding, no fever*'
  }
};
const PROGRAM_KEYS = Object.keys(PROGRAMS);
const stageLabel = (program, stage) => (PROGRAMS[program]?.stages.find(s => s.key === stage) || {}).label || stage;
const firstStage = program => PROGRAMS[program].stages[0].key;

// ---------- pregnancy dating (Naegele's rule: due date = first day of last period + 280 days) ----------
const DAY = 864e5;
const parseDay = d => {
  if (!d) return null;
  if (d instanceof Date) return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
};
const dayStr = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d, n) => { const x = parseDay(d); x.setDate(x.getDate() + n); return dayStr(x); };
// Doctor-set due date wins (e.g. corrected by a dating scan); otherwise from the last period.
function pregnancyDates(e, today) {
  const lmp = parseDay(e.lmpDate), edd = parseDay(e.eddDate) || (lmp ? parseDay(addDays(lmp, 280)) : null);
  if (!edd) return null;
  const t = parseDay(today);
  const gaDays = Math.round((t - edd) / DAY) + 280;
  if (gaDays < 0 || gaDays > 44 * 7) return { edd: dayStr(edd), gaDays: null, label: null, trimester: null };
  return { edd: dayStr(edd), gaDays, weeks: Math.floor(gaDays / 7), days: gaDays % 7, label: `${Math.floor(gaDays / 7)}w ${gaDays % 7}d`, trimester: gaDays < 14 * 7 ? 1 : gaDays < 28 * 7 ? 2 : 3, daysToGo: Math.round((edd - t) / DAY) };
}
const trimesterStage = tri => ({ 1: 'first_trimester', 2: 'second_trimester', 3: 'third_trimester' })[tri];

// Antenatal checks by week of pregnancy, following the usual Indian (MoHFW / FOGSI) schedule.
// Each one is a reminder to discuss with the doctor, not an order; the doctor can mark it done
// or skip it for the patient.
const ANC_SCHEDULE = [
  { key: 'booking', from: 6, to: 12, label: 'First antenatal visit and booking tests', detail: 'Blood group, haemoglobin, sugar, thyroid, urine, HIV/HBsAg/VDRL. Start folic acid if not already.' },
  { key: 'nt_scan', from: 11, to: 13, label: 'NT scan and double marker test', detail: 'Done between 11 and 13 weeks 6 days.' },
  { key: 'iron_calcium', from: 14, to: 16, label: 'Start iron and calcium tablets', detail: 'Usually started from the second trimester. Ask your doctor about the right dose.' },
  { key: 'td_vaccine', from: 16, to: 20, label: 'Td (tetanus) vaccine', detail: 'Two doses four weeks apart, or one booster if you were vaccinated in a recent pregnancy.' },
  { key: 'anomaly_scan', from: 18, to: 20, label: 'Anomaly (level II) scan', detail: 'Detailed scan of your baby\'s growth and organs.' },
  { key: 'ogtt', from: 24, to: 28, label: 'Sugar test (75 g OGTT)', detail: 'Checks for diabetes in pregnancy.' },
  { key: 'growth_scan', from: 28, to: 32, label: 'Growth scan and Hb check', detail: 'Also start counting your baby\'s movements every day.' },
  { key: 'visit_32', from: 32, to: 34, label: 'Antenatal visit (BP, urine, baby\'s position)', detail: '' },
  { key: 'visit_36', from: 36, to: 37, label: 'Visit at 36 weeks and delivery plan', detail: 'Weekly visits from now on. Keep your hospital bag ready.' },
  { key: 'due', from: 40, to: 40, label: 'Your due date', detail: 'Please be in touch with your doctor every day from now.' }
];

// ---------- warning signs ----------
// Returns { flags: [{level, message}], severity } for one check-in. Levels: watch < high < critical.
const RANK = { watch: 1, high: 2, critical: 3 };
const worst = flags => flags.reduce((w, f) => (RANK[f.level] > (RANK[w] || 0) ? f.level : w), null);
function evaluateCheckin(program, v, s, ctx = {}) {
  const flags = [], add = (level, message) => flags.push({ level, message });
  const sys = v.bpSystolic, dia = v.bpDiastolic;
  const tempF = v.temperatureF;
  if (program === 'antenatal') {
    if (sys >= 160 || dia >= 110) add('critical', `Very high blood pressure (${sys}/${dia})`);
    else if (sys >= 140 || dia >= 90) add('high', `High blood pressure in pregnancy (${sys}/${dia})`);
    else if (sys >= 130 || dia >= 85) add('watch', `Blood pressure rising (${sys}/${dia})`);
    if (s.bleeding === 'heavy') add('critical', 'Heavy bleeding in pregnancy');
    else if (s.bleeding === 'light' || s.bleeding === 'spotting') add('high', 'Bleeding or spotting in pregnancy');
    if (s.leakingFluid) add('critical', 'Leaking fluid from the vagina');
    if (s.visionBlur && (s.headache || sys >= 140)) add('critical', 'Headache or high BP with blurred vision');
    else if (s.visionBlur) add('high', 'Blurred vision');
    else if (s.headache && (sys >= 130 || dia >= 85)) add('high', 'Headache with raised blood pressure');
    if (s.fetalMovement === 'none' && (ctx.gaWeeks || 0) >= 24) add('critical', 'No baby movements felt today');
    else if (s.fetalMovement === 'reduced' && (ctx.gaWeeks || 0) >= 24) add('high', 'Baby moving less than usual');
    if (s.swelling === 'face_hands') add(sys >= 140 ? 'critical' : 'high', 'Swelling of face or hands');
    if (Number.isFinite(s.painScore) && s.painScore >= 8) add('critical', `Severe abdominal pain (${s.painScore}/10)`);
    else if (Number.isFinite(s.painScore) && s.painScore >= 6) add('high', `Abdominal pain ${s.painScore}/10`);
    if (s.breathlessness) add('high', 'Breathlessness');
    if (s.nausea === 'vomiting') add('watch', 'Vomiting');
    if (Number.isFinite(v.sugarFasting) && v.sugarFasting >= 126) add('high', `High fasting sugar (${v.sugarFasting} mg/dL)`);
    else if (Number.isFinite(v.sugarFasting) && v.sugarFasting >= 92) add('watch', `Fasting sugar above the pregnancy target (${v.sugarFasting} mg/dL)`);
    if (Number.isFinite(v.sugarPostMeal) && v.sugarPostMeal >= 200) add('high', `High sugar after meals (${v.sugarPostMeal} mg/dL)`);
    else if (Number.isFinite(v.sugarPostMeal) && v.sugarPostMeal >= 140) add('watch', `Sugar after meals above the pregnancy target (${v.sugarPostMeal} mg/dL)`);
  } else {
    if (s.bleeding === 'heavy') add('high', 'Heavy bleeding (soaking a pad every hour or passing clots)');
    if (Number.isFinite(s.painScore) && s.painScore >= 8) add('high', `Severe pain (${s.painScore}/10)`);
    else if (Number.isFinite(s.painScore) && s.painScore >= 6) add('watch', `Pain ${s.painScore}/10`);
    if (s.discharge === 'smelly') add('watch', 'Unusual or smelly discharge');
    if (s.urineBurning) add('watch', 'Burning while passing urine');
    if (sys >= 160 || dia >= 100) add('high', `High blood pressure (${sys}/${dia})`);
    else if (sys >= 140 || dia >= 90) add('watch', `Blood pressure above normal (${sys}/${dia})`);
    if (Number.isFinite(v.sugarFasting) && v.sugarFasting >= 126) add('watch', `High fasting sugar (${v.sugarFasting} mg/dL)`);
    if (ctx.daysSincePeriod >= 45 && program === 'pcos' && !s.periodToday) add('watch', `No period for ${ctx.daysSincePeriod} days`);
  }
  if (tempF >= 102) add(program === 'antenatal' ? 'critical' : 'high', `High fever (${tempF}°F)`);
  else if (tempF >= 100.4) add(program === 'antenatal' || (Number.isFinite(s.painScore) && s.painScore >= 5) ? 'high' : 'watch', `Fever (${tempF}°F)${Number.isFinite(s.painScore) && s.painScore >= 5 ? ' with pain' : ''}`);
  if (s.mood === 'very_low') add('watch', 'Feeling very low');
  // Weight: fast gain in pregnancy (fluid) is worth a look.
  if (program === 'antenatal' && Number.isFinite(v.weightKg) && Number.isFinite(ctx.weight7dAgo) && v.weightKg - ctx.weight7dAgo >= 2) add('watch', `Weight up ${(v.weightKg - ctx.weight7dAgo).toFixed(1)} kg in a week`);
  return { flags, severity: worst(flags) };
}

const ADVICE = {
  critical: 'Some of your answers need urgent attention. Please call your doctor now. If you have heavy bleeding, fits, severe pain or trouble breathing, go to the nearest hospital emergency.',
  high: 'Your doctor has been alerted. Please call the clinic today to discuss this.',
  watch: 'Saved. Your doctor will see a note about this.',
  none: 'Saved, thank you. Everything you reported is within the usual range.'
};

// ---------- health tips the clinic can send (automatic monthly tip, or as a campaign) ----------
const TIPS = {
  antenatal: [
    'Take your iron and calcium tablets at different times of day; calcium can stop iron from being absorbed.',
    'From 28 weeks, notice your baby\'s movements every day. If they slow down or stop, call your doctor the same day.',
    'Drink 8–10 glasses of water a day and eat small meals often. It helps with acidity and constipation.',
    'Warning signs that need a call to your doctor straight away: bleeding, leaking fluid, severe headache, blurred vision, swelling of face or hands, or fewer baby movements.',
    'Sleep on your left side in later pregnancy. It improves blood flow to your baby.'
  ],
  pcos: [
    'Even 5% weight loss can make periods more regular in PCOS. A 30-minute walk after dinner is a great start.',
    'Choose whole grains, dal and vegetables over sugar and maida. Steady sugar levels help PCOS hormones.',
    'Track your period dates in the app. It helps your doctor time tests and treatment.',
    'Sleep 7–8 hours. Poor sleep raises the hormones that make PCOS symptoms worse.'
  ],
  gynae: [
    'Complete the full course of any antibiotic or antifungal medicine, even if you feel better early.',
    'A Pap smear every 3 years from age 21 (or as your doctor advises) helps catch cervical problems early.',
    'Heavy periods can cause anaemia. Ask your doctor to check your haemoglobin if you feel tired often.',
    'Cotton underwear and not using scented washes helps prevent repeated infections.'
  ]
};

module.exports = { PROGRAMS, PROGRAM_KEYS, stageLabel, firstStage, pregnancyDates, trimesterStage, ANC_SCHEDULE, evaluateCheckin, ADVICE, TIPS, RANK, parseDay, dayStr, addDays };
