// End-to-end: who may read the reports. The real server and a real MongoDB.
//
// The Reports page is for the owner and accountant (and custom roles given
// that page); the HR manager reads only its HR report. Daily Sales for the owner, branch managers, sales
// staff and accountant (and custom roles given it). Anyone tied to a branch
// gets their branch's figures whatever they ask for.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_reports_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6200 + Math.floor(Math.random() * 90);
const API = `http://127.0.0.1:${PORT}/api`;
const PASSWORD = require('./throwawayLogin')();
const DAY = 86400000;

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) pass++; else fail++; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, url, token, body) {
  const res = await fetch(API + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

let server; let mongoose;

async function main() {
  process.env.MONGO_URI = MONGO_URI; process.env.JWT_SECRET = 'e2e-secret'; process.env.NODE_ENV = 'test';
  mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
  await mongoose.connect(MONGO_URI);
  const M = require(path.join(ROOT, 'src/models'));
  const { seedChartOfAccounts, postSaleEntry } = require(path.join(ROOT, 'src/services/accountingService'));
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const hash = await bcrypt.hash(PASSWORD, 10);
  const now = Date.now();

  const tenant = await M.Tenant.create({ business_name: 'Kofi Works', slug: `kofi-${now}`, email: `kofi-${now}@e2e-reports.test`, plan: 'enterprise', subscription_status: 'active', subscription_expires_at: new Date(now + 30 * DAY), max_users: 99 });
  const T = tenant._id;
  await seedChartOfAccounts(T);
  const [east, west] = await M.Branch.create([{ tenant_id: T, name: 'East', slug: 'main' }, { tenant_id: T, name: 'West', slug: 'west' }]);
  // Sales: East 100, West 900, and a ledger entry for the whole business.
  const sale = (branch, total, n) => ({ tenant_id: T, branch_id: branch, order_number: `ORD-${n}`, source: 'pos', status: 'completed', payment_status: 'paid', payment_method: 'cash', customer_name: 'Walk-in', items: [], subtotal: total, total, createdAt: new Date() });
  await M.Order.create([sale(east._id, 100, 1), sale(west._id, 900, 2)]);
  await M.Expense.create([{ tenant_id: T, branch_id: east._id, title: 'East rent', amount: 40 }, { tenant_id: T, branch_id: west._id, title: 'West rent', amount: 400 }]);
  await postSaleEntry({ tenantId: T, amount: 1000, reference: 'GL-1', date: new Date() });

  const mk = (key, role, extra = {}) => M.User.create({ tenant_id: T, name: key, email: `${key}-${now}@e2e-reports.test`, password_hash: hash, role, ...extra });
  const [repRole, dailyRole, posRole, legacyRole] = await M.Role.create([
    { tenant_id: T, name: 'Analyst', permissions: ['pages.v2', 'page:/reports'] },
    { tenant_id: T, name: 'Supervisor', permissions: ['pages.v2', 'page:/daily-sales'] },
    { tenant_id: T, name: 'Till', permissions: ['pages.v2', 'page:/pos'] },
    { tenant_id: T, name: 'Old analyst', permissions: ['reports.view'] },
  ]);
  const U = {
    owner: await mk('owner', 'business_owner'),
    accountant: await mk('accountant', 'accountant'),
    hr: await mk('hr', 'hr_manager'),
    eastMgr: await mk('eastmgr', 'branch_manager', { branch_id: east._id }),
    sales: await mk('sales', 'sales_staff', { branch_id: east._id }),
    warehouse: await mk('warehouse', 'warehouse_staff', { branch_id: east._id }),
    employee: await mk('employee', 'employee', { branch_id: east._id }),
    procurement: await mk('procurement', 'procurement_officer'),
    eastAccountant: await mk('eastacc', 'accountant', { branch_id: east._id }),
    analyst: await mk('analyst', 'custom', { custom_role_id: repRole._id }),
    supervisor: await mk('supervisor', 'custom', { custom_role_id: dailyRole._id }),
    till: await mk('till', 'custom', { custom_role_id: posRole._id }),
    oldAnalyst: await mk('oldanalyst', 'custom', { custom_role_id: legacyRole._id }),
  };

  server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), RATE_LIMIT_DISABLED: 'true', GTHINK_API_KEY: '', MNOTIFY_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 150 && !/Connected to MongoDB/.test(log); i++) await sleep(200);
  await sleep(300);
  const tok = {};
  for (const [k, u] of Object.entries(U)) {
    const r = await (await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: u.email, password: PASSWORD }) })).json();
    tok[k] = r.data?.token;
  }
  ok('everyone signs in', Object.values(tok).every(Boolean), JSON.stringify(Object.keys(tok).filter((k) => !tok[k])));

  const SECTIONS = ['overview', 'sales', 'inventory', 'finance', 'hr', 'procurement', 'crm'];
  const can = async (who, path) => (await api('GET', path, tok[who])).status;

  console.log('\n# The Reports page');
  for (const who of ['owner', 'accountant', 'analyst', 'oldAnalyst']) {
    const codes = await Promise.all(SECTIONS.map((s) => can(who, `/reports/${s}`)));
    ok(`${who} reads every report`, codes.every((c) => c === 200), codes.join());
  }
  for (const who of ['eastMgr', 'sales', 'warehouse', 'employee', 'procurement', 'supervisor', 'till']) {
    const codes = await Promise.all(SECTIONS.map((s) => can(who, `/reports/${s}`)));
    ok(`${who} reads none of them`, codes.every((c) => c === 403), codes.join());
  }

  {
    const codes = await Promise.all(SECTIONS.map((s) => can('hr', `/reports/${s}`)));
    ok('the HR manager reads the HR report', codes[SECTIONS.indexOf('hr')] === 200, codes.join());
    ok('and none of the others', codes.every((c, i) => SECTIONS[i] === 'hr' || c === 403), codes.join());
  }

  console.log('\n# Daily sales');
  for (const who of ['owner', 'accountant', 'eastMgr', 'sales', 'analyst', 'supervisor', 'oldAnalyst']) ok(`${who} reads daily sales`, (await can(who, '/reports/daily')) === 200);
  for (const who of ['hr', 'warehouse', 'employee', 'procurement', 'till']) ok(`${who} does not`, (await can(who, '/reports/daily')) === 403);
  ok('branch list: Reports and Daily Sales people only', (await can('hr', '/reports/branches')) === 200 && (await can('sales', '/reports/branches')) === 200 && (await can('employee', '/reports/branches')) === 403);

  console.log('\n# Branches');
  let r = await api('GET', '/reports/daily', tok.owner);
  ok('owner sees the whole business today: 1000', r.data?.today?.revenue === 1000 || JSON.stringify(r.data).includes('1000'), JSON.stringify(r.data?.today || r.data?.summary || {}).slice(0, 200));
  r = await api('GET', `/reports/daily?branch_id=${west._id}`, tok.eastMgr);
  const eastDaily = JSON.stringify(r.data);
  ok('East manager asking for West still gets East', !eastDaily.includes('900') && eastDaily.includes('100'), eastDaily.slice(0, 300));
  r = await api('GET', `/reports/finance?branch_id=${west._id}`, tok.eastAccountant);
  ok('a branch accountant gets their branch\'s finance', r.data?.revenue === 100 && r.data.total_expenses === 40, JSON.stringify({ rev: r.data?.revenue, exp: r.data?.total_expenses }));
  ok('…without the whole business\'s ledger', r.data?.gl_summary === null);
  r = await api('GET', `/reports/finance?branch_id=${west._id}`, tok.owner);
  ok('owner can pick West', r.data?.revenue === 900 && r.data.total_expenses === 400 && r.data.gl_summary === null);
  r = await api('GET', '/reports/finance', tok.owner);
  ok('owner, all branches: totals and the ledger', r.data?.revenue === 1000 && r.data.total_expenses === 440 && r.data.gl_summary?.available === true, JSON.stringify(r.data?.gl_summary)?.slice(0, 120));
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    try { if (mongoose?.connection?.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
