// Who gets which in-app notification, the task events, and the hourly low-stock check.
const path = require('path'); const SRC = path.join(__dirname, '../src');
process.env.JWT_SECRET = 'test-secret'; process.env.NODE_ENV = 'test';

// ── in-memory models ─────────────────────────────────────────────────────────
let seq = 1;
const val = (d, k) => k.split('.').reduce((o, x) => (o == null ? o : o[x]), d);
const test1 = (v, cond) => {
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
    if ('$in' in cond) return cond.$in.map(String).includes(String(v));
    if ('$nin' in cond) return !cond.$nin.map(String).includes(String(v));
    if ('$ne' in cond) return cond.$ne === null ? v != null : String(v) !== String(cond.$ne);
    return true;
  }
  if (cond === null) return v == null;
  return String(v) === String(cond);
};
const matches = (d, q = {}) => Object.entries(q).every(([k, c]) => test1(val(d, k), c));
class Query {
  constructor(fn) { this.fn = fn; this.pop = null; }
  populate(field) { this.pop = field; return this; }
  select() { return this; } lean() { return this; } sort() { return this; } limit() { return this; }
  cursor() { const self = this; return { async *[Symbol.asyncIterator]() { for (const r of await self.fn()) yield r; } }; }
  then(a, b) {
    const fill = (x) => (x && this.pop ? { ...x, [this.pop]: models.Role.rows.find(ro => String(ro._id) === String(x[this.pop])) || null } : x);
    return Promise.resolve().then(() => { const r = this.fn(); return Array.isArray(r) ? r.map(fill) : fill(r); }).then(a, b);
  }
}
const doc = (d) => d && Object.assign(d, { toJSON() { const { toJSON, save, ...rest } = this; return rest; }, async save() { return this; } });
function coll(name) {
  const rows = [];
  return {
    rows,
    find: (q) => new Query(() => rows.filter(r => matches(r, q))),
    findOne: (q) => new Query(() => doc(rows.find(r => matches(r, q))) || null),
    async insertMany(list) { return list.map(d => { const r = doc({ _id: `${name}${seq++}`, createdAt: new Date(), ...d }); rows.push(r); return r; }); },
    async create(d) { const r = doc({ _id: `${name}${seq++}`, ...d }); rows.push(r); return r; },
    async updateOne(q, u) { const d = rows.find(r => matches(r, q)); if (d) Object.assign(d, u.$set || {}); },
  };
}
const models = { User: coll('u'), Employee: coll('e'), Notification: coll('n'), Role: coll('r'), Product: coll('p'), WorkTask: coll('w'), AuditLog: coll('a') };
require.cache[path.join(SRC, 'models/index.js')] = { loaded: true, exports: models };
const pushed = [];
require.cache[path.join(SRC, 'sockets/io.js')] = { loaded: true, exports: {
  getIO: () => ({ to: (room) => ({ emit: (ev, d) => pushed.push({ room, ev, d }) }) }), setIO() {}, userRoom: (id) => `user_${id}`,
} };

const { notify } = require(path.join(SRC, 'services/staffNotifyService.js'));
const { runLowStockSweep } = require(path.join(SRC, 'utils/lowStockAlerts.js'));
const tasks = require(path.join(SRC, 'controllers/taskController.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(cond ? 'PASS' : 'FAIL', name, extra); };
const inbox = (u) => models.Notification.rows.filter(n => String(n.user_id) === String(u._id));
const tick = () => new Promise(r => setTimeout(r, 20));

(async () => {
  const T = 'T1', A = 'BranchA', B = 'BranchB';
  const mk = (role, branch, extra = {}) => { const u = { _id: `u${seq++}`, tenant_id: T, role, branch_id: branch, is_active: true, name: role, ...extra }; models.User.rows.push(u); return u; };
  const owner = mk('business_owner', null);
  const hrA = mk('hr_manager', A);
  const mgrA = mk('branch_manager', A);
  const mgrB = mk('branch_manager', B);
  const cashierA = mk('sales_staff', A);
  const warehouseA = mk('warehouse_staff', A);
  const role = { _id: 'R1', permissions: ['pages.v2', 'page:/inventory'], is_active: true }; models.Role.rows.push(role);
  const stockClerkA = mk('custom', A, { custom_role_id: 'R1' });
  const leftCompany = mk('branch_manager', A, { is_active: false });
  mk('platform_admin', null);
  const otherTenantOwner = { _id: 'uX', tenant_id: 'T2', role: 'business_owner', is_active: true }; models.User.rows.push(otherTenantOwner);

  // ── 1. recipient rules ─────────────────────────────────────────────────────
  const workerUser = mk('employee', A);
  const managerEmp = { _id: 'E-mgr', tenant_id: T, user_id: mgrA._id }; models.Employee.rows.push(managerEmp);
  const noLoginEmp = { _id: 'E-nologin', tenant_id: T, user_id: null }; models.Employee.rows.push(noLoginEmp);
  let n = await notify('leave_requested', { tenantId: T, branchId: A, employees: ['E-mgr', 'E-nologin'], actor: workerUser, title: 'Leave request from Ama' });
  const got = models.Notification.rows.map(x => String(x.user_id));
  ok('leave request reaches the owner, HR and the branch manager', got.includes(owner._id) && got.includes(hrA._id) && got.includes(mgrA._id));
  ok('not the manager of another branch', !got.includes(mgrB._id));
  ok('not a cashier', !got.includes(cashierA._id));
  ok('not someone who has left', !got.includes(leftCompany._id));
  ok('not another business, nor the platform admin', !got.includes('uX') && !models.Notification.rows.some(x => x.role === 'platform_admin'));
  ok('not the person who asked', !got.includes(workerUser._id));
  ok('each person notified once (manager is both named and in the audience)', got.filter(id => id === mgrA._id).length === 1, String(n));
  ok('pushed live to each person', pushed.length === n && pushed.every(p => p.ev === 'notification' && p.room.startsWith('user_')));

  models.Notification.rows.length = 0;
  await notify('low_stock', { tenantId: T, branchId: A, title: 'Low' });
  const lows = models.Notification.rows.map(x => String(x.user_id));
  ok('custom role with the Inventory page gets stock alerts for its branch', lows.includes(stockClerkA._id));
  ok('warehouse staff of the branch get stock alerts', lows.includes(warehouseA._id));
  ok('the other branch does not', !lows.includes(mgrB._id));
  n = await notify('nonsense_event', { tenantId: T, title: 'x' });
  ok('an unknown event is ignored, not thrown', n === 0);

  // ── 2. tasks ───────────────────────────────────────────────────────────────
  models.Notification.rows.length = 0;
  const assigneeEmp = { _id: 'E-cash', tenant_id: T, user_id: cashierA._id, name: 'Kofi', branch_id: A, status: 'active' }; models.Employee.rows.push(assigneeEmp);
  const res = () => ({ code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
  const req = { tenant_id: T, user: { _id: owner._id, name: 'Owner', role: 'business_owner' }, body: { title: 'Count the shelf', due_date: '2026-12-30', assignee_ids: ['E-cash'] }, branchFilter: {} };
  let r = res(); await tasks.createTasks(req, r); await tick();
  ok('task created', r.code === 201, JSON.stringify(r.body).slice(0, 80));
  ok('assignee is told about the new task', inbox(cashierA).some(x => x.event === 'task_assigned' && /Count the shelf/.test(x.title) && x.link === '/tasks'));
  ok('the person assigning is not', inbox(owner).length === 0);
  const task = models.WorkTask.rows[0];
  r = res(); await tasks.setStatus({ tenant_id: T, params: { id: task._id }, user: { _id: cashierA._id, name: 'Kofi', role: 'sales_staff' }, body: { status: 'done' }, branchFilter: {} }, r); await tick();
  ok('whoever assigned it hears it is done', inbox(owner).some(x => x.event === 'task_completed'), JSON.stringify(r.body).slice(0, 80));
  const before = inbox(owner).length;
  r = res(); await tasks.setStatus({ tenant_id: T, params: { id: task._id }, user: { _id: cashierA._id, name: 'Kofi', role: 'sales_staff' }, body: { status: 'done' }, branchFilter: {} }, r); await tick();
  ok('marking it done again does not notify twice', inbox(owner).length === before);

  // ── 3. low stock ───────────────────────────────────────────────────────────
  models.Notification.rows.length = 0;
  const rice = { _id: 'P1', tenant_id: T, name: 'Rice', is_active: true, item_type: 'product', low_stock_threshold: 5, stock_qty: 12, branch_stock: [{ branch_id: A, qty: 2 }, { branch_id: B, qty: 10 }] };
  const oil = { _id: 'P2', tenant_id: T, name: 'Oil', is_active: true, item_type: 'product', low_stock_threshold: 5, stock_qty: 0, branch_stock: [{ branch_id: A, qty: 0 }] };
  const fine = { _id: 'P3', tenant_id: T, name: 'Salt', is_active: true, item_type: 'product', low_stock_threshold: 5, stock_qty: 50, branch_stock: [] };
  const svc = { _id: 'P4', tenant_id: T, name: 'Delivery', is_active: true, item_type: 'service', low_stock_threshold: 5, stock_qty: 0, branch_stock: [] };
  models.Product.rows.push(rice, oil, fine, svc);
  await runLowStockSweep();
  const aAlerts = inbox(mgrA).filter(x => x.event === 'low_stock');
  ok('one grouped alert for branch A', aAlerts.length === 1 && /2 products are running low \(1 out of stock\)/.test(aAlerts[0].title), aAlerts[0]?.title);
  ok('it names the products and what is left', /Rice \(2 left\)/.test(aAlerts[0].message) && /Oil \(0 left\)/.test(aAlerts[0].message));
  ok('branch B is not told (it has enough)', inbox(mgrB).length === 0);
  ok('services are never stock-checked', !/Delivery/.test(aAlerts[0].message));
  await runLowStockSweep();
  ok('the next hourly run does not repeat it', inbox(mgrA).filter(x => x.event === 'low_stock').length === 1);
  rice.branch_stock[0].qty = 40; await runLowStockSweep();
  rice.branch_stock[0].qty = 1; await runLowStockSweep();
  const again = inbox(mgrA).filter(x => x.event === 'low_stock');
  ok('after restocking and running low again, it alerts again', again.length === 2 && /Low stock: Rice/.test(again[1].title), again[1]?.title);

  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
