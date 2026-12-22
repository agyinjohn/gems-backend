/**
 * Hours on a project, read for billing: what's approved and not yet billed,
 * what each hour is billed at, and how a month's hours sit against a retainer.
 *
 * Only approved hours are ever billed. An hour billed on an invoice that was
 * later voided is free to bill again, so "billed" is read through the
 * invoice's status rather than trusted from the entry alone.
 */
const mongoose = require('mongoose');
const { ProjectTimeLog, Invoice } = require('../models');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const monthKey = (d) => new Date(d).toISOString().slice(0, 7);
const monthRange = (month) => {
  const [y, m] = month.split('-').map(Number);
  return { $gte: new Date(Date.UTC(y, m - 1, 1)), $lt: new Date(Date.UTC(y, m, 1)) };
};
const monthLabel = (month) => new Date(`${month}-01T00:00:00Z`)
  .toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** What an hour by this person is billed at on this project. */
function rateFor(project, employeeId) {
  const own = (project.bill_rates || []).find((r) => String(r.employee_id) === String(employeeId));
  return round2(own && own.rate > 0 ? own.rate : project.default_bill_rate || 0);
}

/** Ids of this business's voided invoices among those given. */
async function voidedAmong(tenantId, invoiceIds) {
  const ids = [...new Set(invoiceIds.filter(Boolean).map(String))];
  if (!ids.length) return new Set();
  const rows = await Invoice.find({ _id: { $in: ids }, tenant_id: tenantId, status: 'void' }).select('_id').lean();
  return new Set(rows.map((r) => String(r._id)));
}

/**
 * Approved, billable hours not on a live invoice, optionally only up to a day.
 * Returns the entries and a summary per person at their rate.
 */
async function unbilled(project, tenantId, { upTo } = {}) {
  const filter = {
    tenant_id: tenantId, project_id: project._id,
    status: { $nin: ['draft', 'submitted', 'rejected'] }, billable: { $ne: false },
  };
  if (upTo) filter.work_date = { $lte: upTo };
  const logs = await ProjectTimeLog.find(filter).populate('employee_id', 'name').sort({ work_date: 1 }).lean();
  const voided = await voidedAmong(tenantId, logs.map((l) => l.invoice_id));
  const open = logs.filter((l) => !l.invoice_id || voided.has(String(l.invoice_id)));

  const byPerson = new Map();
  for (const l of open) {
    const key = String(l.employee_id?._id || l.employee_id);
    const rate = rateFor(project, key);
    const row = byPerson.get(key) || { employee_id: key, name: l.employee_id?.name || 'Someone', hours: 0, rate, amount: 0, from: l.work_date, to: l.work_date };
    row.hours = round2(row.hours + l.hours);
    row.amount = round2(row.hours * rate);
    row.to = l.work_date;
    byPerson.set(key, row);
  }
  const people = [...byPerson.values()];
  return {
    entries: open,
    people,
    hours: round2(people.reduce((s, p) => s + p.hours, 0)),
    amount: round2(people.reduce((s, p) => s + p.amount, 0)),
    missing_rate: people.filter((p) => !(p.rate > 0)).map((p) => p.name),
  };
}

/** Hours by status on the project, for the billing summary. */
async function hourTotals(project, tenantId) {
  const rows = await ProjectTimeLog.aggregate([
    { $match: { tenant_id: oid(tenantId), project_id: oid(project._id) } },
    { $group: {
      _id: { status: { $ifNull: ['$status', 'approved'] }, billable: { $ne: ['$billable', false] } },
      hours: { $sum: '$hours' },
    } },
  ]);
  const sum = (pred) => round2(rows.filter(pred).reduce((s, r) => s + r.hours, 0));
  return {
    waiting_approval: sum((r) => r._id.status === 'submitted'),
    approved_billable: sum((r) => r._id.status === 'approved' && r._id.billable),
    approved_non_billable: sum((r) => r._id.status === 'approved' && !r._id.billable),
  };
}

/**
 * One month's approved billable hours against the retainer: how many are
 * included, how many went over, what the extra comes to, and whether it has
 * been billed. Hours still waiting for approval are shown, not counted.
 */
async function retainerMonth(project, tenantId, month) {
  const r = project.retainer || {};
  const logs = await ProjectTimeLog.find({
    tenant_id: tenantId, project_id: project._id, work_date: monthRange(month),
  }).select('hours status billable invoice_id').lean();
  const counted = logs.filter((l) => (l.status || 'approved') === 'approved' && l.billable !== false);
  const used = round2(counted.reduce((s, l) => s + l.hours, 0));
  const pending = round2(logs.filter((l) => l.status === 'submitted').reduce((s, l) => s + l.hours, 0));
  const over = round2(Math.max(0, used - (r.included_hours || 0)));
  return {
    month, label: monthLabel(month),
    included_hours: r.included_hours || 0, used_hours: used, pending_hours: pending,
    over_hours: over, overage_rate: r.overage_rate || 0, overage_amount: round2(over * (r.overage_rate || 0)),
    billed: (r.overage_billed || []).includes(month),
  };
}

module.exports = { rateFor, unbilled, hourTotals, retainerMonth, monthKey, monthRange, monthLabel, round2 };
