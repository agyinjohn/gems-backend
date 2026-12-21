// Business analysis rules, on prepared figures: each rule fires when it should
// and stays quiet when it should not.
process.env.JWT_SECRET = 'test-secret'; process.env.NODE_ENV = 'test';
const { analyse, forecastNext30 } = require('../src/services/insightsService');

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) pass++; else fail++; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra); };

const NOW = new Date('2026-12-21T12:00:00Z');
const DAY = 86400000;
const ago = (d) => new Date(NOW.getTime() - d * DAY);
const B1 = 'b1'; const B2 = 'b2';

function base(over = {}) {
  return {
    now: NOW, days: 30, from: ago(30), branchId: null,
    totals: { now: { revenue: 10000, orders: 100, refunds: 0, discounts: 0 }, before: { revenue: 10000, orders: 100, refunds: 0, discounts: 0 } },
    products: { now: [], before: [] },
    branchesSales: { now: [], before: [] },
    daily: [], timing: [], stockSales: [], catalog: [],
    expenses: { now: [], before: [] },
    invoices: [], customers: [], shifts: [], payrollMonth: null,
    leave: { pending: 0, now: 0, soon: 0 }, projects: [],
    branchNames: { [B1]: 'Main', [B2]: 'East' },
    ...over,
  };
}
const ids = (r) => r.findings.map((f) => f.id);
const find = (r, id) => r.findings.find((f) => f.id === id);

// ── sales ──
let r = analyse(base({ totals: { now: { revenue: 6000, orders: 60, refunds: 0, discounts: 0 }, before: { revenue: 10000, orders: 100, refunds: 0, discounts: 0 } } }));
ok('sales down 40%: critical', find(r, 'revenue_down')?.severity === 'critical' && /40%/.test(find(r, 'revenue_down').title), JSON.stringify(find(r, 'revenue_down')));
r = analyse(base({ totals: { now: { revenue: 8500, orders: 90, refunds: 0, discounts: 0 }, before: { revenue: 10000, orders: 100, refunds: 0, discounts: 0 } } }));
ok('sales down 15%: warning', find(r, 'revenue_down')?.severity === 'warning');
r = analyse(base({ totals: { now: { revenue: 12000, orders: 110, refunds: 0, discounts: 0 }, before: { revenue: 10000, orders: 100, refunds: 0, discounts: 0 } } }));
ok('sales up 20%: good', find(r, 'revenue_up')?.severity === 'good');
r = analyse(base());
ok('flat sales: info only', find(r, 'revenue_flat')?.severity === 'info' && !ids(r).includes('revenue_down'));
r = analyse(base({ totals: { now: { revenue: 0, orders: 0, refunds: 0, discounts: 0 }, before: { revenue: 0, orders: 0, refunds: 0, discounts: 0 } } }));
ok('no sales at all: one gentle note', ids(r).includes('no_sales') && !r.findings.some((f) => f.severity === 'critical'));

const catalog = [
  { _id: 'p1', name: 'Rice', cost_price: 90, price: 120, stock_qty: 0, branch_stock: [], createdAt: ago(200) },
  { _id: 'p2', name: 'Oil', cost_price: 40, price: 30, stock_qty: 100, branch_stock: [], createdAt: ago(200) },
  { _id: 'p3', name: 'Soap', cost_price: 0, price: 10, stock_qty: 100, branch_stock: [], createdAt: ago(200) },
];
r = analyse(base({
  catalog,
  products: {
    now: [{ _id: 'p1', name: 'Rice', units: 50, revenue: 6000 }, { _id: 'p2', name: 'Oil', units: 100, revenue: 3000 }, { _id: 'p3', name: 'Soap', units: 100, revenue: 1000 }],
    before: [{ _id: 'p1', name: 'Rice', units: 50, revenue: 6000 }, { _id: 'p2', name: 'Oil', units: 100, revenue: 3000 }, { _id: 'p3', name: 'Soap', units: 200, revenue: 2000 }],
  },
}));
ok('oil sold below cost: critical, names it', find(r, 'below_cost')?.severity === 'critical' && /Oil/.test(find(r, 'below_cost').detail) && !/Rice/.test(find(r, 'below_cost').detail));
ok('gross profit uses only costed products', r.headline.gross_profit === (6000 - 4500) + (3000 - 4000), String(r.headline.gross_profit));
ok('margin is thin: warning', find(r, 'low_margin')?.severity === 'warning' && r.headline.margin === 5.6, String(r.headline.margin));
ok('soap has no cost price: noted', /Soap/.test(find(r, 'missing_cost')?.detail || ''));
ok('rice is the best seller', /Rice/.test(find(r, 'top_product')?.title || ''));
ok('soap halved: slowing down', /Soap/.test(find(r, 'products_falling')?.detail || '') && !/Rice/.test(find(r, 'products_falling')?.detail || ''));
ok('top products listed with profit', r.sections.sales.top_products[0].name === 'Rice' && r.sections.sales.top_products[0].profit === 1500);

r = analyse(base({ totals: { now: { revenue: 10000, orders: 100, refunds: 800, discounts: 1500 }, before: { revenue: 10000, orders: 100, refunds: 0, discounts: 0 } } }));
ok('refunds at 8%: warning', ids(r).includes('refunds_high'));
ok('discounts at 13%: warning', ids(r).includes('discounts_high'));

r = analyse(base({ branchesSales: { now: [{ _id: B1, revenue: 7000, orders: 70 }, { _id: B2, revenue: 3000, orders: 30 }], before: [{ _id: B1, revenue: 5000, orders: 50 }, { _id: B2, revenue: 5000, orders: 50 }] } }));
ok('best branch named', /Main/.test(find(r, 'best_branch')?.title || ''));
ok('East fell 40%: warning', /East/.test(find(r, 'branch_falling')?.title || ''));

r = analyse(base({ timing: [{ _id: { dow: 5, hour: 17 }, revenue: 5000, orders: 50 }, { _id: { dow: 1, hour: 9 }, revenue: 100, orders: 5 }, { _id: { dow: 2, hour: 10 }, revenue: 300, orders: 5 }, { _id: { dow: 3, hour: 10 }, revenue: 300, orders: 5 }, { _id: { dow: 4, hour: 10 }, revenue: 300, orders: 5 }, { _id: { dow: 6, hour: 10 }, revenue: 300, orders: 5 }, { _id: { dow: 0, hour: 10 }, revenue: 50, orders: 5 }] }));
ok('busiest: Fridays, 5pm', /Fridays and 5pm to 6pm/.test(find(r, 'busy_times')?.title || ''), find(r, 'busy_times')?.title);
ok('quietest day named', /Sunday is the quietest/.test(find(r, 'busy_times')?.detail || ''));

// ── forecast ──
const rising = []; for (let i = 0; i < 60; i++) rising.push({ _id: new Date(NOW.getTime() - (59 - i) * DAY).toISOString().slice(0, 10), revenue: 100 + i * 2 });
const f = forecastNext30(rising, NOW);
ok('forecast follows a rising line', f && f.next_30 > 30 * 218 && f.next_30 < 30 * 252 && f.trend_pct > 0, JSON.stringify(f));
ok('forecast range around it', f.low <= f.next_30 && f.high >= f.next_30);
ok('no forecast on under two weeks of history', forecastNext30(rising.slice(-10), NOW) === null);
ok('forecast charts the days it learnt from, with the fitted line', f.history.length === 60 && f.history.at(-1).revenue === 218 && Math.abs(f.history.at(-1).trend - 218) < 1);
ok('…and 30 days ahead, each inside its range', f.ahead.length === 30 && f.ahead.every((d) => d.low <= d.trend && d.trend <= d.high) && f.ahead[0].date > f.history.at(-1).date);
ok('the 30 days ahead add up to the forecast', Math.abs(f.ahead.reduce((s, d) => s + d.trend, 0) - f.next_30) < 1);
ok('the weekday-and-hour grid is passed through', r.sections.sales.heat.length === 7 && r.sections.sales.heat.some((h) => h.dow === 5 && h.hour === 17 && h.revenue === 5000 && h.orders === 50));

// ── stock ──
r = analyse(base({
  catalog: [
    { _id: 'r', name: 'Rice', cost_price: 90, stock_qty: 0, branch_stock: [{ branch_id: B1, qty: 6 }, { branch_id: B2, qty: 0 }], createdAt: ago(200) },
    { _id: 'o', name: 'Oil', cost_price: 20, stock_qty: 500, branch_stock: [], createdAt: ago(200) },
    { _id: 'n', name: 'New jam', cost_price: 20, stock_qty: 50, branch_stock: [], createdAt: ago(10) },
    { _id: 's', name: 'Salt', cost_price: 5, stock_qty: 100, branch_stock: [], createdAt: ago(200) },
  ],
  stockSales: [
    { _id: { p: 'r', b: B1 }, units: 60, last: ago(1) },
    { _id: { p: 'r', b: B2 }, units: 30, last: ago(3) },
    { _id: { p: 's', b: B1 }, units: 30, last: ago(1) },
    { _id: { p: 'o', b: B1 }, units: 0, last: ago(100) },
  ],
}));
const ro = r.sections.stock.running_out;
ok('rice at East out of stock while selling: critical', /Rice at East/.test(find(r, 'out_of_stock')?.detail || ''));
ok('rice at Main: 3 days left, critical', ro.find((x) => x.where === 'Main')?.days_left === 3 && find(r, 'running_out')?.severity === 'critical');
ok('reorder enough for 30 days', ro.find((x) => x.where === 'Main')?.reorder_qty === 54, JSON.stringify(ro));
ok('salt has 100 days of cover: not flagged', !ro.some((x) => x.name === 'Salt'));
ok('oil unsold 100 days: dead stock worth 10,000', r.sections.stock.dead[0]?.name === 'Oil' && r.sections.stock.dead[0].value === 10000);
ok('a new product is not dead stock', !r.sections.stock.dead.some((x) => x.name === 'New jam'));
r = analyse(base({ branchId: B1, catalog: [{ _id: 'r', name: 'Rice', cost_price: 90, branch_stock: [{ branch_id: B1, qty: 100 }, { branch_id: B2, qty: 0 }], createdAt: ago(200) }], stockSales: [{ _id: { p: 'r', b: B1 }, units: 30, last: ago(1) }, { _id: { p: 'r', b: B2 }, units: 30, last: ago(1) }] }));
ok('branch view: East\'s stock-out not shown', !ids(r).includes('out_of_stock') && ids(r).includes('stock_ok'));

// ── money ──
r = analyse(base({ expenses: { now: [{ _id: 'Rent', amount: 3000 }, { _id: 'Fuel', amount: 9000 }], before: [{ _id: 'Rent', amount: 3000 }, { _id: 'Fuel', amount: 2000 }] } }));
ok('spending more than earning: critical', find(r, 'losing_money')?.severity === 'critical' && r.headline.net === -2000);
ok('expenses outpacing sales: warning', ids(r).includes('expenses_outpacing'));
ok('fuel jumped, rent did not', /Fuel/.test(find(r, 'expense_jump')?.title || '') && !/Rent/.test(find(r, 'expense_jump')?.title || ''));
r = analyse(base());
ok('healthy period: profit shown as good', find(r, 'profit')?.severity === 'good');

r = analyse(base({ invoices: [
  { customer_id: 'c1', customer_name: 'Ama', amount_due: 1500, due_date: ago(20) },
  { customer_id: 'c1', customer_name: 'Ama', amount_due: 1000, due_date: ago(5) },
  { customer_id: 'c2', customer_name: 'Kojo', amount_due: 200, due_date: ago(2) },
  { customer_id: 'c3', customer_name: 'Yaw', amount_due: 9999, due_date: new Date(NOW.getTime() + 5 * DAY) },
] }));
ok('overdue: 2,700 from 2 customers, not-yet-due left out', r.sections.money.overdue.total === 2700 && r.sections.money.overdue.customers.length === 2);
ok('biggest debtor first, with days late', r.sections.money.overdue.customers[0].name === 'Ama' && r.sections.money.overdue.customers[0].days_late === 20);
ok('overdue 27% of sales: critical', find(r, 'overdue')?.severity === 'critical');

const customers = [
  { _id: 'a', name: 'Regular Efua', orders: 12, spend: 5000, first: ago(300), last: ago(80) },  // every ~20 days, gone 80
  { _id: 'b', name: 'Monthly Kwame', orders: 6, spend: 900, first: ago(200), last: ago(40) },   // every ~32 days, 40 is normal
  { _id: 'c', name: 'Once', orders: 1, spend: 50, first: ago(200), last: ago(200) },
];
for (let i = 0; i < 9; i++) customers.push({ _id: `x${i}`, name: `X${i}`, orders: 1, spend: 10, first: ago(10), last: ago(10) });
r = analyse(base({ customers }));
ok('regular who stopped is flagged', /Regular Efua/.test(find(r, 'lapsed_customers')?.detail || ''));
ok('monthly buyer on schedule is not', !/Kwame/.test(find(r, 'lapsed_customers')?.detail || ''));
ok('repeat rate worked out', r.sections.money.repeat_rate === 17, String(r.sections.money.repeat_rate));

// ── staff ──
r = analyse(base({ shifts: [
  { opened_by: 'u1', cashier_name: 'Abena', sales_total: 3000, cash_variance: -30 },
  { opened_by: 'u1', cashier_name: 'Abena', sales_total: 2000, cash_variance: -25 },
  { opened_by: 'u2', cashier_name: 'Kofi', sales_total: 6000, cash_variance: 0.5 },
  { opened_by: 'u2', cashier_name: 'Kofi', sales_total: 4000, cash_variance: 10 },
] }));
ok('repeated shortages flagged for Abena only', /Abena/.test(find(r, 'cash_shortages')?.detail || '') && !/Kofi/.test(find(r, 'cash_shortages')?.detail || ''));
ok('top cashier: Kofi', /Kofi/.test(find(r, 'top_cashier')?.title || ''));
ok('per-shift figure', r.sections.staff.cashiers[0].per_shift === 5000);

r = analyse(base({ payrollMonth: { year: 2026, month: 11, cost: 6500, people: 5, revenue: 10000 } }));
ok('payroll 65% of sales: critical', find(r, 'payroll_heavy')?.severity === 'critical' && /November's sales/.test(find(r, 'payroll_heavy').title));
r = analyse(base({ payrollMonth: { year: 2026, month: 12, cost: 6500, people: 5, revenue: 10000, current: true } }));
ok('this month\'s payroll is weighed against the last 30 days', /the last 30 days of sales/.test(find(r, 'payroll_heavy')?.title || '') && r.sections.staff.payroll.against === 'Last 30 days of sales');
r = analyse(base({ payrollMonth: { year: 2026, month: 11, cost: 2000, people: 5, revenue: 10000 } }));
ok('payroll 20%: not flagged', !ids(r).includes('payroll_heavy'));

r = analyse(base({ leave: { pending: 2, now: 1, soon: 0 }, projects: [
  { code: 'P1', name: 'Warehouse', start_date: ago(100), planned_end_date: ago(10), progress_pct: 80 },
  { code: 'P2', name: 'Shop fit', start_date: ago(50), planned_end_date: new Date(NOW.getTime() + 50 * DAY), progress_pct: 10 },
  { code: 'P3', name: 'Website', start_date: ago(50), planned_end_date: new Date(NOW.getTime() + 50 * DAY), progress_pct: 45 },
] }));
ok('late project: critical', /P1/.test(find(r, 'projects_late')?.detail || '') && find(r, 'projects_late').severity === 'critical');
ok('behind schedule: P2 not P3', /P2/.test(find(r, 'projects_behind')?.detail || '') && !/P3/.test(find(r, 'projects_behind')?.detail || ''));
ok('leave waiting noted', ids(r).includes('leave_waiting'));

// ── shape ──
ok('most serious first', r.findings[0].severity === 'critical');
ok('every finding says where to act', r.findings.every((x) => x.action?.href && x.title && x.detail && x.area));
ok('daily series covers the period', analyse(base()).sections.sales.daily.length === 30);
{
  const k = (n) => new Date(NOW.getTime() - n * DAY).toISOString().slice(0, 10);
  const d = analyse(base({ daily: [{ _id: k(0), revenue: 70 }, { _id: k(30), revenue: 40 }] })).sections.sales.daily;
  ok('each day carries the same day of the previous period', d.at(-1).revenue === 70 && d.at(-1).before === 40, JSON.stringify(d.at(-1)));
}

// ── money in, wherever it is earned ──
{
  const inc = (rows) => rows.map(([source, amount]) => ({ source, amount, count: 1 }));
  r = analyse(base({ income: { now: inc([['pos', 4000], ['job', 3000], ['project', 2000], ['service', 1000]]), before: inc([['pos', 5000], ['job', 1000]]) } }));
  ok('takings count orders, invoices and recorded money', r.headline.revenue === 10000 && r.sections.income.by_source.length === 4, JSON.stringify(r.headline));
  ok('…compared with the period before: +66.7%', r.headline.revenue_change === 66.7 && find(r, 'revenue_up'));
  ok('each source labelled, biggest first, with its share', r.sections.income.by_source[0].label === 'Till' && r.sections.income.by_source[0].share === 40 && r.sections.income.by_source.find((x) => x.source === 'job').label === 'Job invoices');
  r = analyse(base({ totals: { now: { revenue: 0, orders: 0, refunds: 0, discounts: 0 }, before: { revenue: 0, orders: 0, refunds: 0, discounts: 0 } }, income: { now: inc([['invoice', 5000]]), before: inc([['invoice', 5000]]) } }));
  ok('a business that only invoices is not told it has no sales', !ids(r).includes('no_sales') && r.headline.revenue === 5000);
}

// ── money out ──
{
  const { payrollFor } = require('../src/services/insightsService');
  const nov = { year: 2026, month: 11, cost: 3000 };
  ok('payroll spread over its days: 10 of November\'s 30', Math.round(payrollFor([nov], new Date('2026-11-21T00:00:00Z'), new Date('2026-12-01T00:00:00Z'))) === 1000);
  ok('…and none outside it', payrollFor([nov], new Date('2026-12-01T00:00:00Z'), NOW) === 0);
  r = analyse(base({ expenses: { now: [{ _id: 'Rent', amount: 1000 }], before: [] }, bills: { now: { amount: 500, count: 1 }, before: { amount: 0, count: 0 } }, payrollMonths: [{ year: 2026, month: 12, cost: 3100 }, { year: 2026, month: 11, cost: 3000 }] }));
  // 21 Nov 12:00 to 21 Dec 12:00: 9.5 days of November and 20.5 of December.
  ok('net takes off expenses, bills and the period\'s pay', r.headline.net === 10000 - 1000 - 500 - 950 - 2050, String(r.headline.net));
  ok('bills and payroll listed among costs', ['Supplier bills', 'Payroll'].every((c) => r.sections.money.expense_categories.some((x) => x.category === c)));
}

// ── what sold: services and bundles ──
{
  const cat = [
    { _id: 's1', name: 'Logo design', item_type: 'service', cost_price: 500, price: 1000 },
    { _id: 'p1', name: 'Rice', cost_price: 30, price: 50, stock_qty: 10, createdAt: ago(10) },
    { _id: 'p2', name: 'Oil', cost_price: 10, price: 20, stock_qty: 10, createdAt: ago(10) },
    { _id: 'b1', name: 'Pack', item_type: 'bundle', cost_price: 0, price: 150, bundle_items: [{ product_id: 'p1', quantity: 2 }, { product_id: 'p2', quantity: 1 }] },
  ];
  r = analyse(base({ catalog: cat, products: { now: [{ _id: 's1', name: 'Logo design', units: 2, revenue: 2000 }, { _id: 'b1', name: 'Pack', units: 10, revenue: 1500 }], before: [] } }));
  const tp = Object.fromEntries(r.sections.sales.top_products.map((x) => [x.name, x]));
  ok('a service costs nothing: all profit, not missing a cost', tp['Logo design'].profit === 2000 && !/Logo/.test(find(r, 'missing_cost')?.detail || ''));
  ok('a bundle costs its parts: 10 × 70', tp.Pack.profit === 800, JSON.stringify(tp.Pack));
  ok('services and bundles are not stock to run out of', r.sections.stock.items === 2);
}

// ── stock written off ──
r = analyse(base({ catalog: [{ _id: 'p1', name: 'Milk', cost_price: 20, price: 30, stock_qty: 5, createdAt: ago(10) }], losses: [{ _id: 'p1', qty: 15, notes: ['expired'] }] }));
ok('300 of milk written off: flagged with the reason', find(r, 'stock_losses')?.severity === 'warning' && r.sections.stock.losses[0].notes[0] === 'expired' && r.sections.stock.loss_total === 300);
r = analyse(base({ catalog: [{ _id: 'p1', name: 'Milk', cost_price: 20, price: 30, stock_qty: 5, createdAt: ago(10) }], losses: [{ _id: 'p1', qty: 2, notes: [] }] }));
ok('a small write-off is not', !ids(r).includes('stock_losses'));

// ── service work ──
{
  const req = (n, quote, made, decided) => ({ order_number: `SR-${n}`, customer_name: `C${n}`, quote_status: quote, status: 'pending', createdAt: ago(made), updatedAt: ago(decided ?? made) });
  r = analyse(base({
    requests: [req(1, 'accepted', 20, 15), req(2, 'declined', 20, 15), req(3, 'declined', 20, 15), req(4, 'declined', 20, 15), req(5, 'declined', 20, 15), req(6, 'quoted', 3)],
    quotesWaiting: [{ order_number: 'SR-7', customer_name: 'Akosua', createdAt: ago(5) }, { order_number: 'SR-8', customer_name: 'Kweku', createdAt: ago(1) }],
    openJobs: [
      { code: 'J1', title: 'Banners', status: 'done', completed_date: ago(6), items: [{ total: 800 }], createdAt: ago(9) },
      { code: 'J2', title: 'Flyers', status: 'done', completed_date: ago(1), items: [{ total: 300 }], createdAt: ago(3) },
      { code: 'J3', title: 'Repair', status: 'in_progress', due_date: ago(4), items: [], createdAt: ago(10) },
    ],
  }));
  ok('quote acceptance: 1 of 5, warned', r.sections.work.requests.quote_rate === 20 && find(r, 'quotes_declined'));
  ok('Akosua waiting 5 days for a price; Kweku not yet', /Akosua/.test(find(r, 'quotes_waiting')?.detail || '') && !/Kweku/.test(find(r, 'quotes_waiting').detail) && find(r, 'quotes_waiting').severity === 'warning');
  ok('finished job not invoiced after 6 days: 800', /800/.test(find(r, 'jobs_unbilled')?.title || '') && r.sections.work.jobs.unbilled.length === 1);
  ok('a job past its date', /J3/.test(find(r, 'jobs_late')?.detail || ''));
  ok('work shows as a section', r.present.work === true && analyse(base()).present.work === false);
}

// ── projects and contracts ──
{
  const fin = (o) => ({ budget: 100000, forecast_cost: 80000, is_over_budget: false, effective_contract: 150000, margin_to_date: 10000, invoiced: 50000, received: 40000, unbilled: 0, ...o });
  r = analyse(base({ projects: [
    { code: 'P1', name: 'Clinic', start_date: ago(30), planned_end_date: new Date(NOW.getTime() + 60 * DAY), progress_pct: 30, financials: fin({ forecast_cost: 120000, is_over_budget: true }) },
    { code: 'P2', name: 'School', start_date: ago(30), planned_end_date: new Date(NOW.getTime() + 60 * DAY), progress_pct: 30, financials: fin({ unbilled: 25000 }) },
  ] }));
  ok('over budget: critical, with the figures', find(r, 'projects_over_budget')?.severity === 'critical' && /P1/.test(find(r, 'projects_over_budget').detail) && !/P2/.test(find(r, 'projects_over_budget').detail));
  ok('work done not billed', /25,000|25000/.test(find(r, 'projects_unbilled')?.title || ''), find(r, 'projects_unbilled')?.title);
  const ms = (label, amount, due, status = 'pending') => ({ label, amount, due_date: due, status });
  r = analyse(base({ contracts: [
    { contract_number: 'C1', title: 'Cleaning', customer_name: 'Bank', value: 60000, end_date: new Date(NOW.getTime() + 20 * DAY), auto_renew: false, payment_schedule: [ms('Q3', 15000, ago(10)), ms('Q4', 15000, new Date(NOW.getTime() + 5 * DAY)), ms('Q2', 15000, ago(100), 'paid')] },
    { contract_number: 'C2', title: 'Security', value: 30000, end_date: new Date(NOW.getTime() + 20 * DAY), auto_renew: true, payment_schedule: [] },
  ] }));
  ok('contract payment overdue: critical', find(r, 'contract_payments_overdue')?.severity === 'critical' && /Q3/.test(find(r, 'contract_payments_overdue').detail));
  ok('…one coming due', /Q4/.test(find(r, 'contract_payments_due')?.detail || ''));
  ok('ending without auto-renew; the one that renews is not raised', /C1/.test(find(r, 'contracts_ending')?.detail || '') && !/C2/.test(find(r, 'contracts_ending').detail));
}

// ── owed, both ways, and cash ──
r = analyse(base({
  invoices: [
    { customer_name: 'A', amount_due: 100, due_date: new Date(NOW.getTime() + 5 * DAY) },
    { customer_name: 'B', amount_due: 200, due_date: ago(10) },
    { customer_name: 'C', amount_due: 400, due_date: ago(100) },
  ],
  payables: [{ bill_number: 'B1', vendor_name: 'Cement Co', amount_due: 900, due_date: ago(5) }, { bill_number: 'B2', vendor_name: 'Paper Ltd', amount_due: 100, due_date: new Date(NOW.getTime() + 9 * DAY) }],
  supplierOrders: [{ po_number: 'PO-1', total_cost: 500, amount_paid: 200, supplier_id: { name: 'Rice Mill' } }],
}));
const age = Object.fromEntries(r.sections.money.owed_to_you.ageing.map((a) => [a.label, a.amount]));
ok('what customers owe, by how late', age['Not yet due'] === 100 && age['1–30 days late'] === 200 && age['Over 90 days'] === 400 && r.headline.owed_to_you === 700);
ok('what you owe: bills and unpaid goods', r.headline.you_owe === 1300 && r.sections.money.you_owe.items[0].name === 'Cement Co');
ok('late supplier bill flagged, the one not yet due is not', /Cement/.test(find(r, 'bills_overdue')?.detail || '') && !/Paper/.test(find(r, 'bills_overdue').detail));
r = analyse(base({ ledger: { cash: 5000, cash_in_90: 6000, cash_out_90: 15000, vat_due: 800, paye_due: 300, ssnit_due: 0 } }));
ok('cash lasts under 2 months at this rate: 5000 / 3000', find(r, 'cash_runway')?.severity === 'warning' && r.sections.money.cash.runway_months === 1.7, JSON.stringify(r.sections.money.cash));
ok('tax held: VAT and PAYE, not a zero SSNIT', /VAT/.test(find(r, 'taxes_due')?.detail || '') && !/SSNIT/.test(find(r, 'taxes_due').detail) && r.headline.cash === 5000);
r = analyse(base({ ledger: { cash: 50000, cash_in_90: 6000, cash_out_90: 15000, vat_due: 0, paye_due: 0, ssnit_due: 0 } }));
ok('plenty of cash: no warning, no tax note', !ids(r).includes('cash_runway') && !ids(r).includes('taxes_due'));
ok('no ledger, no cash figure', analyse(base()).headline.cash === null && analyse(base()).sections.money.cash === null);

// ── customers ──
{
  const lead = (title, stage, value, ago_, follow) => ({ title, stage, value, updatedAt: ago(ago_), createdAt: ago(60), next_followup: follow });
  r = analyse(base({ leads: [
    lead('Hotel fit-out', 'proposal', 40000, 5, ago(3)), lead('Office', 'new', 1000, 5, new Date(NOW.getTime() + 3 * DAY)),
    lead('W1', 'won', 5000, 10), lead('L1', 'lost', 1, 10), lead('L2', 'lost', 1, 10), lead('L3', 'lost', 1, 10), lead('L4', 'lost', 1, 10), lead('L5', 'lost', 1, 10),
  ] }));
  ok('lead past its follow-up date', /Hotel/.test(find(r, 'leads_followup')?.detail || '') && !/Office/.test(find(r, 'leads_followup').detail));
  ok('1 of 6 closed leads won: warned', r.sections.customers.leads.win_rate === 17 && find(r, 'lead_win_rate')?.severity === 'warning');
  r = analyse(base({ online: [{ _id: 'paid', amount: 2000, count: 10 }, { _id: 'failed', amount: 600, count: 3 }] }));
  ok('600 of online orders never paid', find(r, 'checkouts_unpaid') && r.sections.customers.online.unpaid === 600);
  r = analyse(base({ catalog: [{ _id: 'p1', name: 'Shirt', cost_price: 1, price: 2 }], reviews: [{ product_id: 'p1', rating: 1, customer_name: 'Ama', body: 'Tore' }, { product_id: 'p1', rating: 2 }, { product_id: 'p1', rating: 5 }] }));
  ok('reviews average 2.7: names the product', find(r, 'reviews_low') && /Shirt/.test(find(r, 'reviews_low').detail) && r.sections.customers.reviews.average === 2.7);
}

// ── staff attendance ──
r = analyse(base({ attendance: [{ _id: 'present', days: 80 }, { _id: 'absent', days: 15 }, { _id: 'half_day', days: 10 }] }));
ok('absence 19%: flagged', find(r, 'absence_high') && r.sections.staff.attendance.absence_rate === 19);
r = analyse(base({ attendance: [{ _id: 'present', days: 95 }, { _id: 'absent', days: 5 }] }));
ok('absence 5%: not', !ids(r).includes('absence_high'));
ok('every new finding says where to act', analyse(base({ ledger: { cash: -10, cash_in_90: 0, cash_out_90: 0, vat_due: 0, paye_due: 0, ssnit_due: 0 } })).findings.every((x) => x.action?.href && x.area));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
