/**
 * Personal todos.
 *
 * Anyone signed in keeps their own list. Each todo is seen by the people its
 * owner chose: their supervisor by default (the login of the person their staff
 * record reports to) plus anyone on their usual list, changeable per todo.
 * Viewers can read and comment; only the owner changes, ticks off or deletes.
 */
const { Todo, User, Employee } = require('../models');
const { notifyLater } = require('../services/staffNotifyService');

const PRIORITIES = ['low', 'normal', 'high'];
const STATUSES = ['todo', 'in_progress', 'done'];
const PRIORITY_ORDER = { high: 0, normal: 1, low: 2 };
const RECENT_DONE_DAYS = 30;
const MS_DAY = 86400000;

/** 'YYYY-MM-DD' -> midnight UTC of that day; '' or null clears; undefined = invalid. */
function parseDay(v) {
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined;
  const d = new Date(`${v.slice(0, 10)}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}
const todayUtc = () => new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
const ids = (list) => [...new Set((Array.isArray(list) ? list : []).map(String))];
const fail = (res, status, message) => res.status(status).json({ success: false, message });

/** The login of the person this user reports to, if there is one. */
async function supervisorOf(req) {
  const me = await Employee.findOne({ tenant_id: req.tenant_id, user_id: req.user._id }).select('manager_id').lean();
  if (!me?.manager_id) return null;
  const boss = await Employee.findOne({ _id: me.manager_id, tenant_id: req.tenant_id }).select('user_id').lean();
  if (!boss?.user_id || String(boss.user_id) === String(req.user._id)) return null;
  return User.findOne({ _id: boss.user_id, tenant_id: req.tenant_id, is_active: true }).select('name role').lean();
}

/** Keep only active colleagues in this business, never the owner themselves. */
async function validViewers(req, list) {
  const wanted = ids(list).filter((id) => id !== String(req.user._id) && /^[a-f\d]{24}$/i.test(id));
  if (!wanted.length) return [];
  const found = await User.find({ _id: { $in: wanted }, tenant_id: req.tenant_id, is_active: true }).select('_id').lean();
  return found.map((u) => u._id);
}

/** Viewers for a new todo when none were picked: supervisor (if on) and the usual list. */
async function defaultViewers(req) {
  const me = await User.findById(req.user._id).select('todo_share_supervisor todo_default_viewers').lean();
  const list = [...(me?.todo_default_viewers || [])];
  if (me?.todo_share_supervisor !== false) {
    const boss = await supervisorOf(req);
    if (boss) list.push(boss._id);
  }
  return validViewers(req, list);
}

function view(t, me) {
  const today = todayUtc();
  return {
    ...t,
    id: String(t._id),
    mine: String(t.owner_id?._id || t.owner_id) === String(me),
    owner_name: t.owner_id?.name || t.owner_name,
    owner_id: String(t.owner_id?._id || t.owner_id),
    viewers: (t.viewers || []).map((v) => ({ id: String(v._id || v), name: v.name || '' })),
    overdue: t.status !== 'done' && !!t.due_date && new Date(t.due_date) < today,
  };
}

const sortTodos = (a, b) => (a.status === 'done') - (b.status === 'done')
  || (a.due_date ? new Date(a.due_date).getTime() : Infinity) - (b.due_date ? new Date(b.due_date).getTime() : Infinity)
  || PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]
  || new Date(b.createdAt) - new Date(a.createdAt);

/** Open todos, and those finished in the last month. */
const current = () => ({ $or: [{ status: { $ne: 'done' } }, { completed_at: { $gte: new Date(Date.now() - RECENT_DONE_DAYS * MS_DAY) } }] });

async function loadOwned(req, res) {
  const todo = await Todo.findOne({ _id: req.params.id, tenant_id: req.tenant_id }).catch(() => null);
  if (!todo) { fail(res, 404, 'Todo not found.'); return null; }
  if (String(todo.owner_id) !== String(req.user._id)) { fail(res, 403, 'Only the person whose todo it is can change it.'); return null; }
  return todo;
}

async function populated(todo, me) {
  const t = await Todo.findById(todo._id).populate('viewers', 'name').lean();
  return view(t, me);
}

function tellShared(req, todo, userIds) {
  if (!userIds.length) return;
  notifyLater('todo_shared', {
    tenantId: req.tenant_id,
    users: userIds,
    actor: req.user,
    title: `${req.user.name} shared a todo: ${todo.title}`,
    message: todo.due_date ? `Due ${todo.due_date.toISOString().slice(0, 10)}.` : 'No due date.',
    link: '/tasks?view=shared',
  });
}

// ── reads ────────────────────────────────────────────────────────────────────

exports.listMine = async (req, res) => {
  const todos = await Todo.find({ tenant_id: req.tenant_id, owner_id: req.user._id, ...current() }).populate('viewers', 'name').lean();
  res.json({ success: true, data: todos.map((t) => view(t, req.user._id)).sort(sortTodos) });
};

exports.listShared = async (req, res) => {
  const todos = await Todo.find({ tenant_id: req.tenant_id, viewers: req.user._id, ...current() })
    .populate('owner_id', 'name').populate('viewers', 'name').lean();
  res.json({ success: true, data: todos.map((t) => view(t, req.user._id)).sort(sortTodos) });
};

exports.people = async (req, res) => {
  const [users, boss, me] = await Promise.all([
    User.find({ tenant_id: req.tenant_id, is_active: true, _id: { $ne: req.user._id } }).select('name role').sort('name').lean(),
    supervisorOf(req),
    User.findById(req.user._id).select('todo_share_supervisor todo_default_viewers').lean(),
  ]);
  res.json({
    success: true,
    data: {
      people: users.map((u) => ({ id: String(u._id), name: u.name, role: u.role })),
      supervisor: boss ? { id: String(boss._id), name: boss.name } : null,
      settings: {
        share_with_supervisor: me?.todo_share_supervisor !== false,
        default_viewer_ids: (me?.todo_default_viewers || []).map(String),
      },
    },
  });
};

exports.updateSettings = async (req, res) => {
  const set = {};
  if (req.body.share_with_supervisor !== undefined) {
    if (typeof req.body.share_with_supervisor !== 'boolean') return fail(res, 400, 'share_with_supervisor must be true or false.');
    set.todo_share_supervisor = req.body.share_with_supervisor;
  }
  if (req.body.default_viewer_ids !== undefined) set.todo_default_viewers = await validViewers(req, req.body.default_viewer_ids);
  if (!Object.keys(set).length) return fail(res, 400, 'Nothing to update.');
  await User.updateOne({ _id: req.user._id }, { $set: set });
  res.json({ success: true, message: 'Saved.' });
};

// ── the owner's changes ──────────────────────────────────────────────────────

exports.create = async (req, res) => {
  const title = String(req.body.title || '').trim();
  if (!title) return fail(res, 400, 'Give the todo a title.');
  const due = req.body.due_date === undefined ? null : parseDay(req.body.due_date);
  if (due === undefined) return fail(res, 400, 'That due date is not a date.');
  const viewers = req.body.viewer_ids === undefined ? await defaultViewers(req) : await validViewers(req, req.body.viewer_ids);

  const todo = await Todo.create({
    tenant_id: req.tenant_id,
    owner_id: req.user._id,
    owner_name: req.user.name,
    title: title.slice(0, 200),
    notes: String(req.body.notes || '').trim().slice(0, 4000),
    due_date: due,
    priority: PRIORITIES.includes(req.body.priority) ? req.body.priority : 'normal',
    viewers,
  });
  res.status(201).json({ success: true, data: await populated(todo, req.user._id) });
  tellShared(req, todo, viewers);
};

exports.update = async (req, res) => {
  const todo = await loadOwned(req, res);
  if (!todo) return;
  if (req.body.title !== undefined) {
    const title = String(req.body.title).trim();
    if (!title) return fail(res, 400, 'Give the todo a title.');
    todo.title = title.slice(0, 200);
  }
  if (req.body.notes !== undefined) todo.notes = String(req.body.notes).trim().slice(0, 4000);
  if (PRIORITIES.includes(req.body.priority)) todo.priority = req.body.priority;
  if (req.body.due_date !== undefined) {
    const due = parseDay(req.body.due_date);
    if (due === undefined) return fail(res, 400, 'That due date is not a date.');
    if (+(due || 0) !== +(todo.due_date || 0)) todo.overdue_alerted = false;
    todo.due_date = due;
  }
  let added = [];
  if (req.body.viewer_ids !== undefined) {
    const next = await validViewers(req, req.body.viewer_ids);
    const before = new Set(todo.viewers.map(String));
    added = next.filter((id) => !before.has(String(id)));
    todo.viewers = next;
  }
  await todo.save();
  res.json({ success: true, data: await populated(todo, req.user._id) });
  tellShared(req, todo, added);
};

exports.setStatus = async (req, res) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) return fail(res, 400, 'Invalid status.');
  const todo = await loadOwned(req, res);
  if (!todo) return;
  const finished = status === 'done' && todo.status !== 'done';
  todo.status = status;
  todo.completed_at = status === 'done' ? (todo.completed_at || new Date()) : undefined;
  await todo.save();
  res.json({ success: true, data: await populated(todo, req.user._id) });
  if (finished && todo.viewers.length) {
    notifyLater('todo_done', {
      tenantId: req.tenant_id,
      users: todo.viewers,
      actor: req.user,
      title: `${req.user.name} finished: ${todo.title}`,
      message: todo.due_date && todo.due_date < todayUtc() ? `It was due ${todo.due_date.toISOString().slice(0, 10)}.` : '',
      link: '/tasks?view=shared',
    });
  }
};

exports.remove = async (req, res) => {
  const todo = await loadOwned(req, res);
  if (!todo) return;
  await todo.deleteOne();
  res.json({ success: true });
};

// ── comments: the owner and the people it is shared with ────────────────────

exports.comment = async (req, res) => {
  const body = String(req.body.body || '').trim();
  if (!body) return fail(res, 400, 'Write a comment first.');
  const todo = await Todo.findOne({ _id: req.params.id, tenant_id: req.tenant_id }).catch(() => null);
  if (!todo) return fail(res, 404, 'Todo not found.');
  const isOwner = String(todo.owner_id) === String(req.user._id);
  const isViewer = todo.viewers.some((v) => String(v) === String(req.user._id));
  if (!isOwner && !isViewer) return fail(res, 403, 'This todo is not shared with you.');

  todo.comments.push({ body: body.slice(0, 2000), author_id: req.user._id, author_name: req.user.name });
  await todo.save();
  res.status(201).json({ success: true, data: await populated(todo, req.user._id) });

  // A viewer's comment goes to the owner; the owner's reply goes to the viewers.
  notifyLater('todo_comment', {
    tenantId: req.tenant_id,
    users: isOwner ? todo.viewers : [todo.owner_id],
    actor: req.user,
    title: `${req.user.name} commented on ${isOwner ? 'their todo' : 'your todo'}: ${todo.title}`,
    message: body.length > 140 ? `${body.slice(0, 137)}...` : body,
    link: isOwner ? '/tasks?view=shared' : '/tasks?view=todos',
  });
};
