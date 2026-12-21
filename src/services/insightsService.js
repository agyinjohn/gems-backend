/**
 * Business analysis: plain rules over the business's own data.
 *
 * Nothing leaves GEMS and nothing is guessed. `gather` reads what happened in
 * the chosen period (and the one before it, to compare); `analyse` turns those
 * figures into findings, each saying what is happening, why it matters and
 * where to act. `analyse` is pure, so the rules can be checked without a
 * database.
 *
 * Four areas: sales and profit, stock, money and customers, staff and
 * operations. A finding is { id, area, severity, title, detail, action }, and
 * severity is one of critical, warning, info or good.
 */
const mongoose = require('mongoose');
const {
  Order, Product, Expense, Invoice, PosShift, PayrollRun, LeaveRequest, Project, Branch,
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
};

const pct = (now, before) => (before ? Math.round(((now - before) / before) * 1000) / 10 : null);
const round = (n, d = 2) => Math.round((Number(n) || 0) * 10 ** d) / 10 ** d;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const hourLabel = (h) => `${((h + 11) % 12) + 1}${h < 12 ? 'am' : 'pm'}`;
const list = (names, n = 3) => (names.length <= n ? names.join(', ') : `${names.slice(0, n).join(', ')} and ${names.length - n} more`);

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
  const inRange = (a, b) => ({ createdAt: { $gte: a, $lt: b } });
  // Daily sales far enough back for the 90-day forecast and for the previous
  // period, which the daily chart draws beside this one.
  const history = new Date(Math.min(to.getTime() - 90 * MS_DAY, prevFrom.getTime()));
  const stockWindow = new Date(to.getTime() - 180 * MS_DAY);
  const velocityFrom = new Date(to.getTime() - RULES.velocityDays * MS_DAY);
  const customerWindow = new Date(to.getTime() - 365 * MS_DAY);

  const totals = (a, b) => Order.aggregate([
    { $match: { ...paid, ...inRange(a, b) } },
    { $group: { _id: null, revenue: { $sum: '$total' }, orders: { $sum: 1 }, refunds: { $sum: '$refund_amount' }, discounts: { $sum: '$discount_amount' } } },
  ]).then((r) => r[0] || { revenue: 0, orders: 0, refunds: 0, discounts: 0 });

  const byProduct = (a, b) => Order.aggregate([
    { $match: { ...paid, ...inRange(a, b) } },
    { $unwind: '$items' },
    { $match: { 'items.product_id': { $ne: null } } },
    { $group: { _id: '$items.product_id', name: { $first: '$items.product_name' }, units: { $sum: { $subtract: ['$items.quantity', { $ifNull: ['$items.refunded_qty', 0] }] } }, revenue: { $sum: '$items.total' } } },
  ]);

  const byBranch = (a, b) => (bid ? Promise.resolve([]) : Order.aggregate([
    { $match: { ...paid, ...inRange(a, b) } },
    { $group: { _id: '$branch_id', revenue: { $sum: '$total' }, orders: { $sum: 1 } } },
  ]));

  const expenses = (a, b) => Expense.aggregate([
    { $match: { tenant_id: tid, ...bf, expense_date: { $gte: a, $lt: b } } },
    { $group: { _id: { $ifNull: ['$category', 'Other'] }, amount: { $sum: '$amount' } } },
  ]);

  const [
    cur, prev, productsNow, productsBefore, branchesNow, branchesBefore,
    daily, timing, stockSales, products, expNow, expBefore, invoices, customers,
    shifts, payroll, leavePending, leaveNow, leaveSoon, projects, branches,
  ] = await Promise.all([
    totals(from, to),
    totals(prevFrom, from),
    byProduct(from, to),
    byProduct(prevFrom, from),
    byBranch(from, to),
    byBranch(prevFrom, from),
    Order.aggregate([
      { $match: { ...paid, ...inRange(history, to) } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, revenue: { $sum: '$total' } } },
    ]),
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
    Product.find({ tenant_id: tid, is_active: true, item_type: { $nin: ['service', 'bundle'] } })
      .select('name stock_qty low_stock_threshold cost_price price branch_stock branch_id unit createdAt').lean(),
    expenses(from, to),
    expenses(prevFrom, from),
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
    PayrollRun.aggregate([
      { $match: { tenant_id: tid, ...bf, status: { $in: ['approved', 'paid'] } } },
      { $group: { _id: { year: '$year', month: '$month' }, cost: { $sum: { $add: [{ $ifNull: ['$gross_salary', 0] }, { $ifNull: ['$allowances', 0] }, { $ifNull: ['$ssnit_employer', 0] }] } }, people: { $sum: 1 } } },
      { $sort: { '_id.year': -1, '_id.month': -1 } },
      { $limit: 1 },
    ]),
    LeaveRequest.countDocuments({ tenant_id: tid, ...bf, status: 'pending' }),
    LeaveRequest.countDocuments({ tenant_id: tid, ...bf, status: 'approved', start_date: { $lte: to }, end_date: { $gte: to } }),
    LeaveRequest.countDocuments({ tenant_id: tid, ...bf, status: 'approved', start_date: { $gt: to, $lte: new Date(to.getTime() + 14 * MS_DAY) } }),
    Project.find({ tenant_id: tid, ...bf, status: { $in: ['active', 'on_hold'] } })
      .select('code name start_date planned_end_date progress_pct status').lean(),
    Branch.find({ tenant_id: tid }).select('name').lean(),
  ]);

  // Sales in the payroll month, to weigh payroll against.
  // A month still under way has only part of its sales in, so it is weighed
  // against the last 30 days instead.
  let payrollMonth = null;
  if (payroll[0]) {
    const { year, month } = payroll[0]._id;
    const start = new Date(Date.UTC(year, month - 1, 1));
    const end = new Date(Date.UTC(year, month, 1));
    const current = end > to;
    const revenue = (await (current ? totals(new Date(to.getTime() - 30 * MS_DAY), to) : totals(start, end))).revenue;
    payrollMonth = { year, month, cost: payroll[0].cost, people: payroll[0].people, revenue, current };
  }

  return {
    now: to, days: d, from, branchId: bid ? String(bid) : null,
    totals: { now: cur, before: prev },
    products: { now: productsNow, before: productsBefore },
    branchesSales: { now: branchesNow, before: branchesBefore },
    daily, timing, stockSales, catalog: products,
    expenses: { now: expNow, before: expBefore },
    invoices, customers, shifts, payrollMonth,
    leave: { pending: leavePending, now: leaveNow, soon: leaveSoon },
    projects,
    branchNames: Object.fromEntries(branches.map((b) => [String(b._id), b.name])),
  };
}

// ── the rules ────────────────────────────────────────────────────────────────

function analyse(data) {
  const now = new Date(data.now);
  const findings = [];
  const add = (f) => findings.push(f);
  const branchName = (id) => (id ? data.branchNames[String(id)] || 'Unknown branch' : 'No branch');
  const cost = new Map(data.catalog.map((p) => [String(p._id), p.cost_price || 0]));

  // ── sales and profit ───────────────────────────────────────────────────────
  const T = data.totals.now; const P = data.totals.before;
  const revenueChange = pct(T.revenue, P.revenue);
  const sold = data.products.now.map((p) => {
    const c = cost.get(String(p._id)) || 0;
    const cogs = c * Math.max(0, p.units);
    return { id: String(p._id), name: p.name, units: p.units, revenue: round(p.revenue), cost_known: c > 0, cogs, profit: c > 0 ? round(p.revenue - cogs) : null, margin: c > 0 && p.revenue ? round(((p.revenue - cogs) / p.revenue) * 100, 1) : null, unit_price: p.units ? p.revenue / p.units : 0, unit_cost: c };
  }).sort((a, b) => b.revenue - a.revenue);
  const costed = sold.filter((s) => s.cost_known);
  const costedRevenue = costed.reduce((s, p) => s + p.revenue, 0);
  const cogs = costed.reduce((s, p) => s + p.cogs, 0);
  const grossProfit = costedRevenue - cogs;
  const margin = costedRevenue ? round((grossProfit / costedRevenue) * 100, 1) : null;
  const expensesNow = data.expenses.now.reduce((s, e) => s + e.amount, 0);
  const expensesBefore = data.expenses.before.reduce((s, e) => s + e.amount, 0);
  const net = T.revenue - cogs - expensesNow;
  const period = `the last ${data.days} days`;

  if (!T.orders && !P.orders) {
    add({ id: 'no_sales', area: 'sales', severity: 'info', title: 'No sales recorded yet', detail: `There are no paid sales in ${period} or the ${data.days} days before. Findings appear as sales come in.`, action: { label: 'Open POS', href: '/pos' } });
  } else if (revenueChange === null) {
    add({ id: 'revenue_first', area: 'sales', severity: 'good', title: `${money(T.revenue)} in sales`, detail: `Your first sales in this window: ${plural(T.orders, 'order')}. There is nothing earlier to compare with yet.`, action: { label: 'Sales report', href: '/reports' } });
  } else if (revenueChange <= RULES.revenueDown) {
    add({ id: 'revenue_down', area: 'sales', severity: revenueChange <= RULES.revenueCrash ? 'critical' : 'warning', title: `Sales are down ${Math.abs(revenueChange)}%`, detail: `${money(T.revenue)} in ${period}, against ${money(P.revenue)} the ${data.days} days before. Orders went from ${P.orders} to ${T.orders}.`, action: { label: 'See what sold less', href: '#sales' } });
  } else if (revenueChange >= RULES.revenueUp) {
    add({ id: 'revenue_up', area: 'sales', severity: 'good', title: `Sales are up ${revenueChange}%`, detail: `${money(T.revenue)} in ${period}, against ${money(P.revenue)} before. Orders went from ${P.orders} to ${T.orders}.`, action: { label: 'See what sold', href: '#sales' } });
  } else {
    add({ id: 'revenue_flat', area: 'sales', severity: 'info', title: `Sales are steady (${revenueChange > 0 ? '+' : ''}${revenueChange}%)`, detail: `${money(T.revenue)} in ${period}, against ${money(P.revenue)} before.`, action: { label: 'Sales report', href: '/reports' } });
  }

  const belowCost = sold.filter((s) => s.cost_known && s.units > 0 && s.unit_price < s.unit_cost);
  if (belowCost.length) {
    add({ id: 'below_cost', area: 'sales', severity: 'critical', title: `${plural(belowCost.length, 'product')} sold below cost`, detail: `${list(belowCost.map((s) => `${s.name} (sold at ${money(s.unit_price)}, costs ${money(s.unit_cost)})`))}. Each sale loses money. Check the price or the cost on file.`, action: { label: 'Fix prices', href: '/inventory' } });
  }
  if (margin !== null && margin < RULES.lowMargin && costedRevenue > 0) {
    add({ id: 'low_margin', area: 'sales', severity: 'warning', title: `Gross margin is thin at ${margin}%`, detail: `After what the goods cost you, ${money(grossProfit)} is left from ${money(costedRevenue)} of sales. Look at prices, discounts or supplier costs.`, action: { label: 'Review prices', href: '/inventory' } });
  }
  const uncosted = sold.filter((s) => !s.cost_known && s.revenue > 0);
  if (uncosted.length) {
    const share = T.revenue ? Math.round((uncosted.reduce((s, p) => s + p.revenue, 0) / T.revenue) * 100) : 0;
    add({ id: 'missing_cost', area: 'sales', severity: 'info', title: `No cost price on ${plural(uncosted.length, 'product')} that sold`, detail: `${list(uncosted.map((s) => s.name))} (${share}% of sales). Without a cost price, profit and margin leave them out.`, action: { label: 'Add cost prices', href: '/inventory' } });
  }
  if (sold[0] && T.revenue) {
    const top = sold[0];
    add({ id: 'top_product', area: 'sales', severity: 'good', title: `${top.name} is your best seller`, detail: `${money(top.revenue)} from ${top.units} sold, ${Math.round((top.revenue / T.revenue) * 100)}% of all sales${top.margin !== null ? ` at a ${top.margin}% margin` : ''}. Keep it in stock.`, action: { label: 'Check its stock', href: '/inventory' } });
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
    add({ id: 'best_branch', area: 'sales', severity: 'good', title: `${best.name} brings in the most`, detail: `${money(best.revenue)}, ${best.share}% of sales${best.change !== null ? `, ${best.change >= 0 ? 'up' : 'down'} ${Math.abs(best.change)}%` : ''}.`, action: { label: 'Compare branches', href: '#sales' } });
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
    add({ id: 'forecast', area: 'sales', severity: 'info', title: `About ${money(forecast.next_30)} expected in the next 30 days`, detail: `If the trend of the last ${forecast.based_on} days holds, between ${money(forecast.low)} and ${money(forecast.high)}. Daily sales are ${forecast.trend_pct >= 0 ? 'rising' : 'falling'} ${Math.abs(forecast.trend_pct)}% a month.`, action: { label: 'See the trend', href: '#sales' } });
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
  for (const p of data.catalog) {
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
    add({ id: 'out_of_stock', area: 'stock', severity: 'critical', title: `${plural(out.length, 'selling item')} out of stock`, detail: `${list(out.map((r) => `${r.name} at ${r.where}`))}. ${out.length === 1 ? 'It was' : 'Between them they were'} selling ${round(out.reduce((s, r) => s + r.per_day, 0), 1)} a day, so every day out is lost sales.`, action: { label: 'Order now', href: '/procurement' } });
  }
  if (soon.length) {
    const urgent = soon.filter((r) => r.days_left < RULES.almostOut);
    add({ id: 'running_out', area: 'stock', severity: urgent.length ? 'critical' : 'warning', title: `${plural(soon.length, 'item')} will run out within ${RULES.runningOut} days`, detail: `${list(soon.map((r) => `${r.name} (${r.days_left} ${r.days_left === 1 ? 'day' : 'days'} left at ${r.where})`))}. The list below says how much to reorder for ${RULES.coverDays} days.`, action: { label: 'Raise a purchase order', href: '/procurement' } });
  }
  if (dead.length) {
    const tied = dead.reduce((s, d) => s + d.value, 0);
    add({ id: 'dead_stock', area: 'stock', severity: 'warning', title: `${money(tied)} tied up in stock that is not selling`, detail: `${plural(dead.length, 'item')} unsold for ${RULES.deadDays}+ days, led by ${list(dead.map((d) => d.name))}. Consider a discount, a bundle or moving it to another branch.`, action: { label: 'See dead stock', href: '#stock' } });
  }
  if (!out.length && !soon.length && places.some((x) => x.units > 0)) {
    add({ id: 'stock_ok', area: 'stock', severity: 'good', title: 'Stock covers the next two weeks', detail: `Nothing that is selling will run out in the next ${RULES.runningOut} days at the current rate.`, action: { label: 'Inventory', href: '/inventory' } });
  }

  // ── money and customers ────────────────────────────────────────────────────
  if (T.revenue || expensesNow) {
    if (net < 0) {
      add({ id: 'losing_money', area: 'money', severity: 'critical', title: `Spending more than you earn: ${money(net)}`, detail: `${money(T.revenue)} in sales, less ${money(cogs)} for the goods and ${money(expensesNow)} in expenses${uncosted.length ? ' (products without a cost price count as free here)' : ''}.`, action: { label: 'See expenses', href: '/payment-logs?view=expenses' } });
    } else if (T.revenue) {
      add({ id: 'profit', area: 'money', severity: 'good', title: `${money(net)} left after costs`, detail: `${money(T.revenue)} in sales, less ${money(cogs)} for the goods and ${money(expensesNow)} in expenses.`, action: { label: 'Profit and loss', href: '/accounting/pl' } });
    }
  }
  const expenseChange = pct(expensesNow, expensesBefore);
  if (expenseChange !== null && expenseChange - (revenueChange ?? 0) >= RULES.expenseGap && expensesNow > 0) {
    add({ id: 'expenses_outpacing', area: 'money', severity: 'warning', title: `Expenses grew ${expenseChange}%, faster than sales`, detail: `Expenses ${money(expensesBefore)} → ${money(expensesNow)} while sales moved ${revenueChange ?? 0}%. If this continues, profit shrinks.`, action: { label: 'See expenses', href: '/payment-logs?view=expenses' } });
  }
  const categories = data.expenses.now.map((e) => {
    const was = data.expenses.before.find((x) => x._id === e._id)?.amount || 0;
    return { category: e._id, now: round(e.amount), before: round(was), change: pct(e.amount, was) };
  }).sort((a, b) => b.now - a.now);
  const jumps = categories.filter((c) => c.before > 0 && c.change >= RULES.categoryJump && c.now - c.before >= expensesNow * RULES.categoryShare);
  if (jumps.length) {
    add({ id: 'expense_jump', area: 'money', severity: 'warning', title: `${list(jumps.map((c) => c.category))} spending jumped`, detail: jumps.map((c) => `${c.category}: ${money(c.before)} → ${money(c.now)} (+${c.change}%)`).join('. ') + '.', action: { label: 'See expenses', href: '/payment-logs?view=expenses' } });
  }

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
  const overdueTotal = slowPayers.reduce((s, o) => s + o.amount, 0);
  if (overdue.length) {
    add({ id: 'overdue', area: 'money', severity: overdueTotal >= T.revenue * RULES.overdueShare ? 'critical' : 'warning', title: `${money(overdueTotal)} overdue from ${plural(slowPayers.length, 'customer')}`, detail: `${list(slowPayers.map((o) => `${o.name} ${money(o.amount)}, ${o.days_late} days late`))}. Chase the biggest first.`, action: { label: 'Accounts receivable', href: '/accounting/ar' } });
  }

  const lapsed = data.customers.filter((c) => c.orders >= 2).map((c) => {
    const gap = (new Date(c.last) - new Date(c.first)) / MS_DAY / (c.orders - 1);
    const since = Math.floor((now - new Date(c.last)) / MS_DAY);
    return { name: c.name || 'Unnamed customer', orders: c.orders, spend: round(c.spend), last_order: c.last, days_since: since, usual_gap: Math.round(gap) };
  }).filter((c) => c.days_since >= Math.max(RULES.lapsedMinDays, 2 * c.usual_gap)).sort((a, b) => b.spend - a.spend);
  if (lapsed.length) {
    add({ id: 'lapsed_customers', area: 'money', severity: 'warning', title: `${plural(lapsed.length, 'regular customer')} stopped buying`, detail: `${list(lapsed.map((c) => `${c.name} (${c.days_since} days since their last order)`))}. Together they spent ${money(lapsed.reduce((s, c) => s + c.spend, 0))} in the past year. A call or an offer may bring them back.`, action: { label: 'Open customers', href: '/crm' } });
  }
  const known = data.customers.length;
  const repeat = data.customers.filter((c) => c.orders >= 2).length;
  const repeatRate = known ? Math.round((repeat / known) * 100) : null;
  if (known >= 10) {
    add({ id: 'repeat_rate', area: 'money', severity: repeatRate >= 30 ? 'good' : 'info', title: `${repeatRate}% of customers come back`, detail: `${repeat} of ${known} named customers in the past year bought more than once.${repeatRate < 30 ? ' Collecting phone numbers at the till and following up can raise this.' : ''}`, action: { label: 'Open customers', href: '/crm' } });
  }

  // ── staff and operations ───────────────────────────────────────────────────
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
    add({ id: 'payroll_heavy', area: 'staff', severity: payrollPct >= RULES.payrollCritical ? 'critical' : 'warning', title: `Payroll is ${payrollPct}% of ${against}`, detail: `${MONTHS[pm.month - 1]}'s payroll of ${money(pm.cost)} for ${plural(pm.people, 'person', 'people')}, against ${money(pm.revenue)} in sales. Above about ${RULES.payrollHigh}%, there is little left for stock and running costs.`, action: { label: 'Payroll', href: '/hr/payroll' } });
  }
  if (data.leave.pending) {
    add({ id: 'leave_waiting', area: 'staff', severity: 'info', title: `${plural(data.leave.pending, 'leave request')} waiting for a decision`, detail: `${data.leave.now} on leave today, ${data.leave.soon} starting in the next two weeks. Decide early so shifts can be planned.`, action: { label: 'Leave requests', href: '/hr/leave' } });
  }
  const projectRows = [];
  for (const pr of data.projects) {
    const end = pr.planned_end_date ? new Date(pr.planned_end_date) : null;
    const start = pr.start_date ? new Date(pr.start_date) : null;
    const progress = pr.progress_pct || 0;
    if (end && end < now) {
      projectRows.push({ code: pr.code, name: pr.name, issue: 'late', days_late: Math.floor((now - end) / MS_DAY), progress, expected: 100 });
    } else if (end && start && end > start && start < now) {
      const expected = Math.round(((now - start) / (end - start)) * 100);
      if (expected - progress >= RULES.projectBehind) projectRows.push({ code: pr.code, name: pr.name, issue: 'behind', days_late: 0, progress, expected });
    }
  }
  const late = projectRows.filter((r) => r.issue === 'late');
  const behind = projectRows.filter((r) => r.issue === 'behind');
  if (late.length) {
    add({ id: 'projects_late', area: 'staff', severity: 'critical', title: `${plural(late.length, 'project')} past the end date`, detail: `${list(late.map((r) => `${r.code} ${r.name} (${r.days_late} days late, ${r.progress}% done)`))}. Agree a new date with the client.`, action: { label: 'Projects', href: '/projects' } });
  }
  if (behind.length) {
    add({ id: 'projects_behind', area: 'staff', severity: 'warning', title: `${plural(behind.length, 'project')} behind schedule`, detail: `${list(behind.map((r) => `${r.code} ${r.name} (${r.progress}% done, ${r.expected}% of the time used)`))}.`, action: { label: 'Projects', href: '/projects' } });
  }

  const order = { critical: 0, warning: 1, info: 2, good: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);

  // A daily series for the chart, zero-filled across the period.
  const byDay = new Map(data.daily.map((d) => [d._id, d.revenue]));
  // `before` is the same day of the previous period, `days` earlier.
  const series = [];
  const shift = data.days * MS_DAY;
  for (let t = new Date(data.from).getTime() + MS_DAY; t <= now.getTime() + 1; t += MS_DAY) {
    const k = dayKey(t);
    series.push({ date: k, revenue: round(byDay.get(k) || 0), before: round(byDay.get(dayKey(t - shift)) || 0) });
  }
  // When people buy: revenue for every weekday and hour of the period.
  const heat = data.timing.map((t) => ({ dow: t._id.dow, hour: t._id.hour, revenue: round(t.revenue), orders: t.orders }));

  return {
    headline: {
      revenue: round(T.revenue), revenue_change: revenueChange,
      orders: T.orders, orders_change: pct(T.orders, P.orders),
      avg_order: T.orders ? round(T.revenue / T.orders) : 0,
      gross_profit: round(grossProfit), margin,
      expenses: round(expensesNow), expenses_change: expenseChange,
      net: round(net),
    },
    counts: Object.fromEntries(Object.keys(order).map((k) => [k, findings.filter((f) => f.severity === k).length])),
    findings,
    sections: {
      sales: {
        daily: series,
        top_products: sold.slice(0, 10).map(({ id, name, units, revenue, profit, margin: m }) => ({ id, name, units, revenue, profit, margin: m })),
        falling,
        by_branch: branchRows,
        by_day: dow.map((v, i) => ({ day: DOW[i], revenue: round(v) })),
        by_hour: hours.map((v, h) => ({ hour: h, label: hourLabel(h), revenue: round(v) })),
        heat,
        forecast,
        refund_rate: refundRate,
        discount_rate: discountRate,
      },
      stock: { running_out: runningOut.slice(0, 25), dead: dead.slice(0, 25), stock_value: round(stockValue), items: places.length },
      money: {
        sales: round(T.revenue), goods: round(cogs), expenses: round(expensesNow), net: round(net),
        expense_categories: categories,
        overdue: { total: round(overdueTotal), invoices: overdue.length, customers: slowPayers.slice(0, 10) },
        lapsed_customers: lapsed.slice(0, 10),
        repeat_rate: repeatRate, customers: known,
      },
      staff: {
        cashiers,
        payroll: pm ? { month: `${MONTHS[pm.month - 1]} ${pm.year}`, cost: round(pm.cost), people: pm.people, revenue: round(pm.revenue), pct: payrollPct, against: pm.current ? 'Last 30 days of sales' : 'Sales that month' } : null,
        leave: data.leave,
        projects: projectRows,
      },
    },
  };
}

/** Least-squares line through daily sales; the next 30 days on that line, with a rough range. */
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

module.exports = { analyseBusiness, gather, analyse, forecastNext30, RULES, PERIODS };
