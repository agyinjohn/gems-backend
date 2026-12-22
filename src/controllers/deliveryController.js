/**
 * Software delivery on a project: sprints, the backlog, and releases.
 *
 * Only software projects have these. A sprint is planned, started (which
 * records what the team took on), and ended (which records what got done and
 * moves the rest on). A release gathers finished work and, when it ships,
 * writes its notes from that work.
 */
const { ProjectSprint, ProjectRelease, ProjectTask, ProjectTaskActivity } = require('../models');
const { findScoped, isLeadOf } = require('./projectController');
const types = require('../config/projectTypes');
const sprints = require('../services/sprintService');
const audit = require('../utils/audit');

const DAY = 86400000;
const STAFF = ['platform_admin', 'business_owner', 'branch_manager', 'accountant'];
const isId = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });
const utcDay = (s) => new Date(`${String(s).slice(0, 10)}T00:00:00Z`);
const validDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s) && !Number.isNaN(utcDay(s).getTime());
const short = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** The project, if the caller can see it and it runs sprints; answers otherwise. */
async function softwareProject(req, res, { manage = false } = {}) {
  const project = await findScoped(req);
  if (!project) { bad(res, 'Project not found.', 404); return null; }
  if (!types.can(project.project_type, 'sprints')) { bad(res, 'Sprints and releases are for software projects.'); return null; }
  if (manage && !STAFF.includes(req.user.role) && !await isLeadOf(req, project)) {
    bad(res, 'Only the project lead or a manager can do this.', 403); return null;
  }
  return project;
}

async function childOf(req, res, project, Model, param, what) {
  const id = req.params[param];
  const doc = isId(id) && await Model.findOne({ _id: id, project_id: project._id, tenant_id: req.tenant_id });
  if (!doc) { bad(res, `${what} not found.`, 404); return null; }
  return doc;
}

const tasksOf = (req, project, extra = {}) => ProjectTask.find({ tenant_id: req.tenant_id, project_id: project._id, ...extra })
  .select('name status type story_points completed_at sprint_id release_id').lean();

const shape = (s, tasks) => {
  const mine = tasks.filter((t) => String(t.sprint_id || '') === String(s._id));
  const done = mine.filter((t) => t.status === 'done');
  return {
    id: String(s._id), name: s.name, goal: s.goal || '', status: s.status,
    start_date: s.start_date, end_date: s.end_date, started_at: s.started_at || null, completed_at: s.completed_at || null,
    committed_points: s.committed_points || 0, completed_points: s.status === 'completed' ? s.completed_points || 0 : sprints.points(done),
    carried_count: s.carried_count || 0,
    task_count: s.status === 'completed' ? s.completed_count + s.carried_count : mine.length,
    done_count: s.status === 'completed' ? s.completed_count : done.length,
    points: s.status === 'completed' ? s.committed_points || 0 : sprints.points(mine),
    unestimated: mine.filter((t) => t.status !== 'done' && t.story_points == null).length,
  };
};

const shapeRelease = (r, tasks) => {
  const mine = tasks.filter((t) => String(t.release_id || '') === String(r._id));
  return {
    id: String(r._id), name: r.name, description: r.description || '', status: r.status,
    target_date: r.target_date || null, released_at: r.released_at || null, notes: r.notes || '',
    task_count: mine.length, done_count: mine.filter((t) => t.status === 'done').length,
    open_bugs: mine.filter((t) => t.type === 'bug' && t.status !== 'done').length,
  };
};

/** Everything the delivery views need in one read. */
const overview = async (req, res) => {
  const project = await softwareProject(req, res);
  if (!project) return;
  const [list, releases, tasks] = await Promise.all([
    ProjectSprint.find({ tenant_id: req.tenant_id, project_id: project._id }).sort({ start_date: 1 }).lean(),
    ProjectRelease.find({ tenant_id: req.tenant_id, project_id: project._id }).sort({ status: 1, target_date: 1, createdAt: 1 }).lean(),
    tasksOf(req, project),
  ]);
  const backlog = tasks.filter((t) => !t.sprint_id && t.status !== 'done');
  const active = list.find((s) => s.status === 'active');
  res.json({
    success: true,
    data: {
      sprints: list.map((s) => shape(s, tasks)),
      active_sprint_id: active ? String(active._id) : null,
      burndown: active ? sprints.burndown(active, tasks.filter((t) => String(t.sprint_id) === String(active._id))) : null,
      velocity: sprints.velocity(list),
      backlog: { count: backlog.length, points: sprints.points(backlog), unestimated: backlog.filter((t) => t.story_points == null).length },
      releases: releases.map((r) => shapeRelease(r, tasks)),
    },
  });
};

/** One sprint's burndown, for a past sprint picked from the list. */
const burndown = async (req, res) => {
  const project = await softwareProject(req, res);
  if (!project) return;
  const s = await childOf(req, res, project, ProjectSprint, 'sprintId', 'Sprint');
  if (!s) return;
  const tasks = await tasksOf(req, project, { sprint_id: s._id });
  res.json({ success: true, data: sprints.burndown(s, tasks) });
};

function readSprint(body, existing) {
  const out = {};
  if (body.name !== undefined) {
    const n = String(body.name || '').trim();
    if (!n || n.length > 80) return { error: 'Give the sprint a name under 80 characters.' };
    out.name = n;
  }
  if (body.goal !== undefined) {
    const g = String(body.goal || '').trim();
    if (g.length > 500) return { error: 'Keep the goal under 500 characters.' };
    out.goal = g;
  }
  for (const f of ['start_date', 'end_date']) {
    if (body[f] === undefined) continue;
    if (!validDay(body[f])) return { error: `The ${f === 'start_date' ? 'start' : 'end'} date is not a date.` };
    out[f] = utcDay(body[f]);
  }
  const start = out.start_date || existing?.start_date;
  const end = out.end_date || existing?.end_date;
  if (start && end) {
    if (end < start) return { error: 'The sprint ends before it starts.' };
    if ((end - start) / DAY > 60) return { error: 'Keep a sprint to 60 days or fewer.' };
  }
  return { fields: out };
}

const createSprint = async (req, res) => {
  const project = await softwareProject(req, res, { manage: true });
  if (!project) return;
  const list = await ProjectSprint.find({ tenant_id: req.tenant_id, project_id: project._id }).sort({ end_date: -1 }).select('end_date start_date').lean();
  const { fields, error } = readSprint(req.body || {}, null);
  if (error) return bad(res, error);
  // By default the next sprint starts the day after the last one ends and
  // runs as long as it did (two weeks for the first).
  const last = list[0];
  const length = last ? Math.round((last.end_date - last.start_date) / DAY) : 13;
  const start = fields.start_date || (last ? new Date(last.end_date.getTime() + DAY) : utcDay(new Date().toISOString()));
  const end = fields.end_date || new Date(start.getTime() + length * DAY);
  if (end < start) return bad(res, 'The sprint ends before it starts.');
  const sprint = await ProjectSprint.create({
    name: `Sprint ${list.length + 1}`, goal: '', ...fields, start_date: start, end_date: end,
    tenant_id: req.tenant_id, project_id: project._id, created_by: req.user._id,
  });
  res.status(201).json({ success: true, data: shape(sprint.toObject(), []) });
};

const updateSprint = async (req, res) => {
  const project = await softwareProject(req, res, { manage: true });
  if (!project) return;
  const s = await childOf(req, res, project, ProjectSprint, 'sprintId', 'Sprint');
  if (!s) return;
  if (s.status === 'completed') return bad(res, 'A finished sprint can\'t be changed.');
  const { fields, error } = readSprint(req.body || {}, s);
  if (error) return bad(res, error);
  if (s.status === 'active' && fields.start_date) return bad(res, 'The sprint has started; only its end date can move.');
  Object.assign(s, fields);
  await s.save();
  res.json({ success: true, data: shape(s.toObject(), await tasksOf(req, project, { sprint_id: s._id })) });
};

/** Only a sprint that hasn't started can go; its work goes back to the backlog. */
const removeSprint = async (req, res) => {
  const project = await softwareProject(req, res, { manage: true });
  if (!project) return;
  const s = await childOf(req, res, project, ProjectSprint, 'sprintId', 'Sprint');
  if (!s) return;
  if (s.status !== 'planned') return bad(res, 'Only a sprint that hasn\'t started can be deleted.');
  const moved = await ProjectTask.updateMany({ tenant_id: req.tenant_id, project_id: project._id, sprint_id: s._id }, { $set: { sprint_id: null } });
  await s.deleteOne();
  res.json({ success: true, data: { returned_to_backlog: moved.modifiedCount } });
};

const startSprint = async (req, res) => {
  const project = await softwareProject(req, res, { manage: true });
  if (!project) return;
  const s = await childOf(req, res, project, ProjectSprint, 'sprintId', 'Sprint');
  if (!s) return;
  if (s.status !== 'planned') return bad(res, s.status === 'active' ? 'This sprint is already running.' : 'This sprint is finished.');
  const running = await ProjectSprint.findOne({ tenant_id: req.tenant_id, project_id: project._id, status: 'active' }).select('name').lean();
  if (running) return bad(res, `${running.name} is still running. End it before starting another.`);
  const tasks = await tasksOf(req, project, { sprint_id: s._id });
  if (!tasks.length) return bad(res, 'Plan some work into the sprint before starting it.');
  // Starting late moves the start to today, so the line begins where the work does.
  const today = utcDay(new Date().toISOString());
  if (s.start_date < today) s.start_date = today;
  if (s.end_date < s.start_date) return bad(res, 'The sprint\'s end date has passed. Move it later first.');
  s.status = 'active';
  s.started_at = new Date();
  s.committed_points = sprints.points(tasks.filter((t) => t.status !== 'done'));
  s.committed_count = tasks.filter((t) => t.status !== 'done').length;
  await s.save();
  const unestimated = tasks.filter((t) => t.status !== 'done' && t.story_points == null).length;
  res.json({
    success: true,
    data: shape(s.toObject(), tasks),
    warnings: unestimated ? [`${unestimated} task${unestimated === 1 ? ' has' : 's have'} no points, so the burndown leaves ${unestimated === 1 ? 'it' : 'them'} out.`] : [],
  });
  await audit(req, 'PROJECT_SPRINT_STARTED', 'projects', `${req.user.name} started ${s.name} on ${project.code}`, { committed_points: s.committed_points });
};

/**
 * End the running sprint. Its line is kept, what got done becomes its
 * velocity, and unfinished work moves to the backlog or a planned sprint.
 */
const completeSprint = async (req, res) => {
  const project = await softwareProject(req, res, { manage: true });
  if (!project) return;
  const s = await childOf(req, res, project, ProjectSprint, 'sprintId', 'Sprint');
  if (!s) return;
  if (s.status !== 'active') return bad(res, 'Only the running sprint can be ended.');
  const moveTo = req.body?.move_to || 'backlog';
  let next = null;
  if (moveTo !== 'backlog') {
    next = isId(moveTo) && await ProjectSprint.findOne({ _id: moveTo, project_id: project._id, tenant_id: req.tenant_id, status: 'planned' }).select('name').lean();
    if (!next) return bad(res, 'Unfinished work can go to the backlog or a sprint that hasn\'t started.');
  }
  // Claim the sprint first, so two clicks can't end it twice.
  const claimed = await ProjectSprint.updateOne({ _id: s._id, status: 'active' }, { $set: { status: 'completed', completed_at: new Date() } });
  if (!claimed.modifiedCount) return bad(res, 'This sprint was already ended.');

  const tasks = await tasksOf(req, project, { sprint_id: s._id });
  const done = tasks.filter((t) => t.status === 'done');
  const open = tasks.filter((t) => t.status !== 'done');
  await ProjectSprint.updateOne({ _id: s._id }, {
    $set: {
      burndown: sprints.snapshot(s, tasks),
      completed_points: sprints.points(done), completed_count: done.length, carried_count: open.length,
    },
  });
  if (open.length) {
    await ProjectTask.updateMany({ _id: { $in: open.map((t) => t._id) } }, { $set: { sprint_id: next ? next._id : null } });
    await ProjectTaskActivity.insertMany(open.map((t) => ({
      tenant_id: req.tenant_id, project_id: project._id, task_id: t._id, kind: 'change',
      author_id: req.user._id, author_name: req.user.name,
      changes: [{ field: 'sprint', from: s.name, to: next ? next.name : 'backlog' }],
    })));
  }
  res.json({
    success: true,
    data: { completed_points: sprints.points(done), completed_count: done.length, carried_count: open.length, moved_to: next ? next.name : 'backlog' },
  });
  await audit(req, 'PROJECT_SPRINT_COMPLETED', 'projects', `${req.user.name} ended ${s.name} on ${project.code}: ${sprints.points(done)} points done`, { carried: open.length });
};

// ── Releases ─────────────────────────────────────────────────────────────────

function readRelease(body) {
  const out = {};
  if (body.name !== undefined) {
    const n = String(body.name || '').trim();
    if (!n || n.length > 60) return { error: 'Give the release a name under 60 characters, such as v1.2.' };
    out.name = n;
  }
  if (body.description !== undefined) {
    const d = String(body.description || '').trim();
    if (d.length > 1000) return { error: 'Keep the description under 1000 characters.' };
    out.description = d;
  }
  if (body.target_date !== undefined) {
    if (!body.target_date) out.target_date = null;
    else if (!validDay(body.target_date)) return { error: 'The target date is not a date.' };
    else out.target_date = utcDay(body.target_date);
  }
  if (body.notes !== undefined) {
    const n = String(body.notes || '');
    if (n.length > 20000) return { error: 'The notes are too long.' };
    out.notes = n;
  }
  return { fields: out };
}

const nameTaken = (req, project, name, except) => ProjectRelease.exists({
  tenant_id: req.tenant_id, project_id: project._id, name, ...(except ? { _id: { $ne: except } } : {}),
});

const createRelease = async (req, res) => {
  const project = await softwareProject(req, res, { manage: true });
  if (!project) return;
  const { fields, error } = readRelease(req.body || {});
  if (error) return bad(res, error);
  if (!fields.name) return bad(res, 'Give the release a name, such as v1.2.');
  if (await nameTaken(req, project, fields.name)) return bad(res, `There is already a release called ${fields.name}.`);
  delete fields.notes;
  const r = await ProjectRelease.create({ ...fields, tenant_id: req.tenant_id, project_id: project._id, created_by: req.user._id });
  res.status(201).json({ success: true, data: shapeRelease(r.toObject(), []) });
};

const updateRelease = async (req, res) => {
  const project = await softwareProject(req, res, { manage: true });
  if (!project) return;
  const r = await childOf(req, res, project, ProjectRelease, 'releaseId', 'Release');
  if (!r) return;
  const { fields, error } = readRelease(req.body || {});
  if (error) return bad(res, error);
  // Once shipped, only the notes can be tidied.
  if (r.status === 'released' && Object.keys(fields).some((k) => k !== 'notes')) return bad(res, 'This release has shipped; only its notes can be changed.');
  if (fields.name && await nameTaken(req, project, fields.name, r._id)) return bad(res, `There is already a release called ${fields.name}.`);
  Object.assign(r, fields);
  await r.save();
  res.json({ success: true, data: shapeRelease(r.toObject(), await tasksOf(req, project, { release_id: r._id })) });
};

const removeRelease = async (req, res) => {
  const project = await softwareProject(req, res, { manage: true });
  if (!project) return;
  const r = await childOf(req, res, project, ProjectRelease, 'releaseId', 'Release');
  if (!r) return;
  if (r.status === 'released') return bad(res, 'A release that has shipped stays on record.');
  await ProjectTask.updateMany({ tenant_id: req.tenant_id, project_id: project._id, release_id: r._id }, { $set: { release_id: null } });
  await r.deleteOne();
  res.json({ success: true });
};

/**
 * Ship a release. Work still open in it either stops it (so nothing ships
 * half-done by accident) or, when asked, is taken out of the release.
 */
const shipRelease = async (req, res) => {
  const project = await softwareProject(req, res, { manage: true });
  if (!project) return;
  const r = await childOf(req, res, project, ProjectRelease, 'releaseId', 'Release');
  if (!r) return;
  if (r.status === 'released') return bad(res, `${r.name} has already shipped.`);
  let tasks = await tasksOf(req, project, { release_id: r._id });
  const open = tasks.filter((t) => t.status !== 'done');
  if (open.length && !req.body?.leave_out_open) {
    return res.status(409).json({
      success: false,
      message: `${open.length} task${open.length === 1 ? ' is' : 's are'} not done: ${open.slice(0, 5).map((t) => t.name).join(', ')}${open.length > 5 ? '…' : ''}.`,
      open: open.map((t) => ({ id: String(t._id), name: t.name, type: t.type, status: t.status })),
    });
  }
  if (open.length) {
    await ProjectTask.updateMany({ _id: { $in: open.map((t) => t._id) } }, { $set: { release_id: null } });
    tasks = tasks.filter((t) => t.status === 'done');
  }
  const claimed = await ProjectRelease.updateOne({ _id: r._id, status: 'planned' }, {
    $set: { status: 'released', released_at: new Date(), released_by: req.user._id, notes: r.notes?.trim() ? r.notes : sprints.releaseNotes(r, tasks) },
  });
  if (!claimed.modifiedCount) return bad(res, `${r.name} has already shipped.`);
  const after = await ProjectRelease.findById(r._id).lean();
  res.json({ success: true, data: shapeRelease(after, tasks), left_out: open.length });
  await audit(req, 'PROJECT_RELEASE_SHIPPED', 'projects', `${req.user.name} shipped ${r.name} on ${project.code} (${short(new Date())})`, { tasks: tasks.length });
};

module.exports = {
  overview, burndown, createSprint, updateSprint, removeSprint, startSprint, completeSprint,
  createRelease, updateRelease, removeRelease, shipRelease,
};
