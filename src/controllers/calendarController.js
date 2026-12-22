/**
 * The shared company calendar.
 *
 * It holds the business's own events (meetings, company events, deadlines,
 * reminders) and lays over them the dates the rest of the system already
 * knows: public holidays, birthdays, approved leave, tasks and todos falling
 * due, customer invoices falling due, purchase orders expected in, and
 * contracts and projects ending. Each person sees only the dates their role
 * lets them see elsewhere.
 *
 * Anyone may put an event in the calendar and invite colleagues by name. The
 * owner and HR may address it to everyone or to branches, departments and
 * roles; a branch manager to their own branch.
 */
const {
  CalendarEvent, User, Employee, PublicHoliday, LeaveRequest, WorkTask, Todo,
  Invoice, PurchaseOrder, Contract, Project, CompanyDocument,
} = require('../models');
const { notifyLater } = require('../services/staffNotifyService');
const { holdsAny } = require('../config/customRolePolicy');
const { placeOf, reaches, audienceFrom } = require('./teamController');

const DAY = 86400000;
const MAX_RANGE_DAYS = 100;
const KINDS = ['meeting', 'event', 'deadline', 'reminder'];
const REPEATS = ['none', 'daily', 'weekly', 'monthly', 'yearly'];
const REMINDERS = [0, 5, 15, 30, 60, 120, 1440, 2880, 10080];
const GROUP_POSTERS = ['business_owner', 'hr_manager', 'branch_manager'];

const fail = (res, status, message) => res.status(status).json({ success: false, message });
const isId = (v) => /^[a-f\d]{24}$/i.test(String(v || ''));
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const utcDay = (d) => { const x = new Date(d); return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate())); };
const isOwner = (req) => req.user.role === 'business_owner';

/** Built-in roles that may see a source, or a custom role holding one of its pages. */
function may(req, roles, pages) {
  if (roles.includes(req.user.role)) return true;
  return req.user.role === 'custom' && holdsAny(req.permissions || [], pages);
}
/** A branch manager sees their own branch; everyone else allowed in sees all. */
const branchScope = (req) => (req.user.role === 'branch_manager' && req.user.branch_id ? { branch_id: req.user.branch_id } : {});

// ── Repeats ──────────────────────────────────────────────────────────────────

function step(date, repeat, n) {
  const d = new Date(date);
  if (repeat === 'daily') return new Date(d.getTime() + n * DAY);
  if (repeat === 'weekly') return new Date(d.getTime() + n * 7 * DAY);
  const months = repeat === 'monthly' ? n : n * 12;
  const day = d.getUTCDate();
  const out = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  // The 31st in a 30-day month, or 29 February, lands on the month's last day.
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out;
}

/** Each occurrence of an event that overlaps [from, to). */
function occurrences(ev, from, to) {
  const length = new Date(ev.end_at).getTime() - new Date(ev.start_at).getTime();
  // An all-day event's end is the start of its last day; it runs to that day's end.
  const span = ev.all_day ? length + DAY : length;
  if (ev.repeat === 'none') {
    const s = new Date(ev.start_at);
    return s < to && s.getTime() + span > from.getTime() ? [{ n: 0, start: s }] : [];
  }
  const until = ev.repeat_until ? new Date(new Date(ev.repeat_until).getTime() + DAY) : null;
  const out = [];
  // Skip ahead cheaply for daily and weekly repeats that began long ago.
  let n = 0;
  if (ev.repeat === 'daily' || ev.repeat === 'weekly') {
    const every = ev.repeat === 'daily' ? DAY : 7 * DAY;
    n = Math.max(0, Math.floor((from.getTime() - span - new Date(ev.start_at).getTime()) / every));
  }
  for (let guard = 0; guard < 1000; guard++, n++) {
    const s = step(ev.start_at, ev.repeat, n);
    if (s >= to || (until && s >= until)) break;
    if (s.getTime() + span > from.getTime()) out.push({ n, start: s });
  }
  return out;
}

/**
 * The next reminder: for the first occurrence that starts after `after`, at
 * the chosen time before it (or straight away, when that time has already
 * passed). An all-day event "starts" at 08:00 on its day. Returns
 * { at, for } or null.
 */
function nextReminder(ev, after = new Date()) {
  if (ev.reminder_minutes === null || ev.reminder_minutes === undefined) return null;
  const until = ev.repeat_until ? new Date(new Date(ev.repeat_until).getTime() + DAY) : null;
  for (let n = 0; n < 5000; n++) {
    const s = ev.repeat === 'none' ? new Date(ev.start_at) : step(ev.start_at, ev.repeat, n);
    if (until && s >= until) return null;
    const anchor = new Date(s.getTime() + (ev.all_day ? 8 * 3600000 : 0));
    if (anchor > after) return { at: new Date(Math.max(anchor.getTime() - ev.reminder_minutes * 60000, after.getTime())), for: anchor };
    if (ev.repeat === 'none') return null;
  }
  return null;
}
function armReminder(ev, after) {
  const next = nextReminder(ev, after);
  ev.next_remind_at = next ? next.at : null;
  ev.remind_for = next ? next.for : null;
}

// ── Who sees an event ────────────────────────────────────────────────────────

const hasGroups = (ev) => ev.audience === 'everyone'
  || (ev.branch_ids || []).length || (ev.department_ids || []).length || (ev.roles || []).length;

function seesEvent(ev, me, place) {
  if (String(ev.created_by) === me) return true;
  if ((ev.user_ids || []).some((u) => String(u) === me)) return true;
  return hasGroups(ev) && reaches(ev, place);
}

/** Everyone an event reaches, the person who made it included. */
async function peopleFor(tenantId, ev) {
  const users = await User.find({ tenant_id: tenantId, is_active: true, role: { $ne: 'platform_admin' } }).select('_id role branch_id').lean();
  const emps = await Employee.find({ tenant_id: tenantId, user_id: { $in: users.map((u) => u._id) } }).select('user_id department_id').lean();
  const dept = new Map(emps.map((e) => [String(e.user_id), e.department_id ? String(e.department_id) : null]));
  return users.filter((u) => seesEvent(ev, String(u._id), {
    branch: u.branch_id ? String(u.branch_id) : null, department: dept.get(String(u._id)) || null, role: u.role,
  }));
}

const canManage = (req, ev) => isOwner(req) || String(ev.created_by) === String(req.user._id);

// ── Input ────────────────────────────────────────────────────────────────────

function parseWhen(body, current = {}) {
  const all_day = body.all_day !== undefined ? !!body.all_day : !!current.all_day;
  const rawStart = body.start_at ?? current.start_at;
  const rawEnd = body.end_at ?? body.start_at ?? current.end_at;
  if (!rawStart) return { error: 'Choose when it starts.' };
  let start = new Date(all_day ? `${String(rawStart).slice(0, 10)}T00:00:00Z` : rawStart);
  let end = new Date(all_day ? `${String(rawEnd).slice(0, 10)}T00:00:00Z` : rawEnd);
  if (Number.isNaN(start.getTime())) return { error: 'The start is not a valid date.' };
  if (Number.isNaN(end.getTime())) return { error: 'The end is not a valid date.' };
  if (all_day) { start = utcDay(start); end = utcDay(end); }
  if (end < start) return { error: 'It cannot end before it starts.' };
  if (!all_day && end.getTime() === start.getTime()) end = new Date(start.getTime() + 3600000);
  if (end.getTime() - start.getTime() > 366 * DAY) return { error: 'An event can last at most a year.' };
  return { all_day, start_at: start, end_at: end };
}

function parseRepeat(body, current = {}) {
  const repeat = body.repeat !== undefined ? body.repeat : (current.repeat || 'none');
  if (!REPEATS.includes(repeat)) return { error: 'Choose how it repeats.' };
  let repeat_until = body.repeat_until !== undefined ? body.repeat_until : current.repeat_until;
  if (repeat === 'none' || !repeat_until) repeat_until = null;
  else {
    repeat_until = new Date(`${String(repeat_until instanceof Date ? ymd(repeat_until) : repeat_until).slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(repeat_until.getTime())) return { error: 'The repeat end date is not valid.' };
  }
  return { repeat, repeat_until };
}

function parseReminder(v, current) {
  if (v === undefined) return current ?? null;
  if (v === null || v === '') return null;
  const n = Number(v);
  return REMINDERS.includes(n) ? n : 'bad';
}

/** Who an event is for: named colleagues, plus groups for those who may address them. */
async function whoFrom(req, body) {
  const wanted = [...new Set((Array.isArray(body.user_ids) ? body.user_ids : []).map(String).filter(isId))];
  const users = wanted.length
    ? await User.find({ tenant_id: req.tenant_id, _id: { $in: wanted }, is_active: true }).select('_id').lean()
    : [];
  const user_ids = users.map((u) => u._id).filter((id) => String(id) !== String(req.user._id));

  const groupsAsked = body.audience === 'everyone'
    || ['branch_ids', 'department_ids', 'roles'].some((k) => Array.isArray(body[k]) && body[k].length);
  if (!groupsAsked) return { audience: 'custom', branch_ids: [], department_ids: [], roles: [], user_ids };
  if (!GROUP_POSTERS.includes(req.user.role)) {
    return { error: 'Only the owner, HR or a branch manager can put an event in everyone’s calendar. Invite people by name instead.' };
  }
  const groups = await audienceFrom(req, body);
  if (groups.error) return groups;
  return { ...groups, user_ids };
}

// ── Views ────────────────────────────────────────────────────────────────────

function eventItem(ev, occ, req) {
  const length = new Date(ev.end_at).getTime() - new Date(ev.start_at).getTime();
  const end = new Date(occ.start.getTime() + length);
  return {
    id: ev.repeat === 'none' ? String(ev._id) : `${ev._id}:${occ.n}`,
    event_id: String(ev._id),
    source: 'event',
    kind: ev.kind,
    title: ev.title,
    all_day: !!ev.all_day,
    start: ev.all_day ? ymd(occ.start) : occ.start.toISOString(),
    end: ev.all_day ? ymd(end) : end.toISOString(),
    can_manage: canManage(req, ev),
  };
}

function eventDetail(ev, req, names = new Map()) {
  return {
    id: String(ev._id),
    title: ev.title,
    description: ev.description || '',
    location: ev.location || '',
    kind: ev.kind,
    all_day: !!ev.all_day,
    start_at: ev.all_day ? ymd(ev.start_at) : new Date(ev.start_at).toISOString(),
    end_at: ev.all_day ? ymd(ev.end_at) : new Date(ev.end_at).toISOString(),
    repeat: ev.repeat,
    repeat_until: ev.repeat_until ? ymd(ev.repeat_until) : null,
    audience: ev.audience,
    branch_ids: (ev.branch_ids || []).map(String),
    department_ids: (ev.department_ids || []).map(String),
    roles: ev.roles || [],
    user_ids: (ev.user_ids || []).map(String),
    invited: (ev.user_ids || []).map((u) => ({ id: String(u), name: names.get(String(u)) || 'Former colleague' })),
    reminder_minutes: ev.reminder_minutes ?? null,
    created_by: String(ev.created_by),
    created_by_name: ev.created_by_name,
    can_manage: canManage(req, ev),
  };
}

const dayItem = (source, kind, id, title, from, to, link, extra = {}) => ({
  id: `${source}:${id}`, source, kind, title, all_day: true, start: ymd(from), end: ymd(to || from), link, can_manage: false, ...extra,
});

/** A month and day (a birthday, a yearly holiday) in each year the range covers. */
function yearly(date, from, to) {
  const d = new Date(date);
  const out = [];
  for (let y = from.getUTCFullYear(); y <= to.getUTCFullYear(); y++) {
    const last = new Date(Date.UTC(y, d.getUTCMonth() + 1, 0)).getUTCDate();
    const at = new Date(Date.UTC(y, d.getUTCMonth(), Math.min(d.getUTCDate(), last)));
    if (at >= utcDay(from) && at < to) out.push(at);
  }
  return out;
}

// ── Dates from the rest of the system ────────────────────────────────────────

async function systemItems(req, from, to, myEmp) {
  const t = req.tenant_id;
  const me = req.user._id;
  const tasks = [];

  tasks.push((async () => {
    const hols = await PublicHoliday.find({ tenant_id: t, $or: [{ is_recurring: true }, { date: { $gte: utcDay(from), $lt: to } }] }).lean();
    return hols.flatMap((h) => (h.is_recurring ? yearly(h.date, from, to) : [h.date])
      .map((d) => dayItem('holiday', 'holiday', `${h._id}:${ymd(d)}`, h.name, d, d, null)));
  })());

  tasks.push((async () => {
    const people = await Employee.find({ tenant_id: t, status: { $ne: 'terminated' }, date_of_birth: { $ne: null } }).select('name date_of_birth').lean();
    return people.flatMap((p) => yearly(p.date_of_birth, from, to)
      .map((d) => dayItem('birthday', 'birthday', `${p._id}:${d.getUTCFullYear()}`, `${p.name}’s birthday`, d, d, null)));
  })());

  tasks.push((async () => {
    const seeAll = may(req, ['business_owner', 'hr_manager', 'branch_manager'], ['/hr/leave', '/hr/employees']);
    if (!seeAll && !myEmp) return [];
    const filter = { tenant_id: t, status: 'approved', start_date: { $lt: to }, end_date: { $gte: utcDay(from) } };
    if (!seeAll) filter.employee_id = myEmp;
    else Object.assign(filter, branchScope(req));
    const leave = await LeaveRequest.find(filter).populate('employee_id', 'name').lean();
    return leave.map((l) => {
      const mine = myEmp && String(l.employee_id?._id) === String(myEmp);
      const name = mine ? 'You' : (l.employee_id?.name || 'Someone');
      return dayItem('leave', 'leave', l._id, `${name} on ${l.leave_type || 'annual'} leave`, l.start_date, l.end_date, mine && !seeAll ? '/ess' : '/hr/leave');
    });
  })());

  tasks.push((async () => {
    const or = [{ assigned_by: me }];
    if (myEmp) or.push({ assignee_id: myEmp });
    const list = await WorkTask.find({ tenant_id: t, status: { $ne: 'done' }, due_date: { $gte: utcDay(from), $lt: to }, $or: or })
      .populate('assignee_id', 'name').lean();
    return list.map((w) => {
      const mine = myEmp && String(w.assignee_id?._id) === String(myEmp);
      return dayItem('task', 'task', w._id, mine ? `Task due: ${w.title}` : `${w.assignee_id?.name || 'Task'} · due: ${w.title}`, w.due_date, w.due_date, '/tasks');
    });
  })());

  tasks.push((async () => {
    const list = await Todo.find({ tenant_id: t, owner_id: me, status: { $ne: 'done' }, due_date: { $gte: utcDay(from), $lt: to } }).select('title due_date').lean();
    return list.map((d) => dayItem('todo', 'todo', d._id, `Todo: ${d.title}`, d.due_date, d.due_date, '/tasks'));
  })());

  if (may(req, ['business_owner', 'accountant', 'branch_manager'], ['/accounting/*'])) {
    tasks.push((async () => {
      const list = await Invoice.find({
        tenant_id: t, ...branchScope(req), status: { $in: ['sent', 'partially_paid', 'overdue'] }, amount_due: { $gt: 0 },
        due_date: { $gte: utcDay(from), $lt: to },
      }).select('invoice_number customer_name amount_due due_date').lean();
      return list.map((i) => dayItem('invoice', 'invoice', i._id, `Invoice ${i.invoice_number} due · ${i.customer_name || ''}`.trim(), i.due_date, i.due_date, '/accounting/invoices', { amount: i.amount_due }));
    })());
  }

  if (may(req, ['business_owner', 'procurement_officer', 'warehouse_staff', 'branch_manager'], ['/procurement'])) {
    tasks.push((async () => {
      const list = await PurchaseOrder.find({
        tenant_id: t, ...branchScope(req), status: { $in: ['approved', 'sent', 'partially_received'] },
        expected_date: { $gte: utcDay(from), $lt: to },
      }).populate('supplier_id', 'name').select('po_number expected_date supplier_id').lean();
      return list.map((p) => dayItem('purchase_order', 'delivery', p._id, `${p.po_number} expected${p.supplier_id?.name ? ` · ${p.supplier_id.name}` : ''}`, p.expected_date, p.expected_date, '/procurement'));
    })());
  }

  if (may(req, ['business_owner', 'branch_manager', 'accountant'], ['/contracts'])) {
    tasks.push((async () => {
      const list = await Contract.find({
        tenant_id: t, ...branchScope(req), status: { $in: ['active', 'on_hold'] }, end_date: { $gte: utcDay(from), $lt: to },
      }).select('title contract_number end_date').lean();
      return list.map((c) => dayItem('contract', 'contract', c._id, `Contract ends: ${c.title || c.contract_number || ''}`.trim(), c.end_date, c.end_date, `/contracts/${c._id}`));
    })());
  }

  tasks.push((async () => {
    const staff = may(req, ['business_owner', 'branch_manager', 'accountant'], ['/projects']);
    if (!staff && !myEmp) return [];
    const filter = { tenant_id: t, status: { $in: ['active', 'on_hold'] }, planned_end_date: { $gte: utcDay(from), $lt: to } };
    if (staff) Object.assign(filter, branchScope(req));
    else filter.$or = [{ manager_id: myEmp }, { team: myEmp }];
    const list = await Project.find(filter).select('name planned_end_date').lean();
    return list.map((p) => dayItem('project', 'project', p._id, `Project due: ${p.name}`, p.planned_end_date, p.planned_end_date, `/projects/${p._id}`));
  })());

  tasks.push((async () => {
    const filter = { tenant_id: t, expires_at: { $gte: utcDay(from), $lt: to } };
    if (req.user.role !== 'business_owner') filter.created_by = me;
    const list = await CompanyDocument.find(filter).select('title expires_at').lean();
    return list.map((d) => dayItem('document', 'expiry', d._id, `Expires: ${d.title}`, d.expires_at, d.expires_at, `/documents?open=${d._id}`));
  })());

  return (await Promise.all(tasks)).flat();
}

// ── Handlers ─────────────────────────────────────────────────────────────────

function rangeFrom(q) {
  const from = new Date(q.from);
  const to = new Date(q.to);
  if (!q.from || !q.to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return { error: 'Give a from and to date.' };
  if (to <= from) return { error: 'The range ends before it starts.' };
  if (to - from > MAX_RANGE_DAYS * DAY) return { error: `Ask for at most ${MAX_RANGE_DAYS} days at a time.` };
  return { from, to };
}

/** GET /calendar?from=&to= — everything in the calendar for me in that range. */
const listCalendar = async (req, res) => {
  const range = rangeFrom(req.query);
  if (range.error) return fail(res, 400, range.error);
  const { from, to } = range;
  const me = String(req.user._id);
  const [place, myEmpDoc] = await Promise.all([
    placeOf(req.tenant_id, req.user),
    Employee.findOne({ tenant_id: req.tenant_id, user_id: req.user._id }).select('_id').lean(),
  ]);

  const events = await CalendarEvent.find({
    tenant_id: req.tenant_id,
    start_at: { $lt: to },
    $or: [
      { repeat: 'none', end_at: { $gte: new Date(from.getTime() - DAY) } },
      { repeat: { $ne: 'none' }, $or: [{ repeat_until: null }, { repeat_until: { $gte: utcDay(from) } }] },
    ],
  }).lean();
  const own = events.filter((ev) => seesEvent(ev, me, place)).flatMap((ev) => occurrences(ev, from, to).map((o) => eventItem(ev, o, req)));
  const system = await systemItems(req, from, to, myEmpDoc?._id || null);

  const items = [...own, ...system].sort((a, b) => String(a.start).localeCompare(String(b.start)) || a.title.localeCompare(b.title));
  res.json({ success: true, data: items });
};

async function loadEvent(req, res) {
  if (!isId(req.params.id)) { fail(res, 404, 'Event not found.'); return null; }
  const ev = await CalendarEvent.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!ev) { fail(res, 404, 'Event not found.'); return null; }
  const place = await placeOf(req.tenant_id, req.user);
  if (!seesEvent(ev, String(req.user._id), place)) { fail(res, 404, 'Event not found.'); return null; }
  return ev;
}

async function nameMap(tenantId, ids) {
  if (!ids.length) return new Map();
  const users = await User.find({ tenant_id: tenantId, _id: { $in: ids } }).select('name').lean();
  return new Map(users.map((u) => [String(u._id), u.name]));
}

/** GET /calendar/events/:id */
const getEvent = async (req, res) => {
  const ev = await loadEvent(req, res); if (!ev) return;
  res.json({ success: true, data: eventDetail(ev, req, await nameMap(req.tenant_id, ev.user_ids || [])) });
};

function whenText(ev) {
  const opts = { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' };
  if (ev.all_day) return new Date(ev.start_at).toLocaleDateString('en-GB', opts);
  return `${new Date(ev.start_at).toLocaleDateString('en-GB', opts)}, ${new Date(ev.start_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })}`;
}

function tellPeople(req, ev, people, heading) {
  const users = people.map((u) => u._id).filter((id) => String(id) !== String(req.user._id));
  if (!users.length) return;
  notifyLater('calendar_invite', {
    tenantId: req.tenant_id,
    title: `${heading}: ${ev.title}`,
    message: `${whenText(ev)}${ev.location ? ` · ${ev.location}` : ''} · from ${req.user.name}`,
    link: `/calendar?date=${ymd(ev.start_at)}`,
    users,
    actor: req.user,
  });
}

/** POST /calendar/events */
const createEvent = async (req, res) => {
  const title = clean(req.body.title, 150);
  if (!title) return fail(res, 400, 'Give the event a title.');
  const kind = req.body.kind || 'event';
  if (!KINDS.includes(kind)) return fail(res, 400, 'Choose what kind of event it is.');
  const when = parseWhen(req.body); if (when.error) return fail(res, 400, when.error);
  const rep = parseRepeat(req.body); if (rep.error) return fail(res, 400, rep.error);
  if (rep.repeat_until && rep.repeat_until < utcDay(when.start_at)) return fail(res, 400, 'It cannot stop repeating before it starts.');
  const reminder_minutes = parseReminder(req.body.reminder_minutes, null);
  if (reminder_minutes === 'bad') return fail(res, 400, 'Choose a reminder from the list.');
  const who = await whoFrom(req, req.body); if (who.error) return fail(res, who.error.startsWith('Only') ? 403 : 400, who.error);

  const ev = new CalendarEvent({
    tenant_id: req.tenant_id, title, kind,
    description: String(req.body.description ?? '').trim().slice(0, 4000),
    location: clean(req.body.location, 200),
    ...when, ...rep, ...who, reminder_minutes,
    created_by: req.user._id, created_by_name: req.user.name,
  });
  armReminder(ev);
  await ev.save();
  tellPeople(req, ev, await peopleFor(req.tenant_id, ev), 'New in your calendar');
  res.status(201).json({ success: true, data: eventDetail(ev, req, await nameMap(req.tenant_id, ev.user_ids)) });
};

/** PUT /calendar/events/:id — the person who made it, or the owner. */
const updateEvent = async (req, res) => {
  const ev = await loadEvent(req, res); if (!ev) return;
  if (!canManage(req, ev)) return fail(res, 403, 'Only the person who made this, or the owner, can change it.');
  const before = await peopleFor(req.tenant_id, ev);
  const oldStart = ev.start_at.getTime();

  if (req.body.title !== undefined) { const t = clean(req.body.title, 150); if (!t) return fail(res, 400, 'Give the event a title.'); ev.title = t; }
  if (req.body.kind !== undefined) { if (!KINDS.includes(req.body.kind)) return fail(res, 400, 'Choose what kind of event it is.'); ev.kind = req.body.kind; }
  if (req.body.description !== undefined) ev.description = String(req.body.description ?? '').trim().slice(0, 4000);
  if (req.body.location !== undefined) ev.location = clean(req.body.location, 200);
  const when = parseWhen(req.body, ev); if (when.error) return fail(res, 400, when.error);
  Object.assign(ev, when);
  const rep = parseRepeat(req.body, ev); if (rep.error) return fail(res, 400, rep.error);
  Object.assign(ev, rep);
  const reminder = parseReminder(req.body.reminder_minutes, ev.reminder_minutes);
  if (reminder === 'bad') return fail(res, 400, 'Choose a reminder from the list.');
  ev.reminder_minutes = reminder;
  if (['audience', 'branch_ids', 'department_ids', 'roles', 'user_ids'].some((k) => req.body[k] !== undefined)) {
    const who = await whoFrom(req, {
      audience: req.body.audience ?? ev.audience,
      branch_ids: req.body.branch_ids ?? ev.branch_ids,
      department_ids: req.body.department_ids ?? ev.department_ids,
      roles: req.body.roles ?? ev.roles,
      user_ids: req.body.user_ids ?? ev.user_ids,
    });
    if (who.error) return fail(res, who.error.startsWith('Only') ? 403 : 400, who.error);
    Object.assign(ev, who);
  }
  armReminder(ev);
  await ev.save();

  // Newcomers hear about it; if it moved, everyone does.
  const after = await peopleFor(req.tenant_id, ev);
  const had = new Set(before.map((u) => String(u._id)));
  if (ev.start_at.getTime() !== oldStart) tellPeople(req, ev, after, 'Moved');
  else tellPeople(req, ev, after.filter((u) => !had.has(String(u._id))), 'New in your calendar');
  res.json({ success: true, data: eventDetail(ev, req, await nameMap(req.tenant_id, ev.user_ids)) });
};

/** DELETE /calendar/events/:id */
const deleteEvent = async (req, res) => {
  const ev = await loadEvent(req, res); if (!ev) return;
  if (!canManage(req, ev)) return fail(res, 403, 'Only the person who made this, or the owner, can remove it.');
  const people = await peopleFor(req.tenant_id, ev);
  await ev.deleteOne();
  if (ev.start_at > new Date() || ev.repeat !== 'none') tellPeople(req, ev, people, 'Cancelled');
  res.json({ success: true });
};

// ── Reminders ────────────────────────────────────────────────────────────────

/** Sends every reminder that has come due and sets up the next one. */
async function runCalendarReminders(now = new Date()) {
  const due = await CalendarEvent.find({ next_remind_at: { $ne: null, $lte: now } }).limit(200);
  let sent = 0;
  for (const ev of due) {
    const at = ev.next_remind_at;
    const occStart = new Date(ev.remind_for.getTime() - (ev.all_day ? 8 * 3600000 : 0));
    armReminder(ev, ev.remind_for);
    await ev.save();
    // Skip a reminder that is long stale (the server was down when it fell due).
    if (now - at > 6 * 3600000) continue;
    const people = await peopleFor(ev.tenant_id, ev);
    if (!people.length) continue;
    const shown = { ...ev.toObject(), start_at: occStart };
    notifyLater('calendar_reminder', {
      tenantId: ev.tenant_id,
      title: `${ev.reminder_minutes === 0 ? 'Starting now' : 'Coming up'}: ${ev.title}`,
      message: `${whenText(shown)}${ev.location ? ` · ${ev.location}` : ''}`,
      link: `/calendar?date=${ymd(occStart)}`,
      users: people.map((u) => u._id),
    });
    sent++;
  }
  return sent;
}

let timer = null;
function startCalendarReminders() {
  if (timer || process.env.NODE_ENV === 'test') return;
  timer = setInterval(() => { runCalendarReminders().catch((e) => console.error('calendar reminders:', e.message)); }, 60000);
  timer.unref?.();
}

module.exports = {
  listCalendar, getEvent, createEvent, updateEvent, deleteEvent,
  runCalendarReminders, startCalendarReminders, occurrences, nextReminder,
};
