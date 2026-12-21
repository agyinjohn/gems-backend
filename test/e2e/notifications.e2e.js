// End-to-end notifications: the real server, a real MongoDB, and a stand-in for
// Gthink that keeps every text and email it is asked to send.
//
// A business signs up through the API (its codes read off the captured text and
// email), hires a team, and then does the work that should tell people things:
// tasks, leave, purchase orders, the till, stock moves, projects, appraisals,
// account security, sender names, and the scheduled sweeps. Each step checks who
// got a notification, who did not, what went out by email or text, and that it
// arrived live over the socket.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
//
// A fresh database is made for the run and dropped at the end.
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 5600 + Math.floor(Math.random() * 300);
const API = `http://127.0.0.1:${PORT}/api`;
// Made up each run: these users live in a throwaway database.
const PASSWORD = `Aa1!${require('crypto').randomBytes(9).toString('hex')}`;

// ── fake Gthink ──────────────────────────────────────────────────────────────
const texts = [];
const emails = [];
const gthink = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    if (req.url.endsWith('/sms/send')) texts.push(body);
    else if (req.url.endsWith('/email/send')) emails.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'success', message: 'Sent', mode: 'test', data: { id: texts.length + emails.length } }));
  });
});

// ── checks ───────────────────────────────────────────────────────────────────
let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) pass++; else fail++; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 6000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > until) return v;
    await sleep(100);
  }
}

async function api(method, url, token, body, headers = {}) {
  const res = await fetch(API + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok && !headers['x-expect-fail']) console.log(`   ${method} ${url} -> ${res.status} ${json.message || ''}`);
  return { status: res.status, ...json };
}

const digits = (s) => String(s || '').replace(/\D/g, '');
const codeIn = (s) => (String(s).match(/\b(\d{6})\b/) || [])[1];
const textTo = (phone, since = 0) => texts.slice(since).filter((t) => digits(t.to).endsWith(digits(phone).slice(-9)));
const mailTo = (email, since = 0) => emails.slice(since).filter((m) => String(m.to).toLowerCase() === email.toLowerCase());

let server; let models; let mongoose;

async function main() {
  await new Promise((r) => gthink.listen(0, '127.0.0.1', r));
  const GTHINK_BASE_URL = `http://127.0.0.1:${gthink.address().port}/api/v1`;
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(PORT),
    MONGO_URI,
    JWT_SECRET: 'e2e-secret',
    RATE_LIMIT_DISABLED: 'true',
    FRONTEND_URL: 'http://localhost:3000',
    GTHINK_API_KEY: 'gth_test_e2e',
    GTHINK_BASE_URL,
    PLATFORM_GMAIL_USER: '', PLATFORM_GMAIL_APP_PASSWORD: '', MNOTIFY_API_KEY: '',
  };
  // The sweeps run in this process too, against the same database and Gthink.
  Object.assign(process.env, { MONGO_URI, JWT_SECRET: env.JWT_SECRET, GTHINK_API_KEY: env.GTHINK_API_KEY, GTHINK_BASE_URL, NODE_ENV: 'test' });

  server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  server.on('exit', (code) => { if (code && code !== 143) console.log('server exited', code, log.slice(-2000)); });
  const up = await waitFor(async () => {
    try { return (await fetch(`${API}/health`)).status < 500 || /Server running/.test(log); } catch { return false; }
  }, 30000);
  if (!up) throw new Error(`server did not start:\n${log}`);
  await waitFor(() => /Connected to MongoDB/.test(log), 15000);

  mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
  await mongoose.connect(MONGO_URI);
  models = require(path.join(ROOT, 'src/models'));
  const { Notification, User, Tenant, Employee, Product, Invoice, Contract, SmsMessage } = models;

  const notes = (userId, event) => Notification.find({ user_id: userId, event }).lean();
  const got = async (userId, event, n = 1) => (await waitFor(async () => (await notes(userId, event)).length >= n)) && (await notes(userId, event)).length;
  const none = async (userId, event) => { await sleep(400); return (await notes(userId, event)).length === 0; };

  // ── 1. sign up, with codes read off the captured text and email ────────────
  console.log('\n# Sign-up');
  const ownerEmail = 'owner@e2e-kofi.test';
  const ownerPhone = '0244000001';
  let r = await api('POST', '/tenants/send-otp', null, { phone: ownerPhone });
  const smsCode = codeIn((await waitFor(() => textTo(ownerPhone).at(-1)))?.message);
  ok('phone code sent by Gthink text', r.success && !!smsCode, JSON.stringify(r));
  r = await api('POST', '/tenants/verify-otp', null, { phone: ownerPhone, otp: smsCode });
  ok('phone verified', r.success, r.message);
  r = await api('POST', '/tenants/send-email-otp', null, { email: ownerEmail });
  const mailCode = codeIn(JSON.stringify((await waitFor(() => mailTo(ownerEmail).at(-1))) || ''));
  ok('email code sent by Gthink email', r.success && !!mailCode, JSON.stringify(r));
  r = await api('POST', '/tenants/verify-email-otp', null, { email: ownerEmail, otp: mailCode });
  ok('email verified', r.success, r.message);
  r = await api('POST', '/tenants/register', null, {
    business_name: 'Kofi Stores', owner_name: 'Kofi Owner', email: ownerEmail, password: PASSWORD,
    phone: ownerPhone, address: '1 Ring Road, Accra', plan: 'enterprise',
  });
  ok('business registered', r.success, r.message);
  const tenant = await Tenant.findOne({ email: ownerEmail }).lean();
  await Tenant.updateOne({ _id: tenant._id }, { $set: { sms_credits: 100 } });

  const login = async (email, password = PASSWORD) => (await api('POST', '/auth/login', null, { email, password })).data?.token;
  const owner = { token: await login(ownerEmail), user: await User.findOne({ email: ownerEmail }).lean() };
  ok('owner signs in', !!owner.token);

  // ── 2. a second branch and a team ──────────────────────────────────────────
  console.log('\n# Team');
  const main = (await api('GET', '/branches', owner.token)).data?.find((b) => b.slug === 'main');
  r = await api('POST', '/branches', owner.token, { name: 'East Branch', address: 'East Legon' });
  const east = r.data;
  ok('second branch created', !!main?._id && !!east?._id, r.message);

  const people = {};
  const hire = async (key, role, branch) => {
    const email = `${key}@e2e-kofi.test`;
    const res = await api('POST', '/users', owner.token, { name: key[0].toUpperCase() + key.slice(1), email, password: PASSWORD, role, branch_id: branch?._id || null, gross_salary: 2000 });
    const user = await User.findOne({ email }).lean();
    const employee = await Employee.findOne({ user_id: user?._id }).lean();
    people[key] = { email, user, employee, token: await login(email) };
    return res.success;
  };
  const hired = [
    await hire('mgrmain', 'branch_manager', main),
    await hire('mgreast', 'branch_manager', east),
    await hire('cashier', 'sales_staff', main),
    await hire('store', 'warehouse_staff', east),
    await hire('hr', 'hr_manager', null),
    await hire('buyer', 'procurement_officer', null),
    await hire('acct', 'accountant', null),
    await hire('worker', 'employee', main),
  ];
  ok('eight staff hired and signed in', hired.every(Boolean) && Object.values(people).every((p) => p.token && p.employee));
  const { mgrmain, mgreast, cashier, store, hr, buyer, acct, worker } = people;

  // Live pushes for the worker.
  const { io } = require(path.join(ROOT, 'node_modules/socket.io-client'));
  const live = [];
  const sock = io(`http://127.0.0.1:${PORT}`, { auth: { token: worker.token }, transports: ['websocket'] });
  sock.on('notification', (n) => live.push(n));
  await waitFor(() => sock.connected, 5000);
  ok('worker socket connected', sock.connected);

  const ymd = (d) => d.toISOString().slice(0, 10);

  // ── 3. tasks ───────────────────────────────────────────────────────────────
  console.log('\n# Tasks');
  r = await api('POST', '/tasks', owner.token, { title: 'Count the shelves', description: 'Aisle 3', priority: 'high', assignee_ids: [worker.employee._id], due_date: ymd(new Date(Date.now() + 3 * 86400000)) });
  ok('task assigned', r.success, r.message);
  ok('worker told in the app', await got(worker.user._id, 'task_assigned'));
  ok('worker told live over the socket', !!(await waitFor(() => live.find((n) => n.event === 'task_assigned'))));
  ok('owner (who assigned it) not told', await none(owner.user._id, 'task_assigned'));
  ok('no email for tasks by default', mailTo(worker.email).length === 0);
  const taskId = (r.data?.[0] || r.data)?._id;
  r = await api('PATCH', `/tasks/${taskId}/status`, worker.token, { status: 'done', note: 'All counted' });
  ok('task marked done', r.success, r.message);
  ok('owner told the task is done', await got(owner.user._id, 'task_completed'));
  ok('worker (who did it) not told', await none(worker.user._id, 'task_completed'));

  // ── 4. leave ───────────────────────────────────────────────────────────────
  console.log('\n# Leave');
  const nextMonday = (() => { const d = new Date(); d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7) + 7); return d; })();
  const tuesday = new Date(nextMonday.getTime() + 86400000);
  let mark = emails.length;
  r = await api('POST', '/ess/leave-requests', worker.token, { leave_type: 'annual', start_date: ymd(nextMonday), end_date: ymd(tuesday), reason: 'Family visit' });
  ok('leave requested', r.success, r.message);
  const leaveId = r.data?._id;
  ok('owner told', await got(owner.user._id, 'leave_requested'));
  ok('HR told', await got(hr.user._id, 'leave_requested'));
  ok('the worker\'s own branch manager told', await got(mgrmain.user._id, 'leave_requested'));
  ok('the other branch\'s manager not told', await none(mgreast.user._id, 'leave_requested'));
  ok('owner and HR emailed', !!(await waitFor(() => mailTo(ownerEmail, mark).length && mailTo(hr.email, mark).length)));
  mark = emails.length;
  r = await api('PATCH', `/leave-requests/${leaveId}`, hr.token, { status: 'approved' });
  ok('leave approved', r.success, r.message);
  ok('worker told the decision', await got(worker.user._id, 'leave_decided'));
  ok('worker emailed the decision', !!(await waitFor(() => mailTo(worker.email, mark).length)));

  // ── 5. purchase orders ─────────────────────────────────────────────────────
  console.log('\n# Purchase orders');
  r = await api('POST', '/products', owner.token, { name: 'Rice 5kg', price: 120, cost_price: 90, stock_qty: 50, low_stock_threshold: 10 });
  const rice = r.data;
  ok('product created', !!rice?._id, r.message);
  r = await api('POST', '/suppliers', buyer.token, { name: 'Accra Grains', phone: '0244999999', email: 'grains@e2e-supplier.test' });
  const supplier = r.data;
  ok('supplier created', !!supplier?._id, r.message);
  const newPo = async () => (await api('POST', '/purchase-orders', buyer.token, { supplier_id: supplier._id, items: [{ product_id: rice._id, quantity_ordered: 20, unit_cost: 90 }] })).data;
  const po = await newPo();
  ok('PO drafted', !!po?._id);
  mark = emails.length;
  r = await api('PATCH', `/purchase-orders/${po._id}/submit`, buyer.token, {});
  ok('PO submitted', r.success, r.message);
  ok('owner asked to approve', await got(owner.user._id, 'po_submitted'));
  ok('accountant asked to approve', await got(acct.user._id, 'po_submitted'));
  ok('buyer (who submitted) not told', await none(buyer.user._id, 'po_submitted'));
  ok('approvers emailed', !!(await waitFor(() => mailTo(ownerEmail, mark).length && mailTo(acct.email, mark).length)));
  r = await api('PATCH', `/purchase-orders/${po._id}/approve`, owner.token, {});
  ok('PO approved', r.success, r.message);
  ok('buyer told it was approved', await got(buyer.user._id, 'po_approved'));
  await api('PATCH', `/purchase-orders/${po._id}/send`, buyer.token, {});
  const full = (await api('GET', `/purchase-orders/${po._id}`, owner.token)).data;
  r = await api('POST', `/purchase-orders/${po._id}/receive`, store.token, { items: full.items.map((i) => ({ _id: i._id, receive_qty: i.quantity_ordered })) });
  if (!r.success) r = await api('POST', `/purchase-orders/${po._id}/receive`, owner.token, { items: full.items.map((i) => ({ _id: i._id, receive_qty: i.quantity_ordered })) });
  ok('goods received', r.success, r.message);
  ok('buyer told goods arrived', await got(buyer.user._id, 'po_received'));
  ok('accountant told goods arrived', await got(acct.user._id, 'po_received'));
  const po2 = await newPo();
  r = await api('PATCH', `/purchase-orders/${po2._id}/cancel`, acct.token, { reason: 'Ordered twice' });
  ok('second PO cancelled', r.success, r.message);
  ok('buyer told it was cancelled', await got(buyer.user._id, 'po_cancelled'));

  // ── 6. the till ────────────────────────────────────────────────────────────
  console.log('\n# Till');
  r = await api('POST', '/pos/shifts/open', cashier.token, { opening_float: 100 });
  ok('shift opened', r.success, r.message);
  r = await api('POST', '/pos/sale', cashier.token, { items: [{ product_id: rice._id, quantity: 2 }], payment_method: 'cash', amount_tendered: 240 });
  ok('cash sale made', r.success, r.message);
  const orderNumber = r.data?.order_number;
  r = await api('POST', '/pos/refund', cashier.token, { order_number: orderNumber, reason: 'Wrong bag' });
  ok('sale refunded', r.success, r.message);
  ok('owner told of the refund', await got(owner.user._id, 'pos_refund'));
  ok('branch manager told of the refund', await got(mgrmain.user._id, 'pos_refund'));
  ok('other branch manager not told', await none(mgreast.user._id, 'pos_refund'));
  mark = emails.length;
  r = await api('POST', '/pos/shifts/close', cashier.token, { actual_cash: 80 });
  ok('shift closed short', r.success, r.message);
  ok('owner told cash is short', await got(owner.user._id, 'cash_short'));
  ok('branch manager told cash is short', await got(mgrmain.user._id, 'cash_short'));
  ok('other branch manager not told', await none(mgreast.user._id, 'cash_short'));
  const short = (await notes(owner.user._id, 'cash_short'))[0];
  ok('it says how much', /short by/i.test(short?.title || ''), short?.title);
  ok('owner emailed about it', !!(await waitFor(() => mailTo(ownerEmail, mark).some((m) => /short/i.test(m.subject)))));

  // ── 7. stock moving between branches ───────────────────────────────────────
  console.log('\n# Stock transfer');
  r = await api('POST', '/inventory/transfer', owner.token, { product_id: rice._id, from_branch_id: main._id, to_branch_id: east._id, quantity: 5 });
  ok('stock sent to East', r.success, r.message);
  ok('East manager told', await got(mgreast.user._id, 'stock_transfer_in'));
  ok('East store keeper told', await got(store.user._id, 'stock_transfer_in'));
  ok('Main manager not told', await none(mgrmain.user._id, 'stock_transfer_in'));

  // ── 8. projects ────────────────────────────────────────────────────────────
  console.log('\n# Projects');
  r = await api('POST', '/projects', owner.token, { name: 'New warehouse', manager_id: mgrmain.employee._id, customer_name: 'Ama Client' });
  const project = r.data;
  ok('project created', !!project?._id, r.message);
  r = await api('POST', `/projects/${project._id}/reports`, mgrmain.token, { title: 'Week 1', summary: 'Foundations poured', progress_pct: 20, health: 'on_track' });
  const report = r.data;
  ok('report posted', !!report?._id, r.message);
  ok('owner told of the report', await got(owner.user._id, 'project_report'));
  ok('manager (who wrote it) not told', await none(mgrmain.user._id, 'project_report'));
  r = await api('POST', `/projects/${project._id}/reports/${report._id}/comments`, owner.token, { body: 'Good progress' });
  ok('owner replied', r.success, r.message);
  ok('report author told of the reply', await got(mgrmain.user._id, 'report_comment'));
  const link = (await api('POST', `/projects/${project._id}/track-link`, owner.token, {})).data;
  r = await api('POST', `/track/${link?.token}/messages`, null, { body: 'When will the roof go on?' });
  ok('client sent a message', r.success, r.message);
  ok('project manager told', await got(mgrmain.user._id, 'client_message'));
  ok('owner told', await got(owner.user._id, 'client_message'));

  // ── 9. appraisals ──────────────────────────────────────────────────────────
  console.log('\n# Appraisal');
  r = await api('POST', '/appraisals', hr.token, { employee_id: worker.employee._id, period_start: '2026-01-01', period_end: '2026-06-30', category_ratings: models.APPRAISAL_CATEGORIES.map((category) => ({ category, rating: 4 })) });
  ok('appraisal drafted', !!r.data?._id, r.message);
  r = await api('PATCH', `/appraisals/${r.data?._id}/submit`, hr.token, {});
  ok('appraisal submitted', r.success, r.message);
  ok('worker told it is ready', await got(worker.user._id, 'appraisal_ready'));

  // ── 10. a person's own channels ────────────────────────────────────────────
  console.log('\n# Settings: email and text');
  const workerPhone = '0244000099';
  r = await api('PUT', '/notifications/settings', worker.token, { phone: workerPhone, prefs: { task_assigned: { email: true, sms: true } } });
  ok('worker turns on email and text for tasks', r.success, r.message);
  let tmark = texts.length; mark = emails.length;
  const credits = (await Tenant.findById(tenant._id).lean()).sms_credits;
  r = await api('POST', '/tasks', owner.token, { title: 'Restock rice', assignee_ids: [worker.employee._id], due_date: ymd(new Date(Date.now() + 3 * 86400000)) });
  ok('second task assigned', r.success, r.message);
  ok('worker texted', !!(await waitFor(() => textTo(workerPhone, tmark).length)));
  ok('worker emailed', !!(await waitFor(() => mailTo(worker.email, mark).length)));
  ok('the text spent the business\'s credits', (await waitFor(async () => (await Tenant.findById(tenant._id).lean()).sms_credits < credits)));
  ok('the text is logged as a staff alert', !!(await SmsMessage.findOne({ tenant_id: tenant._id, source: 'staff_alert' }).lean()));
  r = await api('PUT', '/notifications/settings', owner.token, { staff_sms_alerts: false });
  ok('owner stops staff texts', r.success, r.message);
  tmark = texts.length; mark = emails.length;
  await api('POST', '/tasks', owner.token, { title: 'Sweep the yard', assignee_ids: [worker.employee._id], due_date: ymd(new Date(Date.now() + 3 * 86400000)) });
  ok('worker still emailed', !!(await waitFor(() => mailTo(worker.email, mark).length)));
  await sleep(500);
  ok('but not texted', textTo(workerPhone, tmark).length === 0);
  r = await api('PUT', '/notifications/settings', worker.token, { prefs: { task_assigned: { in_app: false } } });
  const before = (await notes(worker.user._id, 'task_assigned')).length;
  await api('POST', '/tasks', owner.token, { title: 'Lock up', assignee_ids: [worker.employee._id], due_date: ymd(new Date(Date.now() + 3 * 86400000)) });
  await sleep(800);
  ok('in-app turned off: no new notification', (await notes(worker.user._id, 'task_assigned')).length === before);
  r = await api('GET', '/notifications', worker.token);
  ok('worker\'s list comes back from the API', r.success && JSON.stringify(r.data || '').includes('Count the shelves'));

  // ── 11. account security ───────────────────────────────────────────────────
  console.log('\n# Security');
  mark = emails.length;
  const newPass = `Bb2#${require('crypto').randomBytes(9).toString('hex')}`;
  r = await api('POST', '/auth/change-password', worker.token, { current_password: PASSWORD, new_password: newPass });
  ok('worker changes password', r.success, r.message);
  ok('worker told in the app', await got(worker.user._id, 'password_changed'));
  ok('worker emailed', !!(await waitFor(() => mailTo(worker.email, mark).length)));
  const wtoken = await login(worker.email, newPass);
  mark = emails.length;
  r = await api('POST', '/auth/2fa/setup', wtoken, { method: 'email' });
  const twofa = codeIn(JSON.stringify((await waitFor(() => mailTo(worker.email, mark).at(-1))) || ''));
  ok('2FA code emailed', r.success && !!twofa, r.message);
  r = await api('POST', '/auth/2fa/enable', wtoken, { code: twofa });
  ok('2FA turned on', r.success, r.message);
  ok('worker told 2FA changed', await got(worker.user._id, 'two_factor_changed'));
  mark = emails.length;
  for (let i = 0; i < 5; i++) await api('POST', '/auth/login', null, { email: acct.email, password: 'wrong-password' }, { 'x-expect-fail': '1' });
  ok('accountant told the account is locked', await got(acct.user._id, 'account_locked'));
  ok('accountant emailed about the lock', !!(await waitFor(() => mailTo(acct.email, mark).length)));

  // ── 12. sender names ───────────────────────────────────────────────────────
  console.log('\n# Sender name');
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const admin = await User.create({ name: 'Platform Admin', email: 'admin@e2e-gems.test', password_hash: await bcrypt.hash(PASSWORD, 10), role: 'platform_admin', tenant_id: null });
  const adminToken = await login(admin.email);
  r = await api('PUT', '/sms/settings', owner.token, { sender_id: 'KOFISTORES', sender_choice: 'own' });
  ok('owner asks for a sender name', r.success, r.message);
  ok('platform admin told', await got(admin._id, 'sender_name_requested'));
  r = await api('PATCH', `/platform/tenants/${tenant._id}/sms/sender-id`, adminToken, { status: 'approved' });
  ok('admin approves it', r.success, r.message);
  ok('owner told it was approved', await got(owner.user._id, 'sender_name_decided'));

  // ── 13. the scheduled sweeps ───────────────────────────────────────────────
  console.log('\n# Sweeps');
  const { runLowStockSweep } = require(path.join(ROOT, 'src/utils/lowStockAlerts'));
  const { runDueAlerts } = require(path.join(ROOT, 'src/utils/dueAlerts'));
  const { runDailySummary } = require(path.join(ROOT, 'src/utils/dailySummary'));
  const { runBillingCron } = require(path.join(ROOT, 'src/utils/billingCron'));

  // Oil is new, so its stock is not split by branch yet: everyone on stock hears.
  // Rice is split, and the transfer left East with 5, under its threshold of 10:
  // only East hears about that one. (The server's own hourly sweep may get there
  // first; either way each alert goes out once.)
  await api('POST', '/products', owner.token, { name: 'Oil 1L', price: 30, stock_qty: 2, low_stock_threshold: 10 });
  await runLowStockSweep();
  const lowText = async (u, word) => (await notes(u.user._id, 'low_stock')).some((n) => `${n.title} ${n.message}`.includes(word));
  ok('owner told oil is low', await waitFor(() => lowText(owner, 'Oil')));
  ok('Main manager told oil is low', await waitFor(() => lowText(mgrmain, 'Oil')));
  ok('buyer told oil is low', await waitFor(() => lowText(buyer, 'Oil')));
  ok('East manager told rice is low at East', await waitFor(() => lowText(mgreast, 'Rice')));
  ok('East store keeper told rice is low at East', await waitFor(() => lowText(store, 'Rice')));
  ok('Main manager not told about East\'s rice', !(await lowText(mgrmain, 'Rice')));
  ok('cashier not told (not a stock role)', await none(cashier.user._id, 'low_stock'));
  const lowCount = await Notification.countDocuments({ event: 'low_stock' });
  await runLowStockSweep();
  ok('a second sweep does not repeat them', (await Notification.countDocuments({ event: 'low_stock' })) === lowCount);

  const past = new Date(Date.now() - 5 * 86400000);
  await Invoice.collection.insertOne({ tenant_id: tenant._id, branch_id: main._id, invoice_number: 'INV-E2E-1', customer_name: 'Ama Client', status: 'sent', amount_due: 500, total: 500, due_date: past, createdAt: past, updatedAt: past });
  await Contract.collection.insertOne({ tenant_id: tenant._id, branch_id: main._id, contract_number: 'CT-E2E-1', title: 'Cleaning', customer_name: 'Ama Client', status: 'active', end_date: new Date(Date.now() + 3 * 86400000), createdAt: new Date(), updatedAt: new Date() });
  mark = emails.length;
  await runDueAlerts();
  ok('owner told the invoice is overdue', await got(owner.user._id, 'invoice_overdue'));
  ok('accountant told the invoice is overdue', await got(acct.user._id, 'invoice_overdue'));
  ok('owner told the contract is ending', await got(owner.user._id, 'contract_ending'));
  ok('accountant emailed', !!(await waitFor(() => mailTo(acct.email, mark).length)));
  await runDueAlerts();
  ok('a second run does not repeat them', (await notes(owner.user._id, 'invoice_overdue')).length === 1 && (await notes(owner.user._id, 'contract_ending')).length === 1);

  mark = emails.length;
  const morning = new Date(); morning.setUTCHours(8, 0, 0, 0);
  const sent = await runDailySummary(morning);
  ok('daily summary sent', sent > 0, `sent ${sent}`);
  ok('owner got the summary email', !!(await waitFor(() => mailTo(ownerEmail, mark).length)));
  ok('the summary runs once a day', (await runDailySummary(morning)) === 0);

  await Tenant.updateOne({ _id: tenant._id }, { $set: { trial_ends_at: new Date(Date.now() + 12 * 3600000), trial_warning_sent: false } });
  tmark = texts.length; mark = emails.length;
  await runBillingCron();
  ok('owner told the trial is ending', await got(owner.user._id, 'subscription_trial_ending'));
  ok('owner emailed about it', !!(await waitFor(() => mailTo(ownerEmail, mark).length)));
  ok('owner texted about it (GEMS pays)', !!(await waitFor(() => textTo(ownerPhone, tmark).length)));
  ok('staff were not told about billing', await none(mgrmain.user._id, 'subscription_trial_ending'));

  sock.close();
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    try { if (mongoose?.connection?.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    gthink.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
