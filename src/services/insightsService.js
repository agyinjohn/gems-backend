/**
 * Business analysis: plain rules over the business's own data.
 *
 * Nothing leaves GEMS and nothing is guessed. `gather` reads what happened in
 * the chosen period (and the one before it, to compare); `analyse` turns those
 * figures into findings, each saying what is happening, why it matters and
 * where to act. `analyse` is pure, so the rules can be checked without a
 * database.
 *
 * GEMS serves shops, service businesses (print, design, repair), contractors
 * and businesses that only keep accounts, so money is counted wherever it is
 * earned, each sum once:
 *
 *   - sales: paid orders from the till, the online shop, service requests and
 *     internal orders;
 *   - invoices raised outside an order: for jobs, projects and contracts, or
 *     written by hand (not the invoice for a job whose service request was
 *     already paid, which is the same money twice);
 *   - money recorded by hand on the Payments page.
 *
 * and spent: the goods sold (at cost), expenses, supplier bills and payroll
 * (spread across the days of its month, so a week's view carries a week's pay).
 * Stock bought is not a cost until it sells.
 *
 * A section appears only where the business has something in it: a shop sees
 * sales and stock, a print shop its quotes and jobs, a contractor its projects
 * and contracts. A finding is { id, area, severity, title, detail, action },
 * with severity critical, warning, info or good.
 */
const mongoose = require('mongoose');
const {
  Order, Product, Expense, Invoice, PosShift, PayrollRun, LeaveRequest, Project, Branch,
  PaymentLog, VendorBill, PurchaseOrder, JournalEntry, Account, StockMovement, Job, Contract,
  Lead, Review, Attendance,
} = require('../models');
const { money } = require('./staffNotifyService');

const MS_DAY = 24 * 60 * 60 * 1000;
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const PERIODS = [7, 30, 90];

// The thresholds every rule uses, in one place.
const RULES = {
  revenueUp: 10, revenueDown: -10, revenueCrash: -25,   // % change on the period before
  lowMargin: 15,                                        // gross margin %
  productFall: 30, productFallShare: 0.05,              // % drop, of a product worth ≥5% of sales
  branchFall: -20,
  refundRate: 5, discountRate: 10,                      // % of revenue
  velocityDays: 30,                                     // selling rate is read over this many days
  coverDays: 30,                                        // reorder enough for this many days
  runningOut: 14, almostOut: 5,                         // days of stock left
  deadDays: 60,                                         // unsold this long = dead stock
  expenseGap: 15,                                       // expenses growing this many points faster than sales
  categoryJump: 50, categoryShare: 0.1,
  lapsedMinDays: 45,
  overdueShare: 0.2,                                    // overdue as a share of the period's sales = critical
  shortCount: 2, shortTotal: 50,                        // cash short this often or this much
  payrollHigh: 35, payrollCritical: 60,                 // payroll as % of the month's sales
  projectBehind: 20,                                    // progress points behind the calendar
  stockLossShare: 0.02, stockLossMin: 100,              // written-off stock: % of sales, and at least this much
  quoteWaitDays: 2,                                     // a request waiting longer than this for a price
  quoteRateLow: 40, quoteRateMin: 5,                    // % of decided quotes accepted, once this many are decided
  unbilledDays: 3,                                      // a finished job not invoiced after this many days
  contractDueDays: 14,                                  // contract payments falling due this soon
  contractEndDays: 30,                                  // contracts ending this soon
  runwayCritical: 1, runwayWarning: 2,                  // months of cash at the recent rate of spending
  leadWinLow: 20, leadWinMin: 5,                        // % of closed leads won, once this many are closed
  checkoutLost: 0.1,                                    // unpaid online checkouts as a share of online sales
  reviewLow: 3.5, reviewMin: 3,                         // average rating, once this many reviews
  absenceHigh: 10,                                      // % of attendance days absent
};

const pct = (now, before) => (before ? Math.round(((now - before) / before) * 1000) / 10 : null);
const round = (n, d = 2) => Math.round((Number(n) || 0) * 10 ** d) / 10 ** d;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const hourLabel = (h) => `${((h + 11) % 12) + 1}${h < 12 ? 'am' : 'pm'}`;
const list = (names, n = 3) => (names.length <= n ? names.join(', ') : `${names.slice(0, n).join(', ')} and ${names.length - n} more`);
const sum = (rows, f = (r) => r) => rows.reduce((s, r) => s + (Number(f(r)) || 0), 0);
const daysBetween = (a, b) => Math.floor((new Date(b) - new Date(a)) / MS_DAY);

const SOURCES = {
  pos: 'Till', storefront: 'Online shop', service_request: 'Service requests', internal: 'Orders',
  job: 'Job invoices', project: 'Project invoices', invoice: 'Other invoices',
  sale: 'Recorded: goods', service: 'Recorded: services', deposit: 'Recorded: deposits', other: 'Recorded: other',
};
const INVOICED = ['sent', 'partially_paid', 'paid', 'overdue'];

function periodOf(days, now = new Date()) {
  const d = PERIODS.includes(Number(days)) ? Number(days) : 30;
  const to = new Date(now);
  const from = new Date(to.getTime() - d * MS_DAY);
  const prevFrom = new Date(from.getTime() - d * MS_DAY);
  return { days: d, from, to, prevFrom };
}

// ── reading the data ─────────────────────────────────────────────────────────

async function gather(tenantId, { branchId = null, days = 30, now = new Date() } = {}) {
  const tid = new mongoose.Types.ObjectId(String(tenantId));
  const bid = branchId ? new mongoose.Types.ObjectId(String(branchId)) : null;
  const bf = bid ? { branch_id: bid } : {};
  const { from, to, prevFrom, days: d } = periodOf(days, now);
  const paid = { tenant_id: tid, payment_status: 'paid', status: { $ne: 'cancelled' }, ...bf };
  const inRange = (a, b, field = 'createdAt') => ({ [field]: { $gte: a, $lt: b } });
  // Daily takings far enough back for the 90-day forecast and for the previous
  // period, which the daily chart draws beside this one.
  const history = new Date(Math.min(to.getTime() - 90 * MS_DAY, prevFrom.getTime()));
  const stockWindow = new Date(to.getTime() - 180 * MS_DAY);
  const velocityFrom = new Date(to.getTime() - RULES.velocityDays * MS_DAY);
  const customerWindow = new Date(to.getTime() - 365 * MS_DAY);
  const byDay = (field) => ({ $dateToString: { format: '%Y-%m-%d', date: field } });

  // Invoices for jobs are labelled as such; one for a job whose service
  // request was already paid is the same money as that order, so it is left out.
  const jobs = await Job.find({ tenant_id: tid, invoice_id: { $ne: null } }).select('invoice_id service_request_id').lean();
  const paidRequests = new Set((await Order.find({ tenant_id: tid, _id: { $in: jobs.map((j) => j.service_request_id).filter(Boolean) }, payment_status: 'paid' }).select('_id').lean()).map((o) => String(o._id)));
  const twice = jobs.filter((j) => j.service_request_id && paidRequests.has(String(j.service_request_id))).map((j) => j.invoice_id);
  const jobInvoices = jobs.map((j) => j.invoice_id);
  const billed = { tenant_id: tid, ...bf, order_id: null, status: { $in: INVOICED }, _id: { $nin: twice } };
  const invoiceSource = { $cond: [{ $ifNull: ['$project_id', false] }, 'project', { $cond: [{ $in: ['$_id', jobInvoices] }, 'job', 'invoice'] }] };
  const received = { tenant_id: tid, ...bf, source: 'received', status: 'success' };

  const totals = (a, b) => Order.aggregate([
    { $match: { ...paid, ...inRange(a, b) } },
    { $group: { _id: null, revenue: { $sum: '$total' }, orders: { $sum: 1 }, refunds: { $sum: '$refund_amount' }, discounts: { $sum: '$discount_amount' } } },
  ]).then((r) => r[0] || { revenue: 0, orders: 0, refunds: 0, discounts: 0 });

  // Where the money came from: order channels, invoices, and money recorded by hand.
  const income = async (a, b) => {
    const [orders, invoices, recorded] = await Promise.all([
      Order.aggregate([{ $match: { ...paid, ...inRange(a, b) } }, { $group: { _id: '$source', amount: { $sum: '$total' }, count: { $sum: 1 } } }]),
      Invoice.aggregate([{ $match: { ...billed, ...inRange(a, b, 'issue_date') } }, { $group: { _id: invoiceSource, amount: { $sum: '$total' }, count: { $sum: 1 } } }]),
      PaymentLog.aggregate([{ $match: { ...received, ...inRange(a, b, 'received_at') } }, { $group: { _id: { $ifNull: ['$kind', 'other'] }, amount: { $sum: '$amount' }, count: { $sum: 1 } } }]),
    ]);
    return [...orders, ...invoices, ...recorded].map((r) => ({ source: r._id || 'internal', amount: r.amount, count: r.count }));
  };

  const byProduct = (a, b) => Order.aggregate([
    { $match: { ...paid, ...inRange(a, b) } },
    { $unwind: '$items' },
    { $match: { 'items.product_id': { $ne: null } } },
    { $group: { _id: '$items.product_id', name: { $first: '$items.product_name' }, item_type: { $first: '$items.item_type' }, units: { $sum: { $subtract: ['$items.quantity', { $ifNull: ['$items.refunded_qty', 0] }] } }, revenue: { $sum: '$items.total' } } },
  ]);

  const byBranch = (a, b) => (bid ? Promise.resolve([]) : Order.aggregate([
    { $match: { ...paid, ...inRange(a, b) } },
    { $group: { _id: '$branch_id', revenue: { $sum: '$total' }, orders: { $sum: 1 } } },
  ]));

  const expenses = (a, b) => Expense.aggregate([
    { $match: { tenant_id: tid, ...bf, ...inRange(a, b, 'expense_date') } },
    { $group: { _id: { $ifNull: ['$category', 'Other'] }, amount: { $sum: '$amount' } } },
  ]);

  const bills = (a, b) => VendorBill.aggregate([
    { $match: { tenant_id: tid, ...bf, status: { $in: ['posted', 'partially_paid', 'paid'] }, ...inRange(a, b, 'issue_date') } },
    { $group: { _id: null, amount: { $sum: '$total' }, count: { $sum: 1 } } },
  ]).then((r) => r[0] || { amount: 0, count: 0 });

  const [
    cur, prev, incomeNow, incomeBefore, productsNow, productsBefore, branchesNow, branchesBefore,
    dailyOrders, dailyInvoices, dailyRecorded, timing, stockSales, products, expNow, expBefore, billsNow, billsBefore,
    invoices, customers, shifts, payroll, leavePending, leaveNow, leaveSoon, projects, branches,
    payables, supplierOrders, losses, requests, quotesWaiting, openJobs, contracts, leads, online, reviews, attendance,
  ] = await Promise.all([
    totals(from, to),
    totals(prevFrom, from),
    income(from, to),
    income(prevFrom, from),
    byProduct(from, to),
    byProduct(prevFrom, from),
    byBranch(from, to),
    byBranch(prevFrom, from),
    Order.aggregate([{ $match: { ...paid, ...inRange(history, to) } }, { $group: { _id: byDay('$createdAt'), revenue: { $sum: '$total' } } }]),
    Invoice.aggregate([{ $match: { ...billed, ...inRange(history, to, 'issue_date') } }, { $group: { _id: byDay('$issue_date'), revenue: { $sum: '$total' } } }]),
    PaymentLog.aggregate([{ $match: { ...received, ...inRange(history, to, 'received_at') } }, { $group: { _id: byDay('$received_at'), revenue: { $sum: '$amount' } } }]),
    Order.aggregate([
      { $match: { ...paid, ...inRange(from, to) } },
      { $group: { _id: { dow: { $subtract: [{ $dayOfWeek: '$createdAt' }, 1] }, hour: { $hour: '$createdAt' } }, revenue: { $sum: '$total' }, orders: { $sum: 1 } } },
    ]),
    // Per product and branch: when it last sold, and how many in the last 30 days.
    Order.aggregate([
      { $match: { ...paid, ...inRange(stockWindow, to) } },
      { $unwind: '$items' },
      { $match: { 'items.product_id': { $ne: null } } },
      { $group: {
        _id: { p: '$items.product_id', b: '$branch_id' },
        last: { $max: '$createdAt' },
        units: { $sum: { $cond: [{ $gte: ['$createdAt', velocityFrom] }, '$items.quantity', 0] } },
      } },
    ]),
    // Every item, for costing what sold; stock rules look at stocked goods only.
    Product.find({ tenant_id: tid })
      .select('name item_type is_active stock_qty low_stock_threshold cost_price price branch_stock branch_id bundle_items unit createdAt').lean(),
    expenses(from, to),
    expenses(prevFrom, from),
    bills(from, to),
    bills(prevFrom, from),
    Invoice.find({ tenant_id: tid, ...bf, status: { $in: ['sent', 'partially_paid', 'overdue'] }, amount_due: { $gt: 0 } })
      .select('invoice_number customer_id customer_name amount_due due_date').lean(),
    Order.aggregate([
      { $match: { ...paid, ...inRange(customerWindow, to) } },
      { $project: { total: 1, createdAt: 1, customer_name: 1, key: { $ifNull: [{ $toString: '$customer_id' }, { $ifNull: ['$customer_phone', '$customer_email'] }] } } },
      { $match: { key: { $nin: [null, ''] } } },
      { $group: { _id: '$key', name: { $last: '$customer_name' }, orders: { $sum: 1 }, spend: { $sum: '$total' }, first: { $min: '$createdAt' }, last: { $max: '$createdAt' } } },
    ]),
    PosShift.find({ tenant_id: tid, ...bf, status: 'closed', closed_at: { $gte: from, $lt: to } })
      .select('opened_by cashier_name sales_total sales_count cash_variance').lean(),
    // Payroll by month for the last year: the latest month for the payroll
    // share, and every month to spread pay across the period's days.
    PayrollRun.aggregate([
      { $match: { tenant_id: tid, ...bf, status: { $in: ['approved', 'paid'] } } },
      { $group: { _id: { year: '$year', month: '$month' }, cost: { $sum: { $add: [{ $ifNull: ['$gross_salary', 0] }, { $ifNull: ['$allowances', 0] }, { $ifNull: ['$ssnit_employer', 0] }] } }, people: { $sum: 1 } } },
      { $sort: { '_id.year': -1, '_id.month': -1 } },
      { $limit: 13 },
    ]),
    LeaveRequest.countDocuments({ tenant_id: tid, ...bf, status: 'pending' }),
    LeaveRequest.countDocuments({ tenant_id: tid, ...bf, status: 'approved', start_date: { $lte: to }, end_date: { $gte: to } }),
    LeaveRequest.countDocuments({ tenant_id: tid, ...bf, status: 'approved', start_date: { $gt: to, $lte: new Date(to.getTime() + 14 * MS_DAY) } }),
    Project.find({ tenant_id: tid, ...bf, status: { $in: ['active', 'on_hold'] } })
      .select('code name start_date planned_end_date progress_pct status customer_name').lean(),
    Branch.find({ tenant_id: tid }).select('name').lean(),
    VendorBill.find({ tenant_id: tid, ...bf, status: { $in: ['posted', 'partially_paid'] }, amount_due: { $gt: 0 } })
      .select('bill_number vendor_name amount_due due_date').lean(),
    // Goods received from suppliers and not yet paid for.
    PurchaseOrder.find({ tenant_id: tid, ...bf, status: { $in: ['partially_received', 'completed'] }, payment_status: { $ne: 'paid' } })
      .select('po_number total_cost amount_paid supplier_id').populate('supplier_id', 'name').lean(),
    // Stock written off by hand in the period.
    StockMovement.aggregate([
      { $match: { tenant_id: tid, ...bf, type: 'adjustment', quantity: { $lt: 0 }, ...inRange(from, to) } },
      { $group: { _id: '$product_id', qty: { $sum: { $multiply: ['$quantity', -1] } }, notes: { $addToSet: '$notes' } } },
    ]),
    Order.find({ tenant_id: tid, ...bf, source: 'service_request', ...inRange(prevFrom, to) })
      .select('order_number customer_name total status payment_status quote_status quoted_at accepted_at createdAt updatedAt').lean(),
    Order.find({ tenant_id: tid, ...bf, source: 'service_request', quote_status: 'awaiting_quote', status: { $ne: 'cancelled' } })
      .select('order_number customer_name createdAt').lean(),
    Job.find({ tenant_id: tid, ...bf, status: { $in: ['open', 'in_progress', 'done'] } })
      .select('code title status due_date completed_date items customer_name walk_in_name createdAt updatedAt').lean(),
    Contract.find({ tenant_id: tid, ...bf, status: 'active' })
      .select('contract_number title customer_name value end_date auto_renew payment_schedule').lean(),
    Lead.find({ tenant_id: tid, ...bf, $or: [{ stage: { $nin: ['won', 'lost'] } }, { updatedAt: { $gte: prevFrom } }] })
      .select('title stage value next_followup createdAt updatedAt').limit(5000).lean(),
    // Online checkouts started in the period, paid or not.
    Order.aggregate([
      { $match: { tenant_id: tid, ...bf, source: 'storefront', ...inRange(from, to) } },
      { $group: { _id: '$payment_status', amount: { $sum: '$total' }, count: { $sum: 1 } } },
    ]),
    bid ? Promise.resolve([]) : Review.find({ tenant_id: tid, ...inRange(from, to) }).select('product_id rating body customer_name createdAt').lean(),
    Attendance.aggregate([
      { $match: { tenant_id: tid, ...bf, date: { $gte: from, $lt: to } } },
      { $group: { _id: '$status', days: { $sum: 1 } } },
    ]),
  ]);

  // Contractors: each live project's budget, cost and billing.
  const projectService = require('./projectService');
  const financials = await Promise.all(projects.slice(0, 25).map((p) => projectService.getFinancials(p._id, tid).catch(() => null)));
  projects.forEach((p, i) => { p.financials = financials[i] || null; });

  // The ledger is kept for the whole business, so cash and taxes are read
  // only when looking at all of it.
  let ledger = null;
  if (!bid) {
    const { getGlBalanceMap } = require('./accountingService');
    // Only the accounts shown here, not the whole ledger; whether the business
    // keeps a ledger at all is asked separately, as that is not the same thing.
    const [map, cashAcc, hasLedger] = await Promise.all([
      getGlBalanceMap(tid, null, ['1001', '2110', '1135', '2141', '2140']),
      Account.findOne({ tenant_id: tid, code: '1001' }).select('_id').lean(),
      JournalEntry.exists({ tenant_id: tid, status: { $ne: 'voided' } }),
    ]);
    if (hasLedger && cashAcc) {
      const out = await JournalEntry.aggregate([
        // Only entries that touch the account, found by index, rather than the whole ledger.
        // Capital put in or taken out, and money placed in or back from
        // investments, are not the business earning or spending: leaving them
        // out keeps a large injection from hiding how fast trading uses cash.
        { $match: { tenant_id: tid, status: 'posted', source: { $nin: ['capital', 'investment'] }, entry_date: { $gte: new Date(to.getTime() - 90 * MS_DAY), $lt: to }, 'lines.account_id': cashAcc._id } },
        { $unwind: '$lines' },
        { $match: { 'lines.account_id': cashAcc._id } },
        { $group: { _id: null, in: { $sum: '$lines.debit' }, out: { $sum: '$lines.credit' } } },
      ]);
      const net = (code) => map[code]?.net || 0;
      ledger = {
        cash: net('1001'),
        cash_in_90: out[0]?.in || 0,
        cash_out_90: out[0]?.out || 0,
        vat_due: -net('2110') - net('1135'),
        paye_due: -net('2141'),
        ssnit_due: -net('2140'),
      };
    }
  }

  // Capital and investments, kept apart from income. Whole business only, as the ledger.
  const capital = bid ? null : await require('../controllers/capitalController').capitalForPeriod(tid, from, to);

  // Sales in the payroll month, to weigh payroll against.
  // A month still under way has only part of its sales in, so it is weighed
  // against the last 30 days instead.
  let payrollMonth = null;
  if (payroll[0]) {
    const { year, month } = payroll[0]._id;
    const start = new Date(Date.UTC(year, month - 1, 1));
    const end = new Date(Date.UTC(year, month, 1));
    const current = end > to;
    const all = (rows) => sum(rows, (r) => r.amount);
    const revenue = all(await (current ? income(new Date(to.getTime() - 30 * MS_DAY), to) : income(start, end)));
    payrollMonth = { year, month, cost: payroll[0].cost, people: payroll[0].people, revenue, current };
  }

  // One daily series of everything earned.
  const daily = new Map();
  for (const r of [...dailyOrders, ...dailyInvoices, ...dailyRecorded]) daily.set(r._id, (daily.get(r._id) || 0) + r.revenue);

  return {
    now: to, days: d, from, branchId: bid ? String(bid) : null,
    totals: { now: cur, before: prev },
    income: { now: incomeNow, before: incomeBefore },
    products: { now: productsNow, before: productsBefore },
    branchesSales: { now: branchesNow, before: branchesBefore },
    daily: [...daily].map(([k, revenue]) => ({ _id: k, revenue })),
    timing, stockSales, catalog: products,
    expenses: { now: expNow, before: expBefore },
    bills: { now: billsNow, before: billsBefore },
    payrollMonths: payroll.map((p) => ({ year: p._id.year, month: p._id.month, cost: p.cost })),
    invoices, customers, shifts, payrollMonth,
    leave: { pending: leavePending, now: leaveNow, soon: leaveSoon },
    projects,
    payables, supplierOrders, losses, requests, quotesWaiting, openJobs, contracts, leads, online, reviews, attendance,
    ledger, capital,
    branchNames: Object.fromEntries(branches.map((b) => [String(b._id), b.name])),
  };
}

// ── the rules ────────────────────────────────────────────────────────────────

/** Pay for the days of [a, b), each month's cost spread over its days. */
function payrollFor(months, a, b) {
  let cost = 0;
  for (const m of months || []) {
    const start = Date.UTC(m.year, m.month - 1, 1); const end = Date.UTC(m.year, m.month, 1);
    const overlap = Math.min(end, new Date(b).getTime()) - Math.max(start, new Date(a).getTime());
    if (overlap > 0) cost += m.cost * (overlap / (end - start));
  }
  return cost;
}

function analyse(data) {
  const now = new Date(data.now);
  const findings = [];
  const add = (f) => findings.push(f);
  const branchName = (id) => (id ? data.branchNames[String(id)] || 'Unknown branch' : 'No branch');
  const catalog = data.catalog || [];
  const byId = new Map(catalog.map((p) => [String(p._id), p]));
  // What one of each item costs: a bundle its parts, a service nothing.
  const unitCost = (p) => {
    if (!p || p.item_type === 'service') return 0;
    if (p.item_type === 'bundle' && p.bundle_items?.length) return sum(p.bundle_items, (c) => (byId.get(String(c.product_id))?.cost_price || 0) * (c.quantity || 1));
    return p.cost_price || 0;
  };
  const period = `the last ${data.days} days`;
  const from = new Date(data.from); const prevFrom = new Date(from.getTime() - data.days * MS_DAY);

  // ── money in ──────────────────────────────────────────────────────────────
  const T = data.totals.now; const P = data.totals.before;
  // Orders are always in; invoices and recorded money when gathered.
  const sources = (rows, orders) => (rows ? rows.filter((r) => r.amount) : (orders.revenue ? [{ source: 'orders', amount: orders.revenue, count: orders.orders }] : []));
  const inNow = sources(data.income?.now, T); const inBefore = sources(data.income?.before, P);
  const revenue = sum(inNow, (r) => r.amount); const revenueBefore = sum(inBefore, (r) => r.amount);
  const revenueChange = pct(revenue, revenueBefore);
  const bySource = [...new Set([...inNow, ...inBefore].map((r) => r.source))].map((s) => {
    const n = sum(inNow.filter((r) => r.source === s), (r) => r.amount); const b = sum(inBefore.filter((r) => r.source === s), (r) => r.amount);
    return { source: s, label: SOURCES[s] || 'Sales', now: round(n), before: round(b), change: pct(n, b), share: revenue ? Math.round((n / revenue) * 100) : 0 };
  }).sort((a, b) => b.now - a.now);

  // ── what sold ─────────────────────────────────────────────────────────────
  const sold = data.products.now.map((p) => {
    const item = byId.get(String(p._id));
    const service = (item?.item_type || p.item_type) === 'service';
    const c = unitCost(item || { item_type: p.item_type });
    const cogs = c * Math.max(0, p.units);
    const known = service || c > 0;
    return { id: String(p._id), name: p.name, service, units: p.units, revenue: round(p.revenue), cost_known: known, cogs, profit: known ? round(p.revenue - cogs) : null, margin: known && p.revenue ? round(((p.revenue - cogs) / p.revenue) * 100, 1) : null, unit_price: p.units ? p.revenue / p.units : 0, unit_cost: c };
  }).sort((a, b) => b.revenue - a.revenue);
  const costed = sold.filter((s) => s.cost_known);
  const costedRevenue = sum(costed, (p) => p.revenue);
  const cogs = sum(costed, (p) => p.cogs);
  const grossProfit = costedRevenue - cogs;
  const margin = costedRevenue ? round((grossProfit / costedRevenue) * 100, 1) : null;

  // ── money out ─────────────────────────────────────────────────────────────
  const expensesNow = sum(data.expenses.now, (e) => e.amount);
  const expensesBefore = sum(data.expenses.before, (e) => e.amount);
  const billsNow = data.bills?.now.amount || 0; const billsBefore = data.bills?.before.amount || 0;
  const payNow = payrollFor(data.payrollMonths, from, now); const payBefore = payrollFor(data.payrollMonths, prevFrom, from);
  const spentNow = expensesNow + billsNow + payNow; const spentBefore = expensesBefore + billsBefore + payBefore;
  const net = revenue - cogs - spentNow;

  if (!revenue && !revenueBefore) {
    add({ id: 'no_sales', area: 'sales', severity: 'info', title: 'No sales recorded yet', detail: `Nothing was earned in ${period} or the ${data.days} days before: no paid orders, invoices or money recorded. Findings appear as money comes in.`, action: { label: 'Record money received', href: '/payment-logs' } });
  } else if (revenueChange === null) {
    add({ id: 'revenue_first', area: 'sales', severity: 'good', title: `${money(revenue)} earned`, detail: `Your first takings in this window. There is nothing earlier to compare with yet.`, action: { label: 'Sales report', href: '/reports' } });
  } else if (revenueChange <= RULES.revenueDown) {
    add({ id: 'revenue_down', area: 'sales', severity: revenueChange <= RULES.revenueCrash ? 'critical' : 'warning', title: `Takings are down ${Math.abs(revenueChange)}%`, detail: `${money(revenue)} in ${period}, against ${money(revenueBefore)} the ${data.days} days before.${bySource.length > 1 ? ` ${list(bySource.filter((s) => s.change !== null && s.change < 0).map((s) => `${s.label} ${s.change}%`))}.` : ` Orders went from ${P.orders} to ${T.orders}.`}`, action: { label: 'See where it came from', href: '#income' } });
  } else if (revenueChange >= RULES.revenueUp) {
    add({ id: 'revenue_up', area: 'sales', severity: 'good', title: `Takings are up ${revenueChange}%`, detail: `${money(revenue)} in ${period}, against ${money(revenueBefore)} before.${bySource.length > 1 ? ` ${bySource[0].label} brought in the most (${bySource[0].share}%).` : ` Orders went from ${P.orders} to ${T.orders}.`}`, action: { label: 'See where it came from', href: '#income' } });
  } else {
    add({ id: 'revenue_flat', area: 'sales', severity: 'info', title: `Takings are steady (${revenueChange > 0 ? '+' : ''}${revenueChange}%)`, detail: `${money(revenue)} in ${period}, against ${money(revenueBefore)} before.`, action: { label: 'Sales report', href: '/reports' } });
  }

  const belowCost = sold.filter((s) => !s.service && s.unit_cost > 0 && s.units > 0 && s.unit_price < s.unit_cost);
  if (belowCost.length) {
    add({ id: 'below_cost', area: 'sales', severity: 'critical', title: `${plural(belowCost.length, 'product')} sold below cost`, detail: `${list(belowCost.map((s) => `${s.name} (sold at ${money(s.unit_price)}, costs ${money(s.unit_cost)})`))}. Each sale loses money. Check the price or the cost on file.`, action: { label: 'Fix prices', href: '/inventory' } });
  }
  const goodsRevenue = sum(costed.filter((s) => !s.service), (p) => p.revenue);
  const goodsMargin = goodsRevenue ? round(((goodsRevenue - cogs) / goodsRevenue) * 100, 1) : null;
  if (goodsMargin !== null && goodsMargin < RULES.lowMargin) {
    add({ id: 'low_margin', area: 'sales', severity: 'warning', title: `Gross margin on goods is thin at ${goodsMargin}%`, detail: `After what the goods cost you, ${money(goodsRevenue - cogs)} is left from ${money(goodsRevenue)} of goods sold. Look at prices, discounts or supplier costs.`, action: { label: 'Review prices', href: '/inventory' } });
  }
  const uncosted = sold.filter((s) => !s.cost_known && s.revenue > 0);
  if (uncosted.length) {
    const share = T.revenue ? Math.round((sum(uncosted, (p) => p.revenue) / T.revenue) * 100) : 0;
    add({ id: 'missing_cost', area: 'sales', severity: 'info', title: `No cost price on ${plural(uncosted.length, 'product')} that sold`, detail: `${list(uncosted.map((s) => s.name))} (${share}% of sales). Without a cost price, profit and margin leave them out.`, action: { label: 'Add cost prices', href: '/inventory' } });
  }
  if (sold[0] && T.revenue) {
    const top = sold[0];
    add({ id: 'top_product', area: 'sales', severity: 'good', title: `${top.name} is your best seller`, detail: `${money(top.revenue)} from ${top.units} sold, ${Math.round((top.revenue / T.revenue) * 100)}% of order sales${top.margin !== null ? ` at a ${top.margin}% margin` : ''}.${top.service ? '' : ' Keep it in stock.'}`, action: { label: top.service ? 'See services' : 'Check its stock', href: '/inventory' } });
  }
  const falling = data.products.before
    .filter((b) => P.revenue && b.revenue >= P.revenue * RULES.productFallShare)
    .map((b) => {
      const n = data.products.now.find((x) => String(x._id) === String(b._id));
      return { name: b.name, now: round(n?.revenue || 0), before: round(b.revenue), change: pct(n?.revenue || 0, b.revenue) };
    })
    .filter((f) => f.change <= -RULES.productFall)
    .sort((a, b) => a.change - b.change);
  if (falling.length) {
    add({ id: 'products_falling', area: 'sales', severity: 'warning', title: `${plural(falling.length, 'big seller')} slowing down`, detail: `${list(falling.map((f) => `${f.name} (${f.change}%)`))}. Check stock, price and whether a competitor is cheaper.`, action: { label: 'See products', href: '#sales' } });
  }
  const refundRate = T.revenue ? round((T.refunds / T.revenue) * 100, 1) : 0;
  if (refundRate >= RULES.refundRate) {
    add({ id: 'refunds_high', area: 'sales', severity: 'warning', title: `Refunds are ${refundRate}% of sales`, detail: `${money(T.refunds)} refunded in ${period}. Look for a product or a till with more returns than the rest.`, action: { label: 'See refunds', href: '/refunds' } });
  }
  const discountRate = T.revenue ? round((T.discounts / (T.revenue + T.discounts)) * 100, 1) : 0;
  if (discountRate >= RULES.discountRate) {
    add({ id: 'discounts_high', area: 'sales', severity: 'warning', title: `Discounts are taking ${discountRate}% off`, detail: `${money(T.discounts)} given away in ${period}. Make sure each discount brings in sales that would not happen without it.`, action: { label: 'See coupons', href: '/store-settings' } });
  }

  // Branches, when looking at the whole business.
  const branchRows = data.branchesSales.now.map((b) => {
    const was = data.branchesSales.before.find((x) => String(x._id) === String(b._id));
    return { id: b._id ? String(b._id) : null, name: branchName(b._id), revenue: round(b.revenue), orders: b.orders, change: pct(b.revenue, was?.revenue || 0), share: T.revenue ? Math.round((b.revenue / T.revenue) * 100) : 0 };
  }).sort((a, b) => b.revenue - a.revenue);
  if (branchRows.length > 1) {
    const [best] = branchRows;
    add({ id: 'best_branch', area: 'sales', severity: 'good', title: `${best.name} brings in the most`, detail: `${money(best.revenue)}, ${best.share}% of order sales${best.change !== null ? `, ${best.change >= 0 ? 'up' : 'down'} ${Math.abs(best.change)}%` : ''}.`, action: { label: 'Compare branches', href: '#sales' } });
    const slipping = branchRows.filter((b) => b.change !== null && b.change <= RULES.branchFall);
    if (slipping.length) {
      add({ id: 'branch_falling', area: 'sales', severity: 'warning', title: `${list(slipping.map((b) => b.name))} ${slipping.length === 1 ? 'is' : 'are'} selling less`, detail: slipping.map((b) => `${b.name}: ${money(b.revenue)} (${b.change}%)`).join('. ') + '.', action: { label: 'Compare branches', href: '#sales' } });
    }
  }

  // When people buy.
  const dow = Array(7).fill(0); const hours = Array(24).fill(0);
  for (const t of data.timing) { dow[t._id.dow] += t.revenue; hours[t._id.hour] += t.revenue; }
  if (T.orders >= 10) {
    const bestDay = dow.indexOf(Math.max(...dow));
    const bestHour = hours.indexOf(Math.max(...hours));
    const quietDay = dow.indexOf(Math.min(...dow));
    add({ id: 'busy_times', area: 'sales', severity: 'info', title: `${DOW[bestDay]}s and ${hourLabel(bestHour)} to ${hourLabel((bestHour + 1) % 24)} are busiest`, detail: `Have enough staff and stock ready then. ${DOW[quietDay]} is the quietest day, which suits a promotion or restocking.`, action: { label: 'See the pattern', href: '#sales' } });
  }

  // Next 30 days, on the trend of the last 90.
  const forecast = forecastNext30(data.daily, now);
  if (forecast) {
    add({ id: 'forecast', area: 'sales', severity: 'info', title: `About ${money(forecast.next_30)} expected in the next 30 days`, detail: `If the trend of the last ${forecast.based_on} days holds, between ${money(forecast.low)} and ${money(forecast.high)}. Daily takings are ${forecast.trend_pct >= 0 ? 'rising' : 'falling'} ${Math.abs(forecast.trend_pct)}% a month.`, action: { label: 'See the trend', href: '#income' } });
  }

  // ── stock ──────────────────────────────────────────────────────────────────
  const sales = new Map(); // `${product}|${branch}` -> { units, last }
  const salesAll = new Map(); // product -> { units, last }
  for (const s of data.stockSales) {
    const p = String(s._id.p); const b = s._id.b ? String(s._id.b) : '';
    sales.set(`${p}|${b}`, { units: s.units, last: s.last });
    const all = salesAll.get(p) || { units: 0, last: null };
    all.units += s.units; if (!all.last || s.last > all.last) all.last = s.last;
    salesAll.set(p, all);
  }
  const places = [];
  for (const p of catalog) {
    if (p.is_active === false || p.item_type === 'service' || p.item_type === 'bundle') continue;
    const id = String(p._id);
    if (p.branch_stock?.length) {
      for (const b of p.branch_stock) {
        if (!b.branch_id || (data.branchId && String(b.branch_id) !== data.branchId)) continue;
        const s = sales.get(`${id}|${b.branch_id}`) || { units: 0, last: null };
        places.push({ p, qty: b.qty || 0, where: branchName(b.branch_id), ...s });
      }
    } else {
      // Not split by branch: one shared stock, sold from anywhere.
      const s = salesAll.get(id) || { units: 0, last: null };
      places.push({ p, qty: p.stock_qty || 0, where: data.branchId ? 'Shared stock' : 'All branches', ...s });
    }
  }
  const runningOut = []; const dead = [];
  let stockValue = 0;
  for (const x of places) {
    const perDay = x.units / RULES.velocityDays;
    const value = Math.max(0, x.qty) * (x.p.cost_price || x.p.price || 0);
    stockValue += value;
    if (perDay > 0) {
      const daysLeft = x.qty <= 0 ? 0 : x.qty / perDay;
      if (daysLeft < RULES.runningOut) {
        runningOut.push({ name: x.p.name, where: x.where, qty: x.qty, per_day: round(perDay, 1), days_left: Math.floor(daysLeft), reorder_qty: Math.max(1, Math.ceil(perDay * RULES.coverDays - Math.max(0, x.qty))), unit: x.p.unit || 'units' });
      }
    }
    const old = new Date(x.p.createdAt || 0) < new Date(now.getTime() - RULES.deadDays * MS_DAY);
    const unsoldFor = x.last ? Math.floor((now - new Date(x.last)) / MS_DAY) : null;
    if (x.qty > 0 && old && (unsoldFor === null || unsoldFor >= RULES.deadDays)) {
      dead.push({ name: x.p.name, where: x.where, qty: x.qty, value: round(value), last_sold: x.last || null, days_unsold: unsoldFor });
    }
  }
  runningOut.sort((a, b) => a.days_left - b.days_left);
  dead.sort((a, b) => b.value - a.value);
  const out = runningOut.filter((r) => r.qty <= 0);
  const soon = runningOut.filter((r) => r.qty > 0);
  if (out.length) {
    add({ id: 'out_of_stock', area: 'stock', severity: 'critical', title: `${plural(out.length, 'selling item')} out of stock`, detail: `${list(out.map((r) => `${r.name} at ${r.where}`))}. ${out.length === 1 ? 'It was' : 'Between them they were'} selling ${round(sum(out, (r) => r.per_day), 1)} a day, so every day out is lost sales.`, action: { label: 'Order now', href: '/procurement' } });
  }
  if (soon.length) {
    const urgent = soon.filter((r) => r.days_left < RULES.almostOut);
    add({ id: 'running_out', area: 'stock', severity: urgent.length ? 'critical' : 'warning', title: `${plural(soon.length, 'item')} will run out within ${RULES.runningOut} days`, detail: `${list(soon.map((r) => `${r.name} (${r.days_left} ${r.days_left === 1 ? 'day' : 'days'} left at ${r.where})`))}. The list below says how much to reorder for ${RULES.coverDays} days.`, action: { label: 'Raise a purchase order', href: '/procurement' } });
  }
  if (dead.length) {
    const tied = sum(dead, (d) => d.value);
    add({ id: 'dead_stock', area: 'stock', severity: 'warning', title: `${money(tied)} tied up in stock that is not selling`, detail: `${plural(dead.length, 'item')} unsold for ${RULES.deadDays}+ days, led by ${list(dead.map((d) => d.name))}. Consider a discount, a bundle or moving it to another branch.`, action: { label: 'See dead stock', href: '#stock' } });
  }
  if (!out.length && !soon.length && places.some((x) => x.units > 0)) {
    add({ id: 'stock_ok', area: 'stock', severity: 'good', title: 'Stock covers the next two weeks', detail: `Nothing that is selling will run out in the next ${RULES.runningOut} days at the current rate.`, action: { label: 'Inventory', href: '/inventory' } });
  }
  // Stock written off by hand: breakage, theft, expiry or miscounts.
  const losses = (data.losses || []).map((l) => {
    const p = byId.get(String(l._id));
    return { name: p?.name || 'Deleted item', qty: l.qty, value: round(l.qty * (p?.cost_price || 0)), notes: (l.notes || []).filter(Boolean).slice(0, 3) };
  }).sort((a, b) => b.value - a.value);
  const lossTotal = sum(losses, (l) => l.value);
  if (lossTotal >= RULES.stockLossMin && lossTotal >= (T.revenue || 0) * RULES.stockLossShare) {
    add({ id: 'stock_losses', area: 'stock', severity: 'warning', title: `${money(lossTotal)} of stock written off`, detail: `${list(losses.map((l) => `${l.name} (${l.qty}, ${money(l.value)})`))} adjusted down in ${period}. Find out whether it was damage, expiry, theft or a miscount.`, action: { label: 'Stock movements', href: '/stock-ledger' } });
  }

  // ── service work ───────────────────────────────────────────────────────────
  const requests = (data.requests || []).filter((r) => new Date(r.createdAt) >= from);
  const decided = (data.requests || []).filter((r) => ['accepted', 'declined'].includes(r.quote_status) && new Date(r.updatedAt || r.createdAt) >= from);
  const accepted = decided.filter((r) => r.quote_status === 'accepted').length;
  const quoteRate = decided.length ? Math.round((accepted / decided.length) * 100) : null;
  const turnaround = requests.filter((r) => ['completed', 'delivered'].includes(r.status)).map((r) => (new Date(r.updatedAt) - new Date(r.createdAt)) / MS_DAY);
  const waiting = (data.quotesWaiting || []).map((r) => ({ ref: r.order_number, customer: r.customer_name, days: daysBetween(r.createdAt, now) }))
    .filter((r) => r.days >= RULES.quoteWaitDays).sort((a, b) => b.days - a.days);
  if (waiting.length) {
    add({ id: 'quotes_waiting', area: 'work', severity: waiting.some((w) => w.days >= 2 * RULES.quoteWaitDays) ? 'warning' : 'info', title: `${plural(waiting.length, 'customer')} waiting for a price`, detail: `${list(waiting.map((w) => `${w.customer} (${w.ref}, ${w.days} days)`))}. Customers who wait for a quote often go elsewhere.`, action: { label: 'Service requests', href: '/service-requests' } });
  }
  if (quoteRate !== null && decided.length >= RULES.quoteRateMin && quoteRate < RULES.quoteRateLow) {
    add({ id: 'quotes_declined', area: 'work', severity: 'warning', title: `Only ${quoteRate}% of quotes accepted`, detail: `${accepted} of ${decided.length} quotes decided in ${period} were accepted. Check your prices against the market, and how quickly quotes go out.`, action: { label: 'Service requests', href: '/service-requests' } });
  }
  const jobValue = (j) => sum(j.items || [], (i) => i.total);
  const unbilled = (data.openJobs || []).filter((j) => j.status === 'done')
    .map((j) => ({ code: j.code, title: j.title, customer: j.walk_in_name || j.customer_name || '', value: round(jobValue(j)), days: daysBetween(j.completed_date || j.updatedAt || j.createdAt, now) }))
    .filter((j) => j.days >= RULES.unbilledDays).sort((a, b) => b.value - a.value);
  if (unbilled.length) {
    add({ id: 'jobs_unbilled', area: 'work', severity: 'warning', title: `${money(sum(unbilled, (j) => j.value))} of finished work not invoiced`, detail: `${list(unbilled.map((j) => `${j.code} ${j.title} (${money(j.value)}, done ${j.days} days ago)`))}. Until it is invoiced, nobody will pay for it.`, action: { label: 'Jobs', href: '/jobs' } });
  }
  const jobsLate = (data.openJobs || []).filter((j) => j.status !== 'done' && j.due_date && new Date(j.due_date) < now)
    .map((j) => ({ code: j.code, title: j.title, customer: j.walk_in_name || j.customer_name || '', days_late: daysBetween(j.due_date, now) })).sort((a, b) => b.days_late - a.days_late);
  if (jobsLate.length) {
    add({ id: 'jobs_late', area: 'work', severity: 'warning', title: `${plural(jobsLate.length, 'job')} past the promised date`, detail: `${list(jobsLate.map((j) => `${j.code} ${j.title} (${j.days_late} days late)`))}. Tell the customers before they ask.`, action: { label: 'Jobs', href: '/jobs' } });
  }

  // ── projects and contracts ─────────────────────────────────────────────────
  const projectRows = [];
  for (const pr of data.projects) {
    const end = pr.planned_end_date ? new Date(pr.planned_end_date) : null;
    const start = pr.start_date ? new Date(pr.start_date) : null;
    const progress = pr.progress_pct || 0;
    const f = pr.financials || null;
    let issue = null; let daysLate = 0; let expected = null;
    if (end && end < now) { issue = 'late'; daysLate = Math.floor((now - end) / MS_DAY); expected = 100; } else if (end && start && end > start && start < now) {
      expected = Math.round(((now - start) / (end - start)) * 100);
      if (expected - progress >= RULES.projectBehind) issue = 'behind';
    }
    projectRows.push({
      code: pr.code, name: pr.name, customer: pr.customer_name || '', issue, days_late: daysLate, progress, expected,
      budget: f ? f.budget : null, forecast_cost: f ? f.forecast_cost : null, over_budget: !!f?.is_over_budget,
      contract: f ? f.effective_contract : null, margin_to_date: f ? f.margin_to_date : null,
      invoiced: f ? f.invoiced : null, received: f ? f.received : null, unbilled: f ? f.unbilled : null,
    });
  }
  const late = projectRows.filter((r) => r.issue === 'late');
  const behind = projectRows.filter((r) => r.issue === 'behind');
  if (late.length) {
    add({ id: 'projects_late', area: 'work', severity: 'critical', title: `${plural(late.length, 'project')} past the end date`, detail: `${list(late.map((r) => `${r.code} ${r.name} (${r.days_late} days late, ${r.progress}% done)`))}. Agree a new date with the client.`, action: { label: 'Projects', href: '/projects' } });
  }
  if (behind.length) {
    add({ id: 'projects_behind', area: 'work', severity: 'warning', title: `${plural(behind.length, 'project')} behind schedule`, detail: `${list(behind.map((r) => `${r.code} ${r.name} (${r.progress}% done, ${r.expected}% of the time used)`))}.`, action: { label: 'Projects', href: '/projects' } });
  }
  const over = projectRows.filter((r) => r.over_budget);
  if (over.length) {
    add({ id: 'projects_over_budget', area: 'work', severity: 'critical', title: `${plural(over.length, 'project')} heading over budget`, detail: `${list(over.map((r) => `${r.code} ${r.name}: ${money(r.forecast_cost)} spent or committed against a ${money(r.budget)} budget`))}. Raise a variation or cut cost before more is spent.`, action: { label: 'Projects', href: '/projects' } });
  }
  const toBill = projectRows.filter((r) => (r.unbilled || 0) > 0).sort((a, b) => b.unbilled - a.unbilled);
  if (toBill.length) {
    add({ id: 'projects_unbilled', area: 'work', severity: 'warning', title: `${money(sum(toBill, (r) => r.unbilled))} of project work not yet billed`, detail: `${list(toBill.map((r) => `${r.code} ${r.name} (${money(r.unbilled)})`))}. Work done but not on a payment application is money you are lending the client.`, action: { label: 'Projects', href: '/projects' } });
  }
  const contractRows = []; const contractDue = [];
  for (const c of data.contracts || []) {
    const end = c.end_date ? new Date(c.end_date) : null;
    const daysLeft = end ? daysBetween(now, end) : null;
    const pending = (c.payment_schedule || []).filter((m) => m.status === 'pending' && m.due_date && new Date(m.due_date) <= new Date(now.getTime() + RULES.contractDueDays * MS_DAY));
    for (const m of pending) contractDue.push({ contract: c.contract_number, title: c.title, customer: c.customer_name || '', label: m.label, amount: round(m.amount || 0), due_date: m.due_date, days_late: Math.max(0, daysBetween(m.due_date, now)) });
    contractRows.push({ number: c.contract_number, title: c.title, customer: c.customer_name || '', value: round(c.value || 0), end_date: c.end_date || null, days_left: daysLeft, auto_renew: !!c.auto_renew });
  }
  contractDue.sort((a, b) => b.days_late - a.days_late || b.amount - a.amount);
  const overdueMilestones = contractDue.filter((m) => m.days_late > 0);
  if (overdueMilestones.length) {
    add({ id: 'contract_payments_overdue', area: 'work', severity: 'critical', title: `${money(sum(overdueMilestones, (m) => m.amount))} of contract payments not invoiced on time`, detail: `${list(overdueMilestones.map((m) => `${m.contract} ${m.label} (${money(m.amount)}, ${m.days_late} days overdue)`))}. Invoice them now.`, action: { label: 'Contracts', href: '/contracts' } });
  }
  const dueSoon = contractDue.filter((m) => m.days_late === 0);
  if (dueSoon.length) {
    add({ id: 'contract_payments_due', area: 'work', severity: 'info', title: `${money(sum(dueSoon, (m) => m.amount))} of contract payments due in ${RULES.contractDueDays} days`, detail: `${list(dueSoon.map((m) => `${m.contract} ${m.label} (${money(m.amount)})`))}. Get the invoices ready.`, action: { label: 'Contracts', href: '/contracts' } });
  }
  const ending = contractRows.filter((c) => c.days_left !== null && c.days_left >= 0 && c.days_left <= RULES.contractEndDays && !c.auto_renew);
  if (ending.length) {
    add({ id: 'contracts_ending', area: 'work', severity: 'warning', title: `${plural(ending.length, 'contract')} ending within ${RULES.contractEndDays} days`, detail: `${list(ending.map((c) => `${c.number} ${c.title} with ${c.customer || 'the client'} (${c.days_left} days)`))}, worth ${money(sum(ending, (c) => c.value))}. Talk about renewal now.`, action: { label: 'Contracts', href: '/contracts' } });
  }

  // ── money ──────────────────────────────────────────────────────────────────
  if (revenue || spentNow) {
    const costs = [`${money(cogs)} for the goods`, `${money(expensesNow)} in expenses`];
    if (billsNow) costs.push(`${money(billsNow)} in supplier bills`);
    if (payNow) costs.push(`${money(payNow)} in pay`);
    if (net < 0) {
      add({ id: 'losing_money', area: 'money', severity: 'critical', title: `Spending more than you earn: ${money(net)}`, detail: `${money(revenue)} earned, less ${list(costs, 4)}${uncosted.length ? ' (products without a cost price count as free here)' : ''}.`, action: { label: 'See expenses', href: '/payment-logs?view=expenses' } });
    } else if (revenue) {
      add({ id: 'profit', area: 'money', severity: 'good', title: `${money(net)} left after costs`, detail: `${money(revenue)} earned, less ${list(costs, 4)}.`, action: { label: 'Profit and loss', href: '/accounting/pl' } });
    }
  }
  const expenseChange = pct(expensesNow + billsNow, expensesBefore + billsBefore);
  if (expenseChange !== null && expenseChange - (revenueChange ?? 0) >= RULES.expenseGap && expensesNow + billsNow > 0) {
    add({ id: 'expenses_outpacing', area: 'money', severity: 'warning', title: `Running costs grew ${expenseChange}%, faster than takings`, detail: `Expenses and bills ${money(expensesBefore + billsBefore)} → ${money(expensesNow + billsNow)} while takings moved ${revenueChange ?? 0}%. If this continues, profit shrinks.`, action: { label: 'See expenses', href: '/payment-logs?view=expenses' } });
  }
  const categories = data.expenses.now.map((e) => {
    const was = data.expenses.before.find((x) => x._id === e._id)?.amount || 0;
    return { category: e._id, now: round(e.amount), before: round(was), change: pct(e.amount, was) };
  });
  if (billsNow || billsBefore) categories.push({ category: 'Supplier bills', now: round(billsNow), before: round(billsBefore), change: pct(billsNow, billsBefore) });
  if (payNow || payBefore) categories.push({ category: 'Payroll', now: round(payNow), before: round(payBefore), change: pct(payNow, payBefore) });
  categories.sort((a, b) => b.now - a.now);
  const jumps = categories.filter((c) => c.category !== 'Payroll' && c.before > 0 && c.change >= RULES.categoryJump && c.now - c.before >= (expensesNow + billsNow) * RULES.categoryShare);
  if (jumps.length) {
    add({ id: 'expense_jump', area: 'money', severity: 'warning', title: `${list(jumps.map((c) => c.category))} spending jumped`, detail: jumps.map((c) => `${c.category}: ${money(c.before)} → ${money(c.now)} (+${c.change}%)`).join('. ') + '.', action: { label: 'See expenses', href: '/payment-logs?view=expenses' } });
  }

  // Owed to you.
  const ageing = [{ label: 'Not yet due', amount: 0 }, { label: '1–30 days late', amount: 0 }, { label: '31–60 days', amount: 0 }, { label: '61–90 days', amount: 0 }, { label: 'Over 90 days', amount: 0 }];
  const bucket = (due) => {
    const late = due ? daysBetween(due, now) : 0;
    if (!due || new Date(due) >= now) return 0;
    return late <= 30 ? 1 : late <= 60 ? 2 : late <= 90 ? 3 : 4;
  };
  for (const i of data.invoices) ageing[bucket(i.due_date)].amount += i.amount_due;
  ageing.forEach((a) => { a.amount = round(a.amount); });
  const owedToYou = sum(data.invoices, (i) => i.amount_due);
  const overdue = data.invoices.filter((i) => i.due_date && new Date(i.due_date) < now);
  const owed = new Map();
  for (const i of overdue) {
    const key = String(i.customer_id || i.customer_name);
    const o = owed.get(key) || { name: i.customer_name || 'Unnamed customer', amount: 0, invoices: 0, days_late: 0 };
    o.amount += i.amount_due; o.invoices += 1;
    o.days_late = Math.max(o.days_late, Math.floor((now - new Date(i.due_date)) / MS_DAY));
    owed.set(key, o);
  }
  const slowPayers = [...owed.values()].map((o) => ({ ...o, amount: round(o.amount) })).sort((a, b) => b.amount - a.amount);
  const overdueTotal = sum(slowPayers, (o) => o.amount);
  if (overdue.length) {
    add({ id: 'overdue', area: 'money', severity: overdueTotal >= revenue * RULES.overdueShare ? 'critical' : 'warning', title: `${money(overdueTotal)} overdue from ${plural(slowPayers.length, 'customer')}`, detail: `${list(slowPayers.map((o) => `${o.name} ${money(o.amount)}, ${o.days_late} days late`))}. Chase the biggest first.`, action: { label: 'Accounts receivable', href: '/accounting/ar' } });
  }

  // What you owe.
  const bills = (data.payables || []).map((b) => ({ ref: b.bill_number, name: b.vendor_name, amount: round(b.amount_due), due_date: b.due_date, days_late: b.due_date && new Date(b.due_date) < now ? daysBetween(b.due_date, now) : 0 }));
  const goodsUnpaid = (data.supplierOrders || []).map((p) => ({ ref: p.po_number, name: p.supplier_id?.name || 'Supplier', amount: round((p.total_cost || 0) - (p.amount_paid || 0)), due_date: null, days_late: 0 })).filter((p) => p.amount > 0);
  const youOwe = [...bills, ...goodsUnpaid].sort((a, b) => b.days_late - a.days_late || b.amount - a.amount);
  const youOweTotal = sum(youOwe, (b) => b.amount);
  const billsLate = bills.filter((b) => b.days_late > 0);
  if (billsLate.length) {
    add({ id: 'bills_overdue', area: 'money', severity: 'warning', title: `${money(sum(billsLate, (b) => b.amount))} of supplier bills overdue`, detail: `${list(billsLate.map((b) => `${b.name} ${money(b.amount)}, ${b.days_late} days late`))}. Late payment can cost you credit terms and supply.`, action: { label: 'Bills to pay', href: '/accounting/payables' } });
  }

  // Capital and investments: the owners' money and money put to work, never income.
  const C = data.capital || null;
  if (C) {
    const cp = C.period;
    if (cp.put_in > 0) {
      add({ id: 'capital_in', area: 'money', severity: 'info', title: `${money(cp.put_in)} of new capital came in`, detail: `Owners or investors put this into the business in ${period}. It is in the bank and on the balance sheet, but it is not takings, so it is left out of income and profit here.${cp.taken_out > 0 ? ` ${money(cp.taken_out)} was taken out.` : ''}`, action: { label: 'Capital & investment', href: '/accounting/capital' } });
    }
    if (cp.taken_out > 0 && cp.taken_out > Math.max(0, net)) {
      add({ id: 'drawings_over_profit', area: 'money', severity: 'warning', title: `${money(cp.taken_out)} taken out, more than the business made`, detail: `Owners drew ${money(cp.taken_out)} in ${period} while the business ${net >= 0 ? `made ${money(net)}` : `lost ${money(-net)}`}. Drawing more than it earns runs down its cash and capital.`, action: { label: 'Capital & investment', href: '/accounting/capital' } });
    }
    for (const m of (C.investments.maturing_soon || []).slice(0, 3)) {
      const when = m.days < 0 ? `matured ${plural(-m.days, 'day')} ago` : m.days === 0 ? 'matures today' : `matures in ${plural(m.days, 'day')}`;
      add({ id: `investment_maturing_${m.id}`, area: 'money', severity: m.days < 0 ? 'warning' : 'info', title: `${m.name} ${when}`, detail: `${money(m.outstanding)} is still invested. Decide whether to roll it over or cash it out, and record what comes back.`, action: { label: 'Investments', href: '/accounting/capital' } });
    }
  }

  // Cash and taxes, from the ledger.
  const L = data.ledger || null;
  let runway = null;
  if (L) {
    const monthlyOut = L.cash_out_90 / 3; const monthlyIn = L.cash_in_90 / 3;
    const burn = monthlyOut - monthlyIn;
    runway = burn > 0 && L.cash > 0 ? round(L.cash / burn, 1) : null;
    if (L.cash < 0) {
      add({ id: 'cash_negative', area: 'money', severity: 'critical', title: `The books show ${money(L.cash)} in cash and bank`, detail: 'More has been paid out than recorded as coming in. Either payments received are missing from GEMS or the account is overdrawn.', action: { label: 'Cash and bank', href: '/accounting/reconciliation' } });
    } else if (runway !== null && runway < RULES.runwayWarning) {
      add({ id: 'cash_runway', area: 'money', severity: runway < RULES.runwayCritical ? 'critical' : 'warning', title: `Cash lasts about ${runway} ${runway === 1 ? 'month' : 'months'} at this rate`, detail: `${money(L.cash)} in cash and bank. Over the last 90 days ${money(monthlyOut)} a month went out and ${money(monthlyIn)} came in. Collect what you are owed (${money(owedToYou)}) and hold back spending that can wait.`, action: { label: 'Cash flow', href: '/accounting/cashflow' } });
    }
    const taxes = [['VAT', L.vat_due], ['PAYE', L.paye_due], ['SSNIT', L.ssnit_due]].filter(([, v]) => v >= 1);
    if (taxes.length) {
      add({ id: 'taxes_due', area: 'money', severity: 'info', title: `${money(sum(taxes, ([, v]) => v))} held for tax and pensions`, detail: `${taxes.map(([k, v]) => `${k} ${money(v)}`).join(', ')}. This is not yours to spend: keep it aside for the filing dates.`, action: { label: 'Tax', href: '/accounting/tax' } });
    }
  }

  // ── customers ──────────────────────────────────────────────────────────────
  const lapsed = data.customers.filter((c) => c.orders >= 2).map((c) => {
    const gap = (new Date(c.last) - new Date(c.first)) / MS_DAY / (c.orders - 1);
    const since = Math.floor((now - new Date(c.last)) / MS_DAY);
    return { name: c.name || 'Unnamed customer', orders: c.orders, spend: round(c.spend), last_order: c.last, days_since: since, usual_gap: Math.round(gap) };
  // Ties on spend are settled by name, so the top ten do not change between
  // two refreshes of the same data.
  }).filter((c) => c.days_since >= Math.max(RULES.lapsedMinDays, 2 * c.usual_gap))
    .sort((a, b) => b.spend - a.spend || String(a.name).localeCompare(String(b.name)));
  if (lapsed.length) {
    add({ id: 'lapsed_customers', area: 'customers', severity: 'warning', title: `${plural(lapsed.length, 'regular customer')} stopped buying`, detail: `${list(lapsed.map((c) => `${c.name} (${c.days_since} days since their last order)`))}. Together they spent ${money(sum(lapsed, (c) => c.spend))} in the past year. A call or an offer may bring them back.`, action: { label: 'Open customers', href: '/crm' } });
  }
  const known = data.customers.length;
  const repeat = data.customers.filter((c) => c.orders >= 2).length;
  const repeatRate = known ? Math.round((repeat / known) * 100) : null;
  if (known >= 10) {
    add({ id: 'repeat_rate', area: 'customers', severity: repeatRate >= 30 ? 'good' : 'info', title: `${repeatRate}% of customers come back`, detail: `${repeat} of ${known} named customers in the past year bought more than once.${repeatRate < 30 ? ' Collecting phone numbers at the till and following up can raise this.' : ''}`, action: { label: 'Open customers', href: '/crm' } });
  }
  const leads = data.leads || [];
  const openLeads = leads.filter((l) => !['won', 'lost'].includes(l.stage));
  const closed = leads.filter((l) => ['won', 'lost'].includes(l.stage) && new Date(l.updatedAt) >= from);
  const won = closed.filter((l) => l.stage === 'won');
  const winRate = closed.length ? Math.round((won.length / closed.length) * 100) : null;
  const staleLeads = openLeads.filter((l) => l.next_followup && new Date(l.next_followup) < now)
    .map((l) => ({ title: l.title, stage: l.stage, value: round(l.value || 0), days_late: daysBetween(l.next_followup, now) })).sort((a, b) => b.value - a.value);
  if (staleLeads.length) {
    add({ id: 'leads_followup', area: 'customers', severity: 'warning', title: `${plural(staleLeads.length, 'lead')} past the follow-up date`, detail: `${list(staleLeads.map((l) => `${l.title} (${money(l.value)}, ${l.days_late} days)`))}. Worth ${money(sum(staleLeads, (l) => l.value))} if won.`, action: { label: 'Leads', href: '/crm' } });
  }
  if (winRate !== null && closed.length >= RULES.leadWinMin) {
    add({ id: 'lead_win_rate', area: 'customers', severity: winRate < RULES.leadWinLow ? 'warning' : 'good', title: `${winRate}% of leads won`, detail: `${won.length} of ${closed.length} leads closed in ${period} were won, worth ${money(sum(won, (l) => l.value))}.${winRate < RULES.leadWinLow ? ' Look at where the lost ones fell away.' : ''}`, action: { label: 'Leads', href: '/crm' } });
  }
  const onlineBy = Object.fromEntries((data.online || []).map((o) => [o._id, o]));
  const onlinePaid = onlineBy.paid?.amount || 0;
  const lost = (onlineBy.failed?.amount || 0) + (onlineBy.pending?.amount || 0);
  const lostCount = (onlineBy.failed?.count || 0) + (onlineBy.pending?.count || 0);
  if (lostCount && lost >= Math.max(1, onlinePaid) * RULES.checkoutLost) {
    add({ id: 'checkouts_unpaid', area: 'customers', severity: 'warning', title: `${money(lost)} of online orders never paid`, detail: `${plural(lostCount, 'checkout')} in ${period} failed or were left unpaid, against ${money(onlinePaid)} paid. Check payment methods work on a phone, and follow up those you can reach.`, action: { label: 'Online orders', href: '/orders' } });
  }
  const reviews = data.reviews || [];
  const avgRating = reviews.length ? round(sum(reviews, (r) => r.rating) / reviews.length, 1) : null;
  const lowReviews = reviews.filter((r) => r.rating <= 2).map((r) => ({ product: byId.get(String(r.product_id))?.name || 'A product', rating: r.rating, customer: r.customer_name, body: (r.body || '').slice(0, 140) }));
  if (avgRating !== null && reviews.length >= RULES.reviewMin && avgRating < RULES.reviewLow) {
    add({ id: 'reviews_low', area: 'customers', severity: 'warning', title: `Reviews average ${avgRating} stars`, detail: `${plural(reviews.length, 'review')} in ${period}, ${lowReviews.length} of them 1 or 2 stars${lowReviews.length ? `, mostly about ${list([...new Set(lowReviews.map((r) => r.product))])}` : ''}. Read them and reply.`, action: { label: 'Reviews', href: '/reviews' } });
  }

  // ── staff ──────────────────────────────────────────────────────────────────
  const tills = new Map();
  for (const s of data.shifts) {
    const key = String(s.opened_by);
    const c = tills.get(key) || { name: s.cashier_name || 'Cashier', shifts: 0, sales: 0, short_count: 0, short_total: 0, over_total: 0 };
    c.shifts += 1; c.sales += s.sales_total || 0;
    const v = s.cash_variance || 0;
    if (v <= -1) { c.short_count += 1; c.short_total += -v; } else if (v >= 1) c.over_total += v;
    tills.set(key, c);
  }
  const cashiers = [...tills.values()].map((c) => ({ ...c, sales: round(c.sales), per_shift: round(c.sales / c.shifts), short_total: round(c.short_total), over_total: round(c.over_total) })).sort((a, b) => b.sales - a.sales);
  const shorts = cashiers.filter((c) => c.short_count >= RULES.shortCount || c.short_total >= RULES.shortTotal);
  if (shorts.length) {
    add({ id: 'cash_shortages', area: 'staff', severity: 'warning', title: `Cash came up short for ${plural(shorts.length, 'cashier')}`, detail: `${list(shorts.map((c) => `${c.name}: ${money(c.short_total)} over ${plural(c.short_count, 'shift')}`))}. Recount with them and check refunds and change given.`, action: { label: 'Shift history', href: '/pos/shifts' } });
  }
  if (cashiers.length > 1) {
    const [top] = cashiers;
    add({ id: 'top_cashier', area: 'staff', severity: 'good', title: `${top.name} sold the most at the till`, detail: `${money(top.sales)} over ${plural(top.shifts, 'shift')}, ${money(top.per_shift)} a shift.`, action: { label: 'See all cashiers', href: '#staff' } });
  }
  const pm = data.payrollMonth;
  const payrollPct = pm && pm.revenue ? round((pm.cost / pm.revenue) * 100, 1) : null;
  if (pm && payrollPct !== null && payrollPct >= RULES.payrollHigh) {
    const against = pm.current ? 'the last 30 days of sales' : `${MONTHS[pm.month - 1]}'s sales`;
    add({ id: 'payroll_heavy', area: 'staff', severity: payrollPct >= RULES.payrollCritical ? 'critical' : 'warning', title: `Payroll is ${payrollPct}% of ${against}`, detail: `${MONTHS[pm.month - 1]}'s payroll of ${money(pm.cost)} for ${plural(pm.people, 'person', 'people')}, against ${money(pm.revenue)} earned. Above about ${RULES.payrollHigh}%, there is little left for stock and running costs.`, action: { label: 'Payroll', href: '/hr/payroll' } });
  }
  if (data.leave.pending) {
    add({ id: 'leave_waiting', area: 'staff', severity: 'info', title: `${plural(data.leave.pending, 'leave request')} waiting for a decision`, detail: `${data.leave.now} on leave today, ${data.leave.soon} starting in the next two weeks. Decide early so shifts can be planned.`, action: { label: 'Leave requests', href: '/hr/leave' } });
  }
  const att = Object.fromEntries((data.attendance || []).map((a) => [a._id, a.days]));
  const workDays = (att.present || 0) + (att.absent || 0) + (att.half_day || 0);
  const absenceRate = workDays ? round(((att.absent || 0) + (att.half_day || 0) / 2) / workDays * 100, 1) : null;
  if (absenceRate !== null && workDays >= 20 && absenceRate >= RULES.absenceHigh) {
    add({ id: 'absence_high', area: 'staff', severity: 'warning', title: `Staff were absent ${absenceRate}% of working days`, detail: `${att.absent || 0} days absent and ${att.half_day || 0} half days out of ${workDays} recorded in ${period}. Look for a pattern by person or day.`, action: { label: 'Attendance', href: '/hr/attendance' } });
  }

  const order = { critical: 0, warning: 1, info: 2, good: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);

  // A daily series for the chart, zero-filled across the period.
  const daily = new Map(data.daily.map((d) => [d._id, d.revenue]));
  // `before` is the same day of the previous period, `days` earlier.
  const series = [];
  const shift = data.days * MS_DAY;
  for (let t = from.getTime() + MS_DAY; t <= now.getTime() + 1; t += MS_DAY) {
    const k = dayKey(t);
    series.push({ date: k, revenue: round(daily.get(k) || 0), before: round(daily.get(dayKey(t - shift)) || 0) });
  }
  // When people buy: revenue for every weekday and hour of the period.
  const heat = data.timing.map((t) => ({ dow: t._id.dow, hour: t._id.hour, revenue: round(t.revenue), orders: t.orders }));

  // Which parts of the business there is anything to say about.
  const present = {
    // Sales of goods: the till, the online shop or internal orders (a print
    // shop's paid service requests are its work, not a shop).
    shop: places.length > 0 || bySource.some((x) => ['pos', 'storefront', 'internal', 'orders'].includes(x.source)),
    stock: places.length > 0,
    work: requests.length > 0 || (data.quotesWaiting || []).length > 0 || (data.openJobs || []).length > 0,
    projects: projectRows.length > 0,
    contracts: contractRows.length > 0,
    leads: leads.length > 0,
    online: (data.online || []).length > 0 || reviews.length > 0,
    staff: cashiers.length > 0 || !!pm || data.leave.pending + data.leave.now > 0 || workDays > 0,
    ledger: !!L,
  };

  return {
    headline: {
      revenue: round(revenue), revenue_change: revenueChange,
      orders: T.orders, orders_change: pct(T.orders, P.orders),
      avg_order: T.orders ? round(T.revenue / T.orders) : 0,
      gross_profit: round(grossProfit), margin,
      expenses: round(spentNow), expenses_change: pct(spentNow, spentBefore),
      net: round(net),
      owed_to_you: round(owedToYou), you_owe: round(youOweTotal),
      cash: L ? round(L.cash) : null,
    },
    present,
    counts: Object.fromEntries(Object.keys(order).map((k) => [k, findings.filter((f) => f.severity === k).length])),
    findings,
    sections: {
      income: { by_source: bySource, daily: series, forecast },
      sales: {
        daily: series,
        top_products: sold.slice(0, 10).map(({ id, name, units, revenue: rv, profit, margin: m, service }) => ({ id, name, units, revenue: rv, profit, margin: m, service })),
        falling,
        by_branch: branchRows,
        by_day: dow.map((v, i) => ({ day: DOW[i], revenue: round(v) })),
        by_hour: hours.map((v, h) => ({ hour: h, label: hourLabel(h), revenue: round(v) })),
        heat,
        forecast,
        refund_rate: refundRate,
        discount_rate: discountRate,
      },
      stock: { running_out: runningOut.slice(0, 25), dead: dead.slice(0, 25), stock_value: round(stockValue), items: places.length, losses: losses.slice(0, 25), loss_total: round(lossTotal) },
      work: {
        requests: { received: requests.length, decided: decided.length, accepted, quote_rate: quoteRate, avg_turnaround_days: turnaround.length ? round(sum(turnaround) / turnaround.length, 1) : null },
        waiting: waiting.slice(0, 25),
        jobs: {
          open: (data.openJobs || []).filter((j) => j.status !== 'done').length,
          late: jobsLate.slice(0, 25),
          unbilled: unbilled.slice(0, 25),
          unbilled_total: round(sum(unbilled, (j) => j.value)),
        },
      },
      projects: { rows: projectRows },
      contracts: { rows: contractRows.sort((a, b) => (a.days_left ?? 1e9) - (b.days_left ?? 1e9)), payments_due: contractDue.slice(0, 25) },
      money: {
        sales: round(revenue), goods: round(cogs), expenses: round(expensesNow), bills: round(billsNow), payroll: round(payNow), net: round(net),
        expense_categories: categories,
        overdue: { total: round(overdueTotal), invoices: overdue.length, customers: slowPayers.slice(0, 10) },
        owed_to_you: { total: round(owedToYou), ageing },
        you_owe: { total: round(youOweTotal), items: youOwe.slice(0, 25) },
        cash: L ? { balance: round(L.cash), monthly_in: round(L.cash_in_90 / 3), monthly_out: round(L.cash_out_90 / 3), runway_months: runway } : null,
        taxes: L ? { vat: round(Math.max(0, L.vat_due)), paye: round(Math.max(0, L.paye_due)), ssnit: round(Math.max(0, L.ssnit_due)) } : null,
        lapsed_customers: lapsed.slice(0, 10),
        repeat_rate: repeatRate, customers: known,
      },
      capital: C ? {
        period: C.period,
        capital: { put_in: C.capital.put_in, taken_out: C.capital.taken_out, net: C.capital.net, by_contributor: C.capital.by_contributor.slice(0, 10) },
        investments: C.investments,
      } : null,
      customers: {
        lapsed: lapsed.slice(0, 10), repeat_rate: repeatRate, known,
        leads: { open: openLeads.length, pipeline: round(sum(openLeads, (l) => l.value)), won: won.length, lost: closed.length - won.length, win_rate: winRate, stale: staleLeads.slice(0, 25) },
        online: { paid: round(onlinePaid), paid_count: onlineBy.paid?.count || 0, unpaid: round(lost), unpaid_count: lostCount },
        reviews: { count: reviews.length, average: avgRating, low: lowReviews.slice(0, 10) },
      },
      staff: {
        cashiers,
        payroll: pm ? { month: `${MONTHS[pm.month - 1]} ${pm.year}`, cost: round(pm.cost), people: pm.people, revenue: round(pm.revenue), pct: payrollPct, against: pm.current ? 'Last 30 days of sales' : 'Sales that month' } : null,
        leave: data.leave,
        attendance: workDays ? { days: workDays, absent: att.absent || 0, half_days: att.half_day || 0, absence_rate: absenceRate } : null,
      },
    },
  };
}

/** Least-squares line through daily takings; the next 30 days on that line, with a rough range. */
function forecastNext30(daily, now) {
  if (!daily.length) return null;
  const first = new Date(`${daily.map((d) => d._id).sort()[0]}T00:00:00Z`);
  const days = Math.min(90, Math.floor((now - first) / MS_DAY) + 1);
  if (days < 14) return null;
  const byDay = new Map(daily.map((d) => [d._id, d.revenue]));
  const ys = [];
  for (let i = days - 1; i >= 0; i--) ys.push(byDay.get(dayKey(now.getTime() - i * MS_DAY)) || 0);
  const n = ys.length; const xMean = (n - 1) / 2; const yMean = ys.reduce((s, y) => s + y, 0) / n;
  let sxy = 0; let sxx = 0;
  ys.forEach((y, x) => { sxy += (x - xMean) * (y - yMean); sxx += (x - xMean) ** 2; });
  const slope = sxx ? sxy / sxx : 0; const icept = yMean - slope * xMean;
  const resid = Math.sqrt(ys.reduce((s, y, x) => s + (y - (icept + slope * x)) ** 2, 0) / Math.max(1, n - 2));
  const line = (x) => Math.max(0, icept + slope * x);
  let next = 0;
  for (let x = n; x < n + 30; x++) next += line(x);
  const spread = resid * Math.sqrt(30);
  // For the chart: the days it learnt from with the fitted line, then the
  // 30 days ahead on that line, each within one typical day's miss of it.
  const start = now.getTime() - (n - 1) * MS_DAY;
  const history = ys.map((y, x) => ({ date: dayKey(start + x * MS_DAY), revenue: round(y), trend: round(line(x)) }));
  const ahead = [];
  for (let x = n; x < n + 30; x++) {
    ahead.push({ date: dayKey(start + x * MS_DAY), trend: round(line(x)), low: round(Math.max(0, line(x) - resid)), high: round(line(x) + resid) });
  }
  return {
    next_30: round(next), low: round(Math.max(0, next - spread)), high: round(next + spread),
    trend_pct: yMean ? round(((slope * 30) / yMean) * 100, 1) : 0, based_on: n,
    history, ahead,
  };
}

async function analyseBusiness(tenantId, opts) {
  const data = await gather(tenantId, opts);
  return { period: { days: data.days, from: data.from, to: data.now }, branch_id: data.branchId, ...analyse(data) };
}

module.exports = { analyseBusiness, gather, analyse, forecastNext30, payrollFor, RULES, PERIODS };
