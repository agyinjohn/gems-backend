// End-to-end business analysis: the real server and a real MongoDB.
//
// Seeds a business with two branches and a few months of sales, stock,
// expenses, invoices, till shifts, payroll and projects, then reads
// GET /api/insights as each kind of user: what they may see, which branch, and
// whether the findings match the data.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_insights_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 5900 + Math.floor(Math.random() * 90);
const API = `http://127.0.0.1:${PORT}/api`;
// Made up each run: these users live in a throwaway database.
const PASSWORD = `Aa1!${require('crypto').randomBytes(9).toString('hex')}`;
const DAY = 86400000;

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) pass++; else fail++; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(url, token) {
  const res = await fetch(API + url, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

let server; let mongoose;

async function main() {
  mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
  await mongoose.connect(MONGO_URI);
  const M = require(path.join(ROOT, 'src/models'));
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const hash = await bcrypt.hash(PASSWORD, 10);
  const now = Date.now();
  // d days ago at h o'clock UTC (today's hours are kept in the past).
  const today = new Date(now); today.setUTCHours(0, 0, 0, 0);
  const ago = (d, h = 9) => new Date(Math.min(today.getTime() - d * DAY + h * 3600000, now - 60000));

  // ── a business ─────────────────────────────────────────────────────────────
  const tenant = await M.Tenant.create({ business_name: 'Ama Mart', slug: `ama-${now}`, email: `owner-${now}@e2e-ama.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99, max_branches: 99 });
  const T = tenant._id;
  const [main, east] = await M.Branch.create([{ tenant_id: T, name: 'Main', slug: 'main' }, { tenant_id: T, name: 'East', slug: 'east' }]);
  const role = await M.Role.create({ tenant_id: T, name: 'Analyst', permissions: ['pages.v2', 'page:/insights'] });
  const other = await M.Role.create({ tenant_id: T, name: 'Clerk', permissions: ['pages.v2', 'page:/orders'] });
  const mk = (key, r, extra = {}) => M.User.create({ tenant_id: T, name: key, email: `${key}-${now}@e2e-ama.test`, password_hash: hash, role: r, ...extra });
  const users = {
    owner: await mk('owner', 'business_owner'),
    mgrEast: await mk('mgreast', 'branch_manager', { branch_id: east._id }),
    cashier: await mk('cashier', 'sales_staff', { branch_id: main._id }),
    analyst: await mk('analyst', 'custom', { custom_role_id: role._id }),
    clerk: await mk('clerk', 'custom', { custom_role_id: other._id }),
  };

  // ── products ───────────────────────────────────────────────────────────────
  const [rice, oil, soap, fan] = await M.Product.create([
    { tenant_id: T, branch_id: main._id, name: 'Rice 5kg', slug: 'rice', sku: 'R1', price: 120, cost_price: 90, stock_qty: 22, branch_stock: [{ branch_id: main._id, qty: 20 }, { branch_id: east._id, qty: 0 }] },
    { tenant_id: T, branch_id: main._id, name: 'Oil 1L', slug: 'oil', sku: 'O1', price: 30, cost_price: 35, stock_qty: 400 },
    { tenant_id: T, branch_id: main._id, name: 'Soap', slug: 'soap', sku: 'S1', price: 10, cost_price: 0, stock_qty: 300 },
    { tenant_id: T, branch_id: main._id, name: 'Standing fan', slug: 'fan', sku: 'F1', price: 400, cost_price: 300, stock_qty: 15 },
  ]);
  await M.Product.collection.updateMany({ tenant_id: T }, { $set: { createdAt: ago(200) } });

  // ── 90 days of sales: Main busy and growing, East fading, Fridays at 5pm busiest ──
  const orders = [];
  let n = 0;
  const sale = (d, branch, items, extra = {}) => {
    const total = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
    orders.push({
      tenant_id: T, branch_id: branch, order_number: `E2E-${++n}`, source: 'pos', payment_method: 'cash',
      payment_status: 'paid', status: 'completed', subtotal: total, total, refund_amount: 0, discount_amount: 0,
      items: items.map((i) => ({ ...i, total: i.quantity * i.unit_price, refunded_qty: 0 })),
      createdAt: d, updatedAt: d, ...extra,
    });
  };
  for (let d = 89; d >= 0; d--) {
    const date = ago(d);
    const friday = date.getUTCDay() === 5;
    const recent = d < 30;
    // Main: rice every day (3 a day), more lately; oil sold below cost; soap with no cost price.
    sale(ago(d, friday ? 17 : 8 + (d % 9)), main._id, [
      { product_id: rice._id, product_name: rice.name, quantity: recent ? 3 : 2, unit_price: 120 },
      { product_id: oil._id, product_name: oil.name, quantity: 2, unit_price: 30 },
      { product_id: soap._id, product_name: soap.name, quantity: 3, unit_price: 10 },
    ], { customer_id: d % 3 === 0 ? new mongoose.Types.ObjectId('000000000000000000000001') : undefined, customer_name: 'Kofi Regular' });
    if (friday) sale(ago(d, 17), main._id, [{ product_id: rice._id, product_name: rice.name, quantity: 4, unit_price: 120 }]);
    // East: a rice a day before, almost nothing lately.
    if (!recent || d % 10 === 0) sale(ago(d, 11), east._id, [{ product_id: rice._id, product_name: rice.name, quantity: 1, unit_price: 120 }]);
  }
  // A big customer who used to buy fans every two weeks, last 70 days ago.
  for (const d of [150, 136, 122, 108, 94, 80, 70]) sale(ago(d), main._id, [{ product_id: fan._id, product_name: fan.name, quantity: 1, unit_price: 400 }], { customer_phone: '+233244111222', customer_name: 'Efua Hotels' });
  await M.Order.collection.insertMany(orders);

  // ── expenses, invoices, shifts, payroll, projects, leave ───────────────────
  await M.Expense.collection.insertMany([
    { tenant_id: T, branch_id: main._id, title: 'Rent', category: 'Rent', amount: 2000, expense_date: ago(40) },
    { tenant_id: T, branch_id: main._id, title: 'Rent', category: 'Rent', amount: 2000, expense_date: ago(10) },
    { tenant_id: T, branch_id: main._id, title: 'Generator fuel', category: 'Fuel', amount: 300, expense_date: ago(45) },
    { tenant_id: T, branch_id: main._id, title: 'Generator fuel', category: 'Fuel', amount: 2500, expense_date: ago(5) },
  ]);
  await M.Invoice.collection.insertMany([
    { tenant_id: T, branch_id: main._id, invoice_number: 'INV-1', customer_name: 'Yaw Builders', status: 'sent', total: 3000, amount_due: 3000, due_date: ago(25) },
    { tenant_id: T, branch_id: east._id, invoice_number: 'INV-2', customer_name: 'East Clinic', status: 'partially_paid', total: 800, amount_due: 500, due_date: ago(8) },
  ]);
  const shift = (who, name, branch, d, variance, total) => ({ tenant_id: T, branch_id: branch, shift_number: `SH-${d}-${name}`, cashier_name: name, opened_by: who._id, status: 'closed', opened_at: ago(d, 8), closed_at: ago(d, 18), sales_total: total, sales_count: 10, cash_variance: variance });
  await M.PosShift.collection.insertMany([
    shift(users.cashier, 'Abena', main._id, 3, -40, 900), shift(users.cashier, 'Abena', main._id, 2, -25, 800),
    shift(users.owner, 'Owner', main._id, 1, 0, 1500),
  ]);
  const m = new Date(now - 20 * DAY);
  await M.PayrollRun.collection.insertOne({ tenant_id: T, branch_id: main._id, employee_id: new mongoose.Types.ObjectId(), month: m.getUTCMonth() + 1, year: m.getUTCFullYear(), gross_salary: 9000, allowances: 0, ssnit_employer: 1170, status: 'approved' });
  await M.Project.collection.insertMany([
    { tenant_id: T, branch_id: main._id, code: 'PRJ-1', name: 'Shop extension', status: 'active', start_date: ago(120), planned_end_date: ago(15), progress_pct: 70 },
    { tenant_id: T, branch_id: east._id, code: 'PRJ-2', name: 'East signage', status: 'active', start_date: ago(30), planned_end_date: new Date(now + 10 * DAY), progress_pct: 10 },
  ]);
  await M.LeaveRequest.collection.insertOne({ tenant_id: T, branch_id: main._id, employee_id: new mongoose.Types.ObjectId(), leave_type: 'annual', start_date: new Date(now + 5 * DAY), end_date: new Date(now + 7 * DAY), status: 'pending' });

  // ── the server ─────────────────────────────────────────────────────────────
  server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, NODE_ENV: 'test', PORT: String(PORT), MONGO_URI, JWT_SECRET: 'e2e-secret', RATE_LIMIT_DISABLED: 'true', GTHINK_API_KEY: '', MNOTIFY_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 150 && !/Connected to MongoDB/.test(log); i++) await sleep(200);
  await sleep(300);

  const tokens = {};
  for (const [k, u] of Object.entries(users)) {
    const res = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: u.email, password: PASSWORD }) });
    tokens[k] = (await res.json()).data?.token;
  }
  ok('everyone signs in', Object.values(tokens).every(Boolean));

  // ── the owner, whole business ──────────────────────────────────────────────
  console.log('\n# Owner, all branches, last 30 days');
  const t0 = Date.now();
  let r = await api('/insights?days=30', tokens.owner);
  const ms = Date.now() - t0;
  ok('owner reads the analysis', r.status === 200 && r.success, r.message);
  ok(`answers quickly (${ms} ms)`, ms < 3000);
  const a = r.data; const f = (id) => a.findings.find((x) => x.id === id);
  const fs = a.findings.map((x) => x.id);
  console.log('   findings:', fs.join(', '));
  ok('headline revenue matches the orders', a.headline.revenue === orders.filter((o) => o.createdAt >= new Date(now - 30 * DAY)).reduce((s, o) => s + o.total, 0), String(a.headline.revenue));
  ok('oil sold below cost', /Oil/.test(f('below_cost')?.detail || ''));
  ok('soap has no cost price', /Soap/.test(f('missing_cost')?.detail || ''));
  ok('rice is the best seller', /Rice/.test(f('top_product')?.title || ''));
  ok('Main brings in the most', /Main/.test(f('best_branch')?.title || ''));
  ok('East is selling less', /East/.test(f('branch_falling')?.title || ''));
  ok('Fridays at 5pm busiest', /Fridays and 5pm/.test(f('busy_times')?.title || ''), f('busy_times')?.title);
  ok('a forecast for the next 30 days', a.sections.sales.forecast?.next_30 > 0);
  ok('rice at Main running out, with a reorder amount', a.sections.stock.running_out.some((x) => x.name === 'Rice 5kg' && x.where === 'Main' && x.reorder_qty > 0), JSON.stringify(a.sections.stock.running_out));
  ok('fans unsold for 70 days: dead stock', a.sections.stock.dead.some((x) => x.name === 'Standing fan' && x.value === 4500));
  ok('fuel spending jumped', /Fuel/.test(f('expense_jump')?.title || ''));
  ok('3,500 overdue from 2 customers', a.sections.money.overdue.total === 3500 && /Yaw Builders/.test(f('overdue')?.detail || ''));
  ok('Efua Hotels stopped buying', /Efua Hotels/.test(f('lapsed_customers')?.detail || ''));
  ok('Abena short twice', /Abena/.test(f('cash_shortages')?.detail || ''));
  ok('payroll share worked out', a.sections.staff.payroll?.cost === 10170);
  ok('late project PRJ-1', /PRJ-1/.test(f('projects_late')?.detail || ''));
  ok('PRJ-2 behind schedule', /PRJ-2/.test(f('projects_behind')?.detail || ''));
  ok('pending leave noted', fs.includes('leave_waiting'));
  ok('most serious first', a.findings[0].severity === 'critical');

  r = await api('/insights?days=90', tokens.owner);
  ok('90-day view works', r.success && r.data.period.days === 90 && r.data.sections.sales.daily.length === 90);
  r = await api(`/insights?branch_id=${east._id}`, tokens.owner);
  ok('owner can pick a branch', r.success && r.data.branch_id === String(east._id) && !r.data.findings.some((x) => x.id === 'best_branch'));

  // ── a branch manager: their branch only ────────────────────────────────────
  console.log('\n# East branch manager');
  r = await api(`/insights?branch_id=${main._id}`, tokens.mgrEast);
  ok('branch manager reads it', r.status === 200, r.message);
  ok('locked to East even when asking for Main', r.data?.branch_id === String(east._id) && r.data.branch_locked === true);
  ok('East revenue only', r.data?.headline.revenue === orders.filter((o) => o.createdAt >= new Date(now - 30 * DAY) && String(o.branch_id) === String(east._id)).reduce((s, o) => s + o.total, 0));
  ok('sees East\'s overdue invoice, not Main\'s', r.data?.sections.money.overdue.total === 500);
  ok('sees East\'s project, not Main\'s', /PRJ-2/.test(JSON.stringify(r.data?.sections.staff.projects)) && !/PRJ-1/.test(JSON.stringify(r.data?.sections.staff.projects)));
  ok('rice out of stock at East while still selling', r.data?.sections.stock.running_out.some((x) => x.where === 'East' && x.qty === 0) && r.data.findings.some((x) => x.id === 'out_of_stock'));

  // ── who may not ────────────────────────────────────────────────────────────
  console.log('\n# Access');
  r = await api('/insights', tokens.cashier);
  ok('cashier refused', r.status === 403);
  r = await api('/insights', tokens.analyst);
  ok('custom role given the page can read it', r.status === 200 && r.success, r.message);
  r = await api('/insights', tokens.clerk);
  ok('custom role without the page refused', r.status === 403);
  r = await api('/insights?branch_id=000000000000000000000000', tokens.owner);
  ok('another business\'s branch: not found', r.status === 404);
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    // E2E_KEEP=1 leaves the seeded business in place to look at in the app.
    if (process.env.E2E_KEEP) console.log(`\nKept ${MONGO_URI} (password ${PASSWORD})`);
    try { if (mongoose?.connection?.readyState === 1) { if (!process.env.E2E_KEEP) await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
