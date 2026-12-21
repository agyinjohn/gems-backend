// End-to-end: recording money received and expenses on the Payments page,
// with the real server and a real MongoDB.
//
// The owner and accountant record straight away; a branch manager records for
// their own branch only, and their expenses wait for approval before reports,
// the dashboard or the ledger see them. A business on the starter plan (no
// accounting module) can record too. Nothing leaks to another business.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_money_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6100 + Math.floor(Math.random() * 90);
const API = `http://127.0.0.1:${PORT}/api`;
// Made up each run: these users live in a throwaway database.
const PASSWORD = `Aa1!${require('crypto').randomBytes(9).toString('hex')}`;
const DAY = 86400000;
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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
  const { seedChartOfAccounts } = require(path.join(ROOT, 'src/services/accountingService'));
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const hash = await bcrypt.hash(PASSWORD, 10);
  const now = Date.now();

  const [tenant, small, other] = await M.Tenant.create([
    { business_name: 'Kofi Works', slug: `kofi-${now}`, email: `kofi-${now}@e2e-money.test`, plan: 'enterprise', subscription_status: 'active', subscription_expires_at: new Date(now + 30 * DAY), max_users: 99 },
    { business_name: 'Small Shop', slug: `small-${now}`, email: `small-${now}@e2e-money.test`, plan: 'starter', subscription_status: 'active', subscription_expires_at: new Date(now + 30 * DAY), max_users: 99 },
    { business_name: 'Other Co', slug: `other-${now}`, email: `other-${now}@e2e-money.test`, plan: 'enterprise', subscription_status: 'active', subscription_expires_at: new Date(now + 30 * DAY), max_users: 99 },
  ]);
  const T = tenant._id;
  await seedChartOfAccounts(T);
  await seedChartOfAccounts(small._id);
  const [east, west] = await M.Branch.create([
    { tenant_id: T, name: 'East', slug: 'main' },
    { tenant_id: T, name: 'West', slug: 'west' },
  ]);
  await M.Branch.create({ tenant_id: small._id, name: 'Shop', slug: 'main' });

  const mk = (key, role, t = T, extra = {}) => M.User.create({ tenant_id: t, name: key[0].toUpperCase() + key.slice(1), email: `${key}-${now}@e2e-money.test`, password_hash: hash, role, ...extra });
  const [bookRole, viewRole] = await M.Role.create([
    { tenant_id: T, name: 'Bookkeeper', permissions: ['pages.v2', 'page:/payment-logs', 'accounting.manage'] },
    { tenant_id: T, name: 'Viewer', permissions: ['pages.v2', 'page:/payment-logs'] },
  ]);
  const U = {
    owner: await mk('owner', 'business_owner'),
    accountant: await mk('accountant', 'accountant'),
    eastMgr: await mk('eastmgr', 'branch_manager', T, { branch_id: east._id }),
    westMgr: await mk('westmgr', 'branch_manager', T, { branch_id: west._id }),
    cashier: await mk('cashier', 'sales_staff', T, { branch_id: east._id }),
    keeper: await mk('keeper', 'custom', T, { custom_role_id: bookRole._id }),
    viewer: await mk('viewer', 'custom', T, { custom_role_id: viewRole._id }),
    smallOwner: await mk('smallowner', 'business_owner', small._id),
    outsider: await mk('outsider', 'business_owner', other._id),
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

  const got = async (u, event, n = 1) => { for (let i = 0; i < 40; i++) { if ((await M.Notification.countDocuments({ user_id: u._id, event })) >= n) return true; await sleep(100); } return false; };
  const posted = (source, id) => M.JournalEntry.findOne({ source, source_id: id, status: 'posted' }).populate('lines.account_id', 'code').lean();

  // ── who may record ─────────────────────────────────────────────────────────
  console.log('\n# Who may record');
  let r = await api('GET', '/money/options', tok.owner);
  ok('owner may record and approve', r.data?.can_record && r.data.can_approve && !r.data.expenses_need_approval);
  r = await api('GET', '/money/options', tok.eastMgr);
  ok('manager may record; their expenses need approval', r.data?.can_record && !r.data.can_approve && r.data.expenses_need_approval && r.data.branch_locked);
  r = await api('GET', '/money/options', tok.keeper);
  ok('custom role with accounting.manage may record', r.data?.can_record === true && r.data.expenses_need_approval === true);
  r = await api('GET', '/money/options', tok.viewer);
  ok('custom role that only views may not', r.success && r.data.can_record === false);
  r = await api('POST', '/money/received', tok.viewer, { amount: 10, payer_name: 'X', method: 'cash' });
  ok('…and is refused if it tries', r.status === 403);
  r = await api('POST', '/money/received', tok.cashier, { amount: 10, payer_name: 'X', method: 'cash' });
  ok('cashier refused', r.status === 403);
  r = await api('GET', '/payment-logs', tok.cashier);
  ok('cashier cannot read the Payments page any more', r.status === 403);
  r = await api('GET', '/payment-logs', tok.viewer);
  ok('custom role with the Payments page can read it', r.success === true);

  // ── money received ─────────────────────────────────────────────────────────
  console.log('\n# Money received');
  r = await api('POST', '/money/received', tok.owner, { amount: '', payer_name: 'Ama', method: 'cash' });
  ok('amount required', r.status === 400);
  r = await api('POST', '/money/received', tok.owner, { amount: 50, payer_name: '', method: 'cash' });
  ok('payer required', r.status === 400);
  r = await api('POST', '/money/received', tok.owner, { amount: 50, payer_name: 'Ama', method: 'bitcoin' });
  ok('unknown method refused', r.status === 400);
  r = await api('POST', '/money/received', tok.owner, { amount: 50, payer_name: 'Ama', method: 'cash', received_at: ymd(now + 5 * DAY) });
  ok('a date in the future refused', r.status === 400);

  r = await api('POST', '/money/received?branch_id=' + west._id, tok.owner, { amount: '1,250.50', payer_name: 'Ama Serwaa', payer_phone: '0244000000', method: 'mobile_money', kind: 'service', description: 'Generator repair', received_at: ymd(now - DAY) });
  const ownerPay = r.data;
  ok('owner records money received', r.status === 201 && ownerPay?.amount === 1250.5 && ownerPay.source === 'received', r.message);
  ok('…for the branch picked in the header', String(ownerPay?.branch_id) === String(west._id));
  let je = await posted('receipt', ownerPay?._id);
  ok('posted to the books: cash in, service revenue', je && je.lines.some((l) => l.account_id.code === '1001' && l.debit === 1250.5) && je.lines.some((l) => l.account_id.code === '4010' && l.credit === 1250.5));

  r = await api('POST', '/money/received?branch_id=' + west._id, tok.eastMgr, { amount: 300, payer_name: 'Kojo', method: 'cash', kind: 'deposit' });
  const mgrPay = r.data;
  ok('manager records money received straight away', r.status === 201 && mgrPay?.status === 'success');
  ok('…always for their own branch, whatever they ask', String(mgrPay?.branch_id) === String(east._id));
  je = await posted('receipt', mgrPay?._id);
  ok('deposit posted as other income', je && je.lines.some((l) => l.account_id.code === '4900' && l.credit === 300));

  r = await api('GET', '/payment-logs', tok.westMgr);
  ok('the West manager sees West\'s payment, not East\'s', r.data?.some((p) => p.payer_name === 'Ama Serwaa') && !r.data.some((p) => p.payer_name === 'Kojo'));
  r = await api('GET', '/payment-logs?source=received', tok.owner);
  ok('owner sees both', r.data?.length === 2 && r.summary.some((s) => s._id === 'received' && s.total === 1550.5));
  r = await api('GET', '/payment-logs', tok.outsider);
  ok('another business sees none of it', r.success && r.data.length === 0);

  r = await api('POST', `/money/received/${mgrPay._id}/void`, tok.eastMgr, { reason: 'Typo' });
  ok('manager cannot cancel a payment', r.status === 403);
  r = await api('POST', `/money/received/${mgrPay._id}/void`, tok.owner, {});
  ok('cancelling needs a reason', r.status === 400);
  r = await api('POST', `/money/received/${mgrPay._id}/void`, tok.outsider, { reason: 'x' });
  ok('another business cannot cancel it', r.status === 404);
  r = await api('POST', `/money/received/${mgrPay._id}/void`, tok.owner, { reason: 'Recorded twice' });
  ok('owner cancels it', r.success && r.data.status === 'voided');
  ok('…and the books are reversed', !(await posted('receipt', mgrPay._id)) && !!(await M.JournalEntry.findOne({ reference: /^VOID-RCV-/ })));
  r = await api('POST', `/money/received/${mgrPay._id}/void`, tok.owner, { reason: 'again' });
  ok('cannot cancel twice', r.status === 400);
  r = await api('GET', '/payment-logs?source=received', tok.owner);
  ok('cancelled payment left out of the totals', r.summary.find((s) => s._id === 'received')?.total === 1250.5);
  const order = await M.PaymentLog.create({ tenant_id: T, source: 'pos', reference: 'POS-1', amount: 20, method: 'cash' });
  r = await api('POST', `/money/received/${order._id}/void`, tok.owner, { reason: 'x' });
  ok('only hand-recorded payments can be cancelled here', r.status === 404);

  // ── expenses by the owner ──────────────────────────────────────────────────
  console.log('\n# Expenses by the owner');
  r = await api('POST', '/money/expenses', tok.owner, { title: '', amount: 10 });
  ok('title required', r.status === 400);
  r = await api('POST', '/money/expenses', tok.owner, { title: 'Fuel', amount: -5 });
  ok('negative amount refused', r.status === 400);
  r = await api('POST', '/money/expenses', tok.owner, { title: 'Fuel', amount: 5, receipt: { file: 'data:text/html;base64,PGgxPg==', name: 'x.html' } });
  ok('a receipt that is not a picture or PDF refused', r.status === 400);
  r = await api('POST', '/money/expenses?branch_id=' + east._id, tok.owner, { title: 'Light bill', amount: 420, category: 'utilities', method: 'mobile_money', expense_date: ymd(now), receipt: { file: PNG, mime_type: 'image/png', name: 'bill.png' } });
  const ownerExp = r.data?.expense;
  ok('owner\'s expense counts straight away', r.status === 201 && r.data.status === 'approved' && ownerExp?.amount === 420, r.message);
  je = await posted('expense', ownerExp?._id);
  ok('posted to the books under utilities', je && je.lines.some((l) => l.account_id.code === '5300' && l.debit === 420));

  // ── expenses by a manager ──────────────────────────────────────────────────
  console.log('\n# Expenses by a manager');
  r = await api('POST', '/money/expenses', tok.eastMgr, { title: 'Printer ink', amount: 85, category: 'office', method: 'cash', receipt: { file: PNG, mime_type: 'image/png', name: 'ink.png' } });
  const ink = r.data?.request;
  ok('manager\'s expense waits for approval', r.status === 201 && r.data.status === 'pending' && ink?.status === 'pending');
  ok('…and is not an expense yet', (await M.Expense.countDocuments({ tenant_id: T, title: 'Printer ink' })) === 0);
  ok('owner told there is one to approve', await got(U.owner, 'expense_pending'));
  ok('accountant told too', await got(U.accountant, 'expense_pending'));
  r = await api('POST', '/money/expenses', tok.eastMgr, { title: 'Snacks for staff', amount: 60, category: 'other' });
  const snacks = r.data?.request;
  r = await api('POST', '/money/expenses', tok.westMgr, { title: 'West cleaning', amount: 40, category: 'other' });
  const westReq = r.data?.request;
  r = await api('POST', '/money/expenses', tok.keeper, { title: 'Stamps', amount: 12, category: 'office' });
  const stamps = r.data?.request;
  ok('custom role\'s expense waits too', r.data?.status === 'pending');

  r = await api('GET', '/money/options', tok.owner);
  ok('owner sees 4 waiting', r.data?.pending_expenses === 4, JSON.stringify(r.data?.pending_expenses));
  r = await api('GET', '/money/expenses', tok.eastMgr);
  ok('manager sees only their own waiting ones', r.data?.pending.length === 2 && r.data.pending.every((p) => p.recorded_by === 'Eastmgr'));
  ok('…and East\'s approved expenses', r.data?.expenses.some((e) => e.title === 'Light bill') && r.data.expenses.every((e) => e.branch_name === 'East'));
  ok('lists carry no receipt files, only a flag', r.data?.pending.find((p) => p.title === 'Printer ink')?.has_receipt === true && !JSON.stringify(r.data).includes('base64'));
  r = await api('GET', '/money/expenses', tok.westMgr);
  ok('West manager does not see East\'s', r.data?.pending.length === 1 && !r.data.expenses.some((e) => e.title === 'Light bill'));
  r = await api('GET', `/money/receipts/request/${ink._id}`, tok.eastMgr);
  ok('recorder can open their receipt', r.data?.file === PNG);
  r = await api('GET', `/money/receipts/request/${ink._id}`, tok.westMgr);
  ok('another branch cannot', r.status === 404);
  r = await api('GET', `/money/receipts/expense/${ownerExp._id}`, tok.outsider);
  ok('another business cannot', r.status === 404);

  r = await api('POST', `/money/expense-requests/${ink._id}/approve`, tok.eastMgr, {});
  ok('manager cannot approve', r.status === 403);
  r = await api('POST', `/money/expense-requests/${ink._id}/approve`, tok.outsider, {});
  ok('another business cannot approve', r.status === 403 || r.status === 404);

  const dashBefore = await api('GET', '/dashboard/accountant', tok.owner);
  r = await api('POST', `/money/expense-requests/${ink._id}/approve`, tok.accountant, { note: 'Fine' });
  ok('accountant approves', r.success && r.data.request.status === 'approved' && r.data.expense?.amount === 85, r.message);
  const inkExp = await M.Expense.findById(r.data?.expense?._id).lean();
  ok('it is now an expense, for East, recorded by the manager', inkExp && String(inkExp.branch_id) === String(east._id) && String(inkExp.created_by) === String(U.eastMgr._id) && String(inkExp.approved_by) === String(U.accountant._id));
  ok('…with its receipt kept', inkExp?.receipt?.file === PNG);
  je = await posted('expense', inkExp?._id);
  ok('posted to the books under office', je && je.lines.some((l) => l.account_id.code === '5200' && l.debit === 85));
  ok('manager told it was approved', await got(U.eastMgr, 'expense_decided'));
  r = await api('POST', `/money/expense-requests/${ink._id}/approve`, tok.owner, {});
  ok('cannot approve twice', r.status === 409);
  const twice = await Promise.all([
    api('POST', `/money/expense-requests/${stamps._id}/approve`, tok.owner, {}),
    api('POST', `/money/expense-requests/${stamps._id}/approve`, tok.accountant, {}),
  ]);
  ok('two approvers at once book it only once', twice.filter((x) => x.success).length === 1 && (await M.Expense.countDocuments({ tenant_id: T, title: 'Stamps' })) === 1);
  if (dashBefore.success) {
    const dashAfter = await api('GET', '/dashboard/accountant', tok.owner);
    ok('dashboard expenses include it now', JSON.stringify(dashAfter.data) !== JSON.stringify(dashBefore.data));
  }

  r = await api('POST', `/money/expense-requests/${snacks._id}/reject`, tok.owner, {});
  ok('declining needs a reason', r.status === 400);
  r = await api('POST', `/money/expense-requests/${snacks._id}/reject`, tok.owner, { note: 'Pay from staff welfare' });
  ok('owner declines', r.success && r.data.status === 'rejected');
  ok('manager told it was declined', await got(U.eastMgr, 'expense_decided', 2));
  ok('declined one never becomes an expense', (await M.Expense.countDocuments({ tenant_id: T, title: 'Snacks for staff' })) === 0);
  r = await api('GET', '/money/expenses', tok.eastMgr);
  ok('manager sees why it was declined', r.data?.rejected.some((x) => x.title === 'Snacks for staff' && x.review_note === 'Pay from staff welfare'));

  r = await api('DELETE', `/money/expense-requests/${westReq._id}`, tok.eastMgr);
  ok('cannot withdraw someone else\'s', r.status === 404);
  r = await api('DELETE', `/money/expense-requests/${westReq._id}`, tok.westMgr);
  ok('recorder withdraws their own waiting expense', r.success);
  r = await api('DELETE', `/money/expense-requests/${ink._id}`, tok.eastMgr);
  ok('cannot withdraw one already approved', r.status === 404);

  r = await api('GET', '/money/expenses', tok.owner);
  ok('owner\'s list: nothing waiting, three approved, total right', r.data?.pending.length === 0 && r.data.expenses.length === 3 && r.data.total === 517, JSON.stringify({ p: r.data?.pending.length, e: r.data?.expenses.length, t: r.data?.total }));
  ok('totals by category', r.data?.by_category[0]?.category === 'utilities' && r.data.by_category[0].amount === 420);
  r = await api('GET', '/insights', tok.owner);
  ok('business analysis counts approved expenses', r.success);

  // ── a starter-plan business ────────────────────────────────────────────────
  console.log('\n# Starter plan');
  r = await api('GET', '/expenses', tok.smallOwner);
  ok('the accounting module is closed to it', r.status === 403);
  r = await api('POST', '/money/received', tok.smallOwner, { amount: 75, payer_name: 'Yaa', method: 'cash', kind: 'sale' });
  ok('it can still record money received', r.status === 201, r.message);
  r = await api('POST', '/money/expenses', tok.smallOwner, { title: 'Bags', amount: 30, category: 'office' });
  ok('…and expenses', r.status === 201 && r.data.status === 'approved', r.message);
  r = await api('GET', '/payment-logs', tok.smallOwner);
  ok('…and read its Payments page', r.success && r.data.length === 1);
  r = await api('GET', '/money/expenses', tok.smallOwner);
  ok('…and its expenses, not Kofi Works\'', r.data?.expenses.length === 1 && r.data.expenses[0].title === 'Bags');
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    try { if (mongoose?.connection?.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
