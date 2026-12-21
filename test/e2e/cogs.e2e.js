// End-to-end: what a sale's goods cost, as the ledger records it.
//
// A product costs its cost price, a service costs nothing (no stock leaves) and
// a bundle costs its parts. This holds on the till, on refunds, on internal
// orders and on online orders. Online and internal orders used to book the
// whole selling price as cost; db:fix-sale-cogs corrects those, once.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_cogs_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6300 + Math.floor(Math.random() * 90);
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
  const accounting = require(path.join(ROOT, 'src/services/accountingService'));
  const { costOfItems } = require(path.join(ROOT, 'src/services/costOfSales'));
  const { fulfillStorefrontOrders } = require(path.join(ROOT, 'src/services/paymentService'));
  const { fixTenant } = require(path.join(ROOT, 'src/config/fixSaleCogs'));
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const hash = await bcrypt.hash(PASSWORD, 10);
  const now = Date.now();

  const tenant = await M.Tenant.create({ business_name: 'Efua Mart', slug: `efua-${now}`, email: `efua-${now}@e2e-cogs.test`, plan: 'enterprise', subscription_status: 'active', subscription_expires_at: new Date(now + 30 * DAY), max_users: 99 });
  const T = tenant._id;
  await accounting.seedChartOfAccounts(T);
  const branch = await M.Branch.create({ tenant_id: T, name: 'Main', slug: 'main' });
  const stock = (qty) => ({ stock_qty: qty, branch_stock: [{ branch_id: branch._id, qty }] });
  const rice = await M.Product.create({ tenant_id: T, name: 'Rice', price: 50, cost_price: 30, ...stock(100) });
  const oil = await M.Product.create({ tenant_id: T, name: 'Oil', price: 20, cost_price: 10, ...stock(100) });
  const design = await M.Product.create({ tenant_id: T, name: 'Logo design', item_type: 'service', price: 200, cost_price: 80 });
  const pack = await M.Product.create({ tenant_id: T, name: 'Kitchen pack', item_type: 'bundle', price: 150, cost_price: 0, bundle_items: [{ product_id: rice._id, quantity: 2 }, { product_id: oil._id, quantity: 1 }] });
  const owner = await M.User.create({ tenant_id: T, name: 'Efua', email: `owner-${now}@e2e-cogs.test`, password_hash: hash, role: 'business_owner' });
  const till = await M.User.create({ tenant_id: T, name: 'Kojo', email: `till-${now}@e2e-cogs.test`, password_hash: hash, role: 'sales_staff', branch_id: branch._id });

  const cogs5001 = await M.Account.findOne({ tenant_id: T, code: '5001' }).lean();
  const inv1120 = await M.Account.findOne({ tenant_id: T, code: '1120' }).lean();
  const booked = async (orderId, accId = cogs5001._id) => {
    const es = await M.JournalEntry.find({ tenant_id: T, source_id: orderId, status: 'posted' }).lean();
    return Math.round(es.flatMap((e) => e.lines).filter((l) => String(l.account_id) === String(accId)).reduce((s, l) => s + l.debit - l.credit, 0) * 100) / 100;
  };

  console.log('\n# What goods cost');
  let c = await costOfItems(T, [{ product_id: rice._id, quantity: 2 }, { product_id: design._id, quantity: 1, item_type: 'service' }, { product_id: pack._id, quantity: 1 }]);
  ok('rice 2×30, a service 0, a pack of 2 rice + 1 oil = 70', c.total === 130 && c.lines.join() === '60,0,70', JSON.stringify(c));
  c = await costOfItems(T, [{ product_id: design._id, quantity: 3 }]);
  ok('a service costs nothing even with a cost price on file', c.total === 0);
  c = await costOfItems(T, [{ product_id: new mongoose.Types.ObjectId(), quantity: 2 }, { product_name: 'Custom', quantity: 1 }]);
  ok('a deleted product or a line with no product costs nothing', c.total === 0);

  server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), RATE_LIMIT_DISABLED: 'true', GTHINK_API_KEY: '', MNOTIFY_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 150 && !/Connected to MongoDB/.test(log); i++) await sleep(200);
  await sleep(300);
  const login = async (u) => (await (await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: u.email, password: PASSWORD }) })).json()).data?.token;
  const tok = { owner: await login(owner), till: await login(till) };
  ok('signed in', tok.owner && tok.till);

  console.log('\n# The till');
  let r = await api('POST', '/pos/shifts/open', tok.till, { opening_float: 0 });
  ok('shift opened', r.success, r.message);
  r = await api('POST', '/pos/sale', tok.till, { items: [{ product_id: rice._id, quantity: 2 }, { product_id: design._id, quantity: 1 }], payment_method: 'cash', amount_tendered: 500 });
  ok('sold 2 rice and a logo design', r.success, r.message);
  const posOrder = await M.Order.findOne({ tenant_id: T, source: 'pos' }).lean();
  ok('cost booked: 60 for the rice, nothing for the design', (await booked(posOrder._id)) === 60, String(await booked(posOrder._id)));
  r = await api('POST', '/pos/refund', tok.till, { order_number: posOrder.order_number, items: [{ product_id: String(design._id), quantity: 1 }] });
  ok('design refunded', r.success, r.message);
  ok('…and the cost is unchanged, since it never had one', (await booked(posOrder._id)) === 60, String(await booked(posOrder._id)));
  r = await api('POST', '/pos/refund', tok.till, { order_number: posOrder.order_number, items: [{ product_id: String(rice._id), quantity: 1 }] });
  ok('one rice refunded: cost back down to 30', r.success && (await booked(posOrder._id)) === 30, `${r.message} ${await booked(posOrder._id)}`);

  console.log('\n# Internal orders');
  const line = (p, q) => ({ product_id: p._id, product_name: p.name, quantity: q, unit_price: p.price, total: p.price * q, item_type: p.item_type || 'product' });
  const internal = await M.Order.create({ tenant_id: T, branch_id: branch._id, order_number: `INT-${now}`, customer_name: 'Ama', source: 'internal', payment_status: 'pending', items: [line(rice, 1), line(pack, 1)], subtotal: 200, total: 200 });
  r = await api('PATCH', `/orders/${internal._id}/pay`, tok.owner, { payment_method: 'cash' });
  ok('marked paid', r.success, r.message);
  ok('cost booked 100 (rice 30 + pack 70), not the 200 it sold for', (await booked(internal._id)) === 100, String(await booked(internal._id)));
  ok('inventory down by the same 100', (await booked(internal._id, inv1120._id)) === -100, String(await booked(internal._id, inv1120._id)));

  console.log('\n# Online orders');
  const online = await M.Order.create({ tenant_id: T, branch_id: branch._id, order_number: `WEB-${now}`, customer_name: 'Yaw', customer_email: 'yaw@e2e-cogs.test', source: 'storefront', payment_status: 'pending', items: [line(rice, 2), line(design, 1)], subtotal: 300, total: 300 });
  await fulfillStorefrontOrders({ orderIds: [online._id] });
  ok('paid online: cost booked 60, not 300', (await booked(online._id)) === 60, String(await booked(online._id)));

  console.log('\n# Correcting old sales');
  // How it used to be booked: the whole subtotal as cost.
  const old = await M.Order.create({ tenant_id: T, order_number: `OLD-${now}`, customer_name: 'Esi', source: 'internal', payment_status: 'paid', items: [line(rice, 1), line(design, 1)], subtotal: 250, total: 250 });
  await accounting.postSaleEntry({ tenantId: T, amount: 250, cogsAmount: 250, reference: old.order_number, date: new Date(now - 10 * DAY), sourceId: old._id });
  const oldPos = await M.Order.create({ tenant_id: T, order_number: `OLDPOS-${now}`, customer_name: 'Walk-in', source: 'pos', payment_status: 'paid', items: [line(rice, 1)], subtotal: 50, total: 50 });
  await accounting.postSaleEntry({ tenantId: T, amount: 50, cogsAmount: 50, reference: oldPos.order_number, date: new Date(now - 10 * DAY), sourceId: oldPos._id });
  const lines = [];
  let fix = await fixTenant(T, { apply: false, log: (s) => lines.push(s) });
  ok('dry run finds the one wrong sale, and only it', fix.fixed === 1 && fix.amount === 220 && lines.join().includes(old.order_number), JSON.stringify({ fix, lines }));
  ok('…and writes nothing', (await M.JournalEntry.countDocuments({ tenant_id: T, reference: /^COGSFIX-/ })) === 0 && (await booked(old._id)) === 250);
  fix = await fixTenant(T, { apply: true, log: () => {} });
  ok('applied: the old sale now costs 30', fix.fixed === 1 && (await booked(old._id)) === 30, String(await booked(old._id)));
  ok('…and inventory gets the 220 back', (await booked(old._id, inv1120._id)) === -30);
  const adj = await M.JournalEntry.findOne({ tenant_id: T, reference: `COGSFIX-${old.order_number}` }).lean();
  ok('the correction is a separate entry dated with the sale', adj && Math.abs(new Date(adj.entry_date) - (now - 10 * DAY)) < DAY);
  ok('a POS sale is left alone (POS was never wrong)', (await booked(oldPos._id)) === 50);
  ok('sales booked since the fix are left alone', (await booked(internal._id)) === 100 && (await booked(online._id)) === 60);
  fix = await fixTenant(T, { apply: true, log: () => {} });
  ok('running it again changes nothing', fix.fixed === 0 && (await booked(old._id)) === 30);

  const tb = await M.JournalEntry.find({ tenant_id: T, status: 'posted' }).lean();
  ok('every entry balances', tb.every((e) => Math.abs(e.total_debit - e.total_credit) < 0.01));
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    try { if (mongoose?.connection?.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
