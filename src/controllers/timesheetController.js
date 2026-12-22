/**
 * Timesheets: the hours a person works on projects, booked by themselves.
 *
 * A person books time against projects they are on, a day at a time or with
 * a running clock, then sends the week in. The project's lead (or a manager)
 * approves or turns it down with a reason; turned-down hours go back to the
 * person to fix and send again. Only approved hours cost the project or reach
 * an invoice.
 */
const mongoose = require('mongoose');
const {
  Project, ProjectTask, ProjectTimeLog, ProjectTimer, Employee, User,
} = require('../models');
const labour = require('../services/labourService');
const { notifyLater } = require('../services/staffNotifyService');

const DAY = 86400000;
const STAFF = ['platform_admin', 'business_owner', 'branch_manager', 'accountant'];
const isStaff = (req) => STAFF.includes(req.user.role);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isId = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const utcDay = (s) => new Date(`${s}T00:00:00Z`);
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });
const short = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Monday of the week holding this day (or today), as a UTC midnight. */
function weekOf(value) {
  const d = value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? utcDay(value) : utcDay(new Date().toISOString().slice(0, 10));
  const back = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - back * DAY);
}

/** Today as the business sees it, give or take a timezone: a day's grace. */
const latestBookable = () => utcDay(new Date(Date.now() + DAY).toISOString().slice(0, 10));

async function me(req) {
  return Employee.findOne({ tenant_id: req.tenant_id, user_id: req.user._id })
    .select('name gross_salary hourly_rate').lean();
}

/** Projects a person can book time on: ones they lead or are on, still running. */
const openProjectsFor = (req, empId) => Project.find({
  tenant_id: req.tenant_id,
  status: { $in: ['active', 'on_hold'] },
  $or: [{ manager_id: empId }, { team: empId }],
}).select('code name manager_id status').sort({ code: 1 }).lean();

async function costRate(req, employee) {
  const settings = await labour.getSettings(req.tenant_id);
  return labour.resolveHourlyRate(employee, settings).rate;
}

/** Read and check an entry's fields against what this person may book. */
async function readEntry(req, emp, body, existing) {
  const out = {};
  if (body.project_id !== undefined || !existing) {
    if (!isId(body.project_id)) return { error: 'Choose a project.' };
    const projects = await openProjectsFor(req, emp._id);
    if (!projects.some((p) => String(p._id) === body.project_id)) return { error: 'You can only book time on projects you are on.' };
    out.project_id = body.project_id;
  }
  const projectId = out.project_id || String(existing.project_id);
  if (body.task_id !== undefined) {
    if (!body.task_id) out.task_id = null;
    else {
      if (!isId(body.task_id) || !await ProjectTask.exists({ _id: body.task_id, project_id: projectId, tenant_id: req.tenant_id })) {
        return { error: 'That task is not on this project.' };
      }
      out.task_id = body.task_id;
    }
  }
  if (body.work_date !== undefined || !existing) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.work_date || ''))) return { error: 'Choose the day.' };
    const day = utcDay(body.work_date);
    if (day > latestBookable()) return { error: 'Hours can\'t be booked for a day that hasn\'t happened yet.' };
    if (day < new Date(Date.now() - 120 * DAY)) return { error: 'That day is too long ago to book; ask your manager.' };
    out.work_date = day;
  }
  if (body.hours !== undefined || !existing) {
    const h = Number(body.hours);
    if (!Number.isFinite(h) || h <= 0 || h > 24) return { error: 'Hours must be more than 0 and no more than 24.' };
    out.hours = round2(h);
  }
  if (body.billable !== undefined) out.billable = !!body.billable;
  if (body.notes !== undefined) {
    const n = String(body.notes || '');
    if (n.length > 500) return { error: 'Keep the note under 500 characters.' };
    out.notes = n;
  }
  // No more than 24 hours in one day, across every project.
  const day = out.work_date || existing.work_date;
  const hours = out.hours ?? existing.hours;
  const others = await ProjectTimeLog.aggregate([
    { $match: { tenant_id: new mongoose.Types.ObjectId(String(req.tenant_id)), employee_id: emp._id, work_date: day, ...(existing ? { _id: { $ne: existing._id } } : {}), status: { $ne: 'rejected' } } },
    { $group: { _id: null, h: { $sum: '$hours' } } },
  ]);
  if ((others[0]?.h || 0) + hours > 24) return { error: `That would make more than 24 hours on ${short(day)}.` };
  return { fields: out };
}

const editable = (l) => ['draft', 'rejected'].includes(l.status) && ['timesheet', 'timer'].includes(l.source);

/** The person's week: their projects and tasks, what they've booked, and their clock. */
const myWeek = async (req, res) => {
  const emp = await me(req);
  if (!emp) return res.json({ success: true, linked: false, data: null });
  const start = weekOf(req.query.week);
  const end = new Date(start.getTime() + 7 * DAY);
  const [projects, logs, timer] = await Promise.all([
    openProjectsFor(req, emp._id),
    ProjectTimeLog.find({ tenant_id: req.tenant_id, employee_id: emp._id, work_date: { $gte: start, $lt: end } })
      .populate('project_id', 'code name').populate('task_id', 'name').sort({ work_date: 1, createdAt: 1 }).lean(),
    ProjectTimer.findOne({ tenant_id: req.tenant_id, employee_id: emp._id })
      .populate('project_id', 'code name').populate('task_id', 'name').lean(),
  ]);
  const tasks = await ProjectTask.find({
    tenant_id: req.tenant_id, project_id: { $in: projects.map((p) => p._id) }, status: { $ne: 'done' },
  }).select('name project_id assignee_id').sort({ position: 1 }).lean();

  res.json({
    success: true,
    linked: true,
    data: {
      week_start: dayKey(start),
      days: Array.from({ length: 7 }, (_, i) => dayKey(new Date(start.getTime() + i * DAY))),
      projects: projects.map((p) => ({
        id: String(p._id), code: p.code, name: p.name,
        tasks: tasks.filter((t) => String(t.project_id) === String(p._id))
          .map((t) => ({ id: String(t._id), name: t.name, mine: String(t.assignee_id || '') === String(emp._id) })),
      })),
      entries: logs.map((l) => ({
        id: String(l._id),
        project: l.project_id ? { id: String(l.project_id._id), code: l.project_id.code, name: l.project_id.name } : null,
        task: l.task_id ? { id: String(l.task_id._id), name: l.task_id.name } : null,
        work_date: dayKey(l.work_date), hours: l.hours, billable: l.billable !== false, notes: l.notes || '',
        status: l.status || 'approved', source: l.source, rejected_reason: l.rejected_reason || '',
        editable: editable({ status: l.status || 'approved', source: l.source }),
      })),
      timer: timer ? {
        project: timer.project_id ? { id: String(timer.project_id._id), code: timer.project_id.code, name: timer.project_id.name } : null,
        task: timer.task_id ? { id: String(timer.task_id._id), name: timer.task_id.name } : null,
        started_at: timer.started_at, billable: timer.billable, notes: timer.notes || '',
      } : null,
    },
  });
};

const addEntry = async (req, res) => {
  const emp = await me(req);
  if (!emp) return bad(res, 'Your login is not linked to a staff record, so it has no timesheet.', 403);
  const { fields, error } = await readEntry(req, emp, req.body || {}, null);
  if (error) return bad(res, error);
  const rate = await costRate(req, emp);
  const log = await ProjectTimeLog.create({
    billable: true, ...fields,
    tenant_id: req.tenant_id, employee_id: emp._id,
    hourly_rate: rate, cost: round2(fields.hours * rate),
    source: 'timesheet', status: 'draft', created_by: req.user._id,
  });
  res.status(201).json({ success: true, data: { id: String(log._id), status: log.status } });
};

const updateEntry = async (req, res) => {
  const emp = await me(req);
  if (!emp || !isId(req.params.entryId)) return bad(res, 'Entry not found.', 404);
  const log = await ProjectTimeLog.findOne({ _id: req.params.entryId, tenant_id: req.tenant_id, employee_id: emp._id });
  if (!log) return bad(res, 'Entry not found.', 404);
  if (!editable(log)) return bad(res, log.status === 'submitted' ? 'This is waiting for approval and can\'t be changed now.' : 'Approved hours can\'t be changed. Ask your manager.');
  const { fields, error } = await readEntry(req, emp, req.body || {}, log);
  if (error) return bad(res, error);
  Object.assign(log, fields);
  log.cost = round2(log.hours * (log.hourly_rate || 0));
  // Fixing turned-down hours puts them back in your hands to send again.
  if (log.status === 'rejected') { log.status = 'draft'; log.rejected_reason = undefined; }
  await log.save();
  res.json({ success: true, data: { id: String(log._id), status: log.status } });
};

const removeEntry = async (req, res) => {
  const emp = await me(req);
  if (!emp || !isId(req.params.entryId)) return bad(res, 'Entry not found.', 404);
  const log = await ProjectTimeLog.findOne({ _id: req.params.entryId, tenant_id: req.tenant_id, employee_id: emp._id });
  if (!log) return bad(res, 'Entry not found.', 404);
  if (!editable(log)) return bad(res, 'Only hours not yet sent in (or turned down) can be removed.');
  await log.deleteOne();
  res.json({ success: true });
};

/** Who should approve hours on these projects: each lead, or the owners if a project has none to ask. */
async function approversFor(req, projects, empId) {
  const out = new Map();
  const owners = (await User.find({ tenant_id: req.tenant_id, role: 'business_owner', is_active: true }).select('_id').lean()).map((u) => String(u._id));
  for (const p of projects) {
    let users = [];
    if (p.manager_id && String(p.manager_id) !== String(empId)) {
      const lead = await Employee.findOne({ _id: p.manager_id, tenant_id: req.tenant_id }).select('user_id').lean();
      if (lead?.user_id) users = [String(lead.user_id)];
    }
    out.set(String(p._id), users.length ? users : owners);
  }
  return out;
}

/** Send in everything not yet sent for a week. */
const submitWeek = async (req, res) => {
  const emp = await me(req);
  if (!emp) return bad(res, 'Your login is not linked to a staff record, so it has no timesheet.', 403);
  const start = weekOf(req.body?.week);
  const end = new Date(start.getTime() + 7 * DAY);
  const filter = {
    tenant_id: req.tenant_id, employee_id: emp._id, work_date: { $gte: start, $lt: end },
    status: { $in: ['draft', 'rejected'] }, source: { $in: ['timesheet', 'timer'] },
  };
  const logs = await ProjectTimeLog.find(filter).populate('project_id', 'code name manager_id').lean();
  if (!logs.length) return bad(res, 'There is nothing new to send for this week.');
  await ProjectTimeLog.updateMany({ _id: { $in: logs.map((l) => l._id) } }, {
    $set: { status: 'submitted', submitted_at: new Date() }, $unset: { rejected_reason: '' },
  });
  const hours = round2(logs.reduce((s, l) => s + l.hours, 0));
  res.json({ success: true, data: { submitted: logs.length, hours } });

  const projects = [...new Map(logs.map((l) => [String(l.project_id._id), l.project_id])).values()];
  const approvers = await approversFor(req, projects, emp._id);
  const byUser = new Map();
  for (const p of projects) {
    const h = round2(logs.filter((l) => String(l.project_id._id) === String(p._id)).reduce((s, l) => s + l.hours, 0));
    for (const u of approvers.get(String(p._id)) || []) {
      byUser.set(u, [...(byUser.get(u) || []), `${p.code} (${h}h)`]);
    }
  }
  for (const [userId, parts] of byUser) {
    notifyLater('timesheet_submitted', {
      tenantId: req.tenant_id, users: [userId], actor: req.user,
      title: `${emp.name} sent hours for the week of ${short(start)}`,
      message: `${parts.join(', ')} to approve.`,
      link: '/timesheets?view=approvals',
    });
  }
};

// ── The clock ────────────────────────────────────────────────────────────────

/** Book a running clock as a draft entry, rounded up to the quarter hour. */
async function bookTimer(req, emp, timer, notes) {
  const elapsed = (Date.now() - new Date(timer.started_at).getTime()) / 3600000;
  const hours = Math.min(24, Math.max(0.25, Math.ceil(elapsed * 4) / 4));
  const rate = await costRate(req, emp);
  const log = await ProjectTimeLog.create({
    tenant_id: req.tenant_id, project_id: timer.project_id, task_id: timer.task_id || null,
    employee_id: emp._id, work_date: utcDay(dayKey(timer.started_at)),
    hours, hourly_rate: rate, cost: round2(hours * rate), billable: timer.billable !== false,
    notes: notes ?? timer.notes ?? '', source: 'timer', status: 'draft', created_by: req.user._id,
  });
  await ProjectTimer.deleteOne({ _id: timer._id });
  return { id: String(log._id), hours, work_date: dayKey(log.work_date), long: elapsed > 12 };
}

const startTimer = async (req, res) => {
  const emp = await me(req);
  if (!emp) return bad(res, 'Your login is not linked to a staff record, so it has no timesheet.', 403);
  const { project_id, task_id, billable, notes } = req.body || {};
  const projects = await openProjectsFor(req, emp._id);
  if (!isId(project_id) || !projects.some((p) => String(p._id) === project_id)) return bad(res, 'You can only time projects you are on.');
  if (task_id && (!isId(task_id) || !await ProjectTask.exists({ _id: task_id, project_id, tenant_id: req.tenant_id }))) {
    return bad(res, 'That task is not on this project.');
  }
  // One clock at a time: starting another books the one that was running.
  const running = await ProjectTimer.findOne({ tenant_id: req.tenant_id, employee_id: emp._id });
  const booked = running ? await bookTimer(req, emp, running) : null;
  const timer = await ProjectTimer.create({
    tenant_id: req.tenant_id, employee_id: emp._id, project_id, task_id: task_id || null,
    started_at: new Date(), billable: billable !== false, notes: String(notes || '').slice(0, 500),
  });
  res.status(201).json({ success: true, data: { started_at: timer.started_at, booked } });
};

const stopTimer = async (req, res) => {
  const emp = await me(req);
  const timer = emp && await ProjectTimer.findOne({ tenant_id: req.tenant_id, employee_id: emp._id });
  if (!timer) return bad(res, 'No clock is running.', 404);
  if (req.body?.discard) {
    await timer.deleteOne();
    return res.json({ success: true, data: { discarded: true } });
  }
  const notes = req.body?.notes !== undefined ? String(req.body.notes).slice(0, 500) : undefined;
  res.json({ success: true, data: await bookTimer(req, emp, timer, notes) });
};

// ── Approval ─────────────────────────────────────────────────────────────────

/** The projects whose hours this person approves (null = every project they can see). */
async function approvableProjects(req) {
  if (isStaff(req)) return null;
  const emp = await me(req);
  if (!emp) return [];
  const led = await Project.find({ tenant_id: req.tenant_id, manager_id: emp._id }).select('_id').lean();
  return led.map((p) => p._id);
}

async function approvableFilter(req) {
  const projects = await approvableProjects(req);
  const filter = { tenant_id: req.tenant_id };
  if (projects) filter.project_id = { $in: projects };
  else if (req.branchFilter?.branch_id) {
    const inBranch = await Project.find({ tenant_id: req.tenant_id, ...req.branchFilter }).select('_id').lean();
    filter.project_id = { $in: inBranch.map((p) => p._id) };
  }
  // Nobody signs off their own hours, except the owner of the business.
  if (req.user.role !== 'business_owner') {
    const emp = await me(req);
    if (emp) filter.employee_id = { $ne: emp._id };
  }
  return filter;
}

const listApprovals = async (req, res) => {
  const filter = await approvableFilter(req);
  const status = ['submitted', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'submitted';
  filter.status = status;
  const logs = await ProjectTimeLog.find(filter)
    .populate('employee_id', 'name').populate('project_id', 'code name').populate('task_id', 'name')
    .sort({ work_date: status === 'submitted' ? 1 : -1 }).limit(500).lean();
  res.json({
    success: true,
    can_approve: isStaff(req) || (await approvableProjects(req))?.length > 0,
    data: logs.map((l) => ({
      id: String(l._id),
      employee: { id: String(l.employee_id?._id || ''), name: l.employee_id?.name || 'Someone' },
      project: l.project_id ? { id: String(l.project_id._id), code: l.project_id.code, name: l.project_id.name } : null,
      task: l.task_id ? { name: l.task_id.name } : null,
      work_date: dayKey(l.work_date), week_start: dayKey(weekOf(dayKey(l.work_date))),
      hours: l.hours, billable: l.billable !== false, notes: l.notes || '',
      status: l.status, rejected_reason: l.rejected_reason || '', submitted_at: l.submitted_at,
    })),
  });
};

const decide = async (req, res) => {
  const { ids, decision, reason } = req.body || {};
  if (!Array.isArray(ids) || !ids.length || ids.some((x) => !isId(String(x)))) return bad(res, 'Choose the hours to decide on.');
  if (!['approve', 'reject'].includes(decision)) return bad(res, 'Approve or turn down.');
  const why = String(reason || '').trim();
  if (decision === 'reject' && !why) return bad(res, 'Say why, so they know what to fix.');
  if (why.length > 500) return bad(res, 'Keep the reason under 500 characters.');

  const filter = { ...(await approvableFilter(req)), _id: { $in: ids }, status: 'submitted' };
  const logs = await ProjectTimeLog.find(filter).populate('project_id', 'code').lean();
  if (logs.length !== new Set(ids.map(String)).size) {
    return bad(res, 'Some of these hours aren\'t waiting for you to approve, or were already decided. Refresh and try again.', 409);
  }
  await ProjectTimeLog.updateMany({ _id: { $in: logs.map((l) => l._id) } }, {
    $set: {
      status: decision === 'approve' ? 'approved' : 'rejected',
      decided_by: req.user._id, decided_at: new Date(),
      ...(decision === 'reject' ? { rejected_reason: why } : {}),
    },
  });
  res.json({ success: true, data: { decided: logs.length } });

  // Each person hears once, with the total.
  const byEmp = new Map();
  for (const l of logs) byEmp.set(String(l.employee_id), [...(byEmp.get(String(l.employee_id)) || []), l]);
  for (const [empId, list] of byEmp) {
    const hours = round2(list.reduce((s, l) => s + l.hours, 0));
    const codes = [...new Set(list.map((l) => l.project_id?.code).filter(Boolean))].join(', ');
    notifyLater('timesheet_decided', {
      tenantId: req.tenant_id, employees: [empId], actor: req.user,
      title: decision === 'approve' ? `${req.user.name} approved ${hours}h of your time` : `${req.user.name} turned down ${hours}h of your time`,
      message: decision === 'approve' ? `On ${codes}.` : `On ${codes}: ${why}`,
      link: `/timesheets?week=${dayKey(weekOf(dayKey(list[0].work_date)))}`,
    });
  }
};

module.exports = { myWeek, addEntry, updateEntry, removeEntry, submitWeek, startTimer, stopTimer, listApprovals, decide, weekOf };
