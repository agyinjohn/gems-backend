/**
 * Running many projects at once: who is loaded how heavily in which week, how
 * every project is doing at a glance, each project's risks and issues, and
 * templates to start new projects from a proven shape.
 */
const mongoose = require('mongoose');
const {
  Project, ProjectMilestone, ProjectTask, ProjectTimeLog, ProjectRisk, ProjectTemplate, Employee, LeaveRequest,
} = require('../models');
const { findScoped, isLeadOf, callerEmployeeId } = require('./projectController');
const projectService = require('../services/projectService');
const labour = require('../services/labourService');
const workload = require('../services/workloadService');
const { notifyLater } = require('../services/staffNotifyService');
const audit = require('../utils/audit');

const DAY = 86400000;
const STAFF = ['platform_admin', 'business_owner', 'branch_manager', 'accountant'];
const isStaff = (req) => STAFF.includes(req.user.role);
const isId = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const utc = (s) => new Date(`${String(s).slice(0, 10)}T00:00:00Z`);
const validDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s) && !Number.isNaN(utc(s).getTime());
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const OPEN_PROJECT = ['draft', 'active', 'on_hold'];

/** The projects the caller can see, still running. */
async function visibleProjects(req, extra = {}) {
  const filter = { tenant_id: req.tenant_id, status: { $in: OPEN_PROJECT }, ...extra };
  if (isStaff(req)) Object.assign(filter, req.branchFilter || {});
  else {
    const me = await callerEmployeeId(req);
    if (!me) return [];
    filter.$or = [{ manager_id: me }, { team: me }];
  }
  return Project.find(filter).populate('manager_id', 'name').lean();
}

// ── Workload ────────────────────────────────────────────────────────────────

/**
 * Each person's planned hours per week against their capacity. Managers see
 * everyone on their projects; a lead sees the people on projects they lead;
 * anyone else sees themselves.
 */
const workloadView = async (req, res) => {
  const weeksN = Math.min(Math.max(parseInt(req.query.weeks, 10) || 6, 1), 12);
  const today = dayKey(new Date());
  const first = workload.mondayOf(validDay(req.query.from) ? req.query.from : today);
  const weeks = Array.from({ length: weeksN }, (_, i) => new Date(first.getTime() + i * 7 * DAY));
  const last = new Date(first.getTime() + (weeksN * 7 - 1) * DAY);

  const projects = await visibleProjects(req, { status: { $in: ['active', 'on_hold'] } });
  const me = await callerEmployeeId(req);
  let peopleIds;
  if (isStaff(req)) peopleIds = new Set(projects.flatMap((p) => [p.manager_id?._id, ...(p.team || [])]).filter(Boolean).map(String));
  else {
    const led = projects.filter((p) => me && String(p.manager_id?._id || '') === String(me));
    peopleIds = new Set(led.flatMap((p) => [p.manager_id?._id, ...(p.team || [])]).filter(Boolean).map(String));
    if (me) peopleIds.add(String(me));
  }
  if (req.query.employee_id && isId(req.query.employee_id)) peopleIds = new Set([...peopleIds].filter((x) => x === req.query.employee_id));
  const ids = [...peopleIds];

  const projectIds = projects.map((p) => p._id);
  const [people, tasks, logs, leaveRows, settings] = await Promise.all([
    Employee.find({ _id: { $in: ids }, tenant_id: req.tenant_id }).select('name job_title').sort({ name: 1 }).lean(),
    // Every open task anyone here has, on projects the caller can see.
    ProjectTask.find({ tenant_id: req.tenant_id, project_id: { $in: projectIds }, assignee_id: { $in: ids }, status: { $ne: 'done' } })
      .select('name assignee_id estimate_hours start_date due_date project_id').lean(),
    ProjectTimeLog.find({
      tenant_id: req.tenant_id, employee_id: { $in: ids }, work_date: { $gte: first, $lte: last }, status: { $ne: 'rejected' },
    }).select('employee_id work_date hours').lean(),
    LeaveRequest.find({
      tenant_id: req.tenant_id, employee_id: { $in: ids }, status: 'approved', start_date: { $lte: last }, end_date: { $gte: first },
    }).select('employee_id start_date end_date').lean(),
    labour.getSettings(req.tenant_id),
  ]);
  const byProject = new Map(projects.map((p) => [String(p._id), { id: String(p._id), code: p.code, name: p.name }]));
  for (const t of tasks) t.project = byProject.get(String(t.project_id));

  // Hours already booked on these tasks come off their estimates.
  const bookedRows = tasks.length ? await ProjectTimeLog.aggregate([
    { $match: { tenant_id: new mongoose.Types.ObjectId(String(req.tenant_id)), task_id: { $in: tasks.map((t) => t._id) }, status: { $ne: 'rejected' } } },
    { $group: { _id: '$task_id', hours: { $sum: '$hours' } } },
  ]) : [];
  const booked = new Map(bookedRows.map((r) => [String(r._id), r.hours]));
  const leave = new Map();
  for (const l of leaveRows) leave.set(String(l.employee_id), [...(leave.get(String(l.employee_id)) || []), l]);

  const rows = workload.grid({ people, tasks, booked, logs, leave, weeks, hoursPerDay: settings.standard_hours_per_day, today });
  res.json({
    success: true,
    data: {
      weeks: weeks.map(dayKey),
      hours_per_day: settings.standard_hours_per_day,
      people: rows,
      scope: isStaff(req) ? 'everyone' : rows.length > 1 ? 'my_team' : 'me',
    },
  });
};

// ── Portfolio ───────────────────────────────────────────────────────────────

/**
 * How a project is doing, red, amber or green, with the reasons in words.
 * Red is something already wrong; amber is something heading that way.
 */
function health({ project, fin, lateStages, overdueTasks, risks, today }) {
  const red = []; const amber = [];
  const end = project.planned_end_date ? dayKey(project.planned_end_date) : null;
  if (end && end < today) red.push(`Past its end date (${new Date(project.planned_end_date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })})`);
  if (fin.is_over_budget) red.push('Over budget');
  if (lateStages > 0) red.push(`${lateStages} stage${lateStages === 1 ? '' : 's'} late`);
  const severe = risks.filter((r) => r.score >= 20).length;
  if (severe) red.push(`${severe} severe risk${severe === 1 ? '' : 's'} or issue${severe === 1 ? '' : 's'} open`);
  if (overdueTasks > 0) amber.push(`${overdueTasks} task${overdueTasks === 1 ? '' : 's'} overdue`);
  if (!fin.is_over_budget && fin.budget > 0 && fin.forecast_cost >= fin.budget * 0.9) amber.push('Cost near the budget');
  if (end && end >= today) {
    const daysLeft = Math.round((utc(end) - utc(today)) / DAY);
    if (daysLeft <= 14 && (project.progress_pct || 0) < 75) amber.push(`Ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'} at ${Math.round(project.progress_pct || 0)}% done`);
  }
  const high = risks.filter((r) => r.score >= 12 && r.score < 20).length;
  if (high) amber.push(`${high} high risk${high === 1 ? '' : 's'} open`);
  if (project.status === 'on_hold') amber.push('On hold');
  return { rating: red.length ? 'red' : amber.length ? 'amber' : 'green', reasons: [...red, ...amber] };
}

const portfolio = async (req, res) => {
  const projects = await visibleProjects(req);
  const ids = projects.map((p) => p._id);
  const today = dayKey(new Date());
  const now = utc(today);
  const [stageRows, taskRows, riskRows, fins] = await Promise.all([
    ProjectMilestone.aggregate([
      { $match: { tenant_id: new mongoose.Types.ObjectId(String(req.tenant_id)), project_id: { $in: ids }, status: { $ne: 'completed' }, planned_end: { $lt: now } } },
      { $group: { _id: '$project_id', n: { $sum: 1 } } },
    ]),
    ProjectTask.aggregate([
      { $match: { tenant_id: new mongoose.Types.ObjectId(String(req.tenant_id)), project_id: { $in: ids } } },
      { $group: {
        _id: '$project_id',
        total: { $sum: 1 },
        done: { $sum: { $cond: [{ $eq: ['$status', 'done'] }, 1, 0] } },
        overdue: { $sum: { $cond: [{ $and: [{ $ne: ['$status', 'done'] }, { $lt: ['$due_date', now] }, { $ne: [{ $ifNull: ['$due_date', null] }, null] }] }, 1, 0] } },
      } },
    ]),
    ProjectRisk.find({ tenant_id: req.tenant_id, project_id: { $in: ids }, status: { $ne: 'closed' } }).select('project_id kind score').lean(),
    Promise.all(projects.map((p) => projectService.getFinancials(p._id, req.tenant_id).catch(() => null))),
  ]);
  const late = new Map(stageRows.map((r) => [String(r._id), r.n]));
  const tasks = new Map(taskRows.map((r) => [String(r._id), r]));

  const rows = projects.map((p, i) => {
    const id = String(p._id);
    const fin = fins[i] || {};
    const risks = riskRows.filter((r) => String(r.project_id) === id);
    const t = tasks.get(id) || { total: 0, done: 0, overdue: 0 };
    return {
      id, code: p.code, name: p.name, project_type: p.project_type || 'construction', status: p.status,
      customer_name: p.customer_name || '', lead: p.manager_id ? { id: String(p.manager_id._id), name: p.manager_id.name } : null,
      progress_pct: Math.round(p.progress_pct || 0),
      start_date: p.start_date || null, planned_end_date: p.planned_end_date || null,
      currency: fin.currency || p.currency || 'GHS',
      contract: round2(fin.effective_contract ?? p.contract_value ?? 0),
      budget: round2(fin.budget || 0), forecast_cost: round2(fin.forecast_cost || 0),
      invoiced: round2(fin.invoiced || 0), received: round2(fin.received || 0),
      tasks: { total: t.total, done: t.done, overdue: t.overdue },
      late_stages: late.get(id) || 0,
      open_risks: risks.filter((r) => r.kind === 'risk').length,
      open_issues: risks.filter((r) => r.kind === 'issue').length,
      health: health({ project: p, fin, lateStages: late.get(id) || 0, overdueTasks: t.overdue, risks, today }),
    };
  });
  const order = { red: 0, amber: 1, green: 2 };
  rows.sort((a, b) => order[a.health.rating] - order[b.health.rating] || a.code.localeCompare(b.code));

  const totals = {};
  for (const r of rows) {
    const c = totals[r.currency] || (totals[r.currency] = { currency: r.currency, contract: 0, invoiced: 0, received: 0 });
    c.contract = round2(c.contract + r.contract); c.invoiced = round2(c.invoiced + r.invoiced); c.received = round2(c.received + r.received);
  }
  res.json({
    success: true,
    data: {
      projects: rows,
      counts: { red: rows.filter((r) => r.health.rating === 'red').length, amber: rows.filter((r) => r.health.rating === 'amber').length, green: rows.filter((r) => r.health.rating === 'green').length },
      totals: Object.values(totals),
    },
  });
};

// ── Risks and issues ────────────────────────────────────────────────────────

const scoreOf = (kind, likelihood, impact) => (kind === 'issue' ? impact * 5 : likelihood * impact);
const peopleOn = (project) => [project.manager_id, ...(project.team || [])].filter(Boolean).map(String);

async function readRisk(req, project, body, existing) {
  const out = {};
  if (body.kind !== undefined || !existing) {
    const k = body.kind || 'risk';
    if (!['risk', 'issue'].includes(k)) return { error: 'Choose risk or issue.' };
    out.kind = k;
  }
  if (body.title !== undefined || !existing) {
    const t = String(body.title || '').trim();
    if (!t || t.length > 200) return { error: 'Give it a short title, under 200 characters.' };
    out.title = t;
  }
  for (const [f, max] of [['description', 4000], ['response', 2000], ['closed_note', 1000]]) {
    if (body[f] === undefined) continue;
    const v = String(body[f] || '').trim();
    if (v.length > max) return { error: `Keep the ${f === 'response' ? 'plan' : f.replace('_', ' ')} under ${max} characters.` };
    out[f] = v;
  }
  for (const f of ['likelihood', 'impact']) {
    if (body[f] === undefined) continue;
    const n = Number(body[f]);
    if (!Number.isInteger(n) || n < 1 || n > 5) return { error: `${f === 'impact' ? 'Impact' : 'Likelihood'} is 1 to 5.` };
    out[f] = n;
  }
  if (body.status !== undefined) {
    if (!['open', 'mitigating', 'closed'].includes(body.status)) return { error: 'Status is open, being handled, or closed.' };
    out.status = body.status;
  }
  if (body.owner_id !== undefined) {
    if (!body.owner_id) out.owner_id = null;
    else {
      if (!isId(String(body.owner_id)) || !peopleOn(project).includes(String(body.owner_id))) return { error: 'The owner has to be the lead or someone on the team.' };
      out.owner_id = body.owner_id;
    }
  }
  if (body.due_date !== undefined) {
    if (!body.due_date) out.due_date = null;
    else if (!validDay(body.due_date)) return { error: 'The review date is not a date.' };
    else out.due_date = utc(body.due_date);
  }
  const kind = out.kind || existing?.kind || 'risk';
  out.score = scoreOf(kind, out.likelihood ?? existing?.likelihood ?? 3, out.impact ?? existing?.impact ?? 3);
  return { fields: out };
}

const shapeRisk = (r) => ({
  id: String(r._id), ref: `${r.kind === 'issue' ? 'I' : 'R'}-${r.number}`, kind: r.kind, title: r.title, description: r.description || '',
  likelihood: r.likelihood, impact: r.impact, score: r.score, status: r.status,
  owner: r.owner_id && r.owner_id.name ? { id: String(r.owner_id._id), name: r.owner_id.name } : null,
  response: r.response || '', due_date: r.due_date || null, closed_at: r.closed_at || null, closed_note: r.closed_note || '',
  createdAt: r.createdAt, updatedAt: r.updatedAt,
});

function tellOwner(req, project, risk) {
  if (!risk.owner_id) return;
  notifyLater('project_risk_owned', {
    tenantId: req.tenant_id, employees: [risk.owner_id], actor: req.user,
    title: `${req.user.name} made you the owner of ${risk.kind === 'issue' ? 'an issue' : 'a risk'} on ${project.code}`,
    message: risk.title,
    link: `/projects/${project._id}?tab=risks`,
  });
}

const listRisks = async (req, res) => {
  const project = await findScoped(req);
  if (!project) return bad(res, 'Project not found.', 404);
  const rows = await ProjectRisk.find({ tenant_id: req.tenant_id, project_id: project._id })
    .populate('owner_id', 'name').sort({ status: 1, score: -1, number: 1 }).lean();
  // Open first (open, then being handled), worst first; closed at the end.
  const rank = { open: 0, mitigating: 1, closed: 2 };
  rows.sort((a, b) => rank[a.status] - rank[b.status] || b.score - a.score || a.number - b.number);
  res.json({ success: true, data: rows.map(shapeRisk) });
};

const createRisk = async (req, res) => {
  const project = await findScoped(req);
  if (!project) return bad(res, 'Project not found.', 404);
  const { fields, error } = await readRisk(req, project, req.body || {}, null);
  if (error) return bad(res, error);
  let risk;
  for (let i = 0; i < 5 && !risk; i++) {
    const last = await ProjectRisk.findOne({ project_id: project._id, tenant_id: req.tenant_id }).sort({ number: -1 }).select('number').lean();
    try {
      risk = await ProjectRisk.create({
        likelihood: 3, impact: 3, ...fields,
        number: (last?.number || 0) + 1 + i, tenant_id: req.tenant_id, project_id: project._id, created_by: req.user._id,
      });
    } catch (e) { if (e.code !== 11000) throw e; }
  }
  await risk.populate('owner_id', 'name');
  res.status(201).json({ success: true, data: shapeRisk(risk.toObject()) });
  if (risk.owner_id && String(risk.owner_id._id) !== String(await callerEmployeeId(req) || '')) tellOwner(req, project, { ...risk.toObject(), owner_id: risk.owner_id._id });
};

const updateRisk = async (req, res) => {
  const project = await findScoped(req);
  if (!project) return bad(res, 'Project not found.', 404);
  const risk = isId(req.params.riskId) && await ProjectRisk.findOne({ _id: req.params.riskId, project_id: project._id, tenant_id: req.tenant_id });
  if (!risk) return bad(res, 'Not found.', 404);
  const { fields, error } = await readRisk(req, project, req.body || {}, risk);
  if (error) return bad(res, error);
  const ownerBefore = String(risk.owner_id || '');
  Object.assign(risk, fields);
  if (fields.status === 'closed' && !risk.closed_at) risk.closed_at = new Date();
  if (fields.status && fields.status !== 'closed') { risk.closed_at = undefined; }
  await risk.save();
  await risk.populate('owner_id', 'name');
  res.json({ success: true, data: shapeRisk(risk.toObject()) });
  const ownerNow = String(risk.owner_id?._id || '');
  if (ownerNow && ownerNow !== ownerBefore && ownerNow !== String(await callerEmployeeId(req) || '')) tellOwner(req, project, { ...risk.toObject(), owner_id: risk.owner_id._id });
};

const removeRisk = async (req, res) => {
  const project = await findScoped(req);
  if (!project) return bad(res, 'Project not found.', 404);
  if (!isStaff(req) && !await isLeadOf(req, project)) return bad(res, 'Only the project lead or a manager can delete these. Close it instead.', 403);
  const risk = isId(req.params.riskId) && await ProjectRisk.findOne({ _id: req.params.riskId, project_id: project._id, tenant_id: req.tenant_id });
  if (!risk) return bad(res, 'Not found.', 404);
  await risk.deleteOne();
  res.json({ success: true });
};

// ── Templates ───────────────────────────────────────────────────────────────

const daysFrom = (base, d) => (d ? Math.round((utc(dayKey(d)) - base) / DAY) : null);

/** Save a project's stages and tasks as a template. */
const saveTemplate = async (req, res) => {
  const { project_id, name, description } = req.body || {};
  if (!isId(String(project_id || ''))) return bad(res, 'Choose the project to copy.');
  const n = String(name || '').trim();
  if (!n || n.length > 120) return bad(res, 'Name the template, under 120 characters.');
  const project = await Project.findOne({ _id: project_id, tenant_id: req.tenant_id }).lean();
  if (!project) return bad(res, 'Project not found.', 404);
  if (await ProjectTemplate.exists({ tenant_id: req.tenant_id, name: n })) return bad(res, `There is already a template called ${n}.`);

  const [stages, tasks] = await Promise.all([
    ProjectMilestone.find({ project_id: project._id, tenant_id: req.tenant_id }).sort({ sequence: 1, createdAt: 1 }).lean(),
    ProjectTask.find({ project_id: project._id, tenant_id: req.tenant_id }).sort({ position: 1, createdAt: 1 }).lean(),
  ]);
  if (!stages.length && !tasks.length) return bad(res, 'This project has no stages or tasks to copy yet.');
  // Dates are kept as days from the project's start (or its earliest date).
  const dates = [project.start_date, ...stages.flatMap((s) => [s.planned_start, s.planned_end]), ...tasks.flatMap((t) => [t.start_date, t.due_date])].filter(Boolean).map((d) => utc(dayKey(d)));
  const base = project.start_date ? utc(dayKey(project.start_date)) : (dates.length ? new Date(Math.min(...dates)) : utc(dayKey(project.createdAt)));
  const stageIndex = new Map(stages.map((s, i) => [String(s._id), i]));
  const taskIndex = new Map(tasks.map((t, i) => [String(t._id), i]));

  const tpl = await ProjectTemplate.create({
    tenant_id: req.tenant_id, name: n, description: String(description || '').slice(0, 1000),
    project_type: project.project_type || 'general', report_frequency: project.report_frequency || 'weekly',
    length_days: project.planned_end_date ? daysFrom(base, project.planned_end_date) : null,
    milestones: stages.map((s) => ({
      name: s.name, description: s.description || '', weight: s.weight ?? 1, billable_amount: s.billable_amount || 0,
      start_offset: daysFrom(base, s.planned_start), end_offset: daysFrom(base, s.planned_end),
    })),
    tasks: tasks.map((t) => ({
      name: t.name, description: t.description || '',
      milestone_index: t.milestone_id && stageIndex.has(String(t.milestone_id)) ? stageIndex.get(String(t.milestone_id)) : null,
      type: t.type || 'task', priority: t.priority || 'normal', weight: t.weight ?? 1,
      estimate_hours: t.estimate_hours ?? null, story_points: t.story_points ?? null,
      labels: t.labels || [], checklist: (t.checklist || []).map((c) => c.text),
      start_offset: daysFrom(base, t.start_date), due_offset: daysFrom(base, t.due_date),
      depends_on: (t.depends_on || []).map((d) => taskIndex.get(String(d))).filter((x) => x !== undefined),
    })),
    source_project_id: project._id,
    created_by: req.user._id, created_by_name: req.user.name,
  });
  res.status(201).json({ success: true, data: { id: String(tpl._id), name: tpl.name, stages: tpl.milestones.length, tasks: tpl.tasks.length } });
  await audit(req, 'PROJECT_TEMPLATE_SAVED', 'projects', `${req.user.name} saved ${project.code} as the template "${n}"`, {});
};

const listTemplates = async (req, res) => {
  const rows = await ProjectTemplate.find({ tenant_id: req.tenant_id }).sort({ name: 1 }).lean();
  res.json({
    success: true,
    data: rows.map((t) => ({
      id: String(t._id), name: t.name, description: t.description || '', project_type: t.project_type,
      length_days: t.length_days, stages: t.milestones.length, tasks: t.tasks.length, used_count: t.used_count || 0,
      stage_names: t.milestones.map((m) => m.name), created_by_name: t.created_by_name, createdAt: t.createdAt,
    })),
  });
};

const removeTemplate = async (req, res) => {
  const t = isId(req.params.templateId) && await ProjectTemplate.findOne({ _id: req.params.templateId, tenant_id: req.tenant_id });
  if (!t) return bad(res, 'Template not found.', 404);
  await t.deleteOne();
  res.json({ success: true });
};

/**
 * Lay a template's stages and tasks onto a new project, dated from its start.
 * Called by project creation; tasks start unassigned and to do.
 */
async function applyTemplate(req, project, templateId) {
  const tpl = await ProjectTemplate.findOne({ _id: templateId, tenant_id: req.tenant_id }).lean();
  if (!tpl) return null;
  const start = project.start_date ? utc(dayKey(project.start_date)) : utc(dayKey(new Date()));
  const at = (offset) => (offset == null ? null : new Date(start.getTime() + offset * DAY));
  const stages = tpl.milestones.length ? await ProjectMilestone.insertMany(tpl.milestones.map((m, i) => ({
    tenant_id: req.tenant_id, project_id: project._id, name: m.name, description: m.description || '',
    weight: m.weight ?? 1, sequence: i, billable_amount: m.billable_amount || 0,
    planned_start: at(m.start_offset), planned_end: at(m.end_offset),
  }))) : [];
  const ids = tpl.tasks.map(() => new mongoose.Types.ObjectId());
  if (tpl.tasks.length) {
    await ProjectTask.insertMany(tpl.tasks.map((t, i) => ({
      _id: ids[i], tenant_id: req.tenant_id, project_id: project._id,
      milestone_id: t.milestone_index != null && stages[t.milestone_index] ? stages[t.milestone_index]._id : null,
      name: t.name, description: t.description || '', status: 'todo', position: i,
      type: t.type || 'task', priority: t.priority || 'normal', weight: t.weight ?? 1,
      estimate_hours: t.estimate_hours ?? null, story_points: t.story_points ?? null,
      labels: t.labels || [], checklist: (t.checklist || []).map((text) => ({ text, done: false })),
      start_date: at(t.start_offset), due_date: at(t.due_offset),
      depends_on: (t.depends_on || []).filter((j) => ids[j]).map((j) => ids[j]),
      created_by: req.user._id,
    })));
  }
  const patch = {};
  if (!project.planned_end_date && tpl.length_days != null) patch.planned_end_date = at(tpl.length_days);
  if (Object.keys(patch).length) await Project.updateOne({ _id: project._id }, { $set: patch });
  await ProjectTemplate.updateOne({ _id: tpl._id }, { $inc: { used_count: 1 } });
  await projectService.recalculate(project._id, req.tenant_id);
  return { name: tpl.name, stages: stages.length, tasks: tpl.tasks.length, ...patch };
}

module.exports = {
  workloadView, portfolio, listRisks, createRisk, updateRisk, removeRisk,
  saveTemplate, listTemplates, removeTemplate, applyTemplate, health,
};
