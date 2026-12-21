// End-to-end: the lists people wait on.
//
// Orders come a page at a time with the count and value of everything that
// matches; search text is matched literally; the header search can ask for a
// handful; responses are compressed; and the busy queries walk an index rather
// than reading a business's whole history.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_perf_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6400 + Math.floor(Math.random() * 90);
const API = `http://127.0.0.1:${PORT}/api`;
const PASSWORD = require('./throwawayLogin')();
const DAY = 86400000;

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) pass++; else fail++; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(url, token) {
  const res = await fetch(API + url, { headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip' } });
  return { status: res.status, encoding: res.headers.get('content-encoding'), ...(await res.json().catch(() => ({}))) };
}

/** Every stage name in a query plan, however deep. */
function stages(plan, out = []) {
  if (!plan || typeof plan !== 'object') return out;
  if (plan.stage) out.push(plan.stage + (plan.indexName ? `(${plan.indexName})` : ''));
  for (const k of ['inputStage', 'queryPlan']) stages(plan[k], out);
  for (const s of plan.inputStages || []) stages(s, out);
  return out;
}

let server; let mongoose;

async function main() {
  process.env.MONGO_URI = MONGO_URI; process.env.JWT_SECRET = 'e2e-secret'; process.env.NODE_ENV = 'test';
  mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
  await mongoose.connect(MONGO_URI);
  const M = require(path.join(ROOT, 'src/models'));
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const hash = await bcrypt.hash(PASSWORD, 10);
  const now = Date.now();

  const business = (name, extra) => {
    const slug = `${name.toLowerCase().replace(/\W/g, '')}-${now}`;
    return M.Tenant.create({ business_name: name, slug, email: `${slug}@e2e-perf.test`, max_users: 99, ...extra });
  };
  const tenant = await business('Abena Stores', { plan: 'enterprise', subscription_status: 'active', subscription_expires_at: new Date(now + 30 * DAY) });
  const T = tenant._id;
  const main = await M.Branch.create({ tenant_id: T, name: 'Main', slug: 'main' });
  const kumasi = await M.Branch.create({ tenant_id: T, name: 'Kumasi', slug: 'kumasi' });
  const owner = await M.User.create({ tenant_id: T, name: 'Abena', email: `owner-${now}@e2e-perf.test`, password_hash: hash, role: 'business_owner' });
  const clerk = await M.User.create({ tenant_id: T, name: 'Yaw', email: `clerk-${now}@e2e-perf.test`, password_hash: hash, role: 'sales_staff', branch_id: kumasi._id });

  // 250 orders, one a minute, newest last: 200 at Main, 50 at Kumasi; every
  // fifth unpaid. Two share a timestamp, which paging must not trip over.
  const start = now - 300 * 60000;
  const orders = Array.from({ length: 250 }, (_, i) => ({
    tenant_id: T,
    branch_id: i % 5 === 4 ? kumasi._id : main._id,
    order_number: `ORD-${String(i + 1).padStart(4, '0')}`,
    customer_name: i === 7 ? 'Kofi (wholesale)' : `Customer ${i + 1}`,
    total: 10,
    payment_status: i % 5 === 0 ? 'pending' : 'paid',
    source: 'internal',
    created_by: owner._id,
    createdAt: new Date(start + (i === 101 ? 100 : i) * 60000),
  }));
  await M.Order.insertMany(orders);
  await M.Customer.insertMany([
    { tenant_id: T, name: 'Ama Owusu', phone: '0240000001' },
    { tenant_id: T, name: 'Amadu Ibrahim', email: 'amadu@e2e-perf.test' },
    { tenant_id: T, name: 'Kwame Asante', company: 'Ama & Sons' },
    { tenant_id: T, name: 'Esi Mensah' },
  ]);
  await M.Product.insertMany(['Rice 5kg', 'Rice 25kg', 'Brown rice', 'Sugar'].map((name) => ({ tenant_id: T, name, price: 10 })));

  // A starter business, which has no customer module, and one whose
  // subscription has been marked expired.
  const starter = await business('Starter Shop', { plan: 'starter', subscription_status: 'active', subscription_expires_at: new Date(now + 30 * DAY) });
  const lapsed = await business('Lapsed Shop', { plan: 'enterprise', subscription_status: 'expired', subscription_expires_at: new Date(now - DAY) });
  const starterOwner = await M.User.create({ tenant_id: starter._id, name: 'Sena', email: `starter-${now}@e2e-perf.test`, password_hash: hash, role: 'business_owner' });
  const lapsedOwner = await M.User.create({ tenant_id: lapsed._id, name: 'Dede', email: `lapsed-${now}@e2e-perf.test`, password_hash: hash, role: 'business_owner' });

  server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), RATE_LIMIT_DISABLED: 'true', GTHINK_API_KEY: '', MNOTIFY_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 150 && !/Connected to MongoDB/.test(log); i++) await sleep(200);
  await sleep(300);
  const login = async (u) => (await (await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: u.email, password: PASSWORD }) })).json()).data?.token;
  const tok = { owner: await login(owner), clerk: await login(clerk), starter: await login(starterOwner), lapsed: await login(lapsedOwner) };
  ok('signed in', tok.owner && tok.clerk && tok.starter && tok.lapsed);

  console.log('\n# Orders, a page at a time');
  let r = await call('/orders', tok.owner);
  ok('first page is 100 orders', r.success && r.data.length === 100, `${r.status} ${r.data?.length}`);
  ok('…newest first', r.data[0].order_number === 'ORD-0250' && r.data[1].order_number === 'ORD-0249', `${r.data[0]?.order_number} ${r.data[1]?.order_number}`);
  ok('…with the count and value of all 250', r.meta?.total === 250 && r.meta.total_value === 2500 && r.meta.has_more === true, JSON.stringify(r.meta));
  ok('…and the staff name still filled in', r.data[0].created_by?.name === 'Abena', JSON.stringify(r.data[0].created_by));
  const seen = new Set(r.data.map((o) => o.order_number));
  for (const page of [2, 3]) {
    r = await call(`/orders?page=${page}`, tok.owner);
    r.data.forEach((o) => seen.add(o.order_number));
  }
  ok('the last page holds the remaining 50 and says there are no more', r.data.length === 50 && r.meta.has_more === false, `${r.data.length} ${JSON.stringify(r.meta)}`);
  ok('three pages cover all 250 once each, tied timestamps included', seen.size === 250, String(seen.size));
  r = await call('/orders?limit=9999', tok.owner);
  ok('a page is never more than 500', r.data.length === 250 && r.meta.limit === 500, `${r.data.length} ${r.meta?.limit}`);
  r = await call('/orders?payment_status=paid&limit=10', tok.owner);
  ok('a filter narrows the totals too: 200 paid, GHS 2,000', r.meta.total === 200 && r.meta.total_value === 2000 && r.data.every((o) => o.payment_status === 'paid'), JSON.stringify(r.meta));
  r = await call('/orders', tok.clerk);
  ok('a Kumasi clerk sees Kumasi\'s 50 and their value only', r.meta.total === 50 && r.meta.total_value === 500 && r.data.every((o) => String(o.branch_id) === String(kumasi._id)), JSON.stringify(r.meta));

  console.log('\n# Search text is matched as typed');
  r = await call(`/orders?search=${encodeURIComponent('(wholesale')}`, tok.owner);
  ok('"(wholesale" finds Kofi rather than failing', r.status === 200 && r.data.length === 1 && r.data[0].customer_name === 'Kofi (wholesale)', `${r.status} ${r.message || r.data?.length}`);
  r = await call(`/orders?search=${encodeURIComponent('ORD-00.0')}`, tok.owner);
  ok('"." is a full stop, not "any character"', r.status === 200 && r.data.length === 0, `${r.status} ${r.data?.length}`);
  r = await call(`/orders?search=${encodeURIComponent('(a+)+$')}`, tok.owner);
  ok('a pattern built to stall the database is just text', r.status === 200 && r.data.length === 0, `${r.status}`);
  r = await call(`/products?search=${encodeURIComponent('rice [')}`, tok.owner);
  ok('products search survives a stray bracket', r.status === 200 && r.data.length === 0, `${r.status}`);

  console.log('\n# The header search asks for a handful');
  r = await call('/customers?search=ama&limit=2', tok.owner);
  ok('customers: search is honoured (name, email, company) and the limit kept', r.success && r.data.length === 2 && r.data.every((c) => /ama/i.test(`${c.name} ${c.email} ${c.company}`)), JSON.stringify(r.data?.map((c) => c.name)));
  r = await call('/customers?search=0240000001', tok.owner);
  ok('customers: a phone number finds its person', r.data.length === 1 && r.data[0].name === 'Ama Owusu', JSON.stringify(r.data?.map((c) => c.name)));
  r = await call('/customers', tok.owner);
  ok('customers: no search, no limit, everyone as before', r.data.length === 4, String(r.data?.length));
  r = await call('/products?search=rice&limit=2', tok.owner);
  ok('products: a limit of 2 gives 2 of the 3 rices', r.data.length === 2 && r.data.every((p) => /rice/i.test(p.name)), JSON.stringify(r.data?.map((p) => p.name)));
  r = await call('/products', tok.owner);
  ok('products: no limit, the whole catalogue as before', r.data.length === 4, String(r.data?.length));

  console.log('\n# Responses are compressed');
  r = await call('/orders', tok.owner);
  ok('the orders list comes gzipped', r.encoding === 'gzip', String(r.encoding));

  console.log('\n# The module check, without its own trip to the database');
  r = await call('/customers', tok.starter);
  ok('a starter plan still has no customer module', r.status === 403, `${r.status} ${r.message}`);
  r = await call('/customers', tok.lapsed);
  ok('an expired subscription is still kept out of a module', r.status === 403 && /inactive/.test(r.message), `${r.status} ${r.message}`);
  r = await call('/orders?limit=1', tok.owner);
  ok('…while a business in good standing gets through', r.status === 200);

  console.log('\n# The busy queries walk an index');
  await M.Order.syncIndexes(); await M.Expense.syncIndexes(); await M.Invoice.syncIndexes();
  const plan = async (q) => stages((await q.explain('queryPlanner')).queryPlanner?.winningPlan || {});
  let p = await plan(M.Order.find({ tenant_id: T }).sort({ createdAt: -1, _id: -1 }).limit(100));
  ok('the orders list reads in index order, no sort in memory', p.some((s) => s.includes('tenant_id_1_createdAt_-1__id_-1')) && !p.includes('SORT'), p.join(' > '));
  p = await plan(M.Order.find({ tenant_id: T, branch_id: kumasi._id }).sort({ createdAt: -1, _id: -1 }).limit(100));
  ok('…and for one branch', p.some((s) => s.includes('branch_id_1_createdAt')) && !p.includes('SORT'), p.join(' > '));
  p = await plan(M.Order.find({ tenant_id: T, payment_status: 'paid', createdAt: { $gte: new Date(now - 30 * DAY) } }));
  ok('paid orders in a window use their own index', p.some((s) => s.includes('payment_status_1_createdAt')), p.join(' > '));
  p = await plan(M.Expense.find({ tenant_id: T, expense_date: { $gte: new Date(now - 30 * DAY) } }));
  ok('expenses in a window are no longer a full scan', !p.includes('COLLSCAN') && p.some((s) => s.includes('expense_date')), p.join(' > '));
  p = await plan(M.Invoice.find({ status: { $in: ['sent', 'partially_paid'] }, due_date: { $lt: new Date() } }));
  ok('the overdue-invoice reminder across businesses uses an index', !p.includes('COLLSCAN'), p.join(' > '));

  console.log('\n# Each router guards only its own paths');
  for (const url of ['/assets', '/locations', '/asset-categories', '/chat/conversation']) {
    r = await call(url, tok.starter);
    ok(`a starter plan reaches ${url} (it was refused for lacking accounting)`, r.status === 200, `${r.status} ${r.message}`);
  }
  r = await call('/accounting/pl', tok.starter);
  ok('…while accounting itself is still not in a starter plan', r.status === 403 && r.code === 'FEATURE_NOT_AVAILABLE' && r.feature === 'accounting', `${r.status} ${r.feature}`);
  r = await call('/reports/sales', tok.starter);
  ok('…and reports still are', r.status === 200, String(r.status));
  const accounting = require(path.join(ROOT, 'src/services/accountingService'));
  await accounting.seedChartOfAccounts(T);
  const before = await M.AuditLog.countDocuments({ tenant_id: T });
  r = await call('/accounting/pl', tok.owner);
  ok('an accounting page opens for a plan that has it', r.status === 200, `${r.status} ${r.message}`);
  await sleep(500); // the audit entry is written after the response goes out
  let logged = await M.AuditLog.find({ tenant_id: T }).sort({ createdAt: 1 }).skip(before).lean();
  ok('…signing in once, so it is audit-logged once rather than twice', logged.length === 1, String(logged.length));
  ok('…as a financial report view, under its full path', logged[0]?.action === 'VIEW_FINANCIAL_REPORT' && logged[0]?.metadata?.path === '/accounting/pl', JSON.stringify(logged.map((l) => [l.action, l.metadata?.path])));
  const before2 = await M.AuditLog.countDocuments({ tenant_id: T });
  await call('/reports/sales', tok.owner);
  await sleep(500);
  logged = await M.AuditLog.find({ tenant_id: T }).sort({ createdAt: 1 }).skip(before2).lean();
  ok('a report view is still audit-logged once, naming the report', logged.length === 1 && logged[0].action === 'VIEW_REPORT' && /\(sales\)/.test(logged[0].description), JSON.stringify(logged.map((l) => [l.action, l.description])));

  console.log('\n# Asking the ledger for a few accounts');
  await accounting.postSaleEntry({ tenantId: T, amount: 115, cogsAmount: 60, taxAmount: 15, reference: 'P-1', sourceId: new mongoose.Types.ObjectId() });
  await accounting.postSaleEntry({ tenantId: T, amount: 230, cogsAmount: 90, taxAmount: 30, reference: 'P-2', sourceId: new mongoose.Types.ObjectId(), isCredit: true });
  await accounting.postVendorBillEntry({ tenantId: T, amount: 575, taxAmount: 75, reference: 'P-3', sourceId: new mongoose.Types.ObjectId() });
  const all = await accounting.getGlBalanceMap(T);
  const some = await accounting.getGlBalanceMap(T, null, ['1001', '1110', '2001', '2110', '1135']);
  const codes = ['1001', '1110', '2001', '2110', '1135'];
  ok('the few accounts asked for balance exactly as in the whole ledger', codes.every((c) => (some[c]?.net || 0) === (all[c]?.net || 0)), JSON.stringify(codes.map((c) => [c, some[c]?.net, all[c]?.net])));
  ok('…and nothing else is returned', Object.keys(some).every((c) => codes.includes(c)), Object.keys(some).join());
  ok('…cash 115, owed by customers 230, owed to suppliers 575', some['1001']?.net === 115 && some['1110']?.net === 230 && some['2001']?.net === -575, JSON.stringify(some));
  ok('an account with no entries is simply absent', Object.keys(await accounting.getGlBalanceMap(T, null, ['9999'])).length === 0);
}

main()
  .catch((e) => { fail++; console.error(e); })
  .finally(async () => {
    if (server) server.kill();
    try { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } catch { /* already gone */ }
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
