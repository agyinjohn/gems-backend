/**
 * The team's own communication: the notice board and staff chat.
 *
 * Notices are posted by the owner, HR or a branch manager (a branch manager
 * only to their own branch) to everyone or to chosen branches, departments and
 * roles. Each person sees what was addressed to them; the author and the owner
 * see who has read it.
 *
 * Chat is between colleagues in the same business, one to one or in named
 * groups. Messages go live to each member's own socket room, which every
 * signed-in socket joins on connect, so a dropped connection loses nothing.
 */
const { Announcement, StaffConversation, StaffMessage, User, Employee, Branch, Department } = require('../models');
const { notifyLater } = require('../services/staffNotifyService');
const { getIO, userRoom } = require('../sockets/io');

const POSTERS = ['business_owner', 'hr_manager', 'branch_manager'];
const ROLES = ['business_owner', 'branch_manager', 'sales_staff', 'warehouse_staff', 'accountant', 'hr_manager', 'procurement_officer', 'employee', 'custom'];
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const isId = (v) => /^[a-f\d]{24}$/i.test(String(v || ''));
const ids = (list) => [...new Set((Array.isArray(list) ? list : []).map(String).filter(isId))];
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const isOwner = (req) => req.user.role === 'business_owner';

// ════════════════════════════════════════════════════════════════════════════
// Notice board
// ════════════════════════════════════════════════════════════════════════════

/** Where this person sits: branch, department, role. */
async function placeOf(tenantId, user) {
  const emp = await Employee.findOne({ tenant_id: tenantId, user_id: user._id }).select('department_id').lean();
  return {
    branch: user.branch_id ? String(user.branch_id) : null,
    department: emp?.department_id ? String(emp.department_id) : null,
    role: user.role,
  };
}

/** Whether a notice is addressed to someone at this place. */
function reaches(a, place) {
  if (a.audience === 'everyone') return true;
  return (place.branch && (a.branch_ids || []).map(String).includes(place.branch))
    || (place.department && (a.department_ids || []).map(String).includes(place.department))
    || (a.roles || []).includes(place.role);
}

/** Everyone in the business a notice reaches, apart from its author. */
async function recipientsOf(tenantId, a) {
  const users = await User.find({ tenant_id: tenantId, is_active: true, role: { $ne: 'platform_admin' } }).select('_id role branch_id').lean();
  const emps = await Employee.find({ tenant_id: tenantId, user_id: { $in: users.map((u) => u._id) } }).select('user_id department_id').lean();
  const dept = new Map(emps.map((e) => [String(e.user_id), e.department_id ? String(e.department_id) : null]));
  return users.filter((u) => String(u._id) !== String(a.author_id) && reaches(a, {
    branch: u.branch_id ? String(u.branch_id) : null, department: dept.get(String(u._id)) || null, role: u.role,
  }));
}

const canManage = (req, a) => isOwner(req) || String(a.author_id) === String(req.user._id);

function noticeView(a, req) {
  const me = String(req.user._id);
  const manage = canManage(req, a);
  return {
    id: String(a._id),
    title: a.title,
    body: a.body,
    author_id: String(a.author_id),
    author_name: a.author_name,
    audience: a.audience,
    branch_ids: (a.branch_ids || []).map(String),
    department_ids: (a.department_ids || []).map(String),
    roles: a.roles || [],
    pinned: !!a.pinned,
    important: !!a.important,
    expires_at: a.expires_at,
    created_at: a.createdAt,
    updated_at: a.updatedAt,
    read: String(a.author_id) === me || (a.read_by || []).some((r) => String(r.user_id) === me),
    can_manage: manage,
    ...(manage && { read_count: (a.read_by || []).length, recipients: a.recipients || 0 }),
  };
}

/** Validates and normalises who a notice is for. A branch manager can only reach their own branch. */
async function audienceFrom(req, body) {
  if (req.user.role === 'branch_manager') {
    if (!req.user.branch_id) return { error: 'You are not tied to a branch, so you cannot post a notice.' };
    return { audience: 'custom', branch_ids: [req.user.branch_id], department_ids: [], roles: [] };
  }
  if (body.audience !== 'custom') return { audience: 'everyone', branch_ids: [], department_ids: [], roles: [] };
  const [branches, departments] = await Promise.all([
    Branch.find({ tenant_id: req.tenant_id, _id: { $in: ids(body.branch_ids) } }).select('_id').lean(),
    Department.find({ tenant_id: req.tenant_id, _id: { $in: ids(body.department_ids) } }).select('_id').lean(),
  ]);
  const roles = [...new Set((Array.isArray(body.roles) ? body.roles : []).filter((r) => ROLES.includes(r)))];
  if (!branches.length && !departments.length && !roles.length) return { error: 'Pick at least one branch, department or role, or send it to everyone.' };
  return { audience: 'custom', branch_ids: branches.map((b) => b._id), department_ids: departments.map((d) => d._id), roles };
}

function parseExpiry(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = new Date(`${String(v).slice(0, 10)}T23:59:59.999Z`);
  return Number.isNaN(d.getTime()) ? 'bad' : d;
}

/** GET /announcements — what is on the board for me. ?all=1 also shows expired ones. */
const listAnnouncements = async (req, res) => {
  const place = await placeOf(req.tenant_id, req.user);
  const showExpired = req.query.all === '1';
  const now = new Date();
  const all = await Announcement.find({
    tenant_id: req.tenant_id,
    ...(!showExpired && { $or: [{ expires_at: null }, { expires_at: { $gt: now } }] }),
  }).sort({ pinned: -1, createdAt: -1 }).limit(200).lean();
  const mine = all.filter((a) => isOwner(req) || String(a.author_id) === String(req.user._id) || reaches(a, place));
  const data = mine.map((a) => noticeView(a, req));
  res.json({ success: true, data, unread: data.filter((a) => !a.read).length });
};

/** GET /announcements/unread-count */
const unreadAnnouncements = async (req, res) => {
  const place = await placeOf(req.tenant_id, req.user);
  const me = req.user._id;
  const open = await Announcement.find({
    tenant_id: req.tenant_id,
    author_id: { $ne: me },
    'read_by.user_id': { $ne: me },
    $or: [{ expires_at: null }, { expires_at: { $gt: new Date() } }],
  }).select('audience branch_ids department_ids roles').lean();
  res.json({ success: true, data: { count: open.filter((a) => reaches(a, place)).length } });
};

/** POST /announcements */
const createAnnouncement = async (req, res) => {
  if (!POSTERS.includes(req.user.role)) return fail(res, 403, 'Only the owner, HR or a branch manager can post notices.');
  const title = clean(req.body.title, 150);
  const body = String(req.body.body ?? '').trim().slice(0, 10000);
  if (!title) return fail(res, 400, 'Give the notice a title.');
  if (!body) return fail(res, 400, 'Write what the notice says.');
  const who = await audienceFrom(req, req.body);
  if (who.error) return fail(res, 400, who.error);
  const expires_at = parseExpiry(req.body.expires_at);
  if (expires_at === 'bad') return fail(res, 400, 'The end date is not a valid date.');

  const a = new Announcement({
    tenant_id: req.tenant_id, title, body, author_id: req.user._id, author_name: req.user.name,
    ...who, pinned: !!req.body.pinned, important: !!req.body.important, expires_at: expires_at ?? null,
  });
  const people = await recipientsOf(req.tenant_id, a);
  a.recipients = people.length;
  await a.save();

  notifyLater(a.important ? 'announcement_important' : 'announcement', {
    tenantId: req.tenant_id,
    title: `${a.important ? 'Important: ' : ''}${title}`,
    message: body.length > 160 ? `${body.slice(0, 157)}…` : body,
    link: '/team',
    users: people.map((u) => u._id),
    actor: req.user,
  });
  res.status(201).json({ success: true, data: noticeView(a.toObject(), req) });
};

async function loadNotice(req, res) {
  if (!isId(req.params.id)) { fail(res, 404, 'Notice not found.'); return null; }
  const a = await Announcement.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!a) { fail(res, 404, 'Notice not found.'); return null; }
  return a;
}

/** PUT /announcements/:id — the author or owner edits it. Readers are not told again. */
const updateAnnouncement = async (req, res) => {
  const a = await loadNotice(req, res); if (!a) return;
  if (!canManage(req, a)) return fail(res, 403, 'Only the person who posted this, or the owner, can change it.');
  if (req.body.title !== undefined) { const t = clean(req.body.title, 150); if (!t) return fail(res, 400, 'Give the notice a title.'); a.title = t; }
  if (req.body.body !== undefined) { const b = String(req.body.body).trim().slice(0, 10000); if (!b) return fail(res, 400, 'Write what the notice says.'); a.body = b; }
  if (req.body.audience !== undefined || req.body.branch_ids || req.body.department_ids || req.body.roles) {
    const who = await audienceFrom(req, req.body);
    if (who.error) return fail(res, 400, who.error);
    Object.assign(a, who);
    a.recipients = (await recipientsOf(req.tenant_id, a)).length;
  }
  if (req.body.pinned !== undefined) a.pinned = !!req.body.pinned;
  if (req.body.important !== undefined) a.important = !!req.body.important;
  const exp = parseExpiry(req.body.expires_at);
  if (exp === 'bad') return fail(res, 400, 'The end date is not a valid date.');
  if (exp !== undefined) a.expires_at = exp;
  await a.save();
  res.json({ success: true, data: noticeView(a.toObject(), req) });
};

/** DELETE /announcements/:id */
const deleteAnnouncement = async (req, res) => {
  const a = await loadNotice(req, res); if (!a) return;
  if (!canManage(req, a)) return fail(res, 403, 'Only the person who posted this, or the owner, can remove it.');
  await a.deleteOne();
  res.json({ success: true });
};

/** POST /announcements/:id/read */
const readAnnouncement = async (req, res) => {
  const a = await loadNotice(req, res); if (!a) return;
  if (!canManage(req, a) && !reaches(a, await placeOf(req.tenant_id, req.user))) return fail(res, 404, 'Notice not found.');
  await Announcement.updateOne(
    { _id: a._id, 'read_by.user_id': { $ne: req.user._id } },
    { $push: { read_by: { user_id: req.user._id, at: new Date() } } },
  );
  res.json({ success: true });
};

/** GET /announcements/:id/readers — who it reached and who has read it. */
const announcementReaders = async (req, res) => {
  const a = await loadNotice(req, res); if (!a) return;
  if (!canManage(req, a)) return fail(res, 403, 'Only the person who posted this, or the owner, can see who read it.');
  const people = await recipientsOf(req.tenant_id, a);
  const users = await User.find({ _id: { $in: people.map((p) => p._id) } }).select('name role branch_id').populate('branch_id', 'name').lean();
  const readAt = new Map((a.read_by || []).map((r) => [String(r.user_id), r.at]));
  const data = users
    .map((u) => ({ id: String(u._id), name: u.name, role: u.role, branch: u.branch_id?.name || null, read_at: readAt.get(String(u._id)) || null }))
    .sort((x, y) => (!!y.read_at - !!x.read_at) || x.name.localeCompare(y.name));
  res.json({ success: true, data });
};

// ════════════════════════════════════════════════════════════════════════════
// Staff chat
// ════════════════════════════════════════════════════════════════════════════

const colleagues = (req, list) => User.find({
  _id: { $in: ids(list) }, tenant_id: req.tenant_id, is_active: true, role: { $ne: 'platform_admin' },
}).select('_id name role').lean();

const memberOf = (conv, userId) => conv.members.find((m) => String(m.user_id) === String(userId));

/** Each member's own socket room; joined on every connect, so nothing is missed after a drop. */
function pushTo(conv, event, payload) {
  const io = getIO();
  if (!io) return;
  for (const m of conv.members) io.to(userRoom(m.user_id)).emit(event, payload);
}

async function convView(conv, me, names) {
  const mine = memberOf(conv, me);
  const others = conv.members.filter((m) => String(m.user_id) !== String(me));
  const unread = await StaffMessage.countDocuments({
    conversation_id: conv._id,
    sender_id: { $ne: me },
    deleted: false,
    ...(mine?.last_read_at && { createdAt: { $gt: mine.last_read_at } }),
  });
  return {
    id: String(conv._id),
    kind: conv.kind,
    name: conv.kind === 'group' ? conv.name : (names.get(String(others[0]?.user_id)) || 'Former colleague'),
    members: conv.members.map((m) => ({ id: String(m.user_id), name: names.get(String(m.user_id)) || 'Former colleague' })),
    created_by: conv.created_by ? String(conv.created_by) : null,
    last_message_at: conv.last_message_at,
    last_message_preview: conv.last_message_preview,
    last_sender_name: conv.last_sender_name,
    unread,
  };
}

async function namesFor(convs) {
  const all = [...new Set(convs.flatMap((c) => c.members.map((m) => String(m.user_id))))];
  const users = await User.find({ _id: { $in: all } }).select('name').lean();
  return new Map(users.map((u) => [String(u._id), u.name]));
}

/** GET /staff-chat/people — colleagues to start a chat with. */
const chatPeople = async (req, res) => {
  const users = await User.find({ tenant_id: req.tenant_id, is_active: true, role: { $ne: 'platform_admin' }, _id: { $ne: req.user._id } })
    .select('name role branch_id').populate('branch_id', 'name').sort({ name: 1 }).lean();
  res.json({ success: true, data: users.map((u) => ({ id: String(u._id), name: u.name, role: u.role, branch: u.branch_id?.name || null })) });
};

/** GET /staff-chat/conversations */
const listConversations = async (req, res) => {
  const convs = await StaffConversation.find({ tenant_id: req.tenant_id, 'members.user_id': req.user._id })
    .sort({ last_message_at: -1, updatedAt: -1 }).limit(100).lean();
  const names = await namesFor(convs);
  const data = await Promise.all(convs.map((c) => convView(c, req.user._id, names)));
  res.json({ success: true, data, unread: data.reduce((n, c) => n + (c.unread ? 1 : 0), 0) });
};

/** GET /staff-chat/unread — conversations with something new, for the sidebar. */
const chatUnread = async (req, res) => {
  const convs = await StaffConversation.find({ tenant_id: req.tenant_id, 'members.user_id': req.user._id, last_message_at: { $ne: null } })
    .select('members last_message_at').lean();
  const me = String(req.user._id);
  const waiting = convs.filter((c) => { const m = memberOf(c, me); return !m?.last_read_at || c.last_message_at > m.last_read_at; });
  // The last message may be my own; check the ones that look unread.
  let count = 0;
  for (const c of waiting) {
    const m = memberOf(c, me);
    // eslint-disable-next-line no-await-in-loop
    if (await StaffMessage.exists({ conversation_id: c._id, sender_id: { $ne: me }, deleted: false, ...(m?.last_read_at && { createdAt: { $gt: m.last_read_at } }) })) count += 1;
  }
  res.json({ success: true, data: { count } });
};

/** POST /staff-chat/direct { user_id } — the one conversation with this colleague. */
const openDirect = async (req, res) => {
  const [other] = await colleagues(req, [req.body.user_id]);
  if (!other || String(other._id) === String(req.user._id)) return fail(res, 400, 'Pick a colleague to message.');
  const pair = [String(req.user._id), String(other._id)].sort().join(':');
  let conv;
  try {
    conv = await StaffConversation.findOneAndUpdate(
      { tenant_id: req.tenant_id, pair_key: pair },
      { $setOnInsert: { tenant_id: req.tenant_id, kind: 'direct', pair_key: pair, created_by: req.user._id, members: [{ user_id: req.user._id }, { user_id: other._id }] } },
      { upsert: true, new: true },
    ).lean();
  } catch (err) {
    // Two people opening the same chat at once: the other insert won.
    if (err.code !== 11000) throw err;
    conv = await StaffConversation.findOne({ tenant_id: req.tenant_id, pair_key: pair }).lean();
  }
  res.json({ success: true, data: await convView(conv, req.user._id, await namesFor([conv])) });
};

/** POST /staff-chat/groups { name, member_ids } */
const createGroup = async (req, res) => {
  const name = clean(req.body.name, 80);
  if (!name) return fail(res, 400, 'Give the group a name.');
  const others = (await colleagues(req, req.body.member_ids)).filter((u) => String(u._id) !== String(req.user._id));
  if (!others.length) return fail(res, 400, 'Add at least one colleague to the group.');
  const conv = await StaffConversation.create({
    tenant_id: req.tenant_id, kind: 'group', name, created_by: req.user._id,
    members: [{ user_id: req.user._id, last_read_at: new Date() }, ...others.map((u) => ({ user_id: u._id }))],
  });
  const view = await convView(conv.toObject(), req.user._id, await namesFor([conv]));
  pushTo(conv, 'staff_conversation', { conversation_id: String(conv._id) });
  res.status(201).json({ success: true, data: view });
};

async function loadConversation(req, res) {
  if (!isId(req.params.id)) { fail(res, 404, 'Conversation not found.'); return null; }
  const conv = await StaffConversation.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!conv || !memberOf(conv, req.user._id)) { fail(res, 404, 'Conversation not found.'); return null; }
  return conv;
}

/**
 * PATCH /staff-chat/groups/:id { name?, add?: [ids], remove?: [ids] }
 * Any member renames or adds people; the group's creator or the owner removes
 * people; anyone can remove themselves (leave).
 */
const updateGroup = async (req, res) => {
  const conv = await loadConversation(req, res); if (!conv) return;
  if (conv.kind !== 'group') return fail(res, 400, 'Only a group can be renamed or changed.');
  const before = conv.members.map((m) => ({ user_id: m.user_id }));
  if (req.body.name !== undefined) { const n = clean(req.body.name, 80); if (!n) return fail(res, 400, 'Give the group a name.'); conv.name = n; }
  const add = await colleagues(req, req.body.add);
  for (const u of add) if (!memberOf(conv, u._id)) conv.members.push({ user_id: u._id });
  const remove = ids(req.body.remove);
  if (remove.length) {
    const mayRemoveOthers = isOwner(req) || String(conv.created_by) === String(req.user._id);
    if (remove.some((id) => id !== String(req.user._id)) && !mayRemoveOthers) return fail(res, 403, 'Only the person who made the group, or the owner, can remove people.');
    conv.members = conv.members.filter((m) => !remove.includes(String(m.user_id)));
  }
  if (!conv.members.length) { await StaffMessage.deleteMany({ conversation_id: conv._id }); await conv.deleteOne(); return res.json({ success: true, data: null }); }
  await conv.save();
  pushTo({ members: [...before, ...conv.members] }, 'staff_conversation', { conversation_id: String(conv._id) });
  const view = memberOf(conv, req.user._id) ? await convView(conv.toObject(), req.user._id, await namesFor([conv])) : null;
  res.json({ success: true, data: view });
};

/** GET /staff-chat/conversations/:id/messages?before=<iso>&limit=50 — newest last. */
const listMessages = async (req, res) => {
  const conv = await loadConversation(req, res); if (!conv) return;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
  const before = req.query.before ? new Date(req.query.before) : null;
  const rows = await StaffMessage.find({ conversation_id: conv._id, ...(before && !Number.isNaN(before.getTime()) && { createdAt: { $lt: before } }) })
    .sort({ createdAt: -1 }).limit(limit + 1).lean();
  const more = rows.length > limit;
  const data = rows.slice(0, limit).reverse().map(messageView);
  res.json({ success: true, data, more });
};

const messageView = (m) => ({
  id: String(m._id), conversation_id: String(m.conversation_id), sender_id: String(m.sender_id), sender_name: m.sender_name,
  body: m.deleted ? '' : m.body, deleted: !!m.deleted, created_at: m.createdAt,
});

/** POST /staff-chat/conversations/:id/messages { body } */
const sendMessage = async (req, res) => {
  const conv = await loadConversation(req, res); if (!conv) return;
  const body = String(req.body.body ?? '').trim().slice(0, 4000);
  if (!body) return fail(res, 400, 'Write a message.');
  const msg = await StaffMessage.create({ tenant_id: req.tenant_id, conversation_id: conv._id, sender_id: req.user._id, sender_name: req.user.name, body });
  await StaffConversation.updateOne({ _id: conv._id, 'members.user_id': req.user._id }, {
    $set: {
      last_message_at: msg.createdAt,
      last_message_preview: body.length > 120 ? `${body.slice(0, 117)}…` : body,
      last_sender_name: req.user.name,
      'members.$.last_read_at': msg.createdAt,
    },
  });
  const view = messageView(msg.toObject());
  pushTo(conv, 'staff_message', view);
  res.status(201).json({ success: true, data: view });
};

/** POST /staff-chat/conversations/:id/read */
const markConversationRead = async (req, res) => {
  const conv = await loadConversation(req, res); if (!conv) return;
  await StaffConversation.updateOne({ _id: conv._id, 'members.user_id': req.user._id }, { $set: { 'members.$.last_read_at': new Date() } });
  res.json({ success: true });
};

/** DELETE /staff-chat/messages/:id — the sender takes back their own message. */
const deleteMessage = async (req, res) => {
  if (!isId(req.params.id)) return fail(res, 404, 'Message not found.');
  const msg = await StaffMessage.findOne({ _id: req.params.id, tenant_id: req.tenant_id });
  if (!msg) return fail(res, 404, 'Message not found.');
  if (String(msg.sender_id) !== String(req.user._id)) return fail(res, 403, 'You can only remove your own messages.');
  msg.deleted = true; msg.body = '';
  await msg.save();
  const conv = await StaffConversation.findById(msg.conversation_id).select('members last_message_at').lean();
  if (conv && conv.last_message_at && +conv.last_message_at === +msg.createdAt) {
    await StaffConversation.updateOne({ _id: conv._id }, { $set: { last_message_preview: 'Message removed' } });
  }
  if (conv) pushTo(conv, 'staff_message', messageView(msg.toObject()));
  res.json({ success: true });
};

module.exports = {
  placeOf, reaches, audienceFrom,
  listAnnouncements, unreadAnnouncements, createAnnouncement, updateAnnouncement, deleteAnnouncement, readAnnouncement, announcementReaders,
  chatPeople, listConversations, chatUnread, openDirect, createGroup, updateGroup, listMessages, sendMessage, markConversationRead, deleteMessage,
};
