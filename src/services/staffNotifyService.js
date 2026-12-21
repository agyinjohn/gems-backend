/**
 * In-app notifications for staff: who hears about what.
 *
 * Each event names its audience here, in one place. A notification goes to
 *   1. the people it is about (an assignee, a requester, whoever raised it), and
 *   2. the people who can act on it — by built-in role, or by a custom role that
 *      holds one of the event's pages — limited to the branch it happened in.
 *      Staff not tied to a branch (the owner, usually) hear from every branch.
 * The person who caused the event is never told about it.
 *
 * Like the customer notifications, this never throws: a missed notification
 * must not undo the approval or sale that triggered it.
 */
const { Notification, User, Employee } = require('../models');
const { holdsAny } = require('../config/customRolePolicy');
const { getIO, userRoom } = require('../sockets/io');

const EVENTS = {
  // Sales
  online_order_paid:        { category: 'sales', roles: ['business_owner', 'branch_manager', 'sales_staff'], pages: ['/orders'] },
  service_request_received: { category: 'sales', roles: ['business_owner', 'branch_manager', 'sales_staff'], pages: ['/service-requests'] },
  // Stock
  low_stock:                { category: 'stock', roles: ['business_owner', 'branch_manager', 'warehouse_staff', 'procurement_officer'], pages: ['/inventory', '/procurement'] },
  po_submitted:             { category: 'procurement', roles: ['business_owner', 'accountant'] },
  po_approved:              { category: 'procurement' },
  po_cancelled:             { category: 'procurement' },
  // People
  leave_requested:          { category: 'hr', roles: ['business_owner', 'hr_manager', 'branch_manager'] },
  leave_decided:            { category: 'hr' },
  payroll_submitted:        { category: 'hr', roles: ['business_owner', 'accountant'] },
  payslip_ready:            { category: 'hr' },
  // Work
  task_assigned:            { category: 'work' },
  task_completed:           { category: 'work' },
};

const ids = (list) => [...new Set((list || []).filter(Boolean).map(String))];

/** Users whose role or custom-role pages let them act on this event, in this branch. */
async function audienceFor(tenantId, def, branchId) {
  if (!def.roles?.length && !def.pages?.length) return [];
  const users = await User.find({ tenant_id: tenantId, is_active: true, role: { $ne: 'platform_admin' } })
    .select('role branch_id custom_role_id')
    .populate('custom_role_id', 'permissions is_active')
    .lean();
  return users.filter((u) => {
    // Someone pinned to another branch does not hear about this one.
    if (branchId && u.branch_id && String(u.branch_id) !== String(branchId)) return false;
    if (def.roles?.includes(u.role)) return true;
    if (u.role === 'custom' && u.custom_role_id?.is_active && def.pages?.length) {
      return holdsAny(u.custom_role_id.permissions || [], def.pages, []);
    }
    return false;
  }).map((u) => String(u._id));
}

/**
 * @param {string} event      a key of EVENTS
 * @param {object} p
 * @param {*}      p.tenantId
 * @param {string} p.title
 * @param {string} [p.message]
 * @param {string} [p.link]       page to open, e.g. /tasks
 * @param {*}      [p.branchId]   where it happened; scopes the audience
 * @param {Array}  [p.users]      user ids it is about
 * @param {Array}  [p.employees]  employee ids it is about (told if they have a login)
 * @param {object} [p.actor]      the user who caused it: { _id, name }
 * @returns {Promise<number>} how many people were notified
 */
async function notify(event, p) {
  try {
    const def = EVENTS[event];
    if (!def) throw new Error(`Unknown notification event: ${event}`);
    if (!p.tenantId || !p.title) return 0;

    let direct = ids(p.users);
    const employeeIds = ids(p.employees);
    if (employeeIds.length) {
      const emps = await Employee.find({ _id: { $in: employeeIds }, tenant_id: p.tenantId, user_id: { $ne: null } }).select('user_id').lean();
      direct = ids([...direct, ...emps.map((e) => e.user_id)]);
    }
    const audience = await audienceFor(p.tenantId, def, p.branchId);
    const actorId = p.actor?._id ? String(p.actor._id) : null;
    let recipients = ids([...direct, ...audience]).filter((id) => id !== actorId);
    if (!recipients.length) return 0;

    // Only people still active in this business.
    const active = await User.find({ _id: { $in: recipients }, tenant_id: p.tenantId, is_active: true }).select('_id').lean();
    recipients = active.map((u) => String(u._id));
    if (!recipients.length) return 0;

    const docs = await Notification.insertMany(recipients.map((userId) => ({
      tenant_id: p.tenantId,
      user_id: userId,
      branch_id: p.branchId || undefined,
      event,
      category: def.category,
      title: p.title,
      message: p.message || '',
      link: p.link || '',
      actor_name: p.actor?.name,
    })));

    const io = getIO();
    if (io) for (const d of docs) io.to(userRoom(d.user_id)).emit('notification', d.toJSON ? d.toJSON() : d);
    return docs.length;
  } catch (err) {
    console.error('[Notify]', event, err.message);
    return 0;
  }
}

/** Fire and forget, for use after the response has been sent. */
const notifyLater = (event, p) => { notify(event, p).catch(() => {}); };

module.exports = { notify, notifyLater, EVENTS, audienceFor };
