// ========== BIOMEXA GYNAE CARE — DATA MODELS ==========
// Gynae Care is a separate section of the platform: every collection is prefixed "gyn_" and
// nothing here touches IVF Care or the medicine-reminder features. Gynaecologists sign in with
// their Biomexa doctor account and patients with their Biomexa patient account.
const mongoose = require('mongoose');
const S = mongoose.Schema;

// A gynaecology clinic, attached to one (admin-approved) doctor account.
const clinicSchema = new S({
  doctorId: { type: String, unique: true },
  clinicName: String,
  city: String,
  address: String,
  timings: String, // e.g. "Mon–Sat 10 AM–2 PM, 5–8 PM"
  phone: String, // clinic front-desk number shown to patients (optional)
  registrationNumber: String, // clinic / nursing-home registration (optional)
  about: String,
  services: [String], // antenatal, pcos, gynae
  acceptingPatients: { type: Boolean, default: true },
  meetLink: String, // doctor's Google Meet room for video/audio follow-ups
  code: { type: String, unique: true, sparse: true }, // short code for the clinic's invite link
  // Automatic messages the clinic can switch off (all on by default).
  automations: {
    careReminders: { type: Boolean, default: true },   // pregnancy check & visit reminders
    weeklyUpdate: { type: Boolean, default: true },    // weekly pregnancy week / progress message
    monthlyTip: { type: Boolean, default: true },      // monthly health tip (marketing opt-in only)
    recall: { type: Boolean, default: true }           // "time for your check-up" after care ends (opt-in only)
  },
  lastDigestDate: String,
  // Onboarding review by the Biomexa admin: pending | approved | rejected
  status: { type: String, default: 'pending' },
  submittedAt: Date, reviewedAt: Date, reviewedBy: String, reviewNote: String,
  createdAt: { type: Date, default: Date.now }
}, { collection: 'gyn_clinics' });

// One patient under one clinic's care (a "care episode").
const patientSchema = new S({
  patientPhone: { type: String, index: true },
  patientName: String,
  age: Number,
  doctorId: { type: String, index: true },
  clinicId: { type: String, index: true },
  clinicName: String,
  program: { type: String, default: 'gynae' }, // antenatal | pcos | gynae
  stage: String,
  // pending (asked to join) | active | declined | completed
  status: { type: String, default: 'pending' },
  addedBy: { type: String, default: 'patient' }, // patient | clinic
  condition: String, // what the care is for, in the doctor's or patient's words
  // pregnancy
  lmpDate: String, eddDate: String, // YYYY-MM-DD
  gravida: Number, para: Number,
  highRisk: { type: Boolean, default: false }, highRiskReason: String,
  ancDone: [{ key: String, doneAt: Date, note: String }],
  // periods (PCOS / gynae)
  lastPeriodStart: String, cycleLengthDays: Number,
  periods: [{ start: String, flow: String }],
  baselineWeightKg: Number,
  planNotes: String, // plan / instructions the patient sees
  nextVisitDate: String, nextVisitNote: String,
  outcome: String,
  consent: { accepted: Boolean, acceptedAt: Date, text: String },
  marketingOptIn: { type: Boolean, default: false }, // health tips & clinic offers on WhatsApp
  stageHistory: [{ stage: String, changedAt: Date, by: String }],
  riskLevel: { type: String, default: 'normal' },
  lastCheckInAt: Date,
  remindersSent: { type: [String], default: [] }, // e.g. "anc:ogtt", "visit:2027-01-12:d-1", "week:24"
  lastNudgeDate: String, lastWeeklyAt: Date, lastTipMonth: String, recallSentAt: Date,
  aiSummary: { text: String, at: Date, source: String },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { collection: 'gyn_patients' });

const medicationSchema = new S({
  episodeId: { type: String, index: true },
  patientPhone: String,
  name: String, dosage: String,
  route: { type: String, default: 'oral' },
  times: [String], startDate: String, endDate: String,
  instructions: String,
  active: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now }
}, { collection: 'gyn_medications' });

const doseSchema = new S({
  episodeId: { type: String, index: true },
  medicationId: String, patientPhone: String,
  medicineName: String, dosage: String,
  scheduledAt: Date, scheduledDate: String,
  status: { type: String, default: 'pending' }, // pending | taken | missed
  remindersSent: { type: [String], default: [] },
  snoozeUntil: Date, takenAt: Date,
  createdAt: { type: Date, default: Date.now }
}, { collection: 'gyn_doses' });
doseSchema.index({ medicationId: 1, scheduledAt: 1 }, { unique: true });

const dailyLogSchema = new S({
  episodeId: { type: String, index: true },
  patientPhone: String, program: String, stage: String,
  logDate: String,
  vitals: { weightKg: Number, waistCm: Number, bpSystolic: Number, bpDiastolic: Number, temperatureF: Number, sugarFasting: Number, sugarPostMeal: Number },
  symptoms: {
    painScore: Number, bleeding: String, discharge: String, nausea: String, fetalMovement: String, swelling: String,
    headache: Boolean, visionBlur: Boolean, leakingFluid: Boolean, breathlessness: Boolean, urineBurning: Boolean,
    hotFlushes: Boolean, periodToday: Boolean, mood: String
  },
  notes: String,
  flags: [{ level: String, message: String }],
  source: { type: String, default: 'web' },
  createdAt: { type: Date, default: Date.now }
}, { collection: 'gyn_daily_logs' });

const reportSchema = new S({
  episodeId: { type: String, index: true },
  patientPhone: String, doctorId: { type: String, index: true },
  category: String, title: String, reportDate: String,
  files: [{ fileName: String, fileType: String, fileData: String }],
  patientNote: String,
  aiSummary: String, aiStatus: { type: String, default: 'pending' }, aiStartedAt: Date, aiAttempts: { type: Number, default: 0 }, aiError: String,
  results: [{ _id: false, name: String, value: String, unit: String, refRange: String, flag: String }],
  detectedType: String, resultsSource: { type: String, default: 'none' }, extractStatus: { type: String, default: 'pending' },
  reviewStatus: { type: String, default: 'awaiting_review' },
  doctorFindings: String, doctorAdvice: String, needsFollowUp: Boolean, reviewedAt: Date,
  uploadedAt: { type: Date, default: Date.now }
}, { collection: 'gyn_reports' });

const consultSchema = new S({
  episodeId: { type: String, index: true },
  patientPhone: String, doctorId: { type: String, index: true },
  requestedBy: String, mode: { type: String, default: 'video' },
  reason: String, preferredSlot: String,
  status: { type: String, default: 'requested' }, // requested | scheduled | completed | cancelled
  scheduledAt: Date, durationMin: Number, meetingLink: String, doctorSummary: String,
  remindersSent: { type: [String], default: [] },
  createdAt: { type: Date, default: Date.now }
}, { collection: 'gyn_consults' });

const messageSchema = new S({
  episodeId: { type: String, index: true },
  from: String, senderName: String, text: String,
  readByOther: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
}, { collection: 'gyn_messages' });

const alertSchema = new S({
  episodeId: { type: String, index: true },
  patientPhone: String, patientName: String, doctorId: { type: String, index: true },
  severity: String, reasons: [String], source: String, logId: String,
  acknowledged: { type: Boolean, default: false }, acknowledgedAt: Date,
  createdAt: { type: Date, default: Date.now }
}, { collection: 'gyn_alerts' });

// Clinic WhatsApp campaigns (offers, health camps, announcements, health tips).
const campaignSchema = new S({
  clinicId: { type: String, index: true }, doctorId: String, clinicName: String,
  kind: { type: String, default: 'campaign' }, // campaign | tip | recall (automatic ones)
  title: String, body: String,
  audience: { programs: [String], statuses: [String] },
  scheduledAt: Date,
  status: { type: String, default: 'scheduled' }, // scheduled | sending | sent | cancelled
  counts: { total: Number, sent: Number, failed: Number, skipped: Number },
  startedAt: Date, finishedAt: Date,
  createdAt: { type: Date, default: Date.now }
}, { collection: 'gyn_campaigns' });

const campaignSendSchema = new S({
  campaignId: { type: String, index: true },
  episodeId: String, patientPhone: String, patientName: String,
  status: { type: String, default: 'queued' }, // queued | sent | failed | skipped
  reason: String, sentAt: Date
}, { collection: 'gyn_campaign_sends' });
campaignSendSchema.index({ campaignId: 1, patientPhone: 1 }, { unique: true });

// Messages that couldn't go yet (no approved template and no open 24 h window). They are sent as
// soon as the Gynae Care templates are approved, and dropped after 3 days if still unsent.
const outboxSchema = new S({
  phone: { type: String, index: true }, kind: String, // update | checkin
  title: String, details: String, firstName: String, clinicName: String, episodeId: String,
  status: { type: String, default: 'queued' }, sentAt: Date, error: String,
  createdAt: { type: Date, default: Date.now, expires: 3 * 86400 }
}, { collection: 'gyn_outbox' });

module.exports = {
  GynClinic: mongoose.models.GynClinic || mongoose.model('GynClinic', clinicSchema),
  GynPatient: mongoose.models.GynPatient || mongoose.model('GynPatient', patientSchema),
  GynMedication: mongoose.models.GynMedication || mongoose.model('GynMedication', medicationSchema),
  GynDose: mongoose.models.GynDose || mongoose.model('GynDose', doseSchema),
  GynDailyLog: mongoose.models.GynDailyLog || mongoose.model('GynDailyLog', dailyLogSchema),
  GynReport: mongoose.models.GynReport || mongoose.model('GynReport', reportSchema),
  GynConsult: mongoose.models.GynConsult || mongoose.model('GynConsult', consultSchema),
  GynMessage: mongoose.models.GynMessage || mongoose.model('GynMessage', messageSchema),
  GynAlert: mongoose.models.GynAlert || mongoose.model('GynAlert', alertSchema),
  GynCampaign: mongoose.models.GynCampaign || mongoose.model('GynCampaign', campaignSchema),
  GynCampaignSend: mongoose.models.GynCampaignSend || mongoose.model('GynCampaignSend', campaignSendSchema),
  GynOutbox: mongoose.models.GynOutbox || mongoose.model('GynOutbox', outboxSchema)
};
