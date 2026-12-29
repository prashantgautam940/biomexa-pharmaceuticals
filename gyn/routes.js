// ========== BIOMEXA GYNAE CARE — API, AUTOMATIONS & WHATSAPP ==========
// A separate section for gynaecologists and their patients (pregnancy care, PCOS / fertility
// work-up and general gynaecology). Own collections (./models), own routes under /api/gyn, own
// once-a-minute scheduler and one hook into the shared MSG91 webhook. server.js passes the shared
// accounts, WhatsApp senders and AI helpers in through mount(app, deps).
//
// Patient : join a clinic (list or the clinic's invite code), daily check-in (web or WhatsApp),
//           medicine reminders, pregnancy weeks + antenatal check reminders, period log, reports
//           with an AI reading, Google Meet follow-ups, messages, health tips / offers (opt-in).
// Clinic  : one-step registration (admin approves), dashboard, add patients directly, patient
//           file (plan, graphs, medicines, reports, follow-ups, messages, AI summary), red-flag
//           alerts, daily WhatsApp digest, WhatsApp campaigns with AI drafting, automations.
const crypto = require('crypto');
const mongoose = require('mongoose');
const M = require('./models');
const P = require('./programs');
const { GynClinic, GynPatient, GynMedication, GynDose, GynDailyLog, GynReport, GynConsult, GynMessage, GynAlert, GynCampaign, GynCampaignSend, GynOutbox } = M;
const { PROGRAMS, PROGRAM_KEYS, stageLabel, firstStage, pregnancyDates, trimesterStage, ANC_SCHEDULE, evaluateCheckin, ADVICE, TIPS, RANK } = P;

const CONSENT_TEXT = 'I agree that Biomexa and my chosen gynaecology clinic may store and use my health, symptom, vitals and report information to support my care and contact me on WhatsApp about it. I understand this supports, but does not replace, visits to my doctor and emergency services.';
const MARKETING_TEXT = 'Send me health tips, health camp news and offers from my clinic on WhatsApp (about twice a month). I can reply STOP any time.';
const REPORT_CATEGORIES = {
  blood_test: 'Blood test (Hb, sugar, thyroid…)',
  ultrasound: 'Ultrasound / scan',
  hormone_test: 'Hormone test (AMH, LH, FSH, prolactin…)',
  urine_test: 'Urine test',
  pap_smear: 'Pap smear / HPV test',
  prescription: 'Prescription',
  other: 'Other report'
};

let D = null;

// ---------- helpers ----------
const wrap = fn => (req, res) => fn(req, res).catch(err => { console.error('❌ Gynae route error:', err.message); res.status(err.status || 500).json({ message: err.message }); });
const isId = id => mongoose.isValidObjectId(id);
const num = (v, min, max) => { if (v === '' || v === null || v === undefined) return undefined; const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : undefined; };
const str = (v, max = 1000) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : undefined; };
const oneOf = (v, list, fb) => (list.includes(v) ? v : fb);
const dayOk = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : undefined);
const fire = p => { Promise.resolve(p).catch(err => console.log('⚠️ Gynae notify failed:', err.message)); };
const fmtWhen = d => new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fmtDay = d => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const url = page => `${D.SITE_URL}/${page}`;
const dr = name => { const n = String(name || '').trim(); return /^dr\.?\s/i.test(n) ? n : `Dr. ${n}`; };
const firstName = n => String(n || 'there').trim().split(/\s+/)[0] || 'there';
const normaliseMeetLink = v => { const t = String(v || '').trim(); if (!t) return ''; const m = t.match(/^(?:https?:\/\/)?meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[a-z0-9_-]{3,60})(?:[?#].*)?$/i); return m ? `https://meet.google.com/${m[1].toLowerCase()}` : null; };
const LIVE = { status: 'approved' };
const today = () => D.localDateStr(new Date());

// Message switches (Admin → Messages): every send names its kind.
const typed = (kind, fn) => (D.msgSwitch ? D.msgSwitch.typed(kind, fn) : fn());
const isOn = async kind => (D.msgSwitch ? D.msgSwitch.isOn(kind) : true);
const say = (kind, ...args) => typed(kind, () => D.sendWhatsAppFree(...args));

// Free text reaches someone only within 24 h of their last message to the Biomexa number. Outside
// it, care messages go as the approved Gynae Care update template (utility) when configured.
function titleAndBody(text) {
  const clean = l => l.replace(/\*/g, '').replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, '').trim();
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  return { title: clean(lines[0] || 'Update').replace(/[:\s]+$/, ''), body: lines.slice(1).filter(l => !/^-\s/.test(l)).map(clean).filter(Boolean).join(' · ') || clean(lines[0] || '') };
}
async function smartSend(rawSend, phone, text, opts = {}) {
  if (!phone) return { success: false };
  const open = D.whatsappWindowOpen ? await D.whatsappWindowOpen(phone).catch(() => false) : true;
  if (open) return rawSend(phone, text);
  const { title, body } = titleAndBody(text);
  if (D.sendGynUpdateTemplate) {
    const t = await D.sendGynUpdateTemplate(phone, opts.title || title, opts.details || body).catch(() => ({ success: false }));
    if (t && t.success) return t;
  }
  // Outside the 24-hour window Meta drops free text (MSG91 still answers "sent"), so nothing is sent
  // as free text: the message waits in the outbox and goes as the template once Meta approves it.
  return queueOutbox({ phone, kind: 'update', title: opts.title || title, details: opts.details || body });
}
async function queueOutbox(m) {
  const dupe = await GynOutbox.exists({ phone: m.phone, kind: m.kind, title: m.title, status: 'queued', createdAt: { $gte: new Date(Date.now() - 3600e3) } });
  if (!dupe) await GynOutbox.create(m);
  console.log(`📮 Gynae Care: held for …${String(m.phone).slice(-4)} until the template is approved — ${m.title}`);
  return { success: false, queued: true };
}
// Send what was held, as templates, once they are approved (oldest first, a few a minute).
async function flushOutbox() {
  const ready = D.gynTemplates ? D.gynTemplates() : {};
  if (!ready.update && !ready.checkin) return;
  const items = await GynOutbox.find({ status: 'queued' }).sort({ createdAt: 1 }).limit(20);
  for (const m of items) {
    if (!(await GynOutbox.findOneAndUpdate({ _id: m._id, status: 'queued' }, { status: 'sending' }))) continue;
    let r = null;
    if (m.kind === 'checkin' && ready.checkin) {
      r = await D.sendGynCheckinTemplate(m.phone, m.firstName || 'there', m.clinicName || 'your clinic').catch(() => null);
      if (r && r.success) await D.ConversationState.findOneAndUpdate({ patientPhone: m.phone }, { state: 'gyn_awaiting_checkin', doseId: null, updatedAt: new Date() }, { upsert: true });
    } else if (ready.update) r = await D.sendGynUpdateTemplate(m.phone, m.title, m.details).catch(() => null);
    else { await GynOutbox.updateOne({ _id: m._id }, { status: 'queued' }); continue; }
    await GynOutbox.updateOne({ _id: m._id }, r && r.success ? { status: 'sent', sentAt: new Date() } : { status: 'failed', error: JSON.stringify(r && (r.detail || r.provider) || 'send failed').slice(0, 200) });
  }
}

async function clinicOf(req) {
  const c = await GynClinic.findOne({ doctorId: String(req.doctor.id) });
  if (!c) throw Object.assign(new Error('Please set up your clinic profile first.'), { status: 400 });
  return c;
}
async function patientEpisode(phone) {
  const phones = D.phoneVariants(phone);
  return (await GynPatient.findOne({ patientPhone: { $in: phones }, status: { $in: ['active', 'pending'] } }).sort({ createdAt: -1 }))
    || GynPatient.findOne({ patientPhone: { $in: phones } }).sort({ createdAt: -1 });
}
const activeEpisode = phone => GynPatient.findOne({ patientPhone: { $in: D.phoneVariants(phone) }, status: 'active' }).sort({ createdAt: -1 });
async function doctorEpisode(req) {
  if (!isId(req.params.id)) return null;
  return GynPatient.findOne({ _id: req.params.id, doctorId: String(req.doctor.id) });
}
const doctorOf = ep => (ep && isId(ep.doctorId) ? D.Doctor.findById(ep.doctorId).select('name phone') : null);
async function newClinicCode() {
  for (let i = 0; i < 8; i++) {
    const code = crypto.randomBytes(4).toString('base64').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 6);
    if (code.length === 6 && !(await GynClinic.exists({ code }))) return code;
  }
  return crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 8);
}

// Pregnancy context for an episode today (weeks, trimester, due date).
function pregnancy(ep, on = today()) {
  return ep.program === 'antenatal' ? pregnancyDates(ep, on) : null;
}
function daysSince(d) { if (!d) return null; return Math.round((new Date(`${today()}T00:00:00`) - new Date(`${String(d).slice(0, 10)}T00:00:00`)) / 864e5); }
function nextPeriod(ep) {
  if (!ep.lastPeriodStart) return null;
  const len = ep.cycleLengthDays || 28;
  return P.addDays(ep.lastPeriodStart, len);
}
function ancStatus(ep) {
  const preg = pregnancy(ep); if (!preg || preg.gaDays === null) return [];
  const done = new Set((ep.ancDone || []).map(a => a.key));
  return ANC_SCHEDULE.map(a => ({ ...a, done: done.has(a.key), state: done.has(a.key) ? 'done' : preg.weeks > a.to ? 'overdue' : preg.weeks >= a.from ? 'due' : 'upcoming',
    window: a.from === a.to ? `Week ${a.from}` : `Weeks ${a.from}–${a.to}`, dateFrom: P.addDays(preg.edd, (a.from - 40) * 7) }));
}

// ---------- medicines ----------
function datesFrom(day, n) { const out = []; const d = new Date(`${day}T00:00:00`); for (let i = 0; i < n; i++) { out.push(D.localDateStr(d)); d.setDate(d.getDate() + 1); } return out; }
async function generateDosesFor(med) {
  if (!med.active) return;
  for (const day of datesFrom(today(), 2)) {
    if (med.startDate && day < med.startDate) continue;
    if (med.endDate && day > med.endDate) continue;
    for (const t of med.times || []) {
      if (!/^\d{2}:\d{2}$/.test(t)) continue;
      const at = new Date(`${day}T${t}:00`);
      await GynDose.updateOne({ medicationId: String(med._id), scheduledAt: at },
        { $setOnInsert: { episodeId: med.episodeId, medicationId: String(med._id), patientPhone: med.patientPhone, medicineName: med.name, dosage: med.dosage, scheduledAt: at, scheduledDate: day, status: 'pending', remindersSent: [] } }, { upsert: true });
    }
  }
}
async function generateAllDoses() {
  const eps = await GynPatient.find({ status: 'active' }).select('_id');
  const meds = await GynMedication.find({ active: true, episodeId: { $in: eps.map(e => String(e._id)) } });
  for (const m of meds) await generateDosesFor(m);
}
async function sendDoseReminder(dose) {
  if (!(await isOn('gyn_dose'))) return { success: false, off: 'gyn_dose' };
  const t = await typed('gyn_dose', () => D.sendDoseReminderTemplate(dose.patientPhone, dose.medicineName, dose.dosage || '')).catch(() => ({ success: false }));
  await D.ConversationState.findOneAndUpdate({ patientPhone: dose.patientPhone }, { state: 'gyn_awaiting_dose', doseId: String(dose._id), updatedAt: new Date() }, { upsert: true });
  if (t && t.success) return t;
  return say('gyn_dose', dose.patientPhone, `💊 *Time for ${dose.medicineName}*\n${dose.dosage || ''}\n⏰ ${fmtWhen(dose.scheduledAt)}\n\nReply *TAKEN* once done, or *LATER* to be reminded in 20 minutes.\n\n- Biomexa Gynae Care`);
}

// ---------- alerts ----------
async function raiseAlert(ep, severity, reasons, source, logId) {
  const alert = await GynAlert.create({ episodeId: String(ep._id), patientPhone: ep.patientPhone, patientName: ep.patientName, doctorId: ep.doctorId, severity, reasons, source, logId });
  if ((RANK[severity] || 0) > (RANK[ep.riskLevel] || 0) || ep.riskLevel === 'normal') await GynPatient.updateOne({ _id: ep._id }, { riskLevel: severity, updatedAt: new Date() });
  if (severity === 'watch') return alert;
  const doctor = await doctorOf(ep);
  const what = `${PROGRAMS[ep.program]?.short || 'Gynae'}${ep.program === 'antenatal' && pregnancy(ep)?.label ? ` ${pregnancy(ep).label}` : ''}: ${reasons.join('; ')}`;
  if (doctor) fire(typed('gyn_alert', () => D.sendDoctorAlertMessage(doctor.phone, ep.patientName || 'Patient', ep.patientPhone, severity, what)));
  fire((async () => {
    const t = await typed('gyn_alert', () => D.sendRiskAlertTemplate(ep.patientPhone, ep.patientName || 'there', severity === 'critical' ? 'Critical' : 'High', reasons.join('; '))).catch(() => ({ success: false }));
    if (t && t.success) return t;
    return say('gyn_alert', ep.patientPhone, `🚨 *${ep.clinicName || 'Your clinic'}*\n\nHi ${firstName(ep.patientName)}, your check-in shows warning signs:\n• ${reasons.join('\n• ')}\n\n${severity === 'critical' ? '*Please call your doctor now. If you have heavy bleeding, fits, severe pain or trouble breathing, go to the nearest hospital emergency.*' : 'Your doctor has been told. Please call the clinic today.'}\n\n- Biomexa Gynae Care`);
  })());
  return alert;
}

// ---------- check-ins ----------
const has = o => Object.values(o).some(v => v !== undefined && v !== false);
async function saveCheckin(ep, vitals, symptoms, notes, source = 'web') {
  const recent = await GynDailyLog.find({ episodeId: String(ep._id) }).sort({ createdAt: -1 }).limit(20).lean();
  const weekAgo = recent.find(r => Number.isFinite(r.vitals?.weightKg) && (Date.now() - new Date(r.createdAt)) >= 5 * 864e5);
  const preg = pregnancy(ep);
  if (symptoms.periodToday) {
    const day = today();
    await GynPatient.updateOne({ _id: ep._id, 'periods.start': { $ne: day } }, { $push: { periods: { $each: [{ start: day, flow: symptoms.bleeding || '' }], $slice: -24 } }, lastPeriodStart: day });
    ep.lastPeriodStart = day;
  }
  const { flags, severity } = evaluateCheckin(ep.program, vitals, symptoms, { gaWeeks: preg?.weeks, weight7dAgo: weekAgo?.vitals?.weightKg, daysSincePeriod: daysSince(ep.lastPeriodStart) });
  const log = await GynDailyLog.create({ episodeId: String(ep._id), patientPhone: ep.patientPhone, program: ep.program, stage: ep.stage, logDate: today(), vitals, symptoms, notes, flags, source });
  const update = { lastCheckInAt: new Date(), updatedAt: new Date() };
  if (!severity && ep.riskLevel !== 'normal' && !(await GynAlert.exists({ episodeId: String(ep._id), acknowledged: false }))) update.riskLevel = 'normal';
  await GynPatient.updateOne({ _id: ep._id }, update);
  let alert = null;
  if (severity && ep.status === 'active') alert = await raiseAlert(ep, severity, flags.map(f => f.message), 'daily_log', String(log._id));
  return { log, flags, severity, alert };
}

// Reads a WhatsApp check-in like "62 kg, BP 130/85, sugar 92, baby moving less, headache".
function parseCheckinText(raw) {
  const HI = [[/\b(?:vajan|wajan|vazan|wazan)\b/g, 'weight'], [/\bsir\s*(?:me\s*)?dard\b/g, 'headache'], [/\b(?:pet|kamar)\s*(?:me\s*)?dard\b/g, 'pain'], [/\b(?:dard|dared)\b/g, 'pain'],
    [/\b(?:bukhar|bukhaar)\b/g, 'temp'], [/\b(?:ulti|ultee)\b/g, 'vomit'], [/\b(?:ji machal\w*|matli)\b/g, 'nausea'], [/\bkhoon\b/g, 'bleeding'],
    [/\bbaccha\s*(?:kam)\s*(?:hil|hal)\w*/g, 'baby moving less'], [/\bbaccha\s*(?:nahi|nahin)\s*(?:hil|hal)\w*/g, 'baby not moving'], [/\bbaccha\s*(?:hil|hal)\w*/g, 'baby moving well'],
    [/\b(?:soojan|sujan)\b/g, 'swelling'], [/\b(?:dhundla|dhundhla)\b/g, 'blurred vision'], [/\b(?:paani|pani)\s*(?:aa|nikal)\w*/g, 'leaking fluid'],
    [/\b(?:peshab|pesab)\s*(?:me\s*)?jalan\b/g, 'burning urine'], [/\b(?:period|mc|mahwari)\s*(?:aaya|aayi|aa gaya|aa gayi|shuru)\b/g, 'period started today'],
    [/\bthoda\b/g, 'mild'], [/\b(?:bahut|jyada|zyada)\b/g, 'severe'], [/\b(?:nahi|nahin)\b/g, 'no']];
  let src = String(raw || '').toLowerCase(); for (const [re, en] of HI) src = src.replace(re, en);
  const t = ' ' + src.replace(/[,;]+/g, ' ').replace(/\s+/g, ' ') + ' ';
  const n = (re, lo, hi) => { const m = t.match(re); if (!m) return undefined; const v = parseFloat(m[1]); return v >= lo && v <= hi ? v : undefined; };
  const clauses = ' ' + src.replace(/[,;.!?\n]+/g, ' | ').replace(/\s+/g, ' ') + ' ';
  const neg = stem => new RegExp(`\\b(?:no|not|without|never)\\s+(?:[a-z]+\\s+){0,2}${stem}|${stem}\\w*\\s+(?:no|not)\\b`).test(clauses);
  const yes = stem => new RegExp(stem).test(t) && !neg(stem);
  const v = {}, s = {};
  v.weightKg = n(/\b(?:w|wt|weight)\s*(?:is\s*)?[:=-]?\s*(\d{2,3}(?:\.\d+)?)(?![\d.])/, 30, 200) ?? n(/(?<![\d.])(\d{2,3}(?:\.\d+)?)\s*kgs?\b/, 30, 200);
  let temp = n(/\b(?:t|temp|temperature|fever)\s*(?:is\s*)?[:=-]?\s*(\d{2,3}(?:\.\d+)?)(?![\d.])/, 30, 110) ?? n(/(\d{2,3}(?:\.\d+)?)\s*°?\s*(?:f|c)\b/, 30, 110);
  if (temp !== undefined && temp < 45) temp = +(temp * 9 / 5 + 32).toFixed(1);
  if (temp !== undefined && temp >= 90) v.temperatureF = temp;
  const bp = [...t.matchAll(/(?<!\d)(\d{2,3})\s*\/\s*(\d{2,3})(?!\d)/g)].find(m => +m[1] >= 60 && +m[1] <= 260 && +m[2] >= 30 && +m[2] <= 160 && +m[1] > +m[2]);
  if (bp) { v.bpSystolic = +bp[1]; v.bpDiastolic = +bp[2]; }
  v.waistCm = n(/\b(?:waist|tummy)\s*[:=-]?\s*(\d{2,3}(?:\.\d+)?)(?![\d.]|\s*(?:in\b|inch))/, 40, 200);
  v.sugarPostMeal = n(/\b(?:pp|ppbs|post\s*meal|after\s*(?:food|meal|khana)|2\s*hr|2h)\s*(?:sugar)?\s*[:=-]?\s*(\d{2,3})\b/, 40, 600) ?? n(/\bsugar\s*(?:after\s*(?:food|meal)|pp)\s*[:=-]?\s*(\d{2,3})\b/, 40, 600);
  v.sugarFasting = n(/\b(?:fbs|fasting)\s*(?:sugar)?\s*[:=-]?\s*(\d{2,3})\b/, 40, 600) ?? n(/\bsugar\s*(?:fasting)?\s*[:=-]?\s*(\d{2,3})\b(?!\s*(?:after|pp))/, 40, 600);
  if (v.sugarPostMeal !== undefined && v.sugarFasting === v.sugarPostMeal) delete v.sugarFasting;
  s.painScore = n(/\b(?:pain|p)\s*[:=-]?\s*(\d{1,2})(?:\s*\/\s*10)?\b/, 0, 10);
  if (/heavy (?:bleed|blood)|bleed\w*\s+(?:is\s+)?(?:heavy|severe)|severe bleed|clots/.test(t) && !neg('bleed')) s.bleeding = 'heavy';
  else if (yes('spotting')) s.bleeding = 'spotting';
  else if (yes('bleed')) s.bleeding = 'light';
  else if (/\bno bleed/.test(t)) s.bleeding = 'none';
  if (/baby\s+(?:is\s+)?not\s+moving|no\s+(?:baby\s+)?movement|no\s+kicks/.test(t)) s.fetalMovement = 'none';
  else if (/baby\s+(?:is\s+)?moving\s+less|less\s+(?:baby\s+)?movement|fewer\s+kicks|reduced\s+movement/.test(t)) s.fetalMovement = 'reduced';
  else if (/baby\s+(?:is\s+)?moving|kicks?\s+(?:good|fine|normal)|movements?\s+(?:good|normal|fine)/.test(t)) s.fetalMovement = 'normal';
  if (/swell\w*\s+(?:in|on|of)?\s*(?:my\s+)?(?:face|hands?|fingers?)|(?:face|hands?)\s+swell/.test(t) && !neg('swell')) s.swelling = 'face_hands';
  else if (yes('swell')) s.swelling = 'feet';
  if (yes('headache')) s.headache = true;
  if (yes('blur') || yes('vision')) s.visionBlur = true;
  if (/leak\w*\s*(?:of\s*)?(?:fluid|water)|water\s+(?:broke|leak)|leaking fluid/.test(t) && !neg('leak')) s.leakingFluid = true;
  if (yes('vomit')) s.nausea = 'vomiting'; else if (yes('nause')) s.nausea = 'mild';
  if (yes('breath')) s.breathlessness = true;
  if (/burning\s+(?:urine|while\s+(?:passing\s+)?urine)|urine\s+burn|burning urine/.test(t) && !neg('burn')) s.urineBurning = true;
  if (/smell\w*\s+discharge|discharge\s+(?:is\s+)?smell|itch\w*\s+discharge|white discharge with itch/.test(t)) s.discharge = 'smelly';
  else if (yes('discharge')) s.discharge = 'normal';
  if (yes('hot flush') || yes('hot flash')) s.hotFlushes = true;
  if (/period\s+(?:started|came|began)|started\s+(?:my\s+)?period|period\s+today/.test(t) && !neg('period')) s.periodToday = true;
  const mood = t.match(/\bmood\s*[:=-]?\s*(very low|good|okay|ok|low)\b/) || t.match(/\bfeeling\s+(very low|good|okay|ok|low)\b/);
  if (mood) s.mood = { 'very low': 'very_low', good: 'good', okay: 'okay', ok: 'okay', low: 'low' }[mood[1]];
  if (/^\s*(fine|all good|all ok|ok|okay|good|normal|no symptoms|no problem|nothing)\s*[.!]?\s*$/.test(String(raw || '').toLowerCase())) Object.assign(s, { painScore: 0, bleeding: 'none', mood: s.mood || 'good' });
  for (const o of [v, s]) for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return { vitals: v, symptoms: s };
}
function summaryLine(v, s) {
  return [v.weightKg && `Weight ${v.weightKg} kg`, v.bpSystolic && `BP ${v.bpSystolic}/${v.bpDiastolic}`, v.sugarFasting && `Fasting sugar ${v.sugarFasting}`, v.sugarPostMeal && `After-meal sugar ${v.sugarPostMeal}`,
    v.temperatureF && `Temp ${v.temperatureF}°F`, v.waistCm && `Waist ${v.waistCm} cm`, Number.isFinite(s.painScore) && `Pain ${s.painScore}/10`, s.bleeding && s.bleeding !== 'none' && `Bleeding: ${s.bleeding}`,
    s.fetalMovement && `Baby movements: ${s.fetalMovement}`, s.swelling && `Swelling (${s.swelling === 'face_hands' ? 'face/hands' : 'feet'})`, s.headache && 'Headache', s.visionBlur && 'Blurred vision',
    s.leakingFluid && 'Leaking fluid', s.nausea && s.nausea !== 'none' && `Nausea: ${s.nausea}`, s.breathlessness && 'Breathless', s.urineBurning && 'Burning urine', s.discharge && `Discharge: ${s.discharge}`,
    s.hotFlushes && 'Hot flushes', s.periodToday && 'Period started today', s.mood && `Mood ${s.mood.replace('_', ' ')}`].filter(Boolean).join(', ');
}
function checkinPrompt(ep) {
  const p = PROGRAMS[ep.program] || PROGRAMS.gynae;
  const extra = { antenatal: 'You can add BP 118/76, fasting sugar 90, after-meal sugar 130, baby moving well / less, swelling, headache, blurred vision, bleeding, leaking fluid, pain 0–10.', pcos: 'You can add waist 82 cm, fasting sugar 95, period started today, bleeding light / heavy, pain 0–10, mood good / low.', gynae: 'You can add bleeding, discharge, burning urine, fever, hot flushes, BP 120/80, pain 0–10, mood.' }[ep.program];
  return `📋 *Daily check-in · ${ep.clinicName || 'Gynae Care'}*\n\nReply in one message with whatever you have, for example:\n${p.prompt}\n\n${extra}\nHindi bhi chalega: *vajan 62, dard 2, baccha hil raha hai*\nNo problems today? Reply *FINE*. Reply *SKIP* to do it later.`;
}
async function sendCheckinPrompt(ep) {
  if (!(await isOn('gyn_checkin'))) return { success: false, off: 'gyn_checkin' };
  const open = D.whatsappWindowOpen ? await D.whatsappWindowOpen(ep.patientPhone).catch(() => false) : true;
  const armed = () => D.ConversationState.findOneAndUpdate({ patientPhone: ep.patientPhone }, { state: 'gyn_awaiting_checkin', doseId: null, updatedAt: new Date() }, { upsert: true });
  if (open) { await armed(); return D.msgSwitch ? D.msgSwitch.typed('gyn_checkin', () => D.sendWhatsAppFree(ep.patientPhone, checkinPrompt(ep))) : D.sendWhatsAppFree(ep.patientPhone, checkinPrompt(ep)); }
  // Outside the 24 h window: the approved check-in template. Her reply to it opens the window,
  // and the reply is read as her check-in.
  if (D.sendGynCheckinTemplate && D.gynTemplates && D.gynTemplates().checkin) {
    const r = await D.sendGynCheckinTemplate(ep.patientPhone, firstName(ep.patientName), ep.clinicName || 'your clinic').catch(() => null);
    if (r && r.success) { await armed(); return r; }
  }
  return queueOutbox({ phone: ep.patientPhone, kind: 'checkin', title: 'Daily check-in', details: '', firstName: firstName(ep.patientName), clinicName: ep.clinicName, episodeId: String(ep._id) });
}

// ---------- progress (graphs + plain-words changes) ----------
// Days with a check-in among the last 7 calendar days (today and the 6 before it). A rolling
// 7 x 24 h window touches 8 dates, which showed "8/7".
function checkinDays(logs, to) {
  const from = P.addDays(to, -6);
  return new Set(logs.map(l => l.logDate).filter(d => d && d >= from && d <= to)).size;
}
async function buildProgress(ep) {
  const id = String(ep._id);
  const [logs, doses, reports] = await Promise.all([
    GynDailyLog.find({ episodeId: id }).sort({ createdAt: 1 }).limit(400).lean(),
    GynDose.find({ episodeId: id, scheduledAt: { $lte: new Date() } }).select('scheduledDate status').lean(),
    GynReport.find({ episodeId: id, 'results.0': { $exists: true } }).select('title reportDate uploadedAt results resultsSource reviewStatus').sort({ uploadedAt: 1 }).limit(60).lean()
  ]);
  const from = D.localDateStr(ep.createdAt || new Date()), to = today();
  // One point per day and measure: the day's latest value of that measure (several check-ins a
  // day are merged, so a later "period started" log doesn't hide the morning's weight).
  const BLEED = { none: 0, spotting: 1, light: 2, heavy: 3 };
  const perDay = {}, lastPerDay = {};
  for (const l of logs) {
    lastPerDay[l.logDate] = l;
    const v = l.vitals || {}, s = l.symptoms || {}, d = perDay[l.logDate] = perDay[l.logDate] || { flags: [] };
    const vals = { weight: v.weightKg, bpSystolic: v.bpSystolic, bpDiastolic: v.bpDiastolic, sugarFasting: v.sugarFasting, sugarPostMeal: v.sugarPostMeal, temperature: v.temperatureF, waist: v.waistCm, pain: s.painScore, bleeding: s.bleeding ? BLEED[s.bleeding] : undefined };
    for (const [k, x] of Object.entries(vals)) if (Number.isFinite(x)) d[k] = x;
    d.flags.push(...(l.flags || []).map(f => f.message));
  }
  const series = {};
  for (const [date, d] of Object.entries(perDay).sort()) for (const k of ['weight', 'bpSystolic', 'bpDiastolic', 'sugarFasting', 'sugarPostMeal', 'temperature', 'waist', 'pain', 'bleeding'])
    if (Number.isFinite(d[k])) (series[k] = series[k] || []).push({ date, v: d[k], flagged: d.flags.length > 0, flags: [...new Set(d.flags)] });
  const byDay = {};
  for (const d of doses) { if (d.status === 'pending') continue; const b = byDay[d.scheduledDate] = byDay[d.scheduledDate] || { taken: 0, missed: 0 }; b[d.status === 'taken' ? 'taken' : 'missed']++; }
  const adherence = Object.entries(byDay).sort().map(([date, b]) => ({ date, v: Math.round(100 * b.taken / (b.taken + b.missed)), taken: b.taken, missed: b.missed }));
  const taken = adherence.reduce((a, d) => a + d.taken, 0), missed = adherence.reduce((a, d) => a + d.missed, 0);
  const days7 = checkinDays(logs, to);
  const insights = [];
  const w = series.weight || [];
  if (w.length >= 2) { const dW = +(w[w.length - 1].v - w[0].v).toFixed(1); insights.push({ tone: ep.program === 'antenatal' ? 'neutral' : dW <= 0 ? 'good' : 'watch', icon: '⚖️', text: `Weight ${dW >= 0 ? 'up' : 'down'} ${Math.abs(dW)} kg since ${fmtDay(w[0].date)}.` }); }
  const bps = series.bpSystolic || [];
  if (bps.length) { const hi = Math.max(...bps.map(p => p.v)); insights.push({ tone: hi >= 140 ? 'bad' : hi >= 130 ? 'watch' : 'good', icon: '🩺', text: `Highest BP top number: ${hi}${hi >= 140 ? ' (high)' : ''}.` }); }
  const sf = series.sugarFasting || [];
  if (sf.length) { const over = sf.filter(p => p.v >= (ep.program === 'antenatal' ? 92 : 100)).length; insights.push({ tone: over ? 'watch' : 'good', icon: '🍬', text: over ? `Fasting sugar above target on ${over} of ${sf.length} days.` : `Fasting sugar within target on all ${sf.length} days.` }); }
  if (taken + missed) insights.push({ tone: taken / (taken + missed) >= 0.9 ? 'good' : 'watch', icon: '💊', text: `${Math.round(100 * taken / (taken + missed))}% of medicine doses confirmed (${taken} of ${taken + missed}).` });
  insights.push({ tone: days7 >= 5 ? 'good' : 'watch', icon: '📋', text: `Checked in on ${days7} of the last 7 days.` });
  const preg = pregnancy(ep);
  const flagsRecent = logs.filter(l => (l.flags || []).length && Date.now() - new Date(l.createdAt) < 14 * 864e5);
  if (flagsRecent.length) insights.unshift({ tone: 'bad', icon: '⚠️', text: `Warning signs on ${new Set(flagsRecent.map(l => l.logDate)).size} day(s) in the last 2 weeks: ${[...new Set(flagsRecent.flatMap(l => l.flags.map(f => f.message)))].slice(0, 2).join('; ')}.` });
  const labs = labSeries(reports);
  for (const l of labs.filter(l => l.points.length >= 2).slice(0, 3)) {
    const a0 = l.points[0], a1 = l.points[l.points.length - 1];
    insights.push({ tone: a1.flagged ? 'watch' : 'good', icon: '🧪', text: `${l.name}: ${a0.raw}${l.unit ? ' ' + l.unit : ''} → ${a1.raw}${l.unit ? ' ' + l.unit : ''} (${fmtDay(a0.date)} to ${fmtDay(a1.date)})${a1.flagged ? `, still ${a1.flag}` : ''}.` });
  }
  return {
    labs,
    range: { from: from < to ? from : P.addDays(to, -6), to }, series, adherence, insights,
    summary: { latestWeight: w.length ? w[w.length - 1].v : null, adherencePct: taken + missed ? Math.round(100 * taken / (taken + missed)) : null, checkinDays7: days7, checkins: Object.keys(lastPerDay).length },
    pregnancy: preg, nextPeriod: nextPeriod(ep), periods: ep.periods || []
  };
}
// Numbers from uploaded reports (read by AI or entered by the doctor), one series per test,
// so a doctor sees Hb, TSH, sugar, AMH… change from report to report.
const LAB_ALIASES = [
  [/^(h(a)?emoglobin|hb|hgb)\b/, 'Haemoglobin'], [/^tsh|thyroid stimulating/, 'TSH'], [/^(free )?t4|thyroxine/, 'T4'], [/^(free )?t3|triiodo/, 'T3'],
  [/hba1c|glycated|glycosylated/, 'HbA1c'], [/fasting|fbs|fpg/, 'Fasting sugar'], [/(post ?prandial|pp(bs)?|2 ?h|after meal)/, 'After-meal sugar'], [/random (blood )?(sugar|glucose)|rbs/, 'Random sugar'],
  [/^amh|anti.?m(u|ü)llerian/, 'AMH'], [/^lh\b|luteini/, 'LH'], [/^fsh\b|follicle stimulating/, 'FSH'], [/prolactin|^prl\b/, 'Prolactin'],
  [/(beta.?)?hcg/, 'Beta-hCG'], [/vitamin ?d|25.?oh/, 'Vitamin D'], [/vitamin ?b12|cobalamin/, 'Vitamin B12'], [/ferritin/, 'Ferritin'],
  [/platelet/, 'Platelets'], [/^(total )?(wbc|tlc|leucocyte|leukocyte|white blood)/, 'WBC'], [/testosterone/, 'Testosterone'], [/estradiol|^e2\b/, 'Estradiol'],
  [/progesterone/, 'Progesterone'], [/^(serum )?creatinine/, 'Creatinine'], [/uric acid/, 'Uric acid'], [/^(total )?cholesterol/, 'Cholesterol'], [/triglycer/, 'Triglycerides']
];
const LAB_ORDER = ['Haemoglobin', 'TSH', 'Fasting sugar', 'After-meal sugar', 'HbA1c', 'AMH', 'LH', 'FSH', 'Prolactin', 'Beta-hCG', 'Vitamin D', 'Ferritin', 'Platelets'];
function labName(raw) {
  const t = String(raw || '').toLowerCase().replace(/[()\[\],:.]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [re, name] of LAB_ALIASES) if (re.test(t)) return name;
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 40);
}
function labSeries(reports) {
  const by = new Map();
  for (const r of reports) {
    const date = r.reportDate || (D && D.localDateStr ? D.localDateStr(new Date(r.uploadedAt)) : new Date(r.uploadedAt).toISOString().slice(0, 10));
    for (const x of r.results || []) {
      const m = String(x.value || '').replace(/,/g, '').match(/-?\d+(\.\d+)?/);
      if (!m || !x.name) continue;
      const name = labName(x.name), v = parseFloat(m[0]);
      if (!Number.isFinite(v)) continue;
      const s = by.get(name) || { name, unit: x.unit || '', refRange: x.refRange || '', points: [] };
      const flag = ['high', 'low', 'abnormal'].includes(x.flag) ? x.flag : '';
      const pt = { date, v, raw: String(x.value).trim(), flagged: !!flag, flag, flags: flag ? [`${flag[0].toUpperCase() + flag.slice(1)}${x.refRange ? ` (normal ${x.refRange})` : ''}`] : [], report: r.title, checked: r.reviewStatus === 'reviewed' };
      const same = s.points.findIndex(p => p.date === date);
      if (same >= 0) s.points[same] = pt; else s.points.push(pt);
      if (!s.unit && x.unit) s.unit = x.unit; if (x.refRange) s.refRange = x.refRange;
      by.set(name, s);
    }
  }
  const rank = n => { const i = LAB_ORDER.indexOf(n); return i < 0 ? 99 : i; };
  return [...by.values()].map(s => ({ ...s, points: s.points.sort((a, b) => a.date < b.date ? -1 : 1) }))
    .sort((a, b) => (b.points.length >= 2) - (a.points.length >= 2) || rank(a.name) - rank(b.name) || b.points.length - a.points.length).slice(0, 16);
}

function progressMessage(ep, pr) {
  const L = [`📈 *Your weekly update* · ${ep.clinicName || 'Gynae Care'}`];
  if (pr.pregnancy?.label) L.push(`🤰 You are *${pr.pregnancy.label}* pregnant (due ${fmtDay(pr.pregnancy.edd)})`);
  if (pr.summary.latestWeight !== null) L.push(`⚖️ Latest weight ${pr.summary.latestWeight} kg`);
  if (pr.summary.adherencePct !== null) L.push(`💊 Medicines taken: ${pr.summary.adherencePct}%`);
  L.push(`📋 Check-ins: ${pr.summary.checkinDays7} of the last 7 days`);
  for (const i of pr.insights.filter(i => i.tone === 'bad' || i.tone === 'watch').slice(0, 2)) L.push(`⚠️ ${i.text}`);
  const next = ancStatus(ep).find(a => a.state === 'due' || a.state === 'upcoming');
  if (next) L.push(`🗓️ Coming up: ${next.label} (${next.window})`);
  if (ep.nextVisitDate) L.push(`🏥 Next visit: ${fmtDay(ep.nextVisitDate)}`);
  L.push('', `Your graphs: ${url('gynae.html')}`, 'Reply *CHECKIN* to log today or *PROGRESS* for this update.', '- Biomexa Gynae Care');
  return L.join('\n');
}
const sendProgress = async ep => say('gyn_progress', ep.patientPhone, progressMessage(ep, await buildProgress(ep)));

// ---------- AI summary for the doctor (with a rule-based fallback, so it always works) ----------
async function aiSummary(ep) {
  const id = String(ep._id);
  const [pr, logs, alerts, reports, meds] = await Promise.all([
    buildProgress(ep), GynDailyLog.find({ episodeId: id }).sort({ createdAt: -1 }).limit(14).lean(),
    GynAlert.find({ episodeId: id }).sort({ createdAt: -1 }).limit(10).lean(), GynReport.find({ episodeId: id }).sort({ uploadedAt: -1 }).limit(5).select('title reviewStatus results doctorFindings aiSummary').lean(),
    GynMedication.find({ episodeId: id, active: true }).lean()
  ]);
  const facts = [
    `Programme: ${PROGRAMS[ep.program].label}; stage: ${stageLabel(ep.program, ep.stage)}; age ${ep.age || 'unknown'}${ep.condition ? `; condition: ${ep.condition}` : ''}${ep.highRisk ? `; HIGH RISK: ${ep.highRiskReason || 'yes'}` : ''}.`,
    pr.pregnancy?.label ? `Pregnancy ${pr.pregnancy.label}, due ${pr.pregnancy.edd}.` : '',
    ep.lastPeriodStart ? `Last period started ${ep.lastPeriodStart}${ep.cycleLengthDays ? `, cycle ${ep.cycleLengthDays} days` : ''}.` : '',
    `Medicines: ${meds.map(m => `${m.name} ${m.dosage || ''} at ${(m.times || []).join('/')}`).join('; ') || 'none'}. Adherence ${pr.summary.adherencePct ?? 'n/a'}%.`,
    `Check-ins (newest first): ${logs.map(l => `${l.logDate}: ${summaryLine(l.vitals || {}, l.symptoms || {})}${(l.flags || []).length ? ` [FLAGS: ${l.flags.map(f => f.message).join(', ')}]` : ''}`).join(' | ') || 'none'}.`,
    `Alerts: ${alerts.map(a => `${a.severity} ${a.reasons.join(', ')}${a.acknowledged ? ' (seen)' : ' (open)'}`).join('; ') || 'none'}.`,
    `Reports: ${reports.map(r => `${r.title}${r.results?.length ? `: ${r.results.slice(0, 8).map(x => `${x.name} ${x.value}${x.unit ? ' ' + x.unit : ''}${x.flag && x.flag !== 'normal' ? ` (${x.flag})` : ''}`).join(', ')}` : ''}${r.doctorFindings ? `; doctor: ${r.doctorFindings}` : ''}`).join(' | ') || 'none'}.`
  ].filter(Boolean).join('\n');
  const prompt = `You are helping a gynaecologist in India review a patient between visits. Using ONLY the facts below, write a short summary for the doctor in plain English: 3–6 bullet points covering how she is doing, any worrying trends or warning signs, medicine adherence, pending items (reports, checks due), and one line "Suggested focus for the next contact". Do not diagnose, do not invent values, do not give doses. Facts:\n${facts}`;
  if (D.aiText) {
    const r = await D.aiText(prompt).catch(() => null);
    if (r && r.ok && r.text) return { text: r.text.trim(), source: 'ai' };
  }
  // Fallback: the same facts as plain bullets.
  const bullets = [
    `• ${PROGRAMS[ep.program].label}, ${stageLabel(ep.program, ep.stage)}${pr.pregnancy?.label ? `, ${pr.pregnancy.label} pregnant (due ${fmtDay(pr.pregnancy.edd)})` : ''}.`,
    ...pr.insights.map(i => `• ${i.text}`),
    alerts.filter(a => !a.acknowledged).length ? `• Open alerts: ${alerts.filter(a => !a.acknowledged).map(a => a.reasons.join(', ')).join('; ')}.` : '',
    reports.filter(r => r.reviewStatus === 'awaiting_review').length ? `• ${reports.filter(r => r.reviewStatus === 'awaiting_review').length} report(s) waiting for your review.` : '',
    (() => { const n = ancStatus(ep).filter(a => a.state === 'due' || a.state === 'overdue'); return n.length ? `• Pregnancy checks due: ${n.map(a => a.label).join('; ')}.` : ''; })()
  ].filter(Boolean);
  return { text: bullets.join('\n'), source: 'rules' };
}

// ---------- clinic campaigns (marketing) ----------
// Only patients who ticked "health tips and offers" and never replied STOP receive them.
async function audienceFor(clinic, audience = {}) {
  const q = { clinicId: String(clinic._id), marketingOptIn: true, status: { $in: audience.statuses?.length ? audience.statuses : ['active', 'completed'] } };
  if (audience.programs?.length) q.program = { $in: audience.programs };
  const eps = await GynPatient.find(q).select('patientPhone patientName program status').lean();
  const seen = new Set(); const out = [];
  for (const e of eps) { const k = String(e.patientPhone).replace(/\D/g, '').slice(-10); if (!seen.has(k)) { seen.add(k); out.push(e); } }
  const optedOut = new Set((await D.Patient.find({ phone: { $in: out.flatMap(e => D.phoneVariants(e.patientPhone)) }, $or: [{ adOptOut: true }, { waUndeliverableAt: { $ne: null } }] }).select('phone').lean()).map(p => String(p.phone).replace(/\D/g, '').slice(-10)));
  return { list: out.filter(e => !optedOut.has(String(e.patientPhone).replace(/\D/g, '').slice(-10))), optedOut: optedOut.size };
}
function promoText(campaign, name) {
  return `📣 *${campaign.clinicName}*\n\nHi ${firstName(name)},\n${campaign.title ? `*${campaign.title}*\n` : ''}${campaign.body}\n\nReply *STOP* if you don't want clinic updates.`;
}
async function sendPromo(campaign, ep) {
  if (!(await isOn('gyn_promo'))) return { ok: false, reason: 'Clinic offers are switched off in Admin → Messages' };
  const open = D.whatsappWindowOpen ? await D.whatsappWindowOpen(ep.patientPhone).catch(() => false) : true;
  if (open) {
    const r = await say('gyn_promo', ep.patientPhone, promoText(campaign, ep.patientName));
    return r && r.success ? { ok: true } : { ok: false, reason: r?.error || 'WhatsApp send failed' };
  }
  if (D.sendGynPromoTemplate) {
    const r = await typed('gyn_promo', () => D.sendGynPromoTemplate(ep.patientPhone, campaign.clinicName, `${campaign.title ? campaign.title + ': ' : ''}${campaign.body}`)).catch(() => null);
    if (r && r.success) return { ok: true };
    if (r && r.provider !== 'msg91_gyn_promo_template_not_configured') return { ok: false, reason: 'WhatsApp template send failed' };
  }
  return { ok: false, skip: true, reason: 'Not reachable on WhatsApp right now (no message from them in 24 h, and the clinic offers template is not set up)' };
}
async function processCampaigns() {
  const now = new Date();
  const due = await GynCampaign.find({ status: { $in: ['scheduled', 'sending'] }, scheduledAt: { $lte: now } }).limit(5);
  for (const c of due) {
    if (c.status === 'scheduled') {
      const claimed = await GynCampaign.findOneAndUpdate({ _id: c._id, status: 'scheduled' }, { status: 'sending', startedAt: now });
      if (!claimed) continue;
      const clinic = await GynClinic.findById(c.clinicId);
      const { list } = clinic ? await audienceFor(clinic, c.audience) : { list: [] };
      for (const e of list) await GynCampaignSend.updateOne({ campaignId: String(c._id), patientPhone: e.patientPhone }, { $setOnInsert: { episodeId: String(e._id), patientName: e.patientName, status: 'queued' } }, { upsert: true });
      await GynCampaign.updateOne({ _id: c._id }, { 'counts.total': list.length });
    }
    const batch = await GynCampaignSend.find({ campaignId: String(c._id), status: 'queued' }).limit(20);
    for (const s of batch) {
      const claimed = await GynCampaignSend.findOneAndUpdate({ _id: s._id, status: 'queued' }, { status: 'sending' });
      if (!claimed) continue;
      const r = await sendPromo(c, { patientPhone: s.patientPhone, patientName: s.patientName }).catch(err => ({ ok: false, reason: err.message }));
      await GynCampaignSend.updateOne({ _id: s._id }, r.ok ? { status: 'sent', sentAt: new Date() } : { status: r.skip ? 'skipped' : 'failed', reason: r.reason });
    }
    if (!(await GynCampaignSend.exists({ campaignId: String(c._id), status: { $in: ['queued', 'sending'] } }))) {
      const agg = await GynCampaignSend.aggregate([{ $match: { campaignId: String(c._id) } }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
      const n = Object.fromEntries(agg.map(a => [a._id, a.n]));
      await GynCampaign.updateOne({ _id: c._id }, { status: 'sent', finishedAt: new Date(), counts: { total: (n.sent || 0) + (n.failed || 0) + (n.skipped || 0), sent: n.sent || 0, failed: n.failed || 0, skipped: n.skipped || 0 } });
    }
  }
}

// ---------- doctor's morning digest ----------
async function sendDigest(clinic) {
  const doctor = isId(clinic.doctorId) ? await D.Doctor.findById(clinic.doctorId).select('name phone') : null;
  if (!doctor) return;
  const eps = await GynPatient.find({ clinicId: String(clinic._id), status: 'active' }).limit(500);
  if (!eps.length) return;
  const ids = eps.map(e => String(e._id)), t = today(), y = D.localDateStr(new Date(Date.now() - 864e5));
  const [checked, alerts, reports, pending, consults] = await Promise.all([
    GynDailyLog.distinct('episodeId', { episodeId: { $in: ids }, logDate: { $in: [y, t] } }),
    GynAlert.find({ doctorId: clinic.doctorId, acknowledged: false }).select('patientName severity'),
    GynReport.countDocuments({ doctorId: clinic.doctorId, reviewStatus: 'awaiting_review' }),
    GynPatient.countDocuments({ clinicId: String(clinic._id), status: 'pending' }),
    GynConsult.countDocuments({ doctorId: clinic.doctorId, status: 'scheduled', scheduledAt: { $gte: new Date(`${t}T00:00:00`), $lt: new Date(`${t}T23:59:59`) } })
  ]);
  const L = [`🩺 *Gynae Care digest* · ${clinic.clinicName}`, `Active patients: ${eps.length} · Checked in since yesterday: ${checked.length}`];
  if (alerts.length) L.push(`🚨 Open alerts: ${alerts.length} (${[...new Set(alerts.map(a => a.patientName).filter(Boolean))].slice(0, 3).join(', ')})`);
  const visits = eps.filter(e => e.nextVisitDate === t).map(e => e.patientName || e.patientPhone);
  if (visits.length) L.push(`🏥 Visits today: ${visits.slice(0, 6).join(', ')}`);
  const anc = [];
  for (const e of eps.filter(e => e.program === 'antenatal')) { const d = ancStatus(e).filter(a => a.state === 'overdue'); if (d.length) anc.push(`• ${e.patientName || e.patientPhone}: ${d[0].label} overdue`); }
  if (anc.length) L.push('', '🤰 *Pregnancy checks overdue*', ...anc.slice(0, 5));
  const near = eps.filter(e => { const p = pregnancy(e); return p && p.daysToGo !== undefined && p.daysToGo >= 0 && p.daysToGo <= 14; }).map(e => `${e.patientName || e.patientPhone} (due ${fmtDay(pregnancy(e).edd)})`);
  if (near.length) L.push(`👶 Due in 2 weeks: ${near.slice(0, 5).join(', ')}`);
  const missing = eps.filter(e => !checked.includes(String(e._id))).map(e => e.patientName || e.patientPhone);
  if (missing.length) L.push(`📋 No check-in: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` +${missing.length - 5} more` : ''}`);
  const todo = [reports && `${reports} report(s) to review`, consults && `${consults} follow-up(s) today`, pending && `${pending} new request(s)`].filter(Boolean);
  if (todo.length) L.push(`📄 ${todo.join(' · ')}`);
  L.push('', `Open your clinic dashboard: ${url('gynae-clinic.html')}`);
  return say('gyn_progress', doctor.phone, L.join('\n'));
}

// ---------- scheduler (every minute) ----------
let lastGen = null;
async function gynTick() {
  const now = new Date(), t = today(), hour = now.getHours();
  if (lastGen !== t) { lastGen = t; await generateAllDoses(); }
  fire(retryReportReadings());
  await flushOutbox().catch(err => console.log('⚠️ Gynae outbox:', err.message));

  // Medicine reminders (catch up anything due in the last 3 hours; snoozed doses wait).
  const since = new Date(now - 3 * 36e5);
  const due = await GynDose.find({ status: 'pending', remindersSent: { $ne: 't0' }, $or: [{ snoozeUntil: null, scheduledAt: { $lte: now, $gte: since } }, { snoozeUntil: { $lte: now, $gte: since } }] }).limit(200);
  for (const d of due) { const c = await GynDose.findOneAndUpdate({ _id: d._id, remindersSent: { $ne: 't0' } }, { $push: { remindersSent: 't0' } }); if (c) fire(sendDoseReminder(d)); }
  await GynDose.updateMany({ status: 'pending', scheduledAt: { $lt: new Date(now - 12 * 36e5) } }, { status: 'missed' });

  // Follow-up call reminders, 15 minutes before.
  const soon = await GynConsult.find({ status: 'scheduled', scheduledAt: { $gte: now, $lte: new Date(+now + 15 * 60e3) }, remindersSent: { $ne: 't-15' } });
  for (const c of soon) {
    if (!(await GynConsult.findOneAndUpdate({ _id: c._id, remindersSent: { $ne: 't-15' } }, { $push: { remindersSent: 't-15' } }))) continue;
    const join = c.mode === 'chat' ? `Open your messages: ${url('gynae.html')}` : `Join on Google Meet: ${c.meetingLink}`;
    fire(say('gyn_care', c.patientPhone, `📅 *Follow-up with your doctor in 15 minutes* (${c.mode})\n${fmtWhen(c.scheduledAt)}\n\n${join}\n\n- Biomexa Gynae Care`));
    const ep = isId(c.episodeId) ? await GynPatient.findById(c.episodeId) : null, doctor = await doctorOf(ep);
    if (doctor) fire(say('gyn_care', doctor.phone, `📅 Follow-up in 15 min with ${ep.patientName || ep.patientPhone} (${c.mode}). ${c.mode === 'chat' ? url('gynae-clinic.html') : `Start on Google Meet and admit her: ${c.meetingLink}`}`));
  }

  // Clinic campaigns go out in small batches every minute (9 AM–8 PM only).
  if (hour >= 9 && hour < 20) await processCampaigns();

  // Morning care reminders (8–11 AM): visits tomorrow/today, pregnancy checks coming up, weekly updates.
  if (hour >= 8 && hour < 11) {
    const clinics = new Map((await GynClinic.find(LIVE).lean()).map(c => [String(c._id), c]));
    const eps = await GynPatient.find({ status: 'active' }).limit(1000);
    const tomorrow = P.addDays(t, 1);
    for (const ep of eps) {
      const clinic = clinics.get(String(ep.clinicId)); if (!clinic) continue;
      const auto = clinic.automations || {};
      const once = async key => !!(await GynPatient.findOneAndUpdate({ _id: ep._id, remindersSent: { $ne: key } }, { $push: { remindersSent: { $each: [key], $slice: -200 } } }));
      if (auto.careReminders !== false && ep.nextVisitDate && (ep.nextVisitDate === tomorrow || ep.nextVisitDate === t)) {
        const key = `visit:${ep.nextVisitDate}:${ep.nextVisitDate === t ? 'd0' : 'd-1'}`;
        if (await once(key)) fire(say('gyn_care', ep.patientPhone, `🏥 *Reminder: clinic visit ${ep.nextVisitDate === t ? 'today' : 'tomorrow'}*\n${clinic.clinicName}${clinic.timings ? ` · ${clinic.timings}` : ''}\n${ep.nextVisitNote ? `\n${ep.nextVisitNote}\n` : ''}\nPlease bring your reports and medicines.${clinic.address ? `\n📍 ${clinic.address}` : ''}\n\n- Biomexa Gynae Care`));
      }
      if (ep.program === 'antenatal') {
        const preg = pregnancy(ep);
        if (!preg || preg.gaDays === null) continue;
        // keep the trimester stage in step with the weeks
        const st = trimesterStage(preg.trimester);
        if (st && ep.stage !== st && ['first_trimester', 'second_trimester', 'third_trimester'].includes(ep.stage)) await GynPatient.updateOne({ _id: ep._id }, { stage: st, $push: { stageHistory: { stage: st, changedAt: new Date(), by: 'auto' } } });
        if (auto.careReminders !== false) {
          for (const a of ancStatus(ep)) {
            if (a.done || a.state === 'overdue') continue;
            const daysTo = Math.round((new Date(`${a.dateFrom}T00:00:00`) - new Date(`${t}T00:00:00`)) / 864e5);
            if ((a.state === 'due' || (daysTo >= 0 && daysTo <= 7)) && await once(`anc:${a.key}`)) {
              fire(say('gyn_care', ep.patientPhone, `🗓️ *Coming up in your pregnancy: ${a.label}*\n${a.window} · you are ${preg.label} now\n${a.detail ? `\n${a.detail}\n` : ''}\nPlease ask ${clinic.clinicName} when to come in. Reply here or call the clinic to book.\n\n- Biomexa Gynae Care`));
              break; // one care reminder a day is plenty
            }
          }
        }
        if (auto.weeklyUpdate !== false && preg.days === 0 && preg.weeks >= 5 && preg.weeks <= 41 && await once(`week:${preg.weeks}`)) {
          fire(say('gyn_care', ep.patientPhone, `🤰 *You are ${preg.weeks} weeks pregnant today, ${firstName(ep.patientName)}!*\n${preg.daysToGo > 0 ? `${Math.ceil(preg.daysToGo / 7)} weeks to go (due ${fmtDay(preg.edd)}).` : 'Your due date has arrived. Stay in close touch with your doctor.'}\n\n${preg.weeks >= 28 ? 'Count your baby\'s movements every day. If they slow down, call the clinic the same day.' : preg.weeks >= 14 ? 'Keep taking your iron and calcium, and drink plenty of water.' : 'Keep taking folic acid, and rest when you feel tired.'}\n\nReply *CHECKIN* to log today.\n- ${clinic.clinicName} via Biomexa`));
        }
      } else if (auto.careReminders !== false && ep.program === 'pcos' && ep.lastPeriodStart) {
        const np = nextPeriod(ep);
        if (np === t && await once(`period:${np}`)) fire(say('gyn_care', ep.patientPhone, `🌸 *Your period may be due around today.*\n\nWhen it starts, reply *PERIOD* (or "period started today") and we'll log it for your doctor. It helps time your tests and treatment.\n\n- ${clinic.clinicName} via Biomexa`));
      }
    }
  }

  // Evening check-in nudge (7–9 PM) for patients who haven't checked in today.
  if (hour >= 19 && hour < 21 && await isOn('gyn_checkin')) {
    const eps = await GynPatient.find({ status: 'active', lastNudgeDate: { $ne: t } }).limit(500);
    for (const ep of eps) {
      const claimed = await GynPatient.findOneAndUpdate({ _id: ep._id, lastNudgeDate: { $ne: t } }, { lastNudgeDate: t });
      if (!claimed || await GynDailyLog.exists({ episodeId: String(ep._id), logDate: t })) continue;
      fire(sendCheckinPrompt(ep));
    }
  }

  // Weekly progress update for non-pregnancy patients (10 AM–12 PM), and the doctor's digest (8–10 AM).
  if (hour >= 10 && hour < 12 && await isOn('gyn_progress')) {
    const weekAgo = new Date(now - 7 * 864e5);
    const eps = await GynPatient.find({ status: 'active', program: { $ne: 'antenatal' }, createdAt: { $lte: weekAgo }, $or: [{ lastWeeklyAt: null }, { lastWeeklyAt: { $exists: false } }, { lastWeeklyAt: { $lte: weekAgo } }] }).limit(200);
    for (const ep of eps) { if (await GynPatient.findOneAndUpdate({ _id: ep._id, $or: [{ lastWeeklyAt: null }, { lastWeeklyAt: { $exists: false } }, { lastWeeklyAt: { $lte: weekAgo } }] }, { lastWeeklyAt: now })) fire(sendProgress(ep)); }
  }
  if (hour >= 8 && hour < 10 && await isOn('gyn_progress')) {
    for (const c of await GynClinic.find({ ...LIVE, lastDigestDate: { $ne: t } }).limit(200)) { if (await GynClinic.findOneAndUpdate({ _id: c._id, lastDigestDate: { $ne: t } }, { lastDigestDate: t })) fire(sendDigest(c)); }
  }

  // Automatic marketing (opt-in only, 11 AM–1 PM): a monthly health tip, and a check-up recall
  // 6 months after care ended. They go through the same campaign pipeline, so STOP is respected.
  if (hour >= 11 && hour < 13) {
    // Check-up recall: 6 months after care ended, once, opt-in only.
    const sixMonths = new Date(now - 182 * 864e5);
    const done = await GynPatient.find({ status: 'completed', marketingOptIn: true, recallSentAt: null, updatedAt: { $lte: sixMonths } }).limit(50);
    for (const ep of done) {
      const clinic = isId(ep.clinicId) ? await GynClinic.findOne({ _id: ep.clinicId, ...LIVE }) : null;
      if (!clinic || clinic.automations?.recall === false) continue;
      if (!(await GynPatient.findOneAndUpdate({ _id: ep._id, recallSentAt: null }, { recallSentAt: now }))) continue;
      const optedOut = await D.Patient.exists({ phone: { $in: D.phoneVariants(ep.patientPhone) }, adOptOut: true });
      if (!optedOut) fire(sendPromo({ clinicName: clinic.clinicName, title: 'Time for your check-up', body: `It has been about 6 months since your last visit. A routine gynae check-up helps catch problems early.${clinic.timings ? ` Clinic timings: ${clinic.timings}.` : ''} Reply here to book.` }, ep));
    }
  }
  if (hour >= 11 && hour < 13 && now.getDate() >= 1 && now.getDate() <= 5) {
    const month = t.slice(0, 7);
    for (const c of await GynClinic.find(LIVE).limit(300)) {
      if (c.automations?.monthlyTip === false) continue;
      if (await GynCampaign.exists({ clinicId: String(c._id), kind: 'tip', title: { $regex: `^Health tip · ${month}` } })) continue;
      const progs = (c.services && c.services.length ? c.services : PROGRAM_KEYS).filter(k => PROGRAMS[k]);
      for (const p of progs) {
        const tips = TIPS[p]; const tip = tips[(+t.slice(5, 7)) % tips.length];
        await GynCampaign.create({ clinicId: String(c._id), doctorId: c.doctorId, clinicName: c.clinicName, kind: 'tip', title: `Health tip · ${month} · ${PROGRAMS[p].short}`, body: `💡 ${tip}`, audience: { programs: [p], statuses: ['active'] }, scheduledAt: now, status: 'scheduled' });
      }
    }
  }
}

// ---------- AI reading of an uploaded report ----------
// Claimed (so a restart or two servers never read the same report twice), time-limited, and retried:
// a reading cut off by a server restart or a slow AI provider is picked up again by the scheduler.
const AI_TIMEOUT_MS = 150e3;
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms))]);
async function runReportAI(reportId, { notify = false, force = false } = {}) {
  const stale = new Date(Date.now() - AI_TIMEOUT_MS - 30e3);
  const report = await GynReport.findOneAndUpdate(
    { _id: reportId, ...(force ? {} : { $or: [{ aiStatus: 'pending' }, { aiStatus: 'running', aiStartedAt: { $lt: stale } }] }) },
    { aiStatus: 'running', aiStartedAt: new Date(), $inc: { aiAttempts: 1 } }, { new: true });
  if (!report) return;
  const t0 = Date.now();
  console.log(`🔬 Gynae report AI reading started: ${report.title} (attempt ${report.aiAttempts})`);
  try {
    const files = report.files.map(f => ({ fileName: f.fileName, fileType: f.fileType, fileData: f.fileData }));
    const patient = await D.Patient.findOne({ phone: { $in: D.phoneVariants(report.patientPhone) } });
    const docType = report.category === 'ultrasound' && files.every(f => f.fileType !== 'application/pdf') ? 'imaging' : 'prescription';
    const [ai, ex] = await Promise.all([
      withTimeout(D.analyzeDocument(files, patient?.preferredLanguage || 'English', docType, 'patient', patient), AI_TIMEOUT_MS, 'AI reading').catch(err => ({ ok: false, reason: err.message })),
      D.extractReportResults ? withTimeout(D.extractReportResults(files), AI_TIMEOUT_MS, 'Result extraction').catch(err => ({ ok: false, reason: err.message })) : { ok: false, reason: 'not_configured' }
    ]);
    const failed = ai.reason === 'not_configured' ? 'not_configured' : 'failed';
    const up = { aiStatus: ai.ok ? 'done' : (report.aiAttempts < 3 && failed === 'failed' ? 'pending' : failed), aiError: ai.ok ? '' : String(ai.reason || 'AI reading failed').slice(0, 200) };
    if (ai.ok) up.aiSummary = ai.analysis;
    if (ex.ok && ex.tests?.length) Object.assign(up, { results: ex.tests.slice(0, 60), detectedType: ex.reportType || '', resultsSource: 'ai', extractStatus: 'done' });
    else if (!(report.results || []).length) up.extractStatus = ex.reason === 'not_configured' ? 'not_configured' : 'failed';
    await GynReport.updateOne({ _id: report._id }, up);
    console.log(`🔬 Gynae report AI reading ${ai.ok ? 'done' : 'failed: ' + up.aiError} in ${Math.round((Date.now() - t0) / 1000)} s · ${ex.ok ? (ex.tests || []).length + ' results' : 'no results table'}${up.aiStatus === 'pending' ? ' · will retry' : ''}`);
    if (ai.ok && notify) {
      const reading = String(ai.analysis).slice(0, 1400);
      await say('gyn_updates', report.patientPhone, `📄 *Your report: ${report.title}*\n\n*Quick AI reading (not yet checked by your doctor):*\n${reading}\n\nYour doctor will review it and send you their findings.\n- Biomexa Gynae Care`, { title: `Your report: ${report.title}`, details: `Quick AI reading, not yet checked by your doctor: ${reading.replace(/\*/g, '')}` });
    }
  } catch (err) {
    console.error('❌ Gynae report AI reading error:', err.message);
    await GynReport.updateOne({ _id: report._id }, { aiStatus: report.aiAttempts < 3 ? 'pending' : 'failed', aiError: err.message.slice(0, 200) });
  }
}
async function retryReportReadings() {
  const stale = new Date(Date.now() - AI_TIMEOUT_MS - 30e3);
  const stuck = await GynReport.find({ aiAttempts: { $lt: 3 }, $or: [{ aiStatus: 'pending', uploadedAt: { $lt: new Date(Date.now() - 60e3) } }, { aiStatus: 'running', aiStartedAt: { $lt: stale } }] }).select('_id').limit(2).lean();
  for (const r of stuck) await runReportAI(r._id, { notify: true });
}

function mount(app, deps) {
  const rawSend = deps.sendWhatsAppFree;
  D = { ...deps, sendWhatsAppFree: (phone, text, opts) => smartSend(rawSend, phone, text, opts) };
  const { auth, doctorAuth } = deps;
  const R = '/api/gyn', C = `${R}/clinic`;

  // ---------- public ----------
  app.get(`${R}/meta`, (req, res) => res.json({ programs: PROGRAMS, anc: ANC_SCHEDULE, reportCategories: REPORT_CATEGORIES, consentText: CONSENT_TEXT, marketingText: MARKETING_TEXT }));
  app.get(`${R}/clinics`, wrap(async (req, res) => {
    const q = { ...LIVE, acceptingPatients: true };
    const code = str(req.query.code, 12);
    if (code) q.code = code.toUpperCase();
    const clinics = await GynClinic.find(q).limit(300).lean();
    const docs = await D.Doctor.find({ _id: { $in: clinics.map(c => c.doctorId).filter(isId) }, status: 'verified' }).select('name experienceYears').lean();
    const by = Object.fromEntries(docs.map(d => [String(d._id), d]));
    res.json(clinics.filter(c => by[c.doctorId]).map(c => ({ clinicId: String(c._id), code: c.code, clinicName: c.clinicName, city: c.city, address: c.address, timings: c.timings, about: c.about, services: c.services, doctorName: dr(by[c.doctorId].name), experienceYears: by[c.doctorId].experienceYears })));
  }));

  // One-step clinic registration (doctor account + clinic), reviewed by the admin.
  app.post(`${R}/clinic-signup`, ...(D.signupLimiter ? [D.signupLimiter] : []), wrap(async (req, res) => {
    const b = req.body || {}, t = (v, n) => str(v, n) || '';
    const name = t(b.doctorName, 80).replace(/^dr\.?\s+/i, ''), clinicName = t(b.clinicName, 120), city = t(b.city, 80), licenseNumber = t(b.licenseNumber, 60), password = String(b.password || '');
    if (!name || !clinicName || !city || !licenseNumber || !b.phone) return res.status(400).json({ message: 'Please fill in your name, WhatsApp number, medical registration number, clinic name and city.' });
    const phone = D.normalizePhone(b.phone);
    if (!/^\+\d{11,15}$/.test(phone)) return res.status(400).json({ message: 'Please enter a valid 10-digit WhatsApp number.' });
    if (password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters.' });
    const email = t(b.email, 120).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'Please enter a valid email, or leave it empty.' });
    if (await D.findAccountByPhone('doctor', phone)) return res.status(409).json({ code: 'exists', message: 'This number already has a Biomexa doctor account. Please log in instead; you can set up your clinic after logging in.' });
    if (email && await D.Doctor.exists({ email })) return res.status(409).json({ message: 'This email is already used by another doctor account. Use a different email or leave it empty.' });
    const services = (Array.isArray(b.services) ? b.services : []).filter(s => PROGRAMS[s]);
    const doctor = await D.Doctor.create({ name, phone, email: email || undefined, password: await D.bcrypt.hash(password, 10), specialty: 'Obstetrics & Gynaecology', licenseNumber, available: false, status: 'pending' });
    let clinic;
    try { clinic = await GynClinic.create({ doctorId: String(doctor._id), clinicName, city, address: str(b.address, 300), registrationNumber: str(b.registrationNumber, 60), services: services.length ? services : PROGRAM_KEYS, code: await newClinicCode(), status: 'pending', submittedAt: new Date() }); }
    catch (err) { await D.Doctor.deleteOne({ _id: doctor._id }); throw err; }
    console.log(`🩷 New gynae clinic request: ${clinicName}, ${city} — Dr. ${name} (${phone})`);
    say('doctor_account', phone, `🩷 *Thanks for registering ${clinicName} on Biomexa Gynae Care, Dr. ${name}!*\n\nOur team is verifying your medical registration (${licenseNumber}), usually within 24 hours. We'll message you here as soon as your clinic is approved.\n\nThen log in at ${url('gynae-clinic.html')} to add your patients.\n\n- Biomexa Team`).catch(() => {});
    notifyClinicRequest(clinic, doctor);
    res.json({ message: 'Your clinic has been registered and sent for approval.', pending: true });
  }));

  // ---------- admin ----------
  if (D.adminAuth) {
    app.get(`${R}/admin/clinics`, D.adminAuth, wrap(async (req, res) => {
      const clinics = await GynClinic.find().sort({ submittedAt: -1, createdAt: -1 }).limit(300).lean();
      const docs = await D.Doctor.find({ _id: { $in: clinics.map(c => c.doctorId).filter(isId) } }).select('name phone email licenseNumber status').lean();
      const by = Object.fromEntries(docs.map(d => [String(d._id), d]));
      const counts = Object.fromEntries((await GynPatient.aggregate([{ $group: { _id: '$clinicId', n: { $sum: 1 } } }])).map(x => [x._id, x.n]));
      const list = clinics.map(c => ({ ...c, doctor: by[c.doctorId] || null, patients: counts[String(c._id)] || 0 }));
      res.json({ pending: list.filter(c => c.status === 'pending').length, clinics: list });
    }));
    app.post(`${R}/admin/clinics/:id/:action`, D.adminAuth, wrap(async (req, res) => {
      const next = { approve: 'approved', reject: 'rejected' }[req.params.action];
      if (!next || !isId(req.params.id)) return res.status(400).json({ message: 'Unknown action.' });
      const note = str(req.body?.note, 300);
      if (next === 'rejected' && !note) return res.status(400).json({ message: 'Please add a short reason. It is sent to the doctor.' });
      const clinic = await GynClinic.findById(req.params.id);
      if (!clinic) return res.status(404).json({ message: 'Clinic not found.' });
      const by = req.admin?.username || 'admin';
      Object.assign(clinic, { status: next, reviewedAt: new Date(), reviewedBy: by, reviewNote: note || undefined });
      await clinic.save();
      const doctor = isId(clinic.doctorId) ? await D.Doctor.findById(clinic.doctorId) : null;
      if (doctor && next === 'approved' && doctor.status !== 'verified') Object.assign(doctor, { status: 'verified', reviewedAt: new Date(), reviewedBy: by });
      if (doctor && next === 'rejected' && doctor.status === 'pending') Object.assign(doctor, { status: 'rejected', reviewedAt: new Date(), reviewedBy: by, reviewNote: note });
      if (doctor) await doctor.save();
      let wa = null;
      if (doctor) {
        const dn = String(doctor.name || '').replace(/^dr\.?\s+/i, '');
        wa = await say('doctor_account', doctor.phone, next === 'approved'
          ? `✅ *${clinic.clinicName} is approved on Biomexa Gynae Care, Dr. ${dn}!*\n\nLog in with your WhatsApp number and password:\n${url('gynae-clinic.html')}\n\nAdd your patients, or share your clinic link so they can join:\n${url(`gynae-auth.html?clinic=${clinic.code}`)}\n\n- Biomexa Team`
          : `Dr. ${dn}, we couldn't approve ${clinic.clinicName} on Biomexa Gynae Care.\n\nReason: ${note}\n\nReply to this message if you think this is a mistake.\n\n- Biomexa Team`).catch(() => null);
      }
      res.json({ message: `${clinic.clinicName} is now ${next}.`, whatsappSent: !!wa?.success });
    }));
  }

  // ---------- patient ----------
  const withEp = h => wrap(async (req, res) => {
    const ep = await patientEpisode(req.user.phone);
    if (!ep) return res.status(404).json({ message: 'You have not joined a clinic on Gynae Care yet.' });
    if (ep.status === 'declined') return res.status(400).json({ message: 'The clinic declined this request. Please choose another clinic.' });
    return h(req, res, ep);
  });
  app.get(`${R}/me`, auth, wrap(async (req, res) => {
    const ep = await patientEpisode(req.user.phone);
    if (!ep) return res.json({ episode: null });
    const id = String(ep._id), t = today();
    const [meds, doses, todayLog, consults, unread, alerts, clinic] = await Promise.all([
      GynMedication.find({ episodeId: id, active: true }).sort({ createdAt: 1 }), GynDose.find({ episodeId: id, scheduledDate: t }).sort({ scheduledAt: 1 }),
      GynDailyLog.findOne({ episodeId: id, logDate: t }).sort({ createdAt: -1 }), GynConsult.find({ episodeId: id, status: { $in: ['requested', 'scheduled'] } }).sort({ scheduledAt: 1 }),
      GynMessage.countDocuments({ episodeId: id, from: 'doctor', readByOther: false }), GynAlert.find({ episodeId: id }).sort({ createdAt: -1 }).limit(3),
      isId(ep.clinicId) ? GynClinic.findById(ep.clinicId).select('clinicName city address timings phone meetLink').lean() : null
    ]);
    const doctor = await doctorOf(ep);
    const offers = await GynCampaignSend.find({ patientPhone: { $in: D.phoneVariants(ep.patientPhone) }, status: 'sent' }).sort({ sentAt: -1 }).limit(5).lean();
    const camp = await GynCampaign.find({ _id: { $in: offers.map(o => o.campaignId).filter(isId) } }).select('title body clinicName').lean();
    res.json({ episode: ep, program: PROGRAMS[ep.program], stageLabel: stageLabel(ep.program, ep.stage), doctorName: doctor ? dr(doctor.name) : null, clinic,
      medications: meds, doses, todayLog, consults, unreadMessages: unread, recentAlerts: alerts, pregnancy: pregnancy(ep), anc: ancStatus(ep), nextPeriod: nextPeriod(ep),
      updates: offers.map(o => ({ at: o.sentAt, ...(camp.find(c => String(c._id) === o.campaignId) || {}) })).filter(u => u.body) });
  }));
  app.post(`${R}/enroll`, auth, wrap(async (req, res) => {
    if (await GynPatient.exists({ patientPhone: { $in: D.phoneVariants(req.user.phone) }, status: { $in: ['active', 'pending'] } })) return res.status(400).json({ message: 'You are already under a clinic\'s care on Gynae Care.' });
    if (req.body.consent !== true) return res.status(400).json({ message: 'Please read and accept the consent to continue.' });
    const clinic = isId(req.body.clinicId) ? await GynClinic.findOne({ _id: req.body.clinicId, ...LIVE, acceptingPatients: true }) : null;
    const doctor = clinic ? await D.Doctor.findOne({ _id: clinic.doctorId, status: 'verified' }) : null;
    if (!clinic || !doctor) return res.status(400).json({ message: 'Please choose a clinic from the list.' });
    const program = oneOf(req.body.program, PROGRAM_KEYS, 'gynae');
    const patient = await D.Patient.findOne({ phone: { $in: D.phoneVariants(req.user.phone) } });
    const ep = await GynPatient.create({
      patientPhone: req.user.phone, patientName: patient?.name || str(req.body.patientName, 80), age: num(req.body.age, 12, 80),
      doctorId: clinic.doctorId, clinicId: String(clinic._id), clinicName: clinic.clinicName, program, stage: firstStage(program), addedBy: 'patient',
      condition: str(req.body.condition, 300), lmpDate: dayOk(req.body.lmpDate), eddDate: dayOk(req.body.eddDate), lastPeriodStart: dayOk(req.body.lastPeriodStart), cycleLengthDays: num(req.body.cycleLengthDays, 18, 90),
      baselineWeightKg: num(req.body.weightKg, 25, 200), consent: { accepted: true, acceptedAt: new Date(), text: CONSENT_TEXT }, marketingOptIn: req.body.marketingOptIn === true,
      stageHistory: [{ stage: firstStage(program), changedAt: new Date(), by: 'patient' }]
    });
    if (program === 'antenatal') { const p = pregnancy(ep); if (p?.trimester) { ep.stage = trimesterStage(p.trimester); await ep.save(); } }
    fire(say('gyn_updates', doctor.phone, `🆕 *New patient request · ${clinic.clinicName}*\n\n${ep.patientName || 'A patient'} (${ep.patientPhone}) wants to join for ${PROGRAMS[program].label.toLowerCase()}.\n\nAccept: ${url('gynae-clinic.html')}\n\n- Biomexa Gynae Care`));
    res.json({ message: 'Request sent to the clinic. You can start daily check-ins right away.', episode: ep });
  }));
  app.patch(`${R}/me`, auth, withEp(async (req, res, ep) => {
    if (typeof req.body.marketingOptIn === 'boolean') ep.marketingOptIn = req.body.marketingOptIn;
    if (req.body.lastPeriodStart !== undefined) ep.lastPeriodStart = dayOk(req.body.lastPeriodStart) || ep.lastPeriodStart;
    if (req.body.cycleLengthDays !== undefined) ep.cycleLengthDays = num(req.body.cycleLengthDays, 18, 90) || ep.cycleLengthDays;
    ep.updatedAt = new Date(); await ep.save();
    if (req.body.marketingOptIn === true) await D.Patient.updateMany({ phone: { $in: D.phoneVariants(ep.patientPhone) } }, { adOptOut: false });
    res.json({ message: 'Saved.', episode: ep });
  }));
  app.post(`${R}/doses/:doseId/status`, auth, withEp(async (req, res, ep) => {
    const status = oneOf(req.body.status, ['taken', 'missed'], null);
    if (!status || !isId(req.params.doseId)) return res.status(400).json({ message: 'Invalid request.' });
    const dose = await GynDose.findOneAndUpdate({ _id: req.params.doseId, episodeId: String(ep._id) }, status === 'taken' ? { status, takenAt: new Date() } : { status }, { new: true });
    if (!dose) return res.status(404).json({ message: 'Dose not found.' });
    res.json({ message: status === 'taken' ? 'Marked as taken.' : 'Marked as missed.', dose });
  }));
  app.post(`${R}/logs`, auth, withEp(async (req, res, ep) => {
    const b = req.body || {};
    const vitals = { weightKg: num(b.weightKg, 25, 200), waistCm: num(b.waistCm, 40, 200), bpSystolic: num(b.bpSystolic, 60, 260), bpDiastolic: num(b.bpDiastolic, 30, 160), temperatureF: num(b.temperatureF, 90, 110), sugarFasting: num(b.sugarFasting, 30, 600), sugarPostMeal: num(b.sugarPostMeal, 30, 600) };
    if (!vitals.temperatureF && num(b.temperatureF, 30, 45)) vitals.temperatureF = +(Number(b.temperatureF) * 9 / 5 + 32).toFixed(1);
    const sent = k => b[k] !== undefined && b[k] !== null && String(b[k]).trim() !== '';
    const bad = [['weightKg', 'weight'], ['waistCm', 'waist'], ['bpSystolic', 'top BP number'], ['bpDiastolic', 'bottom BP number'], ['temperatureF', 'temperature'], ['sugarFasting', 'fasting sugar'], ['sugarPostMeal', 'after-meal sugar'], ['painScore', 'pain score']]
      .filter(([k]) => sent(k) && (k === 'painScore' ? num(b.painScore, 0, 10) : vitals[k]) === undefined).map(([, l]) => l);
    if (sent('bpSystolic') !== sent('bpDiastolic')) bad.push('BP (both numbers are needed, e.g. 120/80)');
    else if (vitals.bpSystolic && vitals.bpDiastolic >= vitals.bpSystolic) bad.push('BP (the top number should be higher)');
    if (bad.length) return res.status(400).json({ message: `Please check: ${bad.join(', ')}. Nothing was saved yet.` });
    const yes = k => b[k] === true;
    const symptoms = { painScore: num(b.painScore, 0, 10), bleeding: oneOf(b.bleeding, ['none', 'spotting', 'light', 'heavy'], undefined), discharge: oneOf(b.discharge, ['none', 'normal', 'smelly'], undefined),
      nausea: oneOf(b.nausea, ['none', 'mild', 'vomiting'], undefined), fetalMovement: oneOf(b.fetalMovement, ['normal', 'reduced', 'none'], undefined), swelling: oneOf(b.swelling, ['none', 'feet', 'face_hands'], undefined),
      headache: yes('headache') || undefined, visionBlur: yes('visionBlur') || undefined, leakingFluid: yes('leakingFluid') || undefined, breathlessness: yes('breathlessness') || undefined,
      urineBurning: yes('urineBurning') || undefined, hotFlushes: yes('hotFlushes') || undefined, periodToday: yes('periodToday') || undefined, mood: oneOf(b.mood, ['good', 'okay', 'low', 'very_low'], undefined) };
    for (const o of [vitals, symptoms]) for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
    if (!has(vitals) && !has(symptoms)) return res.status(400).json({ message: 'Please fill in at least one reading or symptom.' });
    const r = await saveCheckin(ep, vitals, symptoms, str(b.notes, 1000), 'web');
    res.json({ message: ADVICE[r.severity || 'none'], severity: r.severity, flags: r.flags, log: r.log });
  }));
  app.get(`${R}/logs`, auth, withEp(async (req, res, ep) => res.json(await GynDailyLog.find({ episodeId: String(ep._id) }).sort({ createdAt: -1 }).limit(60))));
  app.get(`${R}/progress`, auth, withEp(async (req, res, ep) => res.json(await buildProgress(ep))));
  app.post(`${R}/progress/whatsapp`, auth, withEp(async (req, res, ep) => {
    const open = D.whatsappWindowOpen ? await D.whatsappWindowOpen(ep.patientPhone).catch(() => false) : true;
    const waLink = `https://wa.me/${D.WA_NUMBER}?text=${encodeURIComponent('PROGRESS')}`;
    if (!open) return res.json({ waLink, message: 'Opening WhatsApp: tap Send and your update arrives in a few seconds.' });
    const r = await sendProgress(ep);
    res.json(r && r.success ? { message: 'Update sent to your WhatsApp.' } : { waLink, message: 'Opening WhatsApp: tap Send and your update arrives in a few seconds.' });
  }));
  app.post(`${R}/reports`, auth, withEp(async (req, res, ep) => {
    const files = (Array.isArray(req.body.files) ? req.body.files : []).filter(f => f && f.fileName && f.fileType && f.fileData);
    if (!files.length) return res.status(400).json({ message: 'Please attach at least one file.' });
    if (files.length > D.MAX_FILES_PER_UPLOAD) return res.status(400).json({ message: `Up to ${D.MAX_FILES_PER_UPLOAD} files per report.` });
    for (const f of files) {
      if (!D.ALLOWED_DOCUMENT_TYPES.includes(f.fileType)) return res.status(400).json({ message: `"${f.fileName}": only JPG, PNG, WEBP or PDF files are supported.` });
      if (String(f.fileData).length > D.MAX_DOCUMENT_BASE64_LENGTH) return res.status(400).json({ message: `"${f.fileName}" is too large. Please keep each file under 5MB.` });
    }
    const category = oneOf(req.body.category, Object.keys(REPORT_CATEGORIES), 'other');
    const report = await GynReport.create({ episodeId: String(ep._id), patientPhone: ep.patientPhone, doctorId: ep.doctorId, category, title: str(req.body.title, 120) || REPORT_CATEGORIES[category], reportDate: dayOk(req.body.reportDate),
      files: files.map(f => ({ fileName: str(f.fileName, 150), fileType: f.fileType, fileData: f.fileData })), patientNote: str(req.body.note, 1000) });
    fire(runReportAI(report._id, { notify: true }));
    const doctor = await doctorOf(ep);
    if (doctor) fire(say('gyn_updates', doctor.phone, `📄 New report from ${ep.patientName || ep.patientPhone}: ${report.title}.\nReview it: ${url('gynae-clinic.html')}`));
    res.json({ message: 'Report uploaded. Your doctor will review it, and a quick AI reading will appear in a minute.', report: { ...report.toObject(), files: report.files.map(f => ({ fileName: f.fileName, fileType: f.fileType })) } });
  }));
  app.get(`${R}/reports`, auth, withEp(async (req, res, ep) => res.json(await GynReport.find({ episodeId: String(ep._id) }).select('-files.fileData').sort({ uploadedAt: -1 }).limit(50))));
  app.get(`${R}/reports/:rid/file/:idx`, auth, withEp(async (req, res, ep) => {
    const r = isId(req.params.rid) ? await GynReport.findOne({ _id: req.params.rid, episodeId: String(ep._id) }) : null;
    const f = r?.files?.[Number(req.params.idx)]; if (!f) return res.status(404).json({ message: 'File not found.' });
    res.json({ fileName: f.fileName, fileType: f.fileType, fileData: f.fileData });
  }));
  app.get(`${R}/consults`, auth, withEp(async (req, res, ep) => res.json(await GynConsult.find({ episodeId: String(ep._id) }).sort({ createdAt: -1 }).limit(30))));
  app.post(`${R}/consults`, auth, withEp(async (req, res, ep) => {
    if (await GynConsult.countDocuments({ episodeId: String(ep._id), status: 'requested' }) >= 2) return res.status(400).json({ message: 'You already have follow-up requests waiting for the clinic.' });
    const c = await GynConsult.create({ episodeId: String(ep._id), patientPhone: ep.patientPhone, doctorId: ep.doctorId, requestedBy: 'patient', mode: oneOf(req.body.mode, ['video', 'audio', 'chat'], 'video'), reason: str(req.body.reason, 600) || 'Follow-up', preferredSlot: str(req.body.preferredSlot, 120) });
    const doctor = await doctorOf(ep);
    if (doctor) fire(say('gyn_care', doctor.phone, `📅 ${ep.patientName || ep.patientPhone} asked for a ${c.mode} follow-up${c.preferredSlot ? ` (${c.preferredSlot})` : ''}: ${c.reason}\nSchedule it: ${url('gynae-clinic.html')}`));
    res.json({ message: 'Follow-up requested. The clinic will confirm a time.', consult: c });
  }));
  app.post(`${R}/consults/:cid/cancel`, auth, withEp(async (req, res, ep) => {
    const c = isId(req.params.cid) ? await GynConsult.findOneAndUpdate({ _id: req.params.cid, episodeId: String(ep._id), status: { $in: ['requested', 'scheduled'] } }, { status: 'cancelled' }, { new: true }) : null;
    if (!c) return res.status(404).json({ message: 'Follow-up not found.' });
    res.json({ message: 'Follow-up cancelled.', consult: c });
  }));
  app.get(`${R}/messages`, auth, withEp(async (req, res, ep) => {
    const msgs = await GynMessage.find({ episodeId: String(ep._id) }).sort({ createdAt: -1 }).limit(100);
    await GynMessage.updateMany({ episodeId: String(ep._id), from: 'doctor', readByOther: false }, { readByOther: true });
    res.json(msgs.reverse());
  }));
  app.post(`${R}/messages`, auth, withEp(async (req, res, ep) => {
    const text = str(req.body.text, 2000); if (!text) return res.status(400).json({ message: 'Message is empty.' });
    const m = await GynMessage.create({ episodeId: String(ep._id), from: 'patient', senderName: ep.patientName, text });
    const doctor = await doctorOf(ep);
    if (doctor) fire(say('gyn_updates', doctor.phone, `💬 Message from ${ep.patientName || ep.patientPhone}: "${text.slice(0, 200)}"\nReply: ${url('gynae-clinic.html')}`));
    res.json(m);
  }));

  // ---------- clinic (gynaecologist) ----------
  app.get(`${C}/profile`, doctorAuth, wrap(async (req, res) => {
    const [clinic, doctor] = await Promise.all([GynClinic.findOne({ doctorId: String(req.doctor.id) }), D.Doctor.findById(req.doctor.id).select('name phone specialty')]);
    res.json({ clinic, doctor, inviteUrl: clinic?.code ? url(`gynae-auth.html?clinic=${clinic.code}`) : null });
  }));
  app.put(`${C}/profile`, doctorAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const clinicName = str(b.clinicName, 120); if (!clinicName) return res.status(400).json({ message: 'Please enter your clinic name.' });
    const meet = normaliseMeetLink(b.meetLink); if (meet === null) return res.status(400).json({ message: 'Please paste a Google Meet link, like https://meet.google.com/abc-defg-hij' });
    const services = (Array.isArray(b.services) ? b.services : []).filter(s => PROGRAMS[s]);
    const isNew = !(await GynClinic.exists({ doctorId: String(req.doctor.id) }));
    const set = { clinicName, city: str(b.city, 80), address: str(b.address, 300), timings: str(b.timings, 120), phone: str(b.clinicPhone, 20), registrationNumber: str(b.registrationNumber, 60), about: str(b.about, 800), services: services.length ? services : PROGRAM_KEYS, acceptingPatients: b.acceptingPatients !== false, meetLink: meet || undefined };
    if (b.automations && typeof b.automations === 'object') for (const k of ['careReminders', 'weeklyUpdate', 'monthlyTip', 'recall']) if (typeof b.automations[k] === 'boolean') set[`automations.${k}`] = b.automations[k];
    const clinic = await GynClinic.findOneAndUpdate({ doctorId: String(req.doctor.id) }, { $set: set, $setOnInsert: isNew ? { status: 'pending', submittedAt: new Date(), code: await newClinicCode() } : {} }, { new: true, upsert: true, setDefaultsOnInsert: true });
    if (isNew) { notifyClinicRequest(clinic, await D.Doctor.findById(req.doctor.id).select('name phone licenseNumber')); return res.json({ message: 'Clinic saved and sent to Biomexa for approval. You can add patients once it is approved.', clinic }); }
    await GynPatient.updateMany({ clinicId: String(clinic._id) }, { clinicName: clinic.clinicName });
    res.json({ message: 'Clinic profile saved.', clinic });
  }));
  app.get(`${C}/overview`, doctorAuth, wrap(async (req, res) => {
    const clinic = await GynClinic.findOne({ doctorId: String(req.doctor.id) });
    if (!clinic) return res.json({ clinic: null });
    const doctorId = String(req.doctor.id), cid = String(clinic._id), t = today();
    const active = await GynPatient.find({ clinicId: cid, status: 'active' }).select('_id program nextVisitDate lmpDate eddDate').lean();
    const [pending, openAlerts, reports, requests, checked, optedIn] = await Promise.all([
      GynPatient.countDocuments({ clinicId: cid, status: 'pending' }), GynAlert.countDocuments({ doctorId, acknowledged: false }), GynReport.countDocuments({ doctorId, reviewStatus: 'awaiting_review' }),
      GynConsult.countDocuments({ doctorId, status: 'requested' }), GynDailyLog.distinct('episodeId', { episodeId: { $in: active.map(a => String(a._id)) }, logDate: t }), GynPatient.countDocuments({ clinicId: cid, marketingOptIn: true })
    ]);
    const byProgram = Object.fromEntries(PROGRAM_KEYS.map(k => [k, active.filter(a => a.program === k).length]));
    res.json({ clinic, active: active.length, byProgram, pending, openAlerts, reportsAwaiting: reports, consultRequests: requests, checkedInToday: checked.length, visitsToday: active.filter(a => a.nextVisitDate === t).length, marketingReach: optedIn });
  }));
  app.get(`${C}/patients`, doctorAuth, wrap(async (req, res) => {
    const clinic = await clinicOf(req), status = oneOf(req.query.status, ['pending', 'active', 'completed', 'declined', 'all'], 'all');
    const q = { clinicId: String(clinic._id) }; if (status !== 'all') q.status = status;
    if (PROGRAMS[req.query.program]) q.program = req.query.program;
    const eps = await GynPatient.find(q).sort({ updatedAt: -1 }).limit(500).lean();
    const ids = eps.map(e => String(e._id));
    const agg = (Model, match) => Model.aggregate([{ $match: { episodeId: { $in: ids }, ...match } }, { $group: { _id: '$episodeId', n: { $sum: 1 } } }]).then(a => Object.fromEntries(a.map(x => [x._id, x.n])));
    const [al, rp, un] = await Promise.all([agg(GynAlert, { acknowledged: false }), agg(GynReport, { reviewStatus: 'awaiting_review' }), agg(GynMessage, { from: 'patient', readByOther: false })]);
    const rank = e => (e.status === 'pending' ? 10 : 0) + (al[String(e._id)] ? 5 + (RANK[e.riskLevel] || 0) : 0) + (e.highRisk ? 1 : 0);
    res.json(eps.map(e => ({ ...e, programLabel: PROGRAMS[e.program]?.short, stageLabel: stageLabel(e.program, e.stage), pregnancy: pregnancy(e), openAlerts: al[String(e._id)] || 0, reportsAwaiting: rp[String(e._id)] || 0, unreadMessages: un[String(e._id)] || 0 })).sort((a, b) => rank(b) - rank(a)));
  }));
  // Clinic adds a patient directly: creates her Biomexa account if needed and starts her care.
  app.post(`${C}/patients`, doctorAuth, wrap(async (req, res) => {
    const clinic = await clinicOf(req);
    if (clinic.status !== 'approved') return res.status(400).json({ message: 'You can add patients once Biomexa approves your clinic.' });
    const b = req.body || {}, name = str(b.name, 80), phone = D.normalizePhone(b.phone || '');
    if (!name || !/^\+\d{11,15}$/.test(phone)) return res.status(400).json({ message: 'Please enter the patient\'s name and a valid 10-digit WhatsApp number.' });
    if (b.consent !== true) return res.status(400).json({ message: 'Please confirm the patient agreed to be followed up on Biomexa and WhatsApp.' });
    const program = oneOf(b.program, PROGRAM_KEYS, 'gynae');
    if (await GynPatient.exists({ patientPhone: { $in: D.phoneVariants(phone) }, status: { $in: ['active', 'pending'] } })) return res.status(409).json({ message: 'This patient is already under a clinic\'s care on Gynae Care.' });
    let account = await D.findAccountByPhone('patient', phone), created = false;
    if (!account) { account = await D.Patient.create({ name, phone, gender: 'female', password: await D.bcrypt.hash(crypto.randomBytes(12).toString('hex'), 10) }); created = true; }
    const ep = await GynPatient.create({ patientPhone: account.phone, patientName: name, age: num(b.age, 12, 80), doctorId: clinic.doctorId, clinicId: String(clinic._id), clinicName: clinic.clinicName,
      program, stage: firstStage(program), status: 'active', addedBy: 'clinic', condition: str(b.condition, 300), lmpDate: dayOk(b.lmpDate), eddDate: dayOk(b.eddDate), lastPeriodStart: dayOk(b.lastPeriodStart), cycleLengthDays: num(b.cycleLengthDays, 18, 90),
      nextVisitDate: dayOk(b.nextVisitDate), highRisk: b.highRisk === true, highRiskReason: str(b.highRiskReason, 200), consent: { accepted: true, acceptedAt: new Date(), text: `${CONSENT_TEXT} (agreed in clinic, recorded by the doctor)` },
      stageHistory: [{ stage: firstStage(program), changedAt: new Date(), by: 'clinic' }] });
    if (program === 'antenatal') { const p = pregnancy(ep); if (p?.trimester) { ep.stage = trimesterStage(p.trimester); await ep.save(); } }
    const doctor = await D.Doctor.findById(clinic.doctorId).select('name');
    const preg = pregnancy(ep);
    fire(say('gyn_updates', ep.patientPhone, `🩷 *Welcome to ${clinic.clinicName}'s care on Biomexa, ${firstName(name)}!*\n\n${dr(doctor?.name)} will follow your ${PROGRAMS[program].label.toLowerCase()} between visits.${preg?.label ? ` You are ${preg.label} pregnant (due ${fmtDay(preg.edd)}).` : ''}\n\nYou'll get medicine reminders and visit reminders here. Reply *CHECKIN* any time to tell your doctor how you feel.\n\nOpen your portal: ${url('gynae-auth.html')}${created ? '\n(First time? Tap "Forgot password" there to set your password using this WhatsApp number.)' : ''}\n\nReply *STOP* if you don't want these messages.\n- Biomexa Gynae Care`));
    res.json({ message: `${name} added. She'll get a WhatsApp welcome.`, episode: ep, accountCreated: created });
  }));
  app.get(`${C}/patients/:id`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep) return res.status(404).json({ message: 'Patient not found.' });
    const id = String(ep._id);
    const [meds, doses, logs, reports, consults, alerts] = await Promise.all([
      GynMedication.find({ episodeId: id }).sort({ active: -1, createdAt: 1 }), GynDose.find({ episodeId: id, scheduledAt: { $gte: new Date(Date.now() - 14 * 864e5), $lte: new Date(Date.now() + 864e5) } }).sort({ scheduledAt: -1 }),
      GynDailyLog.find({ episodeId: id }).sort({ createdAt: -1 }).limit(60), GynReport.find({ episodeId: id }).select('-files.fileData').sort({ uploadedAt: -1 }),
      GynConsult.find({ episodeId: id }).sort({ createdAt: -1 }).limit(20), GynAlert.find({ episodeId: id }).sort({ createdAt: -1 }).limit(30)
    ]);
    res.json({ episode: ep, program: PROGRAMS[ep.program], stageLabel: stageLabel(ep.program, ep.stage), pregnancy: pregnancy(ep), anc: ancStatus(ep), nextPeriod: nextPeriod(ep), medications: meds, doses, logs, reports, consults, alerts });
  }));
  app.post(`${C}/patients/:id/:decision(accept|decline)`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep) return res.status(404).json({ message: 'Patient not found.' });
    if (ep.status !== 'pending') return res.status(400).json({ message: 'This request was already handled.' });
    ep.status = req.params.decision === 'accept' ? 'active' : 'declined'; ep.updatedAt = new Date(); await ep.save();
    fire(say('gyn_updates', ep.patientPhone, ep.status === 'active' ? `✅ *${ep.clinicName} accepted you, ${firstName(ep.patientName)}!*\n\nYour doctor will now follow your care between visits. Reply *CHECKIN* any time to tell them how you feel.\n\n${url('gynae.html')}\n- Biomexa Gynae Care` : `${ep.clinicName} could not take your request right now. You can choose another clinic: ${url('gynae.html')}`));
    res.json({ message: ep.status === 'active' ? 'Patient accepted.' : 'Request declined.', episode: ep });
  }));
  app.patch(`${C}/patients/:id`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep) return res.status(404).json({ message: 'Patient not found.' });
    const b = req.body || {}, changes = [];
    if (b.program && PROGRAMS[b.program] && b.program !== ep.program) { ep.program = b.program; ep.stage = firstStage(b.program); changes.push(`care type: ${PROGRAMS[b.program].label}`); }
    if (b.stage && PROGRAMS[ep.program].stages.some(s => s.key === b.stage) && b.stage !== ep.stage) { ep.stage = b.stage; ep.stageHistory.push({ stage: b.stage, changedAt: new Date(), by: 'doctor' }); changes.push(`stage: ${stageLabel(ep.program, b.stage)}`); if (b.stage === 'closed') ep.status = 'completed'; }
    for (const k of ['lmpDate', 'eddDate', 'lastPeriodStart', 'nextVisitDate']) if (b[k] !== undefined) { const v = b[k] === '' ? undefined : dayOk(b[k]); if (b[k] === '' || v) { if (k === 'nextVisitDate' && v && v !== ep.nextVisitDate) changes.push(`next visit: ${fmtDay(v)}`); ep[k] = v; } }
    for (const [k, n] of [['planNotes', 1500], ['nextVisitNote', 200], ['condition', 300], ['outcome', 200], ['highRiskReason', 200]]) if (b[k] !== undefined) { if (k === 'planNotes' && (b[k] || '') !== (ep.planNotes || '')) changes.push('care plan updated'); ep[k] = str(b[k], n); }
    if (typeof b.highRisk === 'boolean') ep.highRisk = b.highRisk;
    if (b.cycleLengthDays !== undefined) ep.cycleLengthDays = num(b.cycleLengthDays, 18, 90);
    if (b.status && ['active', 'completed'].includes(b.status)) ep.status = b.status;
    if (Array.isArray(b.ancDone)) ep.ancDone = b.ancDone.filter(k => ANC_SCHEDULE.some(a => a.key === k)).map(k => (ep.ancDone || []).find(a => a.key === k) || { key: k, doneAt: new Date() });
    ep.updatedAt = new Date(); await ep.save();
    if (changes.length && b.notify !== false) fire(say('gyn_updates', ep.patientPhone, `📝 *Update from ${ep.clinicName}*\n\n${changes.map(c => '• ' + c[0].toUpperCase() + c.slice(1)).join('\n')}${ep.planNotes && changes.includes('care plan updated') ? `\n\n*Your plan:* ${ep.planNotes.slice(0, 600)}` : ''}\n\n${url('gynae.html')}\n- Biomexa Gynae Care`));
    res.json({ message: 'Saved.', episode: ep });
  }));
  app.get(`${C}/patients/:id/progress`, doctorAuth, wrap(async (req, res) => { const ep = await doctorEpisode(req); if (!ep) return res.status(404).json({ message: 'Patient not found.' }); res.json(await buildProgress(ep)); }));
  app.post(`${C}/patients/:id/ai-summary`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep) return res.status(404).json({ message: 'Patient not found.' });
    const s = await aiSummary(ep);
    await GynPatient.updateOne({ _id: ep._id }, { aiSummary: { text: s.text, at: new Date(), source: s.source } });
    res.json({ summary: s.text, source: s.source, at: new Date() });
  }));
  app.post(`${C}/patients/:id/checkin-request`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep || ep.status !== 'active') return res.status(404).json({ message: 'Patient not found.' });
    const r = await sendCheckinPrompt(ep);
    if (r && r.success) return res.json({ message: `Check-in request sent to ${firstName(ep.patientName)} on WhatsApp.` });
    if (r && r.off) return res.json({ message: 'Daily check-in messages are switched off in Admin → Messages.' });
    if (!(r && r.queued)) return res.json({ message: 'WhatsApp did not accept the message just now. Please try again in a minute.' });
    res.json({ queued: true, message: `Queued for ${firstName(ep.patientName)}. Biomexa's check-in template is waiting for WhatsApp's approval; it goes out automatically the moment it's approved.` });
  }));
  app.post(`${C}/patients/:id/medications`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep) return res.status(404).json({ message: 'Patient not found.' });
    const name = str(req.body.name, 100); if (!name) return res.status(400).json({ message: 'Please enter the medicine name.' });
    const times = (Array.isArray(req.body.times) ? req.body.times : String(req.body.times || '').split(',')).map(x => String(x).trim()).filter(x => /^([01]\d|2[0-3]):[0-5]\d$/.test(x)).slice(0, 6);
    if (!times.length) return res.status(400).json({ message: 'Please add at least one time, like 08:00.' });
    const med = await GynMedication.create({ episodeId: String(ep._id), patientPhone: ep.patientPhone, name, dosage: str(req.body.dosage, 80), route: oneOf(req.body.route, ['oral', 'injection', 'vaginal', 'topical', 'other'], 'oral'), times, startDate: dayOk(req.body.startDate) || today(), endDate: dayOk(req.body.endDate), instructions: str(req.body.instructions, 300) });
    await generateDosesFor(med);
    fire(say('gyn_updates', ep.patientPhone, `💊 *New medicine from ${ep.clinicName}*\n\n${med.name}${med.dosage ? ` · ${med.dosage}` : ''}\n⏰ ${times.join(', ')}${med.endDate ? ` until ${fmtDay(med.endDate)}` : ''}${med.instructions ? `\n${med.instructions}` : ''}\n\nWe'll remind you here at each time. Tap *Taken* when you take it.\n- Biomexa Gynae Care`));
    res.json({ message: 'Medicine added. Reminders start at the next time.', medication: med });
  }));
  app.delete(`${C}/patients/:id/medications/:mid`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep || !isId(req.params.mid)) return res.status(404).json({ message: 'Not found.' });
    const med = await GynMedication.findOneAndUpdate({ _id: req.params.mid, episodeId: String(ep._id) }, { active: false }, { new: true });
    if (!med) return res.status(404).json({ message: 'Medicine not found.' });
    await GynDose.deleteMany({ medicationId: String(med._id), status: 'pending', scheduledAt: { $gt: new Date() } });
    res.json({ message: 'Medicine stopped. No more reminders for it.' });
  }));
  app.get(`${C}/reports`, doctorAuth, wrap(async (req, res) => res.json(await GynReport.find({ doctorId: String(req.doctor.id), reviewStatus: 'awaiting_review' }).select('-files.fileData').sort({ uploadedAt: -1 }).limit(100))));
  app.get(`${C}/reports/:rid/file/:idx`, doctorAuth, wrap(async (req, res) => {
    const r = isId(req.params.rid) ? await GynReport.findOne({ _id: req.params.rid, doctorId: String(req.doctor.id) }) : null;
    const f = r?.files?.[Number(req.params.idx)]; if (!f) return res.status(404).json({ message: 'File not found.' });
    res.json({ fileName: f.fileName, fileType: f.fileType, fileData: f.fileData });
  }));
  app.post(`${C}/reports/:rid/reread`, doctorAuth, wrap(async (req, res) => {
    const r = isId(req.params.rid) ? await GynReport.findOne({ _id: req.params.rid, doctorId: String(req.doctor.id) }).select('aiStatus aiStartedAt') : null;
    if (!r) return res.status(404).json({ message: 'Report not found.' });
    if (r.aiStatus === 'running' && Date.now() - new Date(r.aiStartedAt) < 60e3) return res.json({ message: 'The AI is reading it now. It usually takes under a minute.' });
    await GynReport.updateOne({ _id: r._id }, { aiStatus: 'pending', aiAttempts: 0 });
    fire(runReportAI(r._id, { force: true }));
    res.json({ message: 'Reading the report again. This usually takes under a minute.' });
  }));
  app.patch(`${C}/reports/:rid/review`, doctorAuth, wrap(async (req, res) => {
    const r = isId(req.params.rid) ? await GynReport.findOne({ _id: req.params.rid, doctorId: String(req.doctor.id) }) : null;
    if (!r) return res.status(404).json({ message: 'Report not found.' });
    const findings = str(req.body.doctorFindings, 2000); if (!findings) return res.status(400).json({ message: 'Please write your findings for the patient.' });
    const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    if (Array.isArray(req.body.results)) r.results = req.body.results.slice(0, 60).map(x => ({ name: clip(x?.name, 100), value: clip(x?.value, 60), unit: clip(x?.unit, 30), refRange: clip(x?.refRange, 120), flag: ['high', 'low', 'abnormal', 'normal'].includes(x?.flag) ? x.flag : '' })).filter(x => x.name && x.value);
    Object.assign(r, { doctorFindings: findings, doctorAdvice: str(req.body.doctorAdvice, 2000), needsFollowUp: req.body.needsFollowUp === true, reviewStatus: 'reviewed', reviewedAt: new Date(), resultsSource: Array.isArray(req.body.results) ? 'doctor' : r.resultsSource });
    await r.save();
    const ep = isId(r.episodeId) ? await GynPatient.findById(r.episodeId) : null, doctor = await D.Doctor.findById(req.doctor.id).select('name');
    const lines = (r.results || []).slice(0, 10).map(x => `${x.flag === 'high' ? '⬆️' : x.flag === 'low' ? '⬇️' : x.flag === 'abnormal' ? '⚠️' : '•'} ${x.name}: ${x.value}${x.unit ? ' ' + x.unit : ''}`);
    fire(say('gyn_updates', r.patientPhone, `🩺 *Your report has been reviewed*\n${r.title}${lines.length ? `\n\n*Results:*\n${lines.join('\n')}` : ''}\n\n*Findings:* ${findings}${r.doctorAdvice ? `\n*Advice:* ${r.doctorAdvice}` : ''}${r.needsFollowUp ? '\n\nYour doctor would like to see you. Please book a follow-up.' : ''}\n\n- ${dr(doctor?.name)}, ${ep?.clinicName || ''}`));
    res.json({ message: 'Review saved and sent to the patient.', report: { ...r.toObject(), files: r.files.map(f => ({ fileName: f.fileName, fileType: f.fileType })) } });
  }));
  app.post(`${C}/patients/:id/consults`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep) return res.status(404).json({ message: 'Patient not found.' });
    const clinic = await clinicOf(req);
    const at = new Date(req.body.scheduledAt); if (isNaN(at) || at < new Date(Date.now() - 5 * 60e3)) return res.status(400).json({ message: 'Please choose a future date and time.' });
    const mode = oneOf(req.body.mode, ['video', 'audio', 'chat'], 'video');
    let link;
    if (mode !== 'chat') { link = normaliseMeetLink(req.body.meetingLink); if (link === null) return res.status(400).json({ message: 'Please paste a Google Meet link, like https://meet.google.com/abc-defg-hij' }); link = link || clinic.meetLink; if (!link) return res.status(400).json({ message: 'Add a Google Meet link: tap "Create Google Meet", copy the link and paste it here (or save your Meet room in your clinic profile).' }); }
    const fields = { scheduledAt: at, mode, durationMin: num(req.body.durationMin, 5, 120) || 15, status: 'scheduled', meetingLink: mode === 'chat' ? undefined : link, remindersSent: [] };
    let c = isId(req.body.consultId) ? await GynConsult.findOneAndUpdate({ _id: req.body.consultId, episodeId: String(ep._id) }, fields, { new: true }) : null;
    if (!c) c = await GynConsult.create({ episodeId: String(ep._id), patientPhone: ep.patientPhone, doctorId: ep.doctorId, requestedBy: 'doctor', reason: str(req.body.reason, 600) || 'Follow-up', ...fields });
    fire(say('gyn_care', ep.patientPhone, `📅 *Follow-up booked with ${ep.clinicName}*\n${fmtWhen(at)} · ${mode}\n${c.reason ? `\n${c.reason}\n` : ''}\n${mode === 'chat' ? `It will happen in your messages: ${url('gynae.html')}` : `Join on Google Meet: ${link}${mode === 'audio' ? ' (you can keep your camera off)' : ''}`}\n\nWe'll remind you 15 minutes before.\n- Biomexa Gynae Care`));
    res.json({ message: 'Follow-up scheduled and sent to the patient.', consult: c });
  }));
  app.patch(`${C}/consults/:cid`, doctorAuth, wrap(async (req, res) => {
    const c = isId(req.params.cid) ? await GynConsult.findOne({ _id: req.params.cid, doctorId: String(req.doctor.id) }) : null;
    if (!c) return res.status(404).json({ message: 'Follow-up not found.' });
    if (req.body.status && ['completed', 'cancelled'].includes(req.body.status)) c.status = req.body.status;
    if (req.body.doctorSummary !== undefined) c.doctorSummary = str(req.body.doctorSummary, 2000);
    await c.save(); res.json({ message: 'Saved.', consult: c });
  }));
  app.get(`${C}/patients/:id/messages`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep) return res.status(404).json({ message: 'Patient not found.' });
    const msgs = await GynMessage.find({ episodeId: String(ep._id) }).sort({ createdAt: -1 }).limit(100);
    await GynMessage.updateMany({ episodeId: String(ep._id), from: 'patient', readByOther: false }, { readByOther: true });
    res.json(msgs.reverse());
  }));
  app.post(`${C}/patients/:id/messages`, doctorAuth, wrap(async (req, res) => {
    const ep = await doctorEpisode(req); if (!ep) return res.status(404).json({ message: 'Patient not found.' });
    const text = str(req.body.text, 2000); if (!text) return res.status(400).json({ message: 'Message is empty.' });
    const doctor = await D.Doctor.findById(req.doctor.id).select('name');
    const m = await GynMessage.create({ episodeId: String(ep._id), from: 'doctor', senderName: dr(doctor?.name), text });
    fire(say('gyn_updates', ep.patientPhone, `💬 *${dr(doctor?.name)}, ${ep.clinicName}:*\n${text}\n\nReply in your portal: ${url('gynae.html')}`));
    res.json(m);
  }));
  app.get(`${C}/alerts`, doctorAuth, wrap(async (req, res) => res.json(await GynAlert.find({ doctorId: String(req.doctor.id), acknowledged: false }).sort({ createdAt: -1 }).limit(100))));
  app.patch(`${C}/alerts/:aid/ack`, doctorAuth, wrap(async (req, res) => {
    const a = isId(req.params.aid) ? await GynAlert.findOneAndUpdate({ _id: req.params.aid, doctorId: String(req.doctor.id) }, { acknowledged: true, acknowledgedAt: new Date() }, { new: true }) : null;
    if (!a) return res.status(404).json({ message: 'Alert not found.' });
    if (!(await GynAlert.exists({ episodeId: a.episodeId, acknowledged: false }))) await GynPatient.updateOne({ _id: a.episodeId }, { riskLevel: 'normal' });
    res.json({ message: 'Marked as seen.' });
  }));

  // Campaigns
  app.get(`${C}/campaigns`, doctorAuth, wrap(async (req, res) => {
    const clinic = await clinicOf(req);
    const [list, reach] = await Promise.all([GynCampaign.find({ clinicId: String(clinic._id) }).sort({ createdAt: -1 }).limit(60).lean(), audienceFor(clinic, {})]);
    res.json({ campaigns: list, reach: reach.list.length, optedOut: reach.optedOut, templateReady: !!D.gynPromoTemplateReady });
  }));
  app.post(`${C}/campaigns/audience`, doctorAuth, wrap(async (req, res) => {
    const clinic = await clinicOf(req);
    const a = await audienceFor(clinic, { programs: (req.body.programs || []).filter(p => PROGRAMS[p]), statuses: (req.body.statuses || []).filter(s => ['active', 'completed'].includes(s)) });
    res.json({ count: a.list.length });
  }));
  app.post(`${C}/campaigns/draft`, doctorAuth, wrap(async (req, res) => {
    const clinic = await clinicOf(req);
    const goal = str(req.body.goal, 400); if (!goal) return res.status(400).json({ message: 'Tell us what the message is about, e.g. "free PCOS check-up camp on Sunday".' });
    const prompt = `Write a short, warm WhatsApp message from a gynaecology clinic in India to its own patients. Clinic: ${clinic.clinicName}, ${clinic.city || ''}${clinic.timings ? `, timings ${clinic.timings}` : ''}${clinic.phone ? `, phone ${clinic.phone}` : ''}. Topic: ${goal}. Rules: plain English (a few Hindi words are fine), 40–80 words, no medical claims or guarantees, no prices unless given in the topic, no emojis except at most one, end with how to book or reply. Return JSON only: {"title": "up to 6 words", "body": "the message"}.`;
    if (D.aiText) {
      const r = await D.aiText(prompt).catch(() => null);
      if (r && r.ok && r.text) { const m = r.text.match(/\{[\s\S]*\}/); try { const j = JSON.parse(m ? m[0] : r.text); if (j.body) return res.json({ title: String(j.title || '').slice(0, 80), body: String(j.body).slice(0, 900), source: 'ai' }); } catch {} return res.json({ title: '', body: r.text.slice(0, 900), source: 'ai' }); }
    }
    res.json({ title: goal.split(/\s+/).slice(0, 6).join(' '), body: `${clinic.clinicName} update: ${goal}.${clinic.timings ? ` Clinic timings: ${clinic.timings}.` : ''} Reply here or call ${clinic.phone || 'the clinic'} to book your visit.`, source: 'template' });
  }));
  app.post(`${C}/campaigns`, doctorAuth, wrap(async (req, res) => {
    const clinic = await clinicOf(req);
    if (clinic.status !== 'approved') return res.status(400).json({ message: 'You can send campaigns once Biomexa approves your clinic.' });
    const body = str(req.body.body, 900); if (!body) return res.status(400).json({ message: 'Please write the message.' });
    const at = req.body.scheduledAt ? new Date(req.body.scheduledAt) : new Date();
    if (isNaN(at)) return res.status(400).json({ message: 'Please choose a valid date and time.' });
    if (await GynCampaign.countDocuments({ clinicId: String(clinic._id), kind: 'campaign', createdAt: { $gte: new Date(Date.now() - 7 * 864e5) } }) >= 3) return res.status(429).json({ message: 'Up to 3 campaigns a week, so patients aren\'t overwhelmed and your WhatsApp number stays in good standing.' });
    const c = await GynCampaign.create({ clinicId: String(clinic._id), doctorId: clinic.doctorId, clinicName: clinic.clinicName, kind: 'campaign', title: str(req.body.title, 80), body,
      audience: { programs: (req.body.programs || []).filter(p => PROGRAMS[p]), statuses: (req.body.statuses || []).filter(s => ['active', 'completed'].includes(s)) }, scheduledAt: at, status: 'scheduled' });
    res.json({ message: at > new Date(Date.now() + 60e3) ? `Scheduled for ${fmtWhen(at)}.` : 'Sending now. It goes out in small batches between 9 AM and 8 PM.', campaign: c });
  }));
  app.post(`${C}/campaigns/:cid/cancel`, doctorAuth, wrap(async (req, res) => {
    const clinic = await clinicOf(req);
    const c = isId(req.params.cid) ? await GynCampaign.findOneAndUpdate({ _id: req.params.cid, clinicId: String(clinic._id), status: 'scheduled' }, { status: 'cancelled' }, { new: true }) : null;
    if (!c) return res.status(400).json({ message: 'Only campaigns that have not started can be cancelled.' });
    res.json({ message: 'Campaign cancelled.' });
  }));
  app.get(`${C}/campaigns/:cid/sends`, doctorAuth, wrap(async (req, res) => {
    const clinic = await clinicOf(req);
    const c = isId(req.params.cid) ? await GynCampaign.findOne({ _id: req.params.cid, clinicId: String(clinic._id) }) : null;
    if (!c) return res.status(404).json({ message: 'Campaign not found.' });
    res.json(await GynCampaignSend.find({ campaignId: String(c._id) }).sort({ status: 1 }).limit(500).lean());
  }));

  if (!deps.disableScheduler) {
    let busy = false;
    setInterval(() => { if (busy) return; busy = true; gynTick().catch(err => console.error('❌ Gynae tick:', err.message)).finally(() => { busy = false; }); }, 60e3);
  }
  console.log('🩷 Biomexa Gynae Care module mounted at /api/gyn');
}

function notifyClinicRequest(clinic, doctor) {
  if (!D.notifyAdmin) return;
  const dn = String(doctor?.name || '').replace(/^dr\.?\s+/i, '');
  D.notifyAdmin(`🩷 New gynae clinic request: ${clinic.clinicName}`,
    `🩷 *New Gynae Care clinic request*\n\n${clinic.clinicName}${clinic.city ? ', ' + clinic.city : ''}\nDr. ${dn} · ${doctor?.phone || ''}\nMedical reg. no.: ${doctor?.licenseNumber || '—'}\n\nApprove or reject it in the admin portal:\n${url('admin.html#gynClinicsPanel')}`).catch(err => console.log('⚠️ Admin notify failed:', err.message));
}

// ---------- WhatsApp replies (called from the shared MSG91 webhook) ----------
async function handleWhatsAppReply({ phone, convo, buttonText, freeText }) {
  const text = String(buttonText || freeText || '').trim();
  const clear = () => convo && D.ConversationState.findOneAndUpdate({ patientPhone: convo.patientPhone }, { state: null, doseId: null, updatedAt: new Date() });
  if (/^\s*hi\s+biomexa\s+gyn/i.test(text)) {
    const ep = await activeEpisode(phone);
    await say('replies', phone, ep ? `✅ Hi ${firstName(ep.patientName)}! WhatsApp updates from ${ep.clinicName} are on.\n\nYou'll get medicine and visit reminders here. Reply *CHECKIN* any time to tell your doctor how you feel, or *PROGRESS* for your update.\n\n- Biomexa Gynae Care` : `👋 Hi from Biomexa Gynae Care! Join your gynaecologist's clinic to start: ${url('gynae-auth.html')}`);
    return true;
  }
  if (/^(check\s*-?\s*in|checkin|log|progress|summary|my progress|period|period started|period started today)$/i.test(text)) {
    const ep = await activeEpisode(phone); if (!ep) return false;
    if (/^period/i.test(text)) { const r = await saveCheckin(ep, {}, { periodToday: true }, 'WhatsApp: PERIOD', 'whatsapp'); await say('replies', phone, `🌸 Logged: period started today (${fmtDay(today())}). ${r.severity && r.severity !== 'watch' ? '' : 'Thank you, your doctor can see it.'}`); return true; }
    if (/progress|summary/i.test(text)) await typed('replies', () => sendProgress(ep)); else await typed('replies', () => sendCheckinPrompt(ep));
    return true;
  }
  if (convo && convo.state === 'gyn_awaiting_checkin') {
    const ep = await activeEpisode(phone);
    if (!ep) { await clear(); return false; }
    if (/^skip$/i.test(text)) { await clear(); await say('replies', phone, 'No problem. Reply *CHECKIN* when you are ready.'); return true; }
    const { vitals, symptoms } = parseCheckinText(freeText || buttonText);
    if (!has(vitals) && !has(symptoms)) { await say('replies', phone, `Sorry, I couldn't read that. Please reply like ${PROGRAMS[ep.program].prompt}, or *FINE* if all is well. Reply *SKIP* to do it later.`); return true; }
    const r = await saveCheckin(ep, vitals, symptoms, `WhatsApp: ${String(freeText || '').slice(0, 300)}`, 'whatsapp');
    await clear();
    if (!r.severity || r.severity === 'watch') await say('replies', phone, `✅ Check-in saved: ${summaryLine(vitals, symptoms)}.\n\n${ADVICE[r.severity || 'none']}\n\nYour graphs: ${url('gynae.html')}`);
    return true;
  }
  if (!convo || convo.state !== 'gyn_awaiting_dose') return false;
  const reply = text.toLowerCase();
  const dose = isId(convo.doseId) ? await GynDose.findById(convo.doseId) : null;
  if (!dose) { await clear(); return true; }
  if (/remind.*later|later|snooze/.test(reply)) {
    await GynDose.updateOne({ _id: dose._id }, { snoozeUntil: new Date(Date.now() + 20 * 60e3), $pull: { remindersSent: 't0' } });
    await say('replies', phone, '⏰ No problem, we\'ll remind you again in about 20 minutes.'); await clear(); return true;
  }
  const took = /taken|done|yes|confirm/.test(reply) && !/not\s*taken|\bno\b/.test(reply), missed = /not\s*taken|missed|\bno\b/.test(reply);
  if (took || missed) {
    await GynDose.updateOne({ _id: dose._id }, took ? { status: 'taken', takenAt: new Date() } : { status: 'missed' });
    await say('replies', phone, took ? `✅ Logged: ${dose.medicineName} taken. Reply *CHECKIN* to tell your doctor how you feel today.` : 'Noted, marked as not taken. If you are unsure whether to take it late, please ask your clinic.');
    await clear(); return true;
  }
  await say('replies', phone, `Please reply *TAKEN*, *NOT TAKEN* or *LATER* for ${dose.medicineName}.`);
  return true;
}

module.exports = { labSeries, labName, runReportAI, retryReportReadings, mount, handleWhatsAppReply, gynTick, parseCheckinText, checkinDays, buildProgress, sendDigest, processCampaigns, aiSummary, generateAllDoses, ancStatus };
