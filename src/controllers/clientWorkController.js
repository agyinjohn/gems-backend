/**
 * The client taking part in the work, through their project link:
 *
 * - Sign-off. The office asks the client to sign off a phase; the client
 *   approves it or asks for changes, giving their name. The answer is kept
 *   with the phase, with a history of every round.
 * - Requests. The client reports a problem, asks for a change, or asks a
 *   question. The office takes it on as a task, declines it with a reason, or
 *   answers it. The client sees where it stands without seeing the task.
 *
 * Client routes are reached by the tracking token alone, as in
 * clientPortalController: the project always comes from the token, and every
 * id the client sends is checked against that project.
 */
const {
  Project, ProjectMilestone, ProjectTask, ProjectClientRequest,
} = require('../models');
const {
  findScoped, isLeadOf, callerEmployeeId, readTaskInput, logActivity, tellAssignee,
} = require('./projectController');
const { fromToken } = require('./clientPortalController');
const projectService = require('../services/projectService');
const types = require('../config/projectTypes');
const { notifyLater } = require('../services/staffNotifyService');

const STAFF = ['platform_admin', 'business_owner', 'branch_manager', 'accountant'];
const isId = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });
const gone = (res) => bad(res, 'That link is not valid, or has been withdrawn.', 404);
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const KIND_WORD = { bug: 'a problem', change: 'a change', question: 'a question' };

async function canRun(req, project) {
  return STAFF.includes(req.user.role) || isLeadOf(req, project);
}

function tellOffice(event, project, title, message) {
  notifyLater(event, {
    tenantId: project.tenant_id,
    branchId: project.branch_id,
    employees: [project.manager_id],
    title, message,
    link: `/projects/${project._id}?tab=${event === 'client_request' ? 'requests' : 'progress'}`,
  });
}

// ── Sign-off: the office side ───────────────────────────────────────────────

const shapeSignoff = (m) => (m.signoff?.status ? {
  status: m.signoff.status,
  requested_at: m.signoff.requested_at || null,
  requested_by_name: m.signoff.requested_by_name || '',
  note: m.signoff.note || '',
  decided_at: m.signoff.decided_at || null,
  client_name: m.signoff.client_name || '',
  client_note: m.signoff.client_note || '',
  history: m.signoff.history || [],
} : null);

/** Ask the client to sign off a phase (again, after changes). */
const requestSignoff = async (req, res) => {
  const project = await findScoped(req);
  if (!project) return bad(res, 'Project not found.', 404);
  if (!await canRun(req, project)) return bad(res, 'Only the project lead or a manager can ask the client.', 403);
  if (!project.track_token) return bad(res, 'Make a client link first, so the client has somewhere to sign.');
  const stage = isId(req.params.milestoneId) && await ProjectMilestone.findOne({ _id: req.params.milestoneId, project_id: project._id, tenant_id: req.tenant_id });
  if (!stage) return bad(res, 'Not found.', 404);
  if (stage.signoff?.status === 'requested') return bad(res, 'The client has already been asked and has not answered yet.', 409);
  if (stage.signoff?.status === 'approved') return bad(res, 'The client has already signed this off.', 409);
  const note = clean(req.body?.note, 2000);
  stage.signoff = {
    ...(stage.signoff?.toObject?.() || {}),
    status: 'requested', requested_at: new Date(), requested_by: req.user._id, requested_by_name: req.user.name,
    note, decided_at: undefined, client_name: '', client_note: '',
    history: [...(stage.signoff?.history || []), { status: 'requested', at: new Date(), by: req.user.name, note }],
  };
  await stage.save();
  res.json({ success: true, data: { id: String(stage._id), signoff: shapeSignoff(stage) } });
};

/** Take back a request the client hasn't answered. */
const withdrawSignoff = async (req, res) => {
  const project = await findScoped(req);
  if (!project) return bad(res, 'Project not found.', 404);
  if (!await canRun(req, project)) return bad(res, 'Only the project lead or a manager can do that.', 403);
  const stage = isId(req.params.milestoneId) && await ProjectMilestone.findOne({ _id: req.params.milestoneId, project_id: project._id, tenant_id: req.tenant_id });
  if (!stage) return bad(res, 'Not found.', 404);
  if (stage.signoff?.status !== 'requested') return bad(res, 'There is no open request to take back.', 409);
  const history = [...(stage.signoff.history || [])];
  // The last round never happened as far as the record goes, except that it was withdrawn.
  history.push({ status: 'withdrawn', at: new Date(), by: req.user.name, note: '' });
  const before = [...history].reverse().find((h) => ['approved', 'changes'].includes(h.status));
  stage.signoff.status = before ? before.status : undefined;
  stage.signoff.history = history;
  await stage.save();
  res.json({ success: true, data: { id: String(stage._id), signoff: shapeSignoff(stage) } });
};

// ── Sign-off: the client side ───────────────────────────────────────────────

/** The client approves a phase, or asks for changes. */
const clientSignoff = async (req, res) => {
  const project = await fromToken(req.params.token);
  if (!project) return gone(res);
  const decision = req.body?.decision;
  if (!['approve', 'changes'].includes(decision)) return bad(res, 'Choose to approve it or to ask for changes.');
  const name = clean(req.body?.name, 120);
  if (!name) return bad(res, 'Type your name, so the team knows who signed.');
  const note = clean(req.body?.note, 2000);
  if (decision === 'changes' && !note) return bad(res, 'Say what you would like changed.');
  if (!isId(req.params.stageId)) return bad(res, 'Not found.', 404);
  const status = decision === 'approve' ? 'approved' : 'changes';
  const at = new Date();
  // Claimed atomically: two people answering at once can't both count.
  const stage = await ProjectMilestone.findOneAndUpdate(
    { _id: req.params.stageId, project_id: project._id, tenant_id: project.tenant_id, 'signoff.status': 'requested' },
    {
      $set: { 'signoff.status': status, 'signoff.decided_at': at, 'signoff.client_name': name, 'signoff.client_note': note },
      $push: { 'signoff.history': { status, at, by: name, note } },
    },
    { new: true },
  ).lean();
  if (!stage) return bad(res, 'This is not waiting for your sign-off.', 409);
  res.json({ success: true, data: { stage_id: String(stage._id), status } });
  tellOffice('client_signoff', project,
    status === 'approved' ? `${name} signed off ${stage.name} on ${project.code}` : `${name} asked for changes to ${stage.name} on ${project.code}`,
    note || (status === 'approved' ? 'Approved with no comment.' : ''));
};

// ── Requests: the client side ───────────────────────────────────────────────

/** Where a request stands, in the client's words. */
function clientStatus(r, task) {
  if (r.status === 'declined') return { key: 'declined', label: 'Not taken on' };
  if (r.status === 'answered') return { key: 'answered', label: 'Answered' };
  if (r.status === 'new') return { key: 'received', label: 'Received' };
  if (!task) return { key: 'planned', label: 'Planned' };
  if (task.status === 'done') return { key: 'done', label: 'Done' };
  if (['in_progress', 'review'].includes(task.status)) return { key: 'working', label: 'Being worked on' };
  return { key: 'planned', label: 'Planned' };
}

async function clientRows(project) {
  const rows = await ProjectClientRequest.find({ project_id: project._id, tenant_id: project.tenant_id }).sort({ number: -1 }).limit(200).lean();
  const tasks = new Map((await ProjectTask.find({ _id: { $in: rows.map((r) => r.task_id).filter(Boolean) } }).select('status due_date').lean()).map((t) => [String(t._id), t]));
  return rows.map((r) => {
    const t = r.task_id ? tasks.get(String(r.task_id)) : null;
    return {
      id: String(r._id), ref: `#${r.number}`, kind: r.kind, title: r.title, details: r.details, urgent: r.urgent,
      client_name: r.client_name, sent_at: r.createdAt,
      status: clientStatus(r, t), reply: r.reply || '',
      expected: t && t.status !== 'done' && t.due_date ? t.due_date : null,
    };
  });
}

const clientListRequests = async (req, res) => {
  const project = await fromToken(req.params.token);
  if (!project) return gone(res);
  res.json({ success: true, data: await clientRows(project) });
};

const clientCreateRequest = async (req, res) => {
  const project = await fromToken(req.params.token);
  if (!project) return gone(res);
  if (['completed', 'cancelled'].includes(project.status)) return bad(res, 'This project has closed. Send a message instead.');
  const kind = req.body?.kind || 'change';
  if (!['bug', 'change', 'question'].includes(kind)) return bad(res, 'Choose a problem, a change or a question.');
  const title = clean(req.body?.title, 200);
  if (!title) return bad(res, 'Give it a short title.');
  const details = clean(req.body?.details, 4000);
  // A link can be shared too widely; this keeps a flood from becoming a hundred tasks.
  const lastHour = await ProjectClientRequest.countDocuments({ project_id: project._id, createdAt: { $gt: new Date(Date.now() - 3600000) } });
  if (lastHour >= 20) return bad(res, 'Too many requests in the last hour. Please try again later.', 429);
  let row;
  for (let i = 0; i < 5 && !row; i++) {
    const last = await ProjectClientRequest.findOne({ project_id: project._id }).sort({ number: -1 }).select('number').lean();
    try {
      row = await ProjectClientRequest.create({
        tenant_id: project.tenant_id, project_id: project._id, number: (last?.number || 0) + 1 + i,
        kind, title, details, urgent: !!req.body?.urgent, client_name: clean(req.body?.name, 120) || project.customer_name || '',
      });
    } catch (e) { if (e.code !== 11000) throw e; }
  }
  res.status(201).json({ success: true, data: (await clientRows(project)).find((r) => r.id === String(row._id)) });
  tellOffice('client_request', project,
    `${row.urgent ? 'Urgent: ' : ''}${row.client_name || 'Your client'} sent ${KIND_WORD[kind]} on ${project.code}`,
    title);
};

// ── Requests: the office side ───────────────────────────────────────────────

const shapeForOffice = (r, task) => ({
  id: String(r._id), ref: `#${r.number}`, kind: r.kind, title: r.title, details: r.details, urgent: r.urgent,
  client_name: r.client_name, sent_at: r.createdAt, status: r.status, reply: r.reply || '',
  decided_by_name: r.decided_by_name || '', decided_at: r.decided_at || null,
  task: task ? { id: String(task._id), name: task.name, status: task.status, assignee: task.assignee_id?.name || null } : null,
  client_sees: clientStatus(r, task).label,
});

const listRequests = async (req, res) => {
  const project = await findScoped(req);
  if (!project) return bad(res, 'Project not found.', 404);
  const rows = await ProjectClientRequest.find({ project_id: project._id, tenant_id: req.tenant_id }).sort({ number: -1 }).lean();
  const tasks = new Map((await ProjectTask.find({ _id: { $in: rows.map((r) => r.task_id).filter(Boolean) } })
    .select('name status assignee_id').populate('assignee_id', 'name').lean()).map((t) => [String(t._id), t]));
  const out = rows.map((r) => shapeForOffice(r, r.task_id ? tasks.get(String(r.task_id)) : null));
  // New ones first (urgent on top), then the rest newest first.
  out.sort((a, b) => (a.status === 'new' ? 0 : 1) - (b.status === 'new' ? 0 : 1) || (b.status === 'new' ? Number(b.urgent) - Number(a.urgent) : 0) || Number(b.ref.slice(1)) - Number(a.ref.slice(1)));
  res.json({ success: true, data: out, counts: { new: rows.filter((r) => r.status === 'new').length } });
};

async function openRequest(req, res) {
  const project = await findScoped(req);
  if (!project) { bad(res, 'Project not found.', 404); return {}; }
  if (!await canRun(req, project)) { bad(res, 'Only the project lead or a manager can decide client requests.', 403); return {}; }
  const row = isId(req.params.requestId) && await ProjectClientRequest.findOne({ _id: req.params.requestId, project_id: project._id, tenant_id: req.tenant_id });
  if (!row) { bad(res, 'Not found.', 404); return {}; }
  return { project, row };
}

/** Take a request on as a task. */
const acceptRequest = async (req, res) => {
  const { project, row } = await openRequest(req, res);
  if (!row) return;
  if (row.status !== 'new') return bad(res, 'This request has already been dealt with.', 409);
  const b = req.body || {};
  const software = types.can(project.project_type, 'sprints');
  const body = {
    name: clean(b.name, 200) || row.title,
    description: [`From ${row.client_name || 'the client'} (request ${`#${row.number}`}${row.urgent ? ', marked urgent' : ''}):`, row.details || row.title].join('\n\n'),
    priority: b.priority || (row.urgent ? 'high' : 'normal'),
    ...(b.assignee_id ? { assignee_id: b.assignee_id } : {}),
    ...(b.due_date ? { due_date: b.due_date } : {}),
    ...(b.milestone_id ? { milestone_id: b.milestone_id } : {}),
    ...(software ? { type: row.kind === 'bug' ? 'bug' : 'feature' } : {}),
    ...(software && b.sprint_id ? { sprint_id: b.sprint_id } : {}),
  };
  const { fields, error } = await readTaskInput(Object.assign(Object.create(req), { body }), project, null);
  if (error) return bad(res, error);
  // Claim the request before making the task, so a double click makes one.
  const claimed = await ProjectClientRequest.findOneAndUpdate(
    { _id: row._id, status: 'new' },
    { $set: { status: 'accepted', decided_by: req.user._id, decided_by_name: req.user.name, decided_at: new Date(), reply: clean(b.reply, 2000) } },
    { new: true },
  );
  if (!claimed) return bad(res, 'This request has already been dealt with.', 409);
  const last = await ProjectTask.findOne({ project_id: project._id, tenant_id: req.tenant_id, status: 'todo' }).sort({ position: -1 }).select('position').lean();
  const task = await ProjectTask.create({
    weight: 1, ...fields, status: 'todo', position: last ? (last.position || 0) + 1 : 0,
    tenant_id: req.tenant_id, project_id: project._id, created_by: req.user._id,
  });
  claimed.task_id = task._id;
  await claimed.save();
  await logActivity(req, task, { kind: 'change', changes: [{ field: 'created', from: '', to: `${task.name} (client request #${row.number})` }] });
  await projectService.recalculate(project._id, req.tenant_id);
  res.status(201).json({ success: true, data: { request: shapeForOffice(claimed, task), task: { id: String(task._id), name: task.name } } });
  if (task.assignee_id && String(task.assignee_id) !== String(await callerEmployeeId(req) || '')) tellAssignee(req, project, task);
};

/** Decline a request, or answer a question, with a reply the client sees. */
const replyRequest = async (req, res) => {
  const { row } = await openRequest(req, res);
  if (!row) return;
  const action = req.body?.action;
  if (!['decline', 'answer'].includes(action)) return bad(res, 'Choose to decline it or to answer it.');
  const reply = clean(req.body?.reply, 2000);
  if (!reply) return bad(res, action === 'decline' ? 'Tell the client why, so they are not left guessing.' : 'Write the answer.');
  if (row.status === 'accepted') return bad(res, 'This is already a task. Change the task instead.', 409);
  const claimed = await ProjectClientRequest.findOneAndUpdate(
    { _id: row._id, status: { $in: ['new', 'declined', 'answered'] } },
    { $set: { status: action === 'decline' ? 'declined' : 'answered', reply, decided_by: req.user._id, decided_by_name: req.user.name, decided_at: new Date() } },
    { new: true },
  ).lean();
  res.json({ success: true, data: shapeForOffice(claimed, null) });
};

/** Sign-off state for every phase, for the office's phase list. */
async function signoffsFor(projectId, tenantId) {
  const rows = await ProjectMilestone.find({ project_id: projectId, tenant_id: tenantId, 'signoff.status': { $exists: true } }).select('signoff').lean();
  return Object.fromEntries(rows.map((m) => [String(m._id), shapeSignoff(m)]).filter(([, v]) => v));
}

module.exports = {
  requestSignoff, withdrawSignoff, clientSignoff,
  clientListRequests, clientCreateRequest,
  listRequests, acceptRequest, replyRequest,
  shapeSignoff, signoffsFor, clientStatus,
};
