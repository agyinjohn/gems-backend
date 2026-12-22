// Phase 3: the remaining events — till, stock, purchasing, projects, money,
// and alerts about your own account.
const path = require('path'); const SRC = path.join(__dirname, '../src');
process.env.JWT_SECRET = 'test-secret'; process.env.NODE_ENV = 'test'; process.env.FRONTEND_URL = 'https://app.test';

// ── in-memory models ─────────────────────────────────────────────────────────
let seq = 1;
const val = (d, k) => k.split('.').reduce((o, x) => (o == null ? o : o[x]), d);
const cmp = (v) => (v instanceof Date ? +v : v);
function test1(v, c) {
  if (c && typeof c === 'object' && !Array.isArray(c) && !(c instanceof Date)) {
    return Object.entries(c).every(([op, x]) => {
      if (op === '$in') return x.map(String).includes(String(v));
      if (op === '$nin') return !x.map(y => (y == null ? y : String(y))).includes(v == null ? v : String(v)) && !(x.includes(null) && v == null);
      if (op === '$ne') return x === null ? v != null : String(v) !== String(x);
      if (op === '$lte') return v != null && cmp(v) <= cmp(x);
      if (op === '$lt') return v != null && cmp(v) < cmp(x);
      if (op === '$gte') return v != null && cmp(v) >= cmp(x);
      if (op === '$gt') return v != null && cmp(v) > cmp(x);
      return true;
    });
  }
  if (c === null) return v == null;
  return String(v) === String(c);
}
function matches(d, q = {}) {
  return Object.entries(q).every(([k, c]) => {
    if (k === '$or') return c.some(s => matches(d, s));
    if (k === '$and') return c.every(s => matches(d, s));
    return test1(val(d, k), c);
  });
}
const POP = { custom_role_id: 'Role', branch_id: 'Branch' };
class Query {
  constructor(fn) { this.fn = fn; this.pops = []; }
  populate(field) { this.pops.push(field); return this; }
  select() { return this; } lean() { return this; } sort() { return this; } limit() { return this; }
  then(a, b) {
    const fill = (x) => {
      if (!x) return x;
      const out = { ...x };
      for (const f of this.pops) out[f] = models[POP[f]].rows.find(r => String(r._id) === String(x[f])) || null;
      return out;
    };
    return Promise.resolve().then(() => { const r = this.fn(); return Array.isArray(r) ? r.map(fill) : fill(r); }).then(a, b);
  }
}
const apply = (d, u) => { const set = u.$set || (Object.keys(u).some(k => k.startsWith('$')) ? {} : u); Object.assign(d, set); };
function coll(name) {
  const rows = [];
  return {
    rows,
    find: (q) => new Query(() => rows.filter(r => matches(r, q))),
    findOne: (q) => new Query(() => rows.find(r => matches(r, q)) || null),
    findById: (id) => new Query(() => rows.find(r => String(r._id) === String(id)) || null),
    async findByIdAndUpdate(id, u) { const d = rows.find(r => String(r._id) === String(id)); if (d) apply(d, u); return d; },
    async updateOne(q, u) { const d = rows.find(r => matches(r, q)); if (d) apply(d, u); return { modifiedCount: d ? 1 : 0 }; },
    async updateMany(q, u) { rows.filter(r => matches(r, q)).forEach(d => apply(d, u)); },
    async countDocuments(q) { return rows.filter(r => matches(r, q)).length; },
    async exists(q) { return rows.some(r => matches(r, q)) ? { _id: 1 } : null; },
    async insertMany(list) { return list.map(d => { const r = { _id: `${name}${seq++}`, createdAt: new Date(), ...d }; rows.push(r); return r; }); },
    async aggregate([{ $match }]) {
      const hit = rows.filter(r => matches(r, $match));
      return hit.length ? [{ count: hit.length, total: hit.reduce((s, r) => s + (r.total || 0), 0) }] : [];
    },
  };
}
const models = Object.fromEntries(['User', 'Employee', 'Notification', 'Role', 'Tenant', 'Branch', 'Order', 'PurchaseOrder', 'LeaveRequest', 'Product', 'Invoice', 'Contract', 'PosShift', 'Todo', 'CompanyDocument', 'ProjectTask', 'Project']
  .map(n => [n, coll(n.toLowerCase())]));
require.cache[path.join(SRC, 'models/index.js')] = { loaded: true, exports: models };
require.cache[path.join(SRC, 'sockets/io.js')] = { loaded: true, exports: { getIO: () => null, setIO() {}, userRoom: (id) => `user_${id}` } };
const mails = []; let mailFails = false;
require.cache[path.join(SRC, 'services/platformMailService.js')] = { loaded: true, exports: {
  sendPlatformMail: async (m) => { if (mailFails) throw new Error('smtp down'); mails.push(m); return { sent: true }; },
} };
const texts = []; const platformTexts = [];
require.cache[path.join(SRC, 'services/smsService.js')] = { loaded: true, exports: {
  normalisePhone: (r) => { const d = String(r || '').replace(/[^\d+]/g, ''); if (!d) return null; return d.startsWith('0') ? `+233${d.slice(1)}` : d.startsWith('+') ? d : `+${d}`; },
  sendSms: async (m) => { texts.push(m); return { sent: true }; },
  dispatchToProvider: async (m) => { platformTexts.push(m); return { sent: true }; },
} };
const charges = {};
require.cache[path.join(SRC, 'controllers/billingController.js')] = { loaded: true, exports: { chargeCard: async (id) => charges[id] || { success: false, message: 'Declined' } } };


// The till controller pulls in a lot; only closeShift is under test here.
const stub = (rel, exports) => { require.cache[path.join(SRC, rel)] = { loaded: true, exports }; };
let openShift = null;
stub('middleware/branchScope.js', { resolveWriteBranchId: async () => null });
stub('services/posService.js', { getOpenShift: async () => openShift });
stub('services/posShiftService.js', { buildZReport: () => ({}) });
for (const s of ['paymentService', 'virtualTerminalService', 'posDisplayService', 'posPendingService', 'splitService']) stub(`services/${s}.js`, {});

const { notify } = require(path.join(SRC, 'services/staffNotifyService.js'));
const { runDueAlerts } = require(path.join(SRC, 'utils/dueAlerts.js'));
const pos = require(path.join(SRC, 'controllers/posController.js'));
const settings = require(path.join(SRC, 'controllers/notificationSettingsController.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(cond ? 'PASS' : 'FAIL', name, extra); };
const inbox = (u) => models.Notification.rows.filter(n => String(n.user_id) === String(u._id));
const reset = () => { models.Notification.rows.length = 0; mails.length = 0; texts.length = 0; platformTexts.length = 0; };
const tick = () => new Promise(r => setTimeout(r, 30));

(async () => {
  const T = 'T1', A = 'BranchA', B = 'BranchB';
  models.Tenant.rows.push({ _id: T, business_name: 'Kofi Stores', phone: '0244000111', is_active: true });
  const mk = (role, branch, extra = {}) => { const u = { _id: `u${seq++}`, tenant_id: T, role, branch_id: branch, is_active: true, name: `${role} ${seq}`, email: `${role}${seq}@biz.test`, notify_prefs: {}, ...extra }; models.User.rows.push(u); return u; };
  const owner = mk('business_owner', null);
  const mgrA = mk('branch_manager', A);
  const mgrB = mk('branch_manager', B);
  const cashierA = mk('sales_staff', A);
  const storeB = mk('warehouse_staff', B);
  const accountant = mk('accountant', null);
  const lead = mk('employee', A);
  models.Employee.rows.push({ _id: 'E-lead', tenant_id: T, user_id: lead._id });

  // ── 1. till ────────────────────────────────────────────────────────────────
  const res = () => ({ status() { return this; }, json(j) { this.body = j; return this; } });
  openShift = { branch_id: A, cashier_name: 'Ama', expected_cash: 500, opening_float: 100, async save() {}, toJSON() { return {}; } };
  await pos.closeShift({ tenant_id: T, user: cashierA, body: { actual_cash: '480' } }, res()); await tick();
  let n = inbox(owner)[0];
  ok('cash short: owner and the branch manager told', n?.event === 'cash_short' && inbox(mgrA).length === 1);
  ok('…not the other branch, not the cashier who closed it', inbox(mgrB).length === 0 && inbox(cashierA).length === 0);
  ok('says short by how much, counted vs expected', n.title === 'Cash short by GHS 20.00' && n.message.includes('GHS 480.00 counted against GHS 500.00 expected'), n.title);
  reset();
  openShift = { branch_id: A, cashier_name: 'Ama', expected_cash: 500, async save() {}, toJSON() { return {}; } };
  await pos.closeShift({ tenant_id: T, user: cashierA, body: { actual_cash: '500.40' } }, res()); await tick();
  ok('loose change under GHS 1 is not news', models.Notification.rows.length === 0);
  openShift = { branch_id: A, expected_cash: 500, async save() {}, toJSON() { return {}; } };
  await pos.closeShift({ tenant_id: T, user: cashierA, body: { actual_cash: '530' } }, res()); await tick();
  ok('cash over is reported too', inbox(owner)[0]?.title === 'Cash over by GHS 30.00');

  reset();
  await notify('pos_refund', { tenantId: T, branchId: A, actor: cashierA, title: 'Refund', link: '/pos/shifts' });
  ok('refund: owner and branch manager, in app only by default', inbox(owner).length === 1 && inbox(mgrA).length === 1 && inbox(mgrB).length === 0 && mails.length === 0);

  // ── 2. stock and purchasing ────────────────────────────────────────────────
  reset();
  await notify('stock_transfer_in', { tenantId: T, branchId: B, actor: mgrA, title: '10 boxes on the way' });
  ok('transfer: the receiving branch manager and store hear', inbox(mgrB).length === 1 && inbox(storeB).length === 1);
  ok('…not the sending manager, nor the owner', inbox(mgrA).length === 0 && inbox(owner).length === 0);

  reset();
  const buyer = mk('procurement_officer', A);
  await notify('po_received', { tenantId: T, branchId: A, users: [buyer._id], actor: mgrA, title: 'Goods received' });
  ok('goods received: the buyer and accounts (to pay)', inbox(buyer).length === 1 && inbox(accountant).length === 1 && inbox(owner).length === 0);

  // ── 3. projects ────────────────────────────────────────────────────────────
  reset();
  await notify('client_message', { tenantId: T, branchId: A, employees: ['E-lead'], title: 'Message from Esi' });
  ok('client message: the project lead and the managers', inbox(lead).length === 1 && inbox(owner).length === 1 && inbox(mgrA).length === 1 && inbox(mgrB).length === 0);
  ok('client message goes by email by default', mails.some(m => m.to === lead.email));
  reset();
  await notify('report_comment', { tenantId: T, users: [lead._id], actor: owner, title: 'Reply' });
  ok('report reply: only the author', models.Notification.rows.length === 1 && inbox(lead).length === 1);

  // ── 4. your own account ────────────────────────────────────────────────────
  reset();
  lead.notify_prefs = { password_changed: { in_app: false, email: false, sms: true } };
  await notify('password_changed', { tenantId: T, users: [lead._id], title: 'Your password was changed' });
  ok('security: in app and email cannot be switched off', inbox(lead).length === 1 && mails.some(m => m.to === lead.email));
  ok('security: told no one else', models.Notification.rows.length === 1);
  ok('security text never falls back to the business phone', platformTexts.length === 0);
  lead.notify_phone = '+233201234567';
  reset();
  await notify('password_changed', { tenantId: T, users: [lead._id], title: 'Your password was changed' });
  ok('…but goes to their own number, paid by GEMS', platformTexts.length === 1 && platformTexts[0].to === '+233201234567' && texts.length === 0);
  reset();
  const admin = { _id: 'uAdmin', tenant_id: undefined, role: 'platform_admin', is_active: true, email: 'admin@gems.test', name: 'Admin', notify_prefs: {} };
  models.User.rows.push(admin);
  await notify('account_locked', { tenantId: undefined, users: [admin._id], title: 'Your account was locked' });
  ok('platform admins (no business) still get alerts about their own account', inbox(admin).length === 1 && mails.some(m => m.to === admin.email));
  await notify('pos_refund', { tenantId: undefined, users: [admin._id], title: 'x' });
  ok('…but business events without a business go nowhere', inbox(admin).length === 1);

  let r = { status: 200 };
  const call = async (fn, user, body) => { let j; await fn({ user: { _id: user._id }, body }, { status(s) { r.status = s; return this; }, json(x) { j = x; return this; } }); return j; };
  let view = await call(settings.getSettings, cashierA);
  let keys = view.data.events.map(e => e.key);
  ok('cashier: asked about reviews and their own account, not refunds or invoices', keys.includes('review_posted') && keys.includes('password_changed') && !keys.includes('pos_refund') && !keys.includes('invoice_overdue'));
  view = await call(settings.getSettings, accountant);
  keys = view.data.events.map(e => e.key);
  ok('accountant: asked about overdue invoices, contracts and goods received', keys.includes('invoice_overdue') && keys.includes('contract_ending') && keys.includes('po_received'));

  // ── 5. overdue invoices and contracts ending ───────────────────────────────
  reset();
  const DAY = 86400000; const now = new Date();
  models.Invoice.rows.push(
    { _id: 'i1', tenant_id: T, branch_id: A, invoice_number: 'INV-1', customer_name: 'Abena', status: 'sent', amount_due: 300, due_date: new Date(+now - 2 * DAY) },
    { _id: 'i2', tenant_id: T, branch_id: A, invoice_number: 'INV-2', customer_name: 'Yaw', status: 'partially_paid', amount_due: 200, due_date: new Date(+now - DAY) },
    { _id: 'i3', tenant_id: T, branch_id: B, invoice_number: 'INV-3', customer_name: 'Kojo', status: 'overdue', amount_due: 50, due_date: new Date(+now - DAY) },
    { _id: 'i4', tenant_id: T, branch_id: A, invoice_number: 'INV-4', customer_name: 'Paid', status: 'paid', amount_due: 0, due_date: new Date(+now - DAY) },
    { _id: 'i5', tenant_id: T, branch_id: A, invoice_number: 'INV-5', customer_name: 'Later', status: 'sent', amount_due: 90, due_date: new Date(+now + DAY) },
    { _id: 'i6', tenant_id: T, branch_id: A, invoice_number: 'INV-6', customer_name: 'Draft', status: 'draft', amount_due: 90, due_date: new Date(+now - DAY) },
  );
  models.Contract.rows.push(
    { _id: 'c1', tenant_id: T, branch_id: A, contract_number: 'CT-1', title: 'Office cleaning', customer_name: 'Bank', status: 'active', end_date: new Date(+now + 10 * DAY) },
    { _id: 'c2', tenant_id: T, branch_id: A, contract_number: 'CT-2', title: 'Far off', status: 'active', end_date: new Date(+now + 60 * DAY) },
    { _id: 'c3', tenant_id: T, branch_id: A, contract_number: 'CT-3', title: 'Finished', status: 'completed', end_date: new Date(+now + 5 * DAY) },
  );
  let out = await runDueAlerts(now);
  const own = inbox(owner).map(x => x.title);
  ok('overdue invoices grouped per branch: two notifications', out.invoices === 2, JSON.stringify(own));
  ok('branch A: 2 invoices, GHS 500.00', own.includes('2 invoices are overdue (GHS 500.00)'));
  ok('branch B: one, named', own.includes('Invoice INV-3 is overdue'));
  ok('paid, draft and not-yet-due invoices left out', !inbox(owner).some(x => /INV-4|INV-5|INV-6/.test(x.message + x.title)));
  ok('accountant told; branch A manager not (not their job)', inbox(accountant).length === 3 && inbox(mgrA).filter(x => x.event === 'invoice_overdue').length === 0);
  ok('contract ending in 10 days: told once', out.contracts === 1 && inbox(mgrA).some(x => x.title === 'CT-1 ends in 10 days'));
  reset();
  out = await runDueAlerts(new Date(+now + 3600000));
  ok('a second run repeats nothing', out.invoices === 0 && out.contracts === 0 && models.Notification.rows.length === 0);
  models.Contract.rows[0].end_date = new Date(+now + 20 * DAY);
  out = await runDueAlerts(new Date(+now + 3600000));
  ok('extending a contract re-arms its reminder', out.contracts === 1);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
