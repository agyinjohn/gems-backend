/**
 * People operations beyond the employee record: recruitment, joiner and
 * leaver checklists, conduct records, training and certificates, and the
 * shift rota.
 *
 * HR (the owner and HR managers) runs all of it. Branch managers plan the rota
 * for their own branch. Employees see their own shifts, training, conduct
 * records and checklist steps in self-service, through the /ess routes.
 */
const mongoose = require('mongoose');
const {
  Employee, LeaveRequest, Tenant, Branch,
  JobOpening, Applicant, ChecklistTemplate, EmployeeChecklist, ConductCase, TrainingRecord, RotaShift,
} = require('../models');
const hrService = require('../services/hrService');
const { notifyLater } = require('../services/staffNotifyService');
const audit = require('../utils/audit');

const HR = ['business_owner', 'hr_manager'];
const DAY = 86400000;
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });
const str = (v, max = 300) => String(v ?? '').trim().slice(0, max);
const isHr = (u) => HR.includes(u.role);
const validId = (v) => mongoose.isValidObjectId(v);
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const fail = (res, err) => res.status(err.status || 500).json({ success: false, message: err.status ? err.message : 'Something went wrong.' });
const httpError = (message, status = 400) => Object.assign(new Error(message), { status });

function readDate(v, { required = false, label = 'date' } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw httpError(`Enter the ${label}.`);
    return null;
  }
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T12:00:00Z` : v);
  if (Number.isNaN(+d)) throw httpError(`The ${label} is not a date.`);
  return d;
}

const FILE_TYPES = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
};
/** A data URL of a PDF, Word document or picture, up to 2 MB. */
function readFile(input, label) {
  if (!input) return null;
  const raw = typeof input === 'string' ? { data: input } : input;
  const m = /^data:([\w/.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(raw.data || ''));
  if (!m) throw httpError(`The ${label} could not be read.`);
  const mime = m[1].toLowerCase();
  if (!FILE_TYPES[mime]) throw httpError(`The ${label} must be a PDF, Word document or picture.`);
  const size = Math.floor((m[2].replace(/\s/g, '').length * 3) / 4);
  if (size > 2 * 1024 * 1024) throw httpError(`The ${label} must be under 2 MB.`);
  return { data: `data:${mime};base64,${m[2].replace(/\s/g, '')}`, mime, size, name: str(raw.name, 120) || `${label}.${FILE_TYPES[mime]}` };
}

async function findEmployee(req, id, { activeOnly = false } = {}) {
  if (!validId(id)) throw httpError('Choose an employee.');
  const emp = await Employee.findOne({ _id: id, tenant_id: req.tenant_id });
  if (!emp) throw httpError('Employee not found.', 404);
  if (activeOnly && emp.status === 'terminated') throw httpError(`${emp.name} has left.`);
  return emp;
}

// ═══ Recruitment ═════════════════════════════════════════════════════════════

const JOB_FIELDS = ['title', 'department', 'location', 'description', 'requirements', 'salary_text'];
const TYPES = ['full_time', 'part_time', 'contract', 'intern'];

function jobFields(body, partial) {
  const out = {};
  for (const k of JOB_FIELDS) if (!partial || body[k] !== undefined) out[k] = str(body[k], k === 'description' || k === 'requirements' ? 5000 : 160);
  if (!partial || body.employment_type !== undefined) out.employment_type = TYPES.includes(body.employment_type) ? body.employment_type : 'full_time';
  if (!partial || body.openings !== undefined) out.openings = Math.max(1, Math.min(500, parseInt(body.openings, 10) || 1));
  if (!partial || body.closing_date !== undefined) out.closing_date = readDate(body.closing_date, { label: 'closing date' });
  if (!partial || body.status !== undefined) out.status = ['draft', 'open', 'closed'].includes(body.status) ? body.status : 'draft';
  if (!partial || body.branch_id !== undefined) out.branch_id = validId(body.branch_id) ? body.branch_id : null;
  if (out.title !== undefined && !out.title) throw httpError('Give the job a title.');
  return out;
}

exports.listJobs = async (req, res) => {
  const jobs = await JobOpening.find({ tenant_id: req.tenant_id }).sort({ status: 1, createdAt: -1 }).populate('branch_id', 'name').lean();
  const counts = await Applicant.aggregate([
    { $match: { tenant_id: new mongoose.Types.ObjectId(String(req.tenant_id)) } },
    { $group: { _id: { job: '$job_id', stage: '$stage' }, n: { $sum: 1 } } },
  ]);
  const by = new Map();
  for (const c of counts) {
    const k = String(c._id.job);
    if (!by.has(k)) by.set(k, {});
    by.get(k)[c._id.stage] = c.n;
  }
  const tenant = await Tenant.findById(req.tenant_id).select('slug').lean();
  res.json({
    success: true,
    data: jobs.map((j) => {
      const stages = by.get(String(j._id)) || {};
      return {
        id: String(j._id), title: j.title, department: j.department, location: j.location, employment_type: j.employment_type,
        description: j.description, requirements: j.requirements, salary_text: j.salary_text, openings: j.openings,
        closing_date: j.closing_date, status: j.status, branch_id: j.branch_id ? String(j.branch_id._id) : null, branch_name: j.branch_id?.name || '',
        created_at: j.createdAt, stages, applicants: Object.values(stages).reduce((s, n) => s + n, 0),
      };
    }),
    careers_slug: tenant?.slug || '',
  });
};

exports.createJob = async (req, res) => {
  try {
    const job = await JobOpening.create({ ...jobFields(req.body, false), tenant_id: req.tenant_id, created_by: req.user._id });
    audit(req, 'CREATE', 'hr', `Opened the job "${job.title}" (${job.status})`);
    res.status(201).json({ success: true, data: job });
  } catch (err) { fail(res, err); }
};

exports.updateJob = async (req, res) => {
  try {
    if (!validId(req.params.id)) return bad(res, 'Job not found.', 404);
    const job = await JobOpening.findOneAndUpdate({ _id: req.params.id, tenant_id: req.tenant_id }, { $set: jobFields(req.body, true) }, { new: true });
    if (!job) return bad(res, 'Job not found.', 404);
    res.json({ success: true, data: job });
  } catch (err) { fail(res, err); }
};

// A job nobody applied to can go; one with applicants is closed instead so their records stay.
exports.deleteJob = async (req, res) => {
  try {
    if (!validId(req.params.id)) return bad(res, 'Job not found.', 404);
    const job = await JobOpening.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
    if (!job) return bad(res, 'Job not found.', 404);
    const applicants = await Applicant.countDocuments({ tenant_id: req.tenant_id, job_id: job._id });
    if (applicants) return bad(res, `${applicants} ${applicants > 1 ? 'people have' : 'person has'} applied for this job, so it can't be deleted. Close it instead.`, 409);
    await job.deleteOne();
    audit(req, 'DELETE', 'hr', `Deleted the job "${job.title}"`);
    res.json({ success: true, message: 'Job deleted.' });
  } catch (err) { fail(res, err); }
};

const applicantView = (a) => ({
  id: String(a._id), job_id: String(a.job_id), name: a.name, email: a.email, phone: a.phone, cover_note: a.cover_note,
  has_cv: !!a.cv?.data, cv_name: a.cv?.name || '', source: a.source, stage: a.stage, rating: a.rating,
  interview_at: a.interview_at, interview_place: a.interview_place, notes: (a.notes || []).slice().reverse(),
  hired_employee_id: a.hired_employee_id ? String(a.hired_employee_id) : null, applied_at: a.createdAt,
});

exports.listApplicants = async (req, res) => {
  if (!validId(req.params.id)) return bad(res, 'Job not found.', 404);
  const job = await JobOpening.findOne({ _id: req.params.id, tenant_id: req.tenant_id }).lean();
  if (!job) return bad(res, 'Job not found.', 404);
  const rows = await Applicant.find({ tenant_id: req.tenant_id, job_id: job._id }).select('-cv.data').sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: rows.map((a) => ({ ...applicantView(a), has_cv: !!a.cv?.name })) });
};

exports.addApplicant = async (req, res) => {
  try {
    if (!validId(req.params.id)) return bad(res, 'Job not found.', 404);
    const job = await JobOpening.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
    if (!job) return bad(res, 'Job not found.', 404);
    const name = str(req.body.name, 120);
    if (!name) return bad(res, 'Enter the applicant’s name.');
    const a = await Applicant.create({
      tenant_id: req.tenant_id, job_id: job._id, name, email: str(req.body.email, 160), phone: str(req.body.phone, 40),
      cover_note: str(req.body.cover_note, 3000), cv: readFile(req.body.cv, 'CV'),
      source: req.body.source === 'referral' ? 'referral' : 'manual',
    });
    res.status(201).json({ success: true, data: applicantView(a) });
  } catch (err) { fail(res, err); }
};

exports.updateApplicant = async (req, res) => {
  try {
    if (!validId(req.params.id)) return bad(res, 'Applicant not found.', 404);
    const a = await Applicant.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
    if (!a) return bad(res, 'Applicant not found.', 404);
    const b = req.body;
    if (b.stage !== undefined) {
      if (!['applied', 'shortlisted', 'interview', 'offer', 'rejected'].includes(b.stage)) return bad(res, 'Hire an applicant with the Hire button.');
      if (a.stage === 'hired') return bad(res, `${a.name} has been hired.`);
      if (b.stage !== a.stage) a.notes.push({ by_name: req.user.name, text: `Moved to ${b.stage}` });
      a.stage = b.stage;
    }
    if (b.rating !== undefined) a.rating = Math.max(0, Math.min(5, parseInt(b.rating, 10) || 0));
    if (b.interview_at !== undefined) a.interview_at = b.interview_at ? readDate(b.interview_at, { label: 'interview time' }) : null;
    if (b.interview_place !== undefined) a.interview_place = str(b.interview_place, 200);
    const note = str(b.note, 2000);
    if (note) a.notes.push({ by_name: req.user.name, text: note });
    await a.save();
    res.json({ success: true, data: applicantView(a) });
  } catch (err) { fail(res, err); }
};

exports.applicantCv = async (req, res) => {
  if (!validId(req.params.id)) return bad(res, 'Applicant not found.', 404);
  const a = await Applicant.findOne({ _id: req.params.id, tenant_id: req.tenant_id }).select('cv name').lean();
  if (!a?.cv?.data) return bad(res, 'No CV on file.', 404);
  res.json({ success: true, data: a.cv });
};

/** Hire an applicant: an employee record, and the onboarding checklist started. */
exports.hire = async (req, res) => {
  try {
    if (!validId(req.params.id)) return bad(res, 'Applicant not found.', 404);
    const a = await Applicant.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
    if (!a) return bad(res, 'Applicant not found.', 404);
    if (a.stage === 'hired') return bad(res, `${a.name} has already been hired.`);
    const job = await JobOpening.findById(a.job_id);
    const salary = Number(req.body.gross_salary);
    if (!(salary >= 0) || req.body.gross_salary === '' || req.body.gross_salary === undefined) return bad(res, 'Enter the monthly salary.');
    const start = readDate(req.body.start_date, { required: true, label: 'start date' });
    const emp = await hrService.createEmployee(req.tenant_id, {
      name: a.name, email: a.email || undefined, phone: a.phone || undefined,
      job_title: str(req.body.job_title, 120) || job?.title || '', gross_salary: salary, start_date: start,
      branch_id: validId(req.body.branch_id) ? req.body.branch_id : job?.branch_id || null,
      employment_type: TYPES.includes(req.body.employment_type) ? req.body.employment_type : job?.employment_type,
      manager_id: validId(req.body.manager_id) ? req.body.manager_id : undefined,
    });
    a.stage = 'hired';
    a.hired_employee_id = emp._id;
    a.notes.push({ by_name: req.user.name, text: `Hired, starting ${ymd(start)}` });
    await a.save();

    let checklist = null;
    if (req.body.checklist_template_id !== null) {
      const tpl = validId(req.body.checklist_template_id)
        ? await ChecklistTemplate.findOne({ _id: req.body.checklist_template_id, tenant_id: req.tenant_id, kind: 'onboarding' })
        : (await ensureTemplates(req.tenant_id)).find((t) => t.kind === 'onboarding');
      if (tpl) checklist = await startChecklist(req, emp, tpl);
    }
    // Filled once enough people are hired.
    if (job && job.status === 'open') {
      const hired = await Applicant.countDocuments({ job_id: job._id, stage: 'hired' });
      if (hired >= job.openings) { job.status = 'closed'; await job.save(); }
    }
    audit(req, 'CREATE', 'hr', `Hired ${a.name}${job ? ` as ${job.title}` : ''}`);
    res.status(201).json({ success: true, data: { employee_id: String(emp._id), employee_code: emp.employee_code, checklist_id: checklist ? String(checklist._id) : null } });
  } catch (err) { fail(res, err); }
};

// Public careers page.

async function openJobsFor(slug) {
  const tenant = await Tenant.findOne({ slug: String(slug || '').toLowerCase() }).select('business_name slug logo subscription_status').lean();
  if (!tenant || ['suspended', 'expired'].includes(tenant.subscription_status)) return null;
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const jobs = await JobOpening.find({ tenant_id: tenant._id, status: 'open', $or: [{ closing_date: null }, { closing_date: { $gte: today } }] })
    .sort({ createdAt: -1 }).populate('branch_id', 'name').lean();
  return { tenant, jobs };
}

exports.publicJobs = async (req, res) => {
  const found = await openJobsFor(req.params.slug);
  if (!found) return bad(res, 'This careers page is not available.', 404);
  res.json({
    success: true,
    data: {
      business_name: found.tenant.business_name, logo: found.tenant.logo || null,
      jobs: found.jobs.map((j) => ({
        id: String(j._id), title: j.title, department: j.department, location: j.location || j.branch_id?.name || '',
        employment_type: j.employment_type, description: j.description, requirements: j.requirements,
        salary_text: j.salary_text, closing_date: j.closing_date, posted_at: j.createdAt,
      })),
    },
  });
};

exports.publicApply = async (req, res) => {
  try {
    if (str(req.body.website)) return res.status(201).json({ success: true }); // a form-filling robot
    const found = await openJobsFor(req.params.slug);
    if (!found) return bad(res, 'This careers page is not available.', 404);
    const job = found.jobs.find((j) => String(j._id) === String(req.params.jobId));
    if (!job) return bad(res, 'This job is no longer taking applications.', 404);
    const name = str(req.body.name, 120);
    const email = str(req.body.email, 160).toLowerCase();
    const phone = str(req.body.phone, 40);
    if (!name) return bad(res, 'Enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad(res, 'Enter a working email address.');
    if (!phone) return bad(res, 'Enter a phone number.');
    const cv = readFile(req.body.cv, 'CV');
    if (!cv) return bad(res, 'Attach your CV.');
    if (await Applicant.exists({ tenant_id: found.tenant._id, job_id: job._id, email })) {
      return bad(res, 'You have already applied for this job. We will be in touch.', 409);
    }
    await Applicant.create({
      tenant_id: found.tenant._id, job_id: job._id, name, email, phone, cv,
      cover_note: str(req.body.cover_note, 3000), source: 'careers_page', ip: String(req.ip || '').slice(0, 60),
    });
    notifyLater('applicant_new', {
      tenantId: found.tenant._id,
      title: `${name} applied for ${job.title}`,
      message: 'Through your careers page, with a CV.',
      link: `/hr/recruitment?job=${job._id}`,
    });
    res.status(201).json({ success: true, message: `Thank you, ${name.split(' ')[0]}. Your application for ${job.title} has been received.` });
  } catch (err) { fail(res, err); }
};

// ═══ Joiner and leaver checklists ════════════════════════════════════════════

const DEFAULT_TEMPLATES = [
  {
    kind: 'onboarding', name: 'New joiner',
    items: [
      { title: 'Signed contract and offer letter on file', owner: 'hr', due_days: -3 },
      { title: 'Ghana Card, SSNIT number and bank or MoMo details collected', owner: 'hr', due_days: 0 },
      { title: 'Desk, tools and uniform ready', owner: 'manager', due_days: -1 },
      { title: 'Email and system login set up', owner: 'it', due_days: -1 },
      { title: 'Added to payroll', owner: 'finance', due_days: 3 },
      { title: 'Read the staff handbook and policies', owner: 'employee', due_days: 5 },
      { title: 'Introduced to the team and shown around', owner: 'manager', due_days: 0 },
      { title: 'First-month check-in', owner: 'manager', due_days: 30 },
    ],
  },
  {
    kind: 'offboarding', name: 'Leaver',
    items: [
      { title: 'Resignation or termination letter on file', owner: 'hr', due_days: 0 },
      { title: 'Handover of work completed', owner: 'manager', due_days: -1 },
      { title: 'Keys, tools, laptop and uniform returned', owner: 'manager', due_days: 0 },
      { title: 'System and email access removed', owner: 'it', due_days: 0 },
      { title: 'Final pay, leave balance and loans settled', owner: 'finance', due_days: 7 },
      { title: 'Exit interview', owner: 'hr', due_days: -1 },
    ],
  },
];

async function ensureTemplates(tenantId) {
  let list = await ChecklistTemplate.find({ tenant_id: tenantId }).sort({ kind: 1, createdAt: 1 }).lean();
  if (!list.length) {
    await ChecklistTemplate.insertMany(DEFAULT_TEMPLATES.map((t) => ({ ...t, tenant_id: tenantId })));
    list = await ChecklistTemplate.find({ tenant_id: tenantId }).sort({ kind: 1, createdAt: 1 }).lean();
  }
  return list;
}

const OWNERS = ['hr', 'manager', 'it', 'finance', 'employee'];
function templateFields(body) {
  const kind = ['onboarding', 'offboarding'].includes(body.kind) ? body.kind : null;
  if (!kind) throw httpError('Choose joining or leaving.');
  const name = str(body.name, 80);
  if (!name) throw httpError('Name the checklist.');
  const items = (Array.isArray(body.items) ? body.items : []).map((i) => ({
    title: str(i.title, 200), owner: OWNERS.includes(i.owner) ? i.owner : 'hr', due_days: Math.max(-90, Math.min(365, parseInt(i.due_days, 10) || 0)),
  })).filter((i) => i.title);
  if (!items.length) throw httpError('Add at least one step.');
  if (items.length > 60) throw httpError('A checklist can have up to 60 steps.');
  return { kind, name, items };
}

exports.listTemplates = async (req, res) => {
  res.json({ success: true, data: (await ensureTemplates(req.tenant_id)).map((t) => ({ ...t, id: String(t._id) })) });
};
exports.createTemplate = async (req, res) => {
  try { res.status(201).json({ success: true, data: await ChecklistTemplate.create({ ...templateFields(req.body), tenant_id: req.tenant_id }) }); }
  catch (err) { fail(res, err); }
};
exports.updateTemplate = async (req, res) => {
  try {
    if (!validId(req.params.id)) return bad(res, 'Checklist not found.', 404);
    const t = await ChecklistTemplate.findOneAndUpdate({ _id: req.params.id, tenant_id: req.tenant_id }, { $set: templateFields(req.body) }, { new: true });
    if (!t) return bad(res, 'Checklist not found.', 404);
    res.json({ success: true, data: t });
  } catch (err) { fail(res, err); }
};
exports.deleteTemplate = async (req, res) => {
  if (!validId(req.params.id)) return bad(res, 'Checklist not found.', 404);
  const r = await ChecklistTemplate.deleteOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!r.deletedCount) return bad(res, 'Checklist not found.', 404);
  res.json({ success: true });
};

async function userOf(employeeId) {
  if (!employeeId) return null;
  const e = await Employee.findById(employeeId).select('user_id').lean();
  return e?.user_id || null;
}

async function startChecklist(req, emp, tpl) {
  const base = tpl.kind === 'onboarding'
    ? (emp.start_date && emp.start_date > new Date() ? emp.start_date : new Date())
    : (emp.end_date || new Date());
  const items = tpl.items.map((i) => ({ title: i.title, owner: i.owner, due_date: new Date(+base + (i.due_days || 0) * DAY) }));
  const list = await EmployeeChecklist.create({
    tenant_id: req.tenant_id, employee_id: emp._id, employee_name: emp.name, kind: tpl.kind, name: tpl.name, items, started_by: req.user._id,
  });
  // Tell the people whose steps these are.
  const who = { manager: await userOf(emp.manager_id), employee: tpl.kind === 'onboarding' ? emp.user_id : null };
  for (const [owner, userId] of Object.entries(who)) {
    const mine = items.filter((i) => i.owner === owner);
    if (!userId || !mine.length) continue;
    notifyLater('hr_task_due', {
      tenantId: req.tenant_id, users: [userId], actor: req.user,
      title: owner === 'employee' ? `Welcome, ${emp.name.split(' ')[0]}: ${mine.length} thing${mine.length === 1 ? '' : 's'} for you to do` : `${mine.length} step${mine.length === 1 ? '' : 's'} for you as ${emp.name}’s manager`,
      message: mine.slice(0, 3).map((i) => i.title).join('; '),
      link: '/ess',
    });
  }
  return list;
}

const checklistView = (c) => {
  const done = c.items.filter((i) => i.done).length;
  const now = new Date();
  return {
    id: String(c._id), employee_id: String(c.employee_id), employee_name: c.employee_name, kind: c.kind, name: c.name, status: c.status,
    created_at: c.createdAt, done, total: c.items.length,
    overdue: c.items.filter((i) => !i.done && i.due_date && i.due_date < now).length,
    items: c.items.map((i) => ({ id: String(i._id), title: i.title, owner: i.owner, due_date: i.due_date, done: i.done, done_at: i.done_at, done_by_name: i.done_by_name, note: i.note })),
  };
};

exports.listChecklists = async (req, res) => {
  const q = { tenant_id: req.tenant_id };
  if (['open', 'done', 'cancelled'].includes(req.query.status)) q.status = req.query.status;
  if (validId(req.query.employee_id)) q.employee_id = req.query.employee_id;
  const rows = await EmployeeChecklist.find(q).sort({ status: 1, createdAt: -1 }).limit(300).lean();
  res.json({ success: true, data: rows.map(checklistView) });
};

exports.startChecklist = async (req, res) => {
  try {
    const emp = await findEmployee(req, req.body.employee_id);
    if (!validId(req.body.template_id)) return bad(res, 'Choose a checklist.');
    const tpl = await ChecklistTemplate.findOne({ _id: req.body.template_id, tenant_id: req.tenant_id }).lean();
    if (!tpl) return bad(res, 'Checklist not found.', 404);
    if (await EmployeeChecklist.exists({ tenant_id: req.tenant_id, employee_id: emp._id, kind: tpl.kind, status: 'open' })) {
      return bad(res, `${emp.name} already has an open ${tpl.kind === 'onboarding' ? 'joining' : 'leaving'} checklist.`, 409);
    }
    const list = await startChecklist(req, emp, tpl);
    res.status(201).json({ success: true, data: checklistView(list.toObject()) });
  } catch (err) { fail(res, err); }
};

async function tickItem(list, itemId, body, user) {
  const item = list.items.id(itemId);
  if (!item) throw httpError('Step not found.', 404);
  if (body.done !== undefined) {
    item.done = !!body.done;
    item.done_at = item.done ? new Date() : null;
    item.done_by_name = item.done ? user.name : '';
  }
  if (body.note !== undefined) item.note = str(body.note, 500);
  if (list.status !== 'cancelled') list.status = list.items.every((i) => i.done) ? 'done' : 'open';
  await list.save();
  return list;
}

exports.tickChecklist = async (req, res) => {
  try {
    if (!validId(req.params.id)) return bad(res, 'Checklist not found.', 404);
    const list = await EmployeeChecklist.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
    if (!list) return bad(res, 'Checklist not found.', 404);
    if (list.status === 'cancelled') return bad(res, 'This checklist was cancelled.');
    await tickItem(list, req.params.itemId, req.body, req.user);
    res.json({ success: true, data: checklistView(list.toObject()) });
  } catch (err) { fail(res, err); }
};

exports.cancelChecklist = async (req, res) => {
  if (!validId(req.params.id)) return bad(res, 'Checklist not found.', 404);
  const list = await EmployeeChecklist.findOneAndUpdate({ _id: req.params.id, tenant_id: req.tenant_id, status: 'open' }, { $set: { status: 'cancelled' } }, { new: true }).lean();
  if (!list) return bad(res, 'Only an open checklist can be cancelled.', 404);
  res.json({ success: true, data: checklistView(list) });
};

// ═══ Conduct ═════════════════════════════════════════════════════════════════

const CONDUCT = {
  verbal_warning: 'Verbal warning', written_warning: 'Written warning', final_warning: 'Final written warning',
  suspension: 'Suspension', dismissal: 'Dismissal', note: 'File note', commendation: 'Commendation',
};
const WARNINGS = ['verbal_warning', 'written_warning', 'final_warning'];
const DEFAULT_MONTHS = { verbal_warning: 6, written_warning: 12, final_warning: 12 };

const conductView = (c, { forEmployee = false } = {}) => {
  const now = new Date();
  const active = !c.withdrawn_at && WARNINGS.includes(c.kind) && (!c.expires_at || c.expires_at > now);
  return {
    id: String(c._id), employee_id: String(c.employee_id?._id || c.employee_id), employee_name: c.employee_id?.name || '',
    kind: c.kind, kind_label: CONDUCT[c.kind], title: c.title, incident_date: c.incident_date, details: c.details, action: c.action,
    expires_at: c.expires_at, active, issued_by_name: c.issued_by_name, issued_at: c.createdAt,
    acknowledged_at: c.acknowledged_at, employee_response: c.employee_response,
    ...(forEmployee ? {} : { share_with_employee: c.share_with_employee, withdrawn_at: c.withdrawn_at, withdrawn_reason: c.withdrawn_reason }),
  };
};

exports.listConduct = async (req, res) => {
  const q = { tenant_id: req.tenant_id };
  if (validId(req.query.employee_id)) q.employee_id = req.query.employee_id;
  const rows = await ConductCase.find(q).sort({ incident_date: -1, createdAt: -1 }).limit(500).populate('employee_id', 'name').lean();
  res.json({ success: true, data: rows.map((c) => conductView(c)) });
};

exports.createConduct = async (req, res) => {
  try {
    const emp = await findEmployee(req, req.body.employee_id);
    const kind = CONDUCT[req.body.kind] ? req.body.kind : null;
    if (!kind) return bad(res, 'Choose what this is.');
    const title = str(req.body.title, 160);
    if (!title) return bad(res, 'Say briefly what happened.');
    const incident = readDate(req.body.incident_date, { required: true, label: 'date it happened' });
    if (incident > new Date(Date.now() + DAY)) return bad(res, 'The date it happened cannot be in the future.');
    let expires = null;
    if (WARNINGS.includes(kind)) {
      const months = req.body.valid_months === undefined || req.body.valid_months === '' ? DEFAULT_MONTHS[kind] : Math.max(0, Math.min(60, parseInt(req.body.valid_months, 10) || 0));
      if (months) expires = new Date(Date.UTC(incident.getUTCFullYear(), incident.getUTCMonth() + months, incident.getUTCDate()));
    }
    const share = req.body.share_with_employee === undefined ? kind !== 'note' : !!req.body.share_with_employee;
    const c = await ConductCase.create({
      tenant_id: req.tenant_id, employee_id: emp._id, kind, title, incident_date: incident,
      details: str(req.body.details, 5000), action: str(req.body.action, 2000), expires_at: expires,
      issued_by: req.user._id, issued_by_name: req.user.name, share_with_employee: share,
    });
    if (share && emp.user_id) {
      notifyLater('conduct_issued', {
        tenantId: req.tenant_id, users: [emp.user_id], actor: req.user,
        title: kind === 'commendation' ? `A commendation: ${title}` : `${CONDUCT[kind]}: ${title}`,
        message: kind === 'commendation' ? 'Well done. It is on your record.' : 'Please read it and acknowledge it in self-service. You can add your side.',
        link: '/ess',
      });
    }
    audit(req, 'CREATE', 'hr', `Recorded a ${CONDUCT[kind].toLowerCase()} for ${emp.name}`);
    res.status(201).json({ success: true, data: conductView({ ...c.toObject(), employee_id: { _id: emp._id, name: emp.name } }) });
  } catch (err) { fail(res, err); }
};

exports.withdrawConduct = async (req, res) => {
  if (!validId(req.params.id)) return bad(res, 'Record not found.', 404);
  const reason = str(req.body.reason, 500);
  if (!reason) return bad(res, 'Say why it is withdrawn.');
  const c = await ConductCase.findOneAndUpdate({ _id: req.params.id, tenant_id: req.tenant_id, withdrawn_at: null }, { $set: { withdrawn_at: new Date(), withdrawn_reason: reason } }, { new: true }).populate('employee_id', 'name').lean();
  if (!c) return bad(res, 'Record not found, or already withdrawn.', 404);
  audit(req, 'UPDATE', 'hr', `Withdrew a ${CONDUCT[c.kind].toLowerCase()} for ${c.employee_id?.name || 'an employee'}: ${reason}`);
  res.json({ success: true, data: conductView(c) });
};

// ═══ Training and certificates ═══════════════════════════════════════════════

const trainingView = (t) => {
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const days = t.expires_on ? Math.floor((+t.expires_on - +today) / DAY) : null;
  return {
    id: String(t._id), employee_id: String(t.employee_id?._id || t.employee_id), employee_name: t.employee_id?.name || '',
    title: t.title, kind: t.kind, provider: t.provider, completed_on: t.completed_on, expires_on: t.expires_on, cost: t.cost,
    notes: t.notes, has_certificate: !!(t.certificate?.name), certificate_name: t.certificate?.name || '',
    days_left: days, status: days === null ? 'current' : days < 0 ? 'expired' : days <= 30 ? 'expiring' : 'current',
  };
};

function trainingFields(body, partial) {
  const out = {};
  if (!partial || body.title !== undefined) { out.title = str(body.title, 160); if (!out.title) throw httpError('Name the course or certificate.'); }
  if (!partial || body.kind !== undefined) out.kind = ['course', 'certification', 'licence'].includes(body.kind) ? body.kind : 'course';
  if (!partial || body.provider !== undefined) out.provider = str(body.provider, 160);
  if (!partial || body.completed_on !== undefined) out.completed_on = readDate(body.completed_on, { label: 'completion date' });
  if (!partial || body.expires_on !== undefined) { out.expires_on = readDate(body.expires_on, { label: 'expiry date' }); out.warned_at = null; }
  if (!partial || body.cost !== undefined) { out.cost = Math.max(0, Number(body.cost) || 0); }
  if (!partial || body.notes !== undefined) out.notes = str(body.notes, 2000);
  if (body.certificate !== undefined) out.certificate = body.certificate ? readFile(body.certificate, 'certificate') : null;
  if (out.completed_on && out.expires_on && out.expires_on < out.completed_on) throw httpError('It cannot expire before it was completed.');
  return out;
}

exports.listTraining = async (req, res) => {
  const q = { tenant_id: req.tenant_id };
  if (validId(req.query.employee_id)) q.employee_id = req.query.employee_id;
  const rows = await TrainingRecord.find(q).select('-certificate.data').sort({ expires_on: 1, completed_on: -1 }).limit(1000).populate('employee_id', 'name status').lean();
  const live = rows.filter((t) => t.employee_id && t.employee_id.status !== 'terminated');
  const data = live.map(trainingView);
  res.json({
    success: true, data,
    summary: {
      expired: data.filter((t) => t.status === 'expired').length,
      expiring: data.filter((t) => t.status === 'expiring').length,
      spent_this_year: Math.round(live.filter((t) => t.completed_on && t.completed_on.getUTCFullYear() === new Date().getUTCFullYear()).reduce((s, t) => s + (t.cost || 0), 0) * 100) / 100,
    },
  });
};

exports.createTraining = async (req, res) => {
  try {
    const emp = await findEmployee(req, req.body.employee_id);
    const t = await TrainingRecord.create({ ...trainingFields(req.body, false), tenant_id: req.tenant_id, employee_id: emp._id, created_by: req.user._id });
    res.status(201).json({ success: true, data: trainingView({ ...t.toObject(), employee_id: { _id: emp._id, name: emp.name } }) });
  } catch (err) { fail(res, err); }
};

exports.updateTraining = async (req, res) => {
  try {
    if (!validId(req.params.id)) return bad(res, 'Record not found.', 404);
    const t = await TrainingRecord.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
    if (!t) return bad(res, 'Record not found.', 404);
    const f = trainingFields(req.body, true);
    const completed = f.completed_on !== undefined ? f.completed_on : t.completed_on;
    const expires = f.expires_on !== undefined ? f.expires_on : t.expires_on;
    if (completed && expires && expires < completed) return bad(res, 'It cannot expire before it was completed.');
    Object.assign(t, f);
    await t.save();
    await t.populate('employee_id', 'name');
    res.json({ success: true, data: trainingView(t.toObject()) });
  } catch (err) { fail(res, err); }
};

exports.deleteTraining = async (req, res) => {
  if (!validId(req.params.id)) return bad(res, 'Record not found.', 404);
  const r = await TrainingRecord.deleteOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!r.deletedCount) return bad(res, 'Record not found.', 404);
  res.json({ success: true });
};

exports.trainingCertificate = async (req, res) => {
  if (!validId(req.params.id)) return bad(res, 'Record not found.', 404);
  const q = { _id: req.params.id, tenant_id: req.tenant_id };
  if (!isHr(req.user)) {
    const me = await Employee.findOne({ tenant_id: req.tenant_id, user_id: req.user._id }).select('_id').lean();
    if (!me) return bad(res, 'Record not found.', 404);
    q.employee_id = me._id;
  }
  const t = await TrainingRecord.findOne(q).select('certificate').lean();
  if (!t?.certificate?.data) return bad(res, 'No certificate on file.', 404);
  res.json({ success: true, data: t.certificate });
};

/** Tell HR once per record when a certificate or licence is within 30 days of expiry. */
async function warnTrainingExpiry(now = new Date()) {
  const soon = new Date(+now + 30 * DAY);
  const rows = await TrainingRecord.find({ expires_on: { $ne: null, $lte: soon }, warned_at: null }).populate('employee_id', 'name status').lean();
  const byTenant = new Map();
  for (const t of rows) {
    if (!t.employee_id || t.employee_id.status === 'terminated') continue;
    if (!byTenant.has(String(t.tenant_id))) byTenant.set(String(t.tenant_id), []);
    byTenant.get(String(t.tenant_id)).push(t);
  }
  for (const [tenantId, list] of byTenant) {
    const expired = list.filter((t) => t.expires_on < now).length;
    notifyLater('training_expiring', {
      tenantId,
      title: expired ? `${expired} staff certificate${expired === 1 ? ' has' : 's have'} expired` + (list.length > expired ? `, ${list.length - expired} more within 30 days` : '') : `${list.length} staff certificate${list.length === 1 ? '' : 's'} expire within 30 days`,
      message: list.slice(0, 4).map((t) => `${t.employee_id.name}: ${t.title}`).join('; ') + (list.length > 4 ? ` and ${list.length - 4} more` : ''),
      link: '/hr/training',
    });
  }
  const ids = [...byTenant.values()].flat().map((t) => t._id);
  if (ids.length) await TrainingRecord.updateMany({ _id: { $in: ids } }, { $set: { warned_at: now } });
  return byTenant.size;
}
exports.warnTrainingExpiry = warnTrainingExpiry;

let timer = null;
exports.startPeopleWatch = () => {
  if (timer || process.env.NODE_ENV === 'test') return;
  const run = () => warnTrainingExpiry().catch((err) => console.error('[people] training expiry check failed:', err.message));
  setTimeout(run, 90 * 1000).unref?.();
  timer = setInterval(run, 12 * 3600 * 1000);
  timer.unref?.();
};

// ═══ Rota ════════════════════════════════════════════════════════════════════

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const addDays = (date, n) => ymd(new Date(Date.parse(`${date}T12:00:00Z`) + n * DAY));
function mondayOf(v) {
  const d = new Date(DATE.test(String(v || '')) ? `${v}T12:00:00Z` : Date.now());
  const back = (d.getUTCDay() + 6) % 7;
  return ymd(new Date(+d - back * DAY));
}
/** The shift as minutes from the start of `date`'s week-independent day zero. */
const span = (s, dayOffset = 0) => {
  const a = minutes(s.start) + dayOffset * 1440;
  let b = minutes(s.end) + dayOffset * 1440;
  if (b <= a) b += 1440;
  return [a, b];
};
const hoursOf = (s) => { const [a, b] = span(s); return Math.round(((b - a) / 60) * 100) / 100; };

/** The branch the person may plan: a branch manager only their own. */
function rotaBranch(req, requested) {
  if (req.user.role === 'branch_manager') return req.user.branch_id ? String(req.user.branch_id) : '__none__';
  return validId(requested) ? String(requested) : null;
}

async function leaveOn(tenantId, employeeIds, from, to) {
  return LeaveRequest.find({
    tenant_id: tenantId, employee_id: { $in: employeeIds }, status: 'approved',
    start_date: { $lte: new Date(`${to}T23:59:59Z`) }, end_date: { $gte: new Date(`${from}T00:00:00Z`) },
  }).select('employee_id start_date end_date leave_type').lean();
}

async function checkShift(req, s, ignoreId = null) {
  if (!DATE.test(s.date) || Number.isNaN(Date.parse(`${s.date}T12:00:00Z`))) throw httpError('Choose the day.');
  if (!TIME.test(s.start) || !TIME.test(s.end)) throw httpError('Enter start and end times like 08:00.');
  if (s.start === s.end) throw httpError('The shift needs to end at a different time than it starts.');
  const emp = await findEmployee(req, s.employee_id, { activeOnly: true });
  const scope = rotaBranch(req, null);
  if (scope && String(emp.branch_id || '') !== scope) throw httpError(`${emp.name} is not in your branch.`, 403);
  const leave = await leaveOn(req.tenant_id, [emp._id], s.date, s.date);
  if (leave.length) throw httpError(`${emp.name} is on approved leave on ${s.date}.`, 409);
  const near = await RotaShift.find({ tenant_id: req.tenant_id, employee_id: emp._id, date: { $in: [addDays(s.date, -1), s.date, addDays(s.date, 1)] }, ...(ignoreId ? { _id: { $ne: ignoreId } } : {}) }).lean();
  const [a, b] = span(s, 0);
  for (const o of near) {
    const off = o.date === s.date ? 0 : o.date < s.date ? -1 : 1;
    const [c, d] = span(o, off);
    if (a < d && c < b) throw httpError(`${emp.name} already works ${o.start}–${o.end} on ${o.date}.`, 409);
  }
  return emp;
}

const shiftView = (s) => ({
  id: String(s._id), employee_id: String(s.employee_id), branch_id: s.branch_id ? String(s.branch_id) : null,
  date: s.date, start: s.start, end: s.end, role: s.role, note: s.note, hours: hoursOf(s), published: !!s.published_at,
});

exports.getRota = async (req, res) => {
  const week = mondayOf(req.query.week);
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
  const branch = rotaBranch(req, req.query.branch_id);
  const empQ = { tenant_id: req.tenant_id, status: { $ne: 'terminated' } };
  if (branch) empQ.branch_id = branch === '__none__' ? null : branch;
  const employees = await Employee.find(empQ).select('name job_title branch_id user_id').sort({ name: 1 }).lean();
  const ids = employees.map((e) => e._id);
  const [shifts, leave] = await Promise.all([
    RotaShift.find({ tenant_id: req.tenant_id, employee_id: { $in: ids }, date: { $gte: days[0], $lte: days[6] } }).sort({ date: 1, start: 1 }).lean(),
    leaveOn(req.tenant_id, ids, days[0], days[6]),
  ]);
  const branches = req.user.role === 'branch_manager' ? [] : await Branch.find({ tenant_id: req.tenant_id, is_active: { $ne: false } }).select('name').sort({ name: 1 }).lean();
  res.json({
    success: true,
    data: {
      week_start: week, days, branch_id: branch === '__none__' ? null : branch,
      branches: branches.map((b) => ({ id: String(b._id), name: b.name })),
      employees: employees.map((e) => ({ id: String(e._id), name: e.name, job_title: e.job_title || '', branch_id: e.branch_id ? String(e.branch_id) : null, has_login: !!e.user_id })),
      shifts: shifts.map(shiftView),
      leave: leave.map((l) => ({ employee_id: String(l.employee_id), start: ymd(l.start_date), end: ymd(l.end_date), type: l.leave_type })),
      unpublished: shifts.filter((s) => !s.published_at).length,
    },
  });
};

const shiftInput = (b) => ({ employee_id: b.employee_id, date: str(b.date, 10), start: str(b.start, 5), end: str(b.end, 5), role: str(b.role, 60), note: str(b.note, 200) });

exports.createShift = async (req, res) => {
  try {
    const s = shiftInput(req.body);
    const emp = await checkShift(req, s);
    const shift = await RotaShift.create({ ...s, tenant_id: req.tenant_id, employee_id: emp._id, branch_id: emp.branch_id || null, created_by: req.user._id });
    res.status(201).json({ success: true, data: shiftView(shift) });
  } catch (err) { fail(res, err); }
};

async function findShift(req) {
  if (!validId(req.params.id)) throw httpError('Shift not found.', 404);
  const shift = await RotaShift.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!shift) throw httpError('Shift not found.', 404);
  const scope = rotaBranch(req, null);
  if (scope && String(shift.branch_id || '') !== scope) throw httpError('Shift not found.', 404);
  return shift;
}

exports.updateShift = async (req, res) => {
  try {
    const shift = await findShift(req);
    const s = shiftInput({ ...shift.toObject(), ...req.body, employee_id: req.body.employee_id || shift.employee_id });
    const emp = await checkShift(req, s, shift._id);
    const wasPublished = !!shift.published_at;
    Object.assign(shift, { ...s, employee_id: emp._id, branch_id: emp.branch_id || null, published_at: null });
    await shift.save();
    res.json({ success: true, data: shiftView(shift), was_published: wasPublished });
  } catch (err) { fail(res, err); }
};

exports.deleteShift = async (req, res) => {
  try {
    const shift = await findShift(req);
    await shift.deleteOne();
    if (shift.published_at) {
      const userId = await userOf(shift.employee_id);
      if (userId) notifyLater('rota_published', { tenantId: req.tenant_id, users: [userId], actor: req.user, title: `Your shift on ${shift.date} (${shift.start}–${shift.end}) was removed`, message: 'Check your rota in self-service.', link: '/ess' });
    }
    res.json({ success: true });
  } catch (err) { fail(res, err); }
};

/** Copy one week's shifts into another, leaving out any that would clash or fall on leave. */
exports.copyWeek = async (req, res) => {
  try {
    const from = mondayOf(req.body.from_week);
    const to = mondayOf(req.body.to_week);
    if (from === to) return bad(res, 'Choose a different week to copy from.');
    const branch = rotaBranch(req, req.body.branch_id);
    const q = { tenant_id: req.tenant_id, date: { $gte: from, $lte: addDays(from, 6) } };
    if (branch) q.branch_id = branch === '__none__' ? null : branch;
    const source = await RotaShift.find(q).lean();
    if (!source.length) return bad(res, 'There are no shifts in that week to copy.');
    const shift = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY);
    let copied = 0;
    const skipped = [];
    for (const s of source) {
      const next = { employee_id: s.employee_id, date: addDays(s.date, shift), start: s.start, end: s.end, role: s.role, note: s.note };
      try {
        const emp = await checkShift(req, next);
        await RotaShift.create({ ...next, tenant_id: req.tenant_id, employee_id: emp._id, branch_id: emp.branch_id || null, created_by: req.user._id });
        copied += 1;
      } catch (err) {
        skipped.push(err.message);
      }
    }
    res.json({ success: true, data: { copied, skipped } });
  } catch (err) { fail(res, err); }
};

/** Send the week's new and changed shifts to the people working them. */
exports.publishWeek = async (req, res) => {
  try {
    const week = mondayOf(req.body.week);
    const branch = rotaBranch(req, req.body.branch_id);
    const q = { tenant_id: req.tenant_id, date: { $gte: week, $lte: addDays(week, 6) }, published_at: null };
    if (branch) q.branch_id = branch === '__none__' ? null : branch;
    const fresh = await RotaShift.find(q).lean();
    if (!fresh.length) return bad(res, 'Everything this week has already been sent.');
    const now = new Date();
    await RotaShift.updateMany({ _id: { $in: fresh.map((s) => s._id) } }, { $set: { published_at: now } });
    const byEmp = new Map();
    for (const s of fresh) {
      if (!byEmp.has(String(s.employee_id))) byEmp.set(String(s.employee_id), []);
      byEmp.get(String(s.employee_id)).push(s);
    }
    const emps = await Employee.find({ _id: { $in: [...byEmp.keys()] } }).select('user_id').lean();
    const pretty = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    let told = 0;
    for (const e of emps) {
      if (!e.user_id) continue;
      const mine = byEmp.get(String(e._id)).sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
      notifyLater('rota_published', {
        tenantId: req.tenant_id, users: [e.user_id], actor: req.user,
        title: `Your shifts for the week of ${pretty(week)}`,
        message: mine.map((s) => `${pretty(s.date)} ${s.start}–${s.end}`).join(', '),
        link: '/ess',
      });
      told += 1;
    }
    audit(req, 'UPDATE', 'hr', `Published ${fresh.length} shift${fresh.length === 1 ? '' : 's'} for the week of ${week}`);
    res.json({ success: true, data: { published: fresh.length, people: byEmp.size, told } });
  } catch (err) { fail(res, err); }
};

// ═══ Self-service ════════════════════════════════════════════════════════════

/** Everything here that concerns the signed-in employee. */
exports.mine = async (req, res, employee) => {
  if (!employee) return res.json({ success: true, data: null });
  const tenantId = employee.tenant_id;
  const today = ymd(new Date());
  const [shifts, training, conduct, own, reports] = await Promise.all([
    RotaShift.find({ tenant_id: tenantId, employee_id: employee._id, date: { $gte: today, $lte: addDays(today, 20) }, published_at: { $ne: null } }).sort({ date: 1, start: 1 }).lean(),
    TrainingRecord.find({ tenant_id: tenantId, employee_id: employee._id }).select('-certificate.data').sort({ completed_on: -1 }).lean(),
    ConductCase.find({ tenant_id: tenantId, employee_id: employee._id, share_with_employee: true, withdrawn_at: null }).sort({ incident_date: -1 }).lean(),
    EmployeeChecklist.find({ tenant_id: tenantId, employee_id: employee._id, status: 'open' }).lean(),
    Employee.find({ tenant_id: tenantId, manager_id: employee._id }).select('_id').lean(),
  ]);
  const managed = reports.length
    ? await EmployeeChecklist.find({ tenant_id: tenantId, employee_id: { $in: reports.map((r) => r._id) }, status: 'open' }).lean()
    : [];
  const tasks = [];
  for (const c of own) for (const i of c.items) if (i.owner === 'employee') tasks.push({ checklist_id: String(c._id), item_id: String(i._id), title: i.title, due_date: i.due_date, done: i.done, for_name: '', kind: c.kind });
  for (const c of managed) for (const i of c.items) if (i.owner === 'manager') tasks.push({ checklist_id: String(c._id), item_id: String(i._id), title: i.title, due_date: i.due_date, done: i.done, for_name: c.employee_name, kind: c.kind });
  res.json({
    success: true,
    data: {
      shifts: shifts.map(shiftView),
      training: training.map(trainingView),
      conduct: conduct.map((c) => conductView(c, { forEmployee: true })),
      tasks: tasks.sort((a, b) => Number(a.done) - Number(b.done) || +new Date(a.due_date || 0) - +new Date(b.due_date || 0)),
    },
  });
};

exports.acknowledgeConduct = async (req, res, employee) => {
  if (!employee || !validId(req.params.id)) return bad(res, 'Record not found.', 404);
  const c = await ConductCase.findOne({ _id: req.params.id, tenant_id: employee.tenant_id, employee_id: employee._id, share_with_employee: true, withdrawn_at: null });
  if (!c) return bad(res, 'Record not found.', 404);
  if (c.acknowledged_at) return bad(res, 'You have already acknowledged this.');
  c.acknowledged_at = new Date();
  c.employee_response = str(req.body.response, 2000);
  await c.save();
  res.json({ success: true, data: conductView(c.toObject(), { forEmployee: true }) });
};

exports.tickMine = async (req, res, employee) => {
  try {
    if (!employee || !validId(req.params.id)) return bad(res, 'Checklist not found.', 404);
    const list = await EmployeeChecklist.findOne({ _id: req.params.id, tenant_id: employee.tenant_id, status: 'open' });
    if (!list) return bad(res, 'Checklist not found.', 404);
    const item = list.items.id(req.params.itemId);
    if (!item) return bad(res, 'Step not found.', 404);
    const ownStep = item.owner === 'employee' && String(list.employee_id) === String(employee._id);
    let managerStep = false;
    if (item.owner === 'manager') {
      const subject = await Employee.findById(list.employee_id).select('manager_id').lean();
      managerStep = String(subject?.manager_id || '') === String(employee._id);
    }
    if (!ownStep && !managerStep) return bad(res, 'This step is someone else’s.', 403);
    await tickItem(list, req.params.itemId, { done: req.body.done }, req.user);
    res.json({ success: true });
  } catch (err) { fail(res, err); }
};
