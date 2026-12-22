/**
 * Daily checks for things that fall due: customer invoices gone overdue,
 * contracts about to end, shared todos past their due date, and project
 * tasks coming due or overdue. Each is told once — an invoice when it first goes
 * overdue, a contract once per end date (moving the date re-arms it). Overdue
 * invoices are grouped into one notification per branch.
 *
 * Runs a few minutes after start and then every 6 hours; the flags make extra
 * runs harmless.
 */
const { Invoice, Contract, Todo, CompanyDocument, User, ProjectTask, Project } = require('../models');
const { notify, money } = require('../services/staffNotifyService');

const MS_DAY = 24 * 60 * 60 * 1000;
const CONTRACT_WARN_DAYS = 30;
const day = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

async function overdueInvoices(now) {
  const due = await Invoice.find({
    status: { $in: ['sent', 'partially_paid', 'overdue'] },
    due_date: { $lt: now },
    amount_due: { $gt: 0 },
    overdue_alerted: { $ne: true },
  }).select('+overdue_alerted tenant_id branch_id invoice_number customer_name amount_due due_date').lean();

  const groups = new Map();
  for (const inv of due) {
    const key = `${inv.tenant_id}|${inv.branch_id || ''}`;
    if (!groups.has(key)) groups.set(key, { tenantId: inv.tenant_id, branchId: inv.branch_id || null, items: [] });
    groups.get(key).items.push(inv);
  }

  let sent = 0;
  for (const g of groups.values()) {
    const total = g.items.reduce((sum, i) => sum + (i.amount_due || 0), 0);
    const one = g.items.length === 1 ? g.items[0] : null;
    const shown = g.items.slice(0, 4).map((i) => `${i.invoice_number} ${i.customer_name} (${money(i.amount_due)})`).join(', ');
    await notify('invoice_overdue', {
      tenantId: g.tenantId,
      branchId: g.branchId,
      title: one ? `Invoice ${one.invoice_number} is overdue` : `${g.items.length} invoices are overdue (${money(total)})`,
      message: one
        ? `${one.customer_name} owes ${money(one.amount_due)}, due ${day(one.due_date)}.`
        : `${shown}${g.items.length > 4 ? ` and ${g.items.length - 4} more` : ''}.`,
      link: '/accounting/ar',
    });
    sent += 1;
  }
  if (due.length) await Invoice.updateMany({ _id: { $in: due.map((i) => i._id) } }, { $set: { overdue_alerted: true } });
  return sent;
}

async function endingContracts(now) {
  const soon = await Contract.find({
    status: 'active',
    end_date: { $gte: now, $lte: new Date(now.getTime() + CONTRACT_WARN_DAYS * MS_DAY) },
  }).select('+ending_alerted_for tenant_id branch_id contract_number title customer_name end_date').lean();

  let sent = 0;
  for (const c of soon) {
    if (c.ending_alerted_for && +new Date(c.ending_alerted_for) === +new Date(c.end_date)) continue;
    const days = Math.max(0, Math.ceil((new Date(c.end_date) - now) / MS_DAY));
    await notify('contract_ending', {
      tenantId: c.tenant_id,
      branchId: c.branch_id,
      title: `${c.contract_number} ends ${days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`}`,
      message: `${c.title}${c.customer_name ? ` with ${c.customer_name}` : ''} ends on ${day(c.end_date)}. Renew, extend or close it out.`,
      link: `/contracts/${c._id}`,
    });
    await Contract.updateOne({ _id: c._id }, { $set: { ending_alerted_for: c.end_date } });
    sent += 1;
  }
  return sent;
}

/** Shared todos past their due day and not done: the people who can see them hear once. */
async function overdueTodos(now) {
  const today = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const late = await Todo.find({
    status: { $ne: 'done' },
    due_date: { $ne: null, $lt: today },
    'viewers.0': { $exists: true },
    overdue_alerted: { $ne: true },
  }).select('+overdue_alerted tenant_id owner_id owner_name title due_date viewers').lean();
  for (const t of late) {
    await notify('todo_overdue', {
      tenantId: t.tenant_id,
      users: t.viewers,
      title: `${t.owner_name || 'A colleague'}'s todo is overdue: ${t.title}`,
      message: `It was due ${day(t.due_date)} and is not done yet.`,
      link: '/tasks?view=shared',
    });
  }
  if (late.length) await Todo.updateMany({ _id: { $in: late.map((t) => t._id) } }, { $set: { overdue_alerted: true } });
  return late.length;
}

/** Licences, permits and certificates in the library that run out within 30 days. */
async function expiringDocuments(now) {
  const soon = await CompanyDocument.find({
    expires_at: { $ne: null, $lte: new Date(now.getTime() + CONTRACT_WARN_DAYS * MS_DAY) },
  }).select('+expiry_alerted_for tenant_id title folder expires_at created_by').lean();
  let sent = 0;
  for (const d of soon) {
    if (d.expiry_alerted_for && +new Date(d.expiry_alerted_for) === +new Date(d.expires_at)) continue;
    const days = Math.ceil((new Date(d.expires_at) - now) / MS_DAY);
    const owners = await User.find({ tenant_id: d.tenant_id, role: 'business_owner', is_active: true }).select('_id').lean();
    await notify('document_expiring', {
      tenantId: d.tenant_id,
      users: [...new Set([...owners.map((o) => String(o._id)), String(d.created_by)])],
      title: days < 0 ? `${d.title} has expired` : `${d.title} expires ${days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`}`,
      message: `${days < 0 ? 'It ran out' : 'It runs out'} on ${day(d.expires_at)}. Renew it and upload the new copy.`,
      link: `/documents?open=${d._id}`,
    });
    await CompanyDocument.updateOne({ _id: d._id }, { $set: { expiry_alerted_for: d.expires_at } });
    sent += 1;
  }
  return sent;
}

/**
 * Project tasks due tomorrow or today, and ones gone overdue: the person who
 * has the task hears once for each — moving the date starts it over.
 */
async function projectTasksDue(now) {
  const today = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const dayAfterTomorrow = new Date(today.getTime() + 2 * MS_DAY);
  const tasks = await ProjectTask.find({
    status: { $ne: 'done' },
    assignee_id: { $ne: null },
    due_date: { $ne: null, $lt: dayAfterTomorrow },
  }).select('+due_alert tenant_id project_id assignee_id name due_date').lean();
  if (!tasks.length) return 0;
  const projects = await Project.find({ _id: { $in: [...new Set(tasks.map((t) => String(t.project_id)))] }, status: 'active' })
    .select('code').lean();
  const live = new Map(projects.map((p) => [String(p._id), p]));
  let sent = 0;
  for (const t of tasks) {
    const project = live.get(String(t.project_id));
    if (!project) continue;
    const due = new Date(t.due_date);
    const late = due < today;
    const key = `${late ? 'late' : 'soon'}:${due.toISOString().slice(0, 10)}`;
    if (t.due_alert === key) continue;
    // Already told it was late; don't step back to "due soon".
    if (!late && t.due_alert?.startsWith('late:')) continue;
    const when = late ? `was due ${day(due)}` : due < new Date(today.getTime() + MS_DAY) ? 'is due today' : 'is due tomorrow';
    await notify('project_task_due', {
      tenantId: t.tenant_id,
      employees: [t.assignee_id],
      title: late ? `Overdue on ${project.code}: ${t.name}` : `Due ${due < new Date(today.getTime() + MS_DAY) ? 'today' : 'tomorrow'} on ${project.code}: ${t.name}`,
      message: `This task ${when}.`,
      link: `/projects/${t.project_id}?tab=progress&task=${t._id}`,
    });
    await ProjectTask.updateOne({ _id: t._id }, { $set: { due_alert: key } });
    sent += 1;
  }
  return sent;
}

async function runDueAlerts(now = new Date()) {
  const invoices = await overdueInvoices(now);
  const contracts = await endingContracts(now);
  const todos = await overdueTodos(now);
  const documents = await expiringDocuments(now);
  const projectTasks = await projectTasksDue(now);
  return { invoices, contracts, todos, documents, projectTasks };
}

const startDueAlerts = () => {
  const run = () => runDueAlerts().catch((err) => console.error('[DueAlerts]', err.message));
  setTimeout(run, 3 * 60 * 1000);
  setInterval(run, 6 * 60 * 60 * 1000);
};

module.exports = { runDueAlerts, startDueAlerts };
