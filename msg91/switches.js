// ========== BIOMEXA — WHATSAPP MESSAGE SWITCHES ==========
// One on/off switch per kind of WhatsApp message (Admin → Messages). Every function that talks to
// MSG91 asks gate() first, so a message that is off cannot leave by another route — for example
// the plain-text fallback used when a template fails.
//
// A send belongs to the kind set by typed()/wrap() around it; a template sender used on its own
// falls back to its own kind. When both apply the outer one wins: a payment receipt that goes out
// on the renewal template is still a receipt.
const { AsyncLocalStorage } = require('node:async_hooks');
const als = new AsyncLocalStorage();

const m = (id, label, desc, extra = {}) => ({ id, label, desc, ...extra });
const GROUPS = [
  { title: 'Payments', icon: 'fa-indian-rupee-sign', items: [
    m('renewal', 'Payment renewal reminders', 'Automatic reminders when a trial or plan is ending or has ended, and the "Send renewal reminder" button.'),
    m('pay_link', 'Payment links', 'One-tap payment link sent to a patient.'),
    m('receipt', 'Payment receipts and invoices', 'Sent after a patient pays, or when they ask for their invoice.'),
    m('order', 'Medicine order updates', 'Order confirmation and delivery status for the customer.')
  ] },
  { title: 'Medicines and health', icon: 'fa-pills', items: [
    m('dose', 'Dose reminders', '"Time for your medicine", with Taken / Not taken buttons.', { critical: true, warn: 'Patients will get NO medicine reminders until you switch this back on. Reminders due while it is off are not sent later.' }),
    m('risk', 'Health risk alerts to patients', 'Sent when a reading is dangerous or the patient is high risk.', { critical: true, warn: 'Patients with a dangerous reading will not be warned on WhatsApp.' }),
    m('doctor_alert', 'Health risk alerts to doctors', 'Tells doctors about a patient\'s dangerous reading.', { critical: true, warn: 'Doctors will not be told on WhatsApp when a patient has a dangerous reading.' }),
    m('replies', 'Replies to patients', 'Answers when a patient taps Taken, sends a reading or asks something.', { critical: true, warn: 'Patients who reply on WhatsApp will get no answer, so they won\'t know if their reading was saved.' }),
    m('medicine_added', 'New medicine confirmation', 'Sent when a medicine or reminder is added.'),
    m('course_report', 'Course report (PDF)', 'Full report when a medicine course ends.'),
    m('refill', 'Refill message', 'Sent when a medicine course ends.'),
    m('treatment_report', 'Treatment report', 'Sent when a patient taps "Send to My WhatsApp".'),
    m('report_analysis', 'Lab report and prescription reading', 'The AI reading a patient sends to their own WhatsApp.')
  ] },
  { title: 'Offers and campaigns', icon: 'fa-bullhorn', items: [
    m('ad', 'Biomexa Care offer', 'Automatic product message every few days, and campaign offers to patients.'),
    m('lead', 'Campaign invitations', 'Invitations to new contacts from your uploaded lists.'),
    m('signup', 'Sign-up follow-ups', 'Sign-up and portal messages to people who replied START, with the sample report.'),
    m('lead_replies', 'Sign-up chat replies', 'Answers to new contacts who reply START or STOP.'),
    m('reminder_invite', '"Add a medicine" invite', 'The invite button in the Reminder Center.')
  ] },
  { title: 'Accounts and support', icon: 'fa-user', items: [
    m('otp', 'Password reset codes', 'Without this nobody can reset a password, so it always stays on.', { locked: true }),
    m('welcome', 'Welcome message', 'Sent to new patients and doctors after sign-up.'),
    m('login', 'Login message', 'Sent when a patient logs in.'),
    m('support', 'Support tickets', 'Ticket received, your replies and status changes.'),
    m('doctor_request', 'Patient requests to doctors', 'Tells a doctor that a patient wants to connect.'),
    m('doctor_account', 'Doctor approval messages', 'Tells a doctor they are approved, rejected or suspended.'),
    m('admin_notice', 'Notices to you (admin)', 'New orders, new support tickets, and new IVF centre and gynae clinic requests.')
  ] },
  { title: 'IVF Care', icon: 'fa-baby', items: [
    m('ivf_dose', 'IVF medicine reminders', 'Daily medicines and trigger shots.', { critical: true, warn: 'IVF patients will get NO medicine or trigger shot reminders. A late trigger shot can affect the whole cycle.' }),
    m('ivf_alert', 'IVF warning alerts', 'Warning signs, sent to the patient and their IVF doctor.', { critical: true, warn: 'IVF patients and doctors will not be told on WhatsApp about warning signs.' }),
    m('ivf_checkin', 'IVF daily check-in', 'Evening message asking for weight, pain and symptoms.'),
    m('ivf_progress', 'IVF progress summaries', 'Weekly summary, journey report and the doctor\'s daily digest.'),
    m('ivf_followup', 'IVF appointments', 'Follow-up bookings, and blood test and scan reminders.'),
    m('ivf_updates', 'IVF treatment updates', 'Stage changes, reviewed reports, medicine changes, and messages between doctor and patient.')
  ] },
  { title: 'Gynae Care', icon: 'fa-person-pregnant', items: [
    m('gyn_dose', 'Gynae medicine reminders', 'Medicine reminders for gynae and pregnancy patients.', { critical: true, warn: 'Gynae Care patients (including pregnant women) will get NO medicine reminders.' }),
    m('gyn_alert', 'Gynae warning alerts', 'Warning signs such as high BP in pregnancy or heavy bleeding, sent to the patient and her doctor.', { critical: true, warn: 'Patients and gynaecologists will not be told on WhatsApp about warning signs, including in pregnancy.' }),
    m('gyn_checkin', 'Gynae daily check-in', 'Evening message asking for readings and symptoms.'),
    m('gyn_care', 'Visit and pregnancy reminders', 'Clinic visit reminders, pregnancy check reminders, weekly pregnancy messages and follow-up calls.'),
    m('gyn_progress', 'Gynae summaries and digest', 'Weekly patient update and the doctor\'s morning digest.'),
    m('gyn_updates', 'Gynae treatment updates', 'Welcome, reviewed reports, medicine and plan changes, and doctor–patient messages.'),
    m('gyn_promo', 'Clinic offers and health tips', 'Campaigns gynaecologists send to opted-in patients, monthly health tips and check-up recalls.')
  ] }
];
const ITEMS = new Map(GROUPS.flatMap(g => g.items).map(i => [i.id, i]));

let store = null;            // { load: async () => object|null, save: async object => void }
let state = {};              // { [id]: { off, at, by, onSince } } — only kinds that were ever changed
let loadedAt = 0, loading = null;
const TTL = 15000;           // two servers run side by side during a deploy; both follow within 15 s

function init(s) { store = s; state = {}; loadedAt = 0; loading = null; }
async function refresh(force) {
  if (!force && loadedAt && Date.now() - loadedAt < TTL) return;
  if (!loading) loading = (async () => { state = (await store.load()) || {}; loadedAt = Date.now(); })().finally(() => { loading = null; });
  try { await loading; } catch (err) { console.log('⚠️ Message switches could not be read:', err.message); }
}
async function isOn(id) {
  const item = ITEMS.get(id);
  if (!item || item.locked) return true;
  await refresh();
  // Settings never read (database down since start-up): only what patients' safety needs goes out.
  if (!loadedAt) return !!item.critical;
  return !(state[id] && state[id].off);
}
// When this kind was last switched back on (ms), or 0.
async function onSince(id) { await refresh(); return state[id]?.onSince ? new Date(state[id].onSince).getTime() : 0; }

async function setSwitch(id, on, by, confirmed) {
  const item = ITEMS.get(id);
  if (!item) throw Object.assign(new Error('Unknown message.'), { status: 400 });
  if (item.locked && !on) throw Object.assign(new Error(`"${item.label}" always stays on.`), { status: 400 });
  if (!on && item.critical && !confirmed) throw Object.assign(new Error(item.warn), { status: 409, needsConfirm: true });
  const now = new Date().toISOString();
  const wasOff = !!state[id]?.off;
  const entry = on ? { off: false, at: now, by, onSince: wasOff ? now : state[id]?.onSince || null } : { off: true, at: now, by };
  await store.save(id, entry);
  if (loading) await loading.catch(() => {}); // a read that began before the save would bring back the old value
  await refresh(true);
  state[id] = entry;
  return item;
}
async function list() {
  await refresh(true);
  return GROUPS.map(g => ({ title: g.title, icon: g.icon, items: g.items.map(i => ({ ...i, on: i.locked || !state[i.id]?.off, changedAt: state[i.id]?.at || null, changedBy: state[i.id]?.by || null })) }));
}

const typed = (id, fn) => (als.getStore() ? fn() : als.run({ id }, fn));
const wrap = (id, fn) => (...args) => typed(id, () => fn(...args));
// null = go ahead. Otherwise the result to return instead of sending.
async function gate(defaultId) {
  const id = als.getStore()?.id || defaultId;
  if (!id || await isOn(id)) return null;
  console.log(`🔕 Not sent — "${ITEMS.get(id).label}" is switched off in Admin → Messages`);
  return { success: false, ok: false, off: id, provider: 'switched_off', error: `"${ITEMS.get(id).label}" is switched off in Admin → Messages` };
}
const label = id => ITEMS.get(id)?.label || id;

module.exports = { GROUPS, ITEMS, init, isOn, onSince, setSwitch, list, typed, wrap, gate, label };
