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
 * Each person then chooses, per event, whether it reaches them in the app, by
 * email and by text. Email comes from the GEMS address. Texts spend the
 * business's SMS credits, except billing reminders, which GEMS pays for.
 *
 * Like the customer notifications, this never throws: a missed notification
 * must not undo the approval or sale that triggered it.
 */
const { Notification, User, Employee, Tenant } = require('../models');
const { holdsAny } = require('../config/customRolePolicy');
const { getIO, userRoom } = require('../sockets/io');

// label/hint: what people see on their notification settings page.
// email/sms: the default for someone who has not chosen. direct: only ever
// sent to the people it is about. platform: GEMS pays for the text.
// locked: channels that cannot be switched off. personal: about the person's
// own account, so it is sent even to someone outside any business.
const SECURITY = { category: 'security', direct: true, personal: true, platform: true, locked: ['in_app', 'email'], email: true };
const EVENTS = {
  // Sales
  online_order_paid:        { category: 'sales', roles: ['business_owner', 'branch_manager', 'sales_staff'], pages: ['/orders'],
    label: 'Online order paid', hint: 'A customer paid for an order on your online store.', email: false },
  service_request_received: { category: 'sales', roles: ['business_owner', 'branch_manager', 'sales_staff'], pages: ['/service-requests'],
    label: 'Service request received', hint: 'Someone asked for a service through your public page.', email: true },
  pos_refund:               { category: 'sales', roles: ['business_owner', 'branch_manager'], pages: ['/pos/shifts'],
    label: 'Refund at the till', hint: 'A cashier refunded all or part of a sale.', email: false },
  offline_sale_check:       { category: 'sales', roles: ['business_owner', 'branch_manager'], pages: ['/pos/shifts', '/orders'],
    label: 'Offline sale to check', hint: 'A sale made at the till while offline arrived with stock it did not have, or a price that had changed.', email: false },
  cash_short:               { category: 'sales', roles: ['business_owner', 'branch_manager'], pages: ['/pos/shifts'],
    label: 'Cash over or short at close', hint: 'A shift closed with a different amount of cash than expected.', email: true },
  review_posted:            { category: 'sales', roles: ['business_owner', 'branch_manager', 'sales_staff'], pages: ['/reviews'],
    label: 'New product review', hint: 'A customer reviewed something they bought online.', email: false },
  // Stock
  batch_expiring:           { category: 'stock', roles: ['business_owner', 'branch_manager', 'warehouse_staff'], pages: ['/inventory'],
    label: 'Stock near expiry', hint: 'Batches that expire within 30 days, or have expired, once per batch.', email: true },
  low_stock:                { category: 'stock', roles: ['business_owner', 'branch_manager', 'warehouse_staff', 'procurement_officer'], pages: ['/inventory', '/procurement'],
    label: 'Low or out of stock', hint: 'Products at or below their reorder level, at most once an hour.', email: false },
  stock_transfer_in:        { category: 'stock', roles: ['branch_manager', 'warehouse_staff'], pages: ['/inventory'],
    label: 'Stock sent to your branch', hint: 'Another branch transferred stock to yours.', email: false },
  po_submitted:             { category: 'procurement', roles: ['business_owner', 'accountant'],
    label: 'Purchase order to approve', hint: 'A purchase order was sent for approval.', email: true },
  po_approved:              { category: 'procurement', direct: true,
    label: 'Your purchase order was approved', hint: 'A purchase order you raised was approved.', email: true },
  po_cancelled:             { category: 'procurement', direct: true,
    label: 'Your purchase order was cancelled', hint: 'A purchase order you raised was cancelled.', email: true },
  po_received:              { category: 'procurement', direct: true, roles: ['accountant'],
    label: 'Goods received', hint: 'Goods arrived against a purchase order you raised, or one waiting to be paid.', email: false },
  // People
  leave_requested:          { category: 'hr', roles: ['business_owner', 'hr_manager', 'branch_manager'], managers: true,
    label: 'Leave request to review', hint: 'Someone asked for time off.', email: true },
  leave_decided:            { category: 'hr', direct: true,
    label: 'Your leave was decided', hint: 'Your leave request was approved or declined.', email: true },
  payroll_submitted:        { category: 'hr', roles: ['business_owner', 'accountant'],
    label: 'Payroll to approve', hint: 'A payroll run was sent for approval.', email: true },
  payslip_ready:            { category: 'hr', direct: true,
    label: 'Your payslip is ready', hint: 'Payroll including you was approved.', email: true },
  appraisal_ready:          { category: 'hr', direct: true,
    label: 'Your appraisal is ready', hint: 'A performance appraisal about you was completed.', email: true },
  applicant_new:            { category: 'hr', roles: ['business_owner', 'hr_manager'], pages: ['/hr/recruitment'],
    label: 'New job applicant', hint: 'Someone applied through your careers page.', email: false },
  hr_task_due:              { category: 'hr', direct: true,
    label: 'Onboarding or leaving task for you', hint: 'A step on a joiner or leaver checklist is yours.', email: false },
  conduct_issued:           { category: 'hr', direct: true,
    label: 'A record about your conduct', hint: 'A warning or commendation was recorded for you.', email: true },
  training_expiring:        { category: 'hr', roles: ['business_owner', 'hr_manager'], pages: ['/hr/training'],
    label: 'Certificate expiring', hint: 'A staff certificate or licence expires within 30 days, once per record.', email: true },
  rota_published:           { category: 'hr', direct: true,
    label: 'Your shifts', hint: 'Your rota for the week was published or changed.', email: false },
  // Work
  task_assigned:            { category: 'work', direct: true,
    label: 'Task assigned to you', hint: 'Someone gave you a task.', email: false },
  task_completed:           { category: 'work', direct: true,
    label: 'A task you gave is done', hint: 'Someone finished a task you assigned.', email: false },
  todo_shared:              { category: 'work', direct: true,
    label: 'Todo shared with you', hint: 'Someone let you see one of their todos.', email: false },
  todo_done:                { category: 'work', direct: true,
    label: 'Shared todo done', hint: 'Someone finished a todo they share with you.', email: false },
  todo_comment:             { category: 'work', direct: true,
    label: 'Comment on a todo', hint: 'A comment on your todo, or on one shared with you.', email: false },
  todo_overdue:             { category: 'work', direct: true,
    label: 'Shared todo overdue', hint: 'A todo shared with you passed its due date unfinished.', email: false },
  project_task_assigned:    { category: 'work', direct: true,
    label: 'Project task for you', hint: 'Someone gave you a task on a project.', email: false },
  project_task_comment:     { category: 'work', direct: true,
    label: 'Comment on a project task', hint: 'Someone mentioned you, or commented on a project task you have, gave or follow.', email: false },
  project_task_due:         { category: 'work', direct: true,
    label: 'Project task due', hint: 'A project task you have is due tomorrow, due today or overdue.', email: false },
  project_risk_owned:       { category: 'work', direct: true,
    label: 'A project risk or issue is yours', hint: 'You were made the owner of a risk or issue on a project.', email: false },
  timesheet_submitted:      { category: 'work', direct: true,
    label: 'Hours to approve', hint: 'Someone sent in hours on a project you lead.', email: false },
  timesheet_decided:        { category: 'work', direct: true,
    label: 'Your hours approved or turned down', hint: 'Your lead decided on hours you sent in.', email: false },
  // The team
  announcement:             { category: 'team', direct: true,
    label: 'New notice', hint: 'A notice on the board was posted to you.', email: false },
  announcement_important:   { category: 'team', direct: true, locked: ['in_app', 'email'],
    label: 'Important notice', hint: 'A notice marked important. Always by email too.', email: true },
  calendar_invite:          { category: 'team', direct: true,
    label: 'Calendar invitations', hint: 'An event was put in your calendar, moved or cancelled.', email: false },
  document_shared:          { category: 'team', direct: true,
    label: 'Documents shared with you', hint: 'A document in the library was shared with you or updated.', email: false },
  document_expiring:        { category: 'team', direct: true, locked: ['in_app'],
    label: 'Documents running out', hint: 'A licence, permit or certificate in the library expires soon.', email: true },
  calendar_reminder:        { category: 'team', direct: true,
    label: 'Event reminders', hint: 'An event in your calendar is coming up.', email: false },
  quote_answered:           { category: 'sales', direct: true,
    label: 'Quote answered', hint: 'A customer accepted or declined a quote through its link.', email: true },
  recurring_invoice:        { category: 'sales', direct: true,
    label: 'Recurring invoice made', hint: 'An invoice was made from a schedule you set up.', email: false },
  // Projects and contracts
  project_report:           { category: 'projects', roles: ['business_owner', 'branch_manager'], pages: ['/projects'],
    label: 'Project report submitted', hint: 'A project lead sent in a progress report.', email: true },
  report_comment:           { category: 'projects', direct: true,
    label: 'Reply to your report', hint: 'Someone commented on a project report you wrote.', email: false },
  client_message:           { category: 'projects', direct: true, roles: ['business_owner', 'branch_manager'], pages: ['/projects'],
    label: 'Message from a client', hint: 'A client wrote to you through their project page.', email: true },
  client_request:           { category: 'projects', direct: true, roles: ['business_owner', 'branch_manager'], pages: ['/projects'],
    label: 'Request from a client', hint: 'A client reported a problem or asked for a change on their project page.', email: true },
  client_signoff:           { category: 'projects', direct: true, roles: ['business_owner', 'branch_manager'], pages: ['/projects'],
    label: 'Client signed off, or asked for changes', hint: 'A client answered a sign-off you asked for.', email: true },
  contract_ending:          { category: 'projects', roles: ['business_owner', 'branch_manager', 'accountant'], pages: ['/contracts'],
    label: 'Contract ending soon', hint: 'An active contract ends within 30 days.', email: true },
  // Money
  expense_pending:          { category: 'finance', roles: ['business_owner', 'accountant'],
    label: 'Expense to approve', hint: 'A manager recorded an expense that needs your approval.', email: false },
  petty_cash_low:           { category: 'finance', roles: ['business_owner', 'accountant'], pages: ['/petty-cash'],
    label: 'Petty cash running low', hint: 'A petty cash box is down to a quarter of its float.', email: false },
  petty_cash_short:         { category: 'finance', roles: ['business_owner', 'accountant'], pages: ['/petty-cash'],
    label: 'Petty cash count short', hint: 'A petty cash count found less money than the records say.', email: true },
  expense_decided:          { category: 'finance', direct: true,
    label: 'Your expense approved or not', hint: 'The owner or accountant decided on an expense you recorded.', email: false },
  invoice_overdue:          { category: 'finance', roles: ['business_owner', 'accountant'], pages: ['/accounting/invoices', '/accounting/ar'],
    label: 'Invoices overdue', hint: 'Customer invoices passed their due date unpaid. Checked once a day.', email: true },
  sender_name_requested:    { category: 'finance', direct: true, personal: true, platformAdmin: true,
    label: 'Sender name to approve', hint: 'A business asked to send texts under its own name.', email: true },
  sender_name_decided:      { category: 'finance', roles: ['business_owner'],
    label: 'Sender name decided', hint: 'GEMS approved or declined the name your texts go out under.', email: true },
  sms_credits_low:          { category: 'finance', roles: ['business_owner'],
    label: 'SMS credits running low', hint: 'Your text message balance fell below your alert level.', email: true },
  // Your account
  password_changed:         { ...SECURITY, label: 'Password changed', hint: 'Your password was changed or reset.' },
  two_factor_changed:       { ...SECURITY, label: 'Two-factor sign-in changed', hint: 'Two-factor sign-in was turned on or off.' },
  account_locked:           { ...SECURITY, label: 'Account locked', hint: 'Too many wrong sign-in attempts locked your account for a while.' },
  // Billing: the owner always hears in the app and by email.
  subscription_trial_ending:   { category: 'billing', roles: ['business_owner'], platform: true, locked: ['in_app', 'email'],
    label: 'Free trial ending', hint: 'Your trial ends within a day.', email: true, sms: true },
  subscription_renewal_due:    { category: 'billing', roles: ['business_owner'], platform: true, locked: ['in_app', 'email'],
    label: 'Subscription renewal due', hint: 'Your subscription ends in 3 days and will not renew by itself.', email: true, sms: true },
  subscription_payment_failed: { category: 'billing', roles: ['business_owner'], platform: true, locked: ['in_app', 'email'],
    label: 'Subscription payment failed', hint: 'We could not charge your saved card.', email: true, sms: true },
  subscription_expired:        { category: 'billing', roles: ['business_owner'], platform: true, locked: ['in_app', 'email'],
    label: 'Subscription expired', hint: 'Your subscription ended and the account is limited.', email: true, sms: true },
};

const CHANNELS = ['in_app', 'email', 'sms'];

/** Which channels this person gets this event on: their choice, else the default. */
function channelsFor(user, event) {
  const def = EVENTS[event];
  const mine = (user?.notify_prefs && user.notify_prefs[event]) || {};
  const out = {};
  for (const c of CHANNELS) {
    const fallback = c === 'in_app' ? true : !!def[c];
    out[c] = def.locked?.includes(c) ? true : (typeof mine[c] === 'boolean' ? mine[c] : fallback);
  }
  return out;
}

const money = (n) => `GHS ${Number(n || 0).toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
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
    if ((!p.tenantId && !def.personal) || !p.title) return 0;

    let direct = ids(p.users);
    const employeeIds = ids(p.employees);
    if (employeeIds.length) {
      const emps = await Employee.find({ _id: { $in: employeeIds }, tenant_id: p.tenantId, user_id: { $ne: null } }).select('user_id').lean();
      direct = ids([...direct, ...emps.map((e) => e.user_id)]);
    }
    const audience = await audienceFor(p.tenantId, def, p.branchId);
    const actorId = p.actor?._id ? String(p.actor._id) : null;
    const recipients = ids([...direct, ...audience]).filter((id) => id !== actorId);
    if (!recipients.length) return 0;

    const people = await User.find({ _id: { $in: recipients }, tenant_id: p.tenantId || null, is_active: true })
      .select('name email notify_prefs notify_phone').lean();
    const wants = people.map((u) => ({ u, ch: channelsFor(u, event) }));

    const inApp = wants.filter((w) => w.ch.in_app).map((w) => w.u._id);
    const docs = inApp.length ? await Notification.insertMany(inApp.map((userId) => ({
      tenant_id: p.tenantId || undefined,
      user_id: userId,
      branch_id: p.branchId || undefined,
      event,
      category: def.category,
      title: p.title,
      message: p.message || '',
      link: p.link || '',
      actor_name: p.actor?.name,
    }))) : [];

    const io = getIO();
    if (io) for (const d of docs) io.to(userRoom(d.user_id)).emit('notification', d.toJSON ? d.toJSON() : d);

    // Email and text never change what happened in the app.
    await sendOutside(event, def, p, wants).catch((err) => console.error('[Notify]', event, 'email/sms', err.message));
    return docs.length;
  } catch (err) {
    console.error('[Notify]', event, err.message);
    return 0;
  }
}

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const appUrl = (link) => `${(process.env.FRONTEND_URL || '').replace(/\/$/, '')}${link || '/notifications'}`;

/** The email a staff notification goes out as, in the house style. */
function staffEmail({ title, message, link, businessName }) {
  const url = appUrl(link);
  return {
    subject: businessName ? `${title} · ${businessName}` : title,
    text: `${title}\n\n${message || ''}\n\nOpen in GEMS: ${url}\n\nYou can choose which notifications you get by email in Account > Notifications.`,
    html: `<div style="font-family:sans-serif;max-width:520px;margin:auto;color:#1f2937">
      ${businessName ? `<p style="color:#6b7280;font-size:13px;margin:0 0 8px">${esc(businessName)}</p>` : ''}
      <h2 style="color:#0D3B6E;margin:0 0 12px;font-size:20px">${esc(title)}</h2>
      ${message ? `<p style="line-height:1.6;margin:0 0 20px">${esc(message)}</p>` : ''}
      <a href="${esc(url)}" style="display:inline-block;background:#0D3B6E;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Open in GEMS</a>
      <p style="color:#9ca3af;font-size:12px;margin-top:28px">You can choose which notifications you get by email in Account &gt; Notifications.</p>
    </div>`,
  };
}

/** A text short enough for one or two messages. */
const smsBody = (title, message) => {
  const body = message ? `${title}. ${message}` : title;
  return body.length > 300 ? `${body.slice(0, 297)}...` : body;
};

/** Email and text, for the people who asked for them. Never throws. */
async function sendOutside(event, def, p, wants) {
  const byEmail = wants.filter((w) => w.ch.email && w.u.email);
  const bySms = wants.filter((w) => w.ch.sms);
  if (!byEmail.length && !bySms.length) return;

  const tenant = p.tenantId ? await Tenant.findById(p.tenantId).select('business_name phone staff_sms_alerts').lean() : null;
  const jobs = [];

  if (byEmail.length) {
    const { sendPlatformMail } = require('./platformMailService');
    const mail = staffEmail({ title: p.title, message: p.message, link: p.link, businessName: tenant?.business_name });
    for (const { u } of byEmail) jobs.push(sendPlatformMail({ to: u.email, ...mail }));
  }

  // Texts spend the business's credits, so the owner can stop them all; billing
  // reminders are GEMS's to send and pay for.
  if (bySms.length && (def.platform || tenant?.staff_sms_alerts !== false)) {
    const sms = require('./smsService');
    const phones = await phonesFor(p.tenantId, bySms.map((w) => w.u));
    for (const { u } of bySms) {
      let to = phones[String(u._id)];
      if (!to && def.category === 'billing') to = tenant?.phone;   // the business's own number, for billing
      if (!to) continue;
      const body = smsBody(p.title, p.message);
      jobs.push(def.platform
        ? sms.dispatchToProvider({ to: sms.normalisePhone(to), body, senderId: 'GEMS' })
        : sms.sendSms({ tenantId: p.tenantId, to, body, source: 'staff_alert', userId: u._id }));
    }
  }

  const results = await Promise.allSettled(jobs);
  for (const r of results) if (r.status === 'rejected') console.error('[Notify]', event, r.reason?.message);
}

/** A person's number for texts: the one they gave, else their staff record's. */
async function phonesFor(tenantId, users) {
  const out = {};
  const missing = [];
  for (const u of users) { if (u.notify_phone) out[String(u._id)] = u.notify_phone; else missing.push(u._id); }
  if (missing.length) {
    const emps = await Employee.find({ tenant_id: tenantId, user_id: { $in: missing }, phone: { $nin: [null, ''] } }).select('user_id phone').lean();
    for (const e of emps) out[String(e.user_id)] ||= e.phone;
  }
  return out;
}

/** Fire and forget, for use after the response has been sent. */
const notifyLater = (event, p) => { notify(event, p).catch(() => {}); };

module.exports = { notify, notifyLater, money, EVENTS, CHANNELS, audienceFor, channelsFor, staffEmail, smsBody };
