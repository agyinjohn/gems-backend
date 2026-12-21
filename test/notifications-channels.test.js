// Phase 2: email and text per person's choice, the settings API, billing
// reminders and the daily summary.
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
const models = Object.fromEntries(['User', 'Employee', 'Notification', 'Role', 'Tenant', 'Branch', 'Order', 'PurchaseOrder', 'LeaveRequest', 'Product', 'CardAuthorization']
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

const { notify, channelsFor } = require(path.join(SRC, 'services/staffNotifyService.js'));
const settings = require(path.join(SRC, 'controllers/notificationSettingsController.js'));
const { runBillingCron } = require(path.join(SRC, 'utils/billingCron.js'));
const { runDailySummary } = require(path.join(SRC, 'utils/dailySummary.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(cond ? 'PASS' : 'FAIL', name, extra); };
const inbox = (u) => models.Notification.rows.filter(n => String(n.user_id) === String(u._id));
const reset = () => { models.Notification.rows.length = 0; mails.length = 0; texts.length = 0; platformTexts.length = 0; };
const call = async (fn, user, body) => {
  let status = 200, json;
  const res = { status(s) { status = s; return this; }, json(j) { json = j; return this; } };
  await fn({ user: { _id: user._id }, body }, res);
  return { status, json };
};

(async () => {
  const T = 'T1', A = 'BranchA';
  models.Tenant.rows.push({ _id: T, business_name: 'Kofi Stores', phone: '0244000111', is_active: true, subscription_status: 'active', plan: 'pro' });
  models.Branch.rows.push({ _id: A, name: 'Osu' });
  const mk = (role, branch, extra = {}) => { const u = { _id: `u${seq++}`, tenant_id: T, role, branch_id: branch, is_active: true, name: `${role} person`, email: `${role}${seq}@biz.test`, notify_prefs: {}, ...extra }; models.User.rows.push(u); return u; };
  const owner = mk('business_owner', null);
  const mgrA = mk('branch_manager', A);
  const cashier = mk('sales_staff', A);
  const worker = mk('employee', A);

  // ── 1. channels by default and by choice ───────────────────────────────────
  await notify('leave_requested', { tenantId: T, branchId: A, actor: worker, title: 'Leave request from Ama', message: '3 days', link: '/hr/leave' });
  ok('in-app by default', inbox(owner).length === 1 && inbox(mgrA).length === 1);
  ok('leave request goes by email by default', mails.some(m => m.to === owner.email) && mails.some(m => m.to === mgrA.email));
  const mail = mails.find(m => m.to === owner.email);
  ok('email names the business and links into the app', mail.subject.includes('Kofi Stores') && mail.html.includes('https://app.test/hr/leave') && mail.text.includes('https://app.test/hr/leave'));
  ok('no texts unless asked for', texts.length === 0 && platformTexts.length === 0);

  reset();
  await notify('online_order_paid', { tenantId: T, branchId: A, title: 'Order paid' });
  ok('online order: in app only by default', inbox(cashier).length === 1 && mails.length === 0);

  reset();
  cashier.notify_prefs = { online_order_paid: { in_app: false, email: true, sms: true } };
  cashier.notify_phone = '+233244555666';
  await notify('online_order_paid', { tenantId: T, branchId: A, title: 'Order paid', message: 'GHS 50' });
  ok('turning off in-app stores nothing for that person', inbox(cashier).length === 0 && inbox(mgrA).length === 1);
  ok('…but email still goes when chosen', mails.some(m => m.to === cashier.email));
  ok('text goes on the business credits, to their number', texts.length === 1 && texts[0].tenantId === T && texts[0].to === '+233244555666' && texts[0].source === 'staff_alert');
  ok('text reads title then message', texts[0].body === 'Order paid. GHS 50');

  reset();
  cashier.notify_phone = '';
  models.Employee.rows.push({ _id: 'E-cash', tenant_id: T, user_id: cashier._id, phone: '0200111222' });
  await notify('online_order_paid', { tenantId: T, branchId: A, title: 'Order paid' });
  ok('falls back to the phone on their staff record', texts.length === 1 && texts[0].to === '0200111222');

  reset();
  models.Tenant.rows[0].staff_sms_alerts = false;
  await notify('online_order_paid', { tenantId: T, branchId: A, title: 'Order paid' });
  ok('owner switched staff texts off: none sent', texts.length === 0 && mails.some(m => m.to === cashier.email));
  models.Tenant.rows[0].staff_sms_alerts = true;

  reset();
  mailFails = true;
  const n = await notify('leave_requested', { tenantId: T, branchId: A, actor: worker, title: 'Leave' });
  mailFails = false;
  ok('email failing does not undo the in-app notifications', n === 2 && inbox(owner).length === 1);

  // ── 2. billing events: locked channels, GEMS pays for the text ─────────────
  reset();
  owner.notify_prefs = { subscription_renewal_due: { in_app: false, email: false, sms: true } };
  await notify('subscription_renewal_due', { tenantId: T, title: 'Renew', message: 'Ends soon', link: '/billing' });
  ok('in-app and email cannot be switched off for billing', inbox(owner).length === 1 && mails.some(m => m.to === owner.email));
  ok('billing text sent by GEMS, not on business credits', platformTexts.length === 1 && texts.length === 0 && platformTexts[0].senderId === 'GEMS');
  ok('…to the business phone when the owner gave none', platformTexts[0].to === '+233244000111');
  ok('only the owner hears about billing', models.Notification.rows.length === 1);
  ok('channelsFor reports the lock', channelsFor(owner, 'subscription_renewal_due').email === true);
  owner.notify_prefs = {};

  // ── 3. settings API ────────────────────────────────────────────────────────
  let r = await call(settings.getSettings, cashier);
  let keys = r.json.data.events.map(e => e.key);
  ok('cashier sees sales and their own events', keys.includes('online_order_paid') && keys.includes('task_assigned') && keys.includes('leave_decided'));
  ok('cashier is not asked about payroll, purchase approvals or billing', !keys.includes('payroll_submitted') && !keys.includes('po_submitted') && !keys.some(k => k.startsWith('subscription_')));
  ok('shows the phone on their staff record', r.json.data.phone_on_file === '0200111222' && r.json.data.phone === '');
  ok('daily summary off by default for a cashier', r.json.data.daily_summary === false);
  r = await call(settings.getSettings, owner);
  keys = r.json.data.events.map(e => e.key);
  ok('owner sees billing, locked, paid by GEMS', r.json.data.events.find(e => e.key === 'subscription_expired')?.locked.includes('email') && r.json.data.events.find(e => e.key === 'subscription_expired').paid_by === 'gems');
  ok('owner: daily summary on by default', r.json.data.daily_summary === true && r.json.data.is_owner === true);

  models.Employee.rows.push({ _id: 'E-worker', tenant_id: T, user_id: worker._id }, { _id: 'E-junior', tenant_id: T, manager_id: 'E-worker' });
  r = await call(settings.getSettings, worker);
  ok('someone with people reporting to them is asked about leave requests', r.json.data.events.some(e => e.key === 'leave_requested'));

  r = await call(settings.updateSettings, cashier, { prefs: { task_assigned: { email: true, sms: 'yes' }, payroll_submitted: { email: true }, nonsense: { email: true } }, phone: '024 455 5666', daily_summary: true });
  ok('saves a choice', r.status === 200 && cashier.notify_prefs.task_assigned.email === true);
  ok('ignores non-boolean values', !('sms' in cashier.notify_prefs.task_assigned));
  ok('ignores events they cannot receive, and unknown ones', !cashier.notify_prefs.payroll_submitted && !cashier.notify_prefs.nonsense);
  ok('phone cleaned to +233', cashier.notify_phone === '+233244555666');
  ok('daily summary switched on', cashier.daily_summary === true && r.json.data.daily_summary === true);
  r = await call(settings.updateSettings, cashier, { phone: '12' });
  ok('rejects a bad phone', r.status === 400 && cashier.notify_phone === '+233244555666');
  r = await call(settings.updateSettings, cashier, { staff_sms_alerts: false });
  ok('only the owner can stop staff texts', r.status === 403 && models.Tenant.rows[0].staff_sms_alerts === true);
  r = await call(settings.updateSettings, owner, { staff_sms_alerts: false, prefs: { subscription_expired: { email: false, sms: false } } });
  ok('owner can stop staff texts', r.status === 200 && models.Tenant.rows[0].staff_sms_alerts === false && r.json.data.staff_sms_alerts === false);
  ok('locked channel cannot be saved off, the rest can', owner.notify_prefs.subscription_expired.email === undefined && owner.notify_prefs.subscription_expired.sms === false);
  r = await call(settings.updateSettings, owner, { prefs: 'all' });
  ok('rejects a malformed prefs', r.status === 400);
  models.Tenant.rows[0].staff_sms_alerts = true; owner.notify_prefs = {};

  // ── 4. billing reminders ───────────────────────────────────────────────────
  const DAY = 86400000; const now = Date.now();
  const T2 = { _id: 'T2', business_name: 'Trial Co', is_active: true, subscription_status: 'trial', trial_warning_sent: false, trial_ends_at: new Date(now + DAY / 2), card_saved: false, auto_renew: true, plan: 'starter' };
  const T3 = { _id: 'T3', business_name: 'Renew Co', is_active: true, subscription_status: 'active', subscription_expires_at: new Date(now + 2 * DAY), card_saved: false, auto_renew: true, plan: 'pro' };
  const T4 = { _id: 'T4', business_name: 'Lapsed Co', is_active: true, subscription_status: 'active', subscription_expires_at: new Date(now - DAY), card_saved: false, auto_renew: false, plan: 'pro' };
  const T5 = { _id: 'T5', business_name: 'Declined Co', is_active: true, subscription_status: 'active', subscription_expires_at: new Date(now - DAY), card_saved: true, auto_renew: true, plan: 'pro' };
  models.Tenant.rows.push(T2, T3, T4, T5);
  const own = {};
  for (const t of [T2, T3, T4, T5]) { own[t._id] = { _id: `own-${t._id}`, tenant_id: t._id, role: 'business_owner', is_active: true, name: 'Boss', email: `boss@${t._id}.test`, notify_phone: '+233200000000', notify_prefs: {} }; models.User.rows.push(own[t._id]); }
  reset();
  await runBillingCron();
  const ev = (t) => inbox(own[t._id]).map(x => x.event);
  ok('trial ending: owner told', ev(T2).includes('subscription_trial_ending') && T2.trial_warning_sent === true);
  ok('renewal due in 2 days without auto-renew: owner told', ev(T3).includes('subscription_renewal_due'));
  ok('lapsed without card: expired and told', T4.subscription_status === 'expired' && ev(T4).includes('subscription_expired'));
  ok('card declined: expired and told why', T5.subscription_status === 'expired' && inbox(own.T5).some(x => x.event === 'subscription_payment_failed' && x.message.includes('Declined')));
  ok('each by email and a GEMS text', mails.length === 4 && platformTexts.length === 4 && texts.length === 0);
  ok('the active tenant is left alone', inbox(owner).length === 0 && models.Tenant.rows[0].subscription_status === 'active');
  reset();
  await runBillingCron();
  ok('a second run tells nobody again', models.Notification.rows.length === 0 && mails.length === 0);
  T3.subscription_expires_at = new Date(now + 2.5 * DAY);
  await runBillingCron();
  ok('a new expiry date gets its own reminder', ev(T3).filter(e => e === 'subscription_renewal_due').length === 1);

  // ── 5. daily summary ───────────────────────────────────────────────────────
  for (const t of [T2, T3, T4, T5]) t.is_active = false;
  reset();
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const yesterday = new Date(today.getTime() - DAY / 2);
  models.Order.rows.push(
    { tenant_id: T, branch_id: A, payment_status: 'paid', status: 'completed', total: 120, createdAt: yesterday },
    { tenant_id: T, branch_id: 'BranchB', payment_status: 'paid', status: 'completed', total: 80, createdAt: yesterday },
    { tenant_id: T, branch_id: A, payment_status: 'paid', status: 'cancelled', total: 999, createdAt: yesterday },
    { tenant_id: T, branch_id: A, payment_status: 'paid', status: 'completed', total: 999, createdAt: new Date(today.getTime() - 2 * DAY) },
  );
  models.PurchaseOrder.rows.push({ tenant_id: T, branch_id: A, status: 'pending_approval' });
  models.Product.rows.push({ tenant_id: T, is_active: true, item_type: 'product', stock_qty: 2, low_stock_threshold: 5 });
  const at6 = new Date(today.getTime() + 6 * 3600000);
  ok('nothing before 7am', await runDailySummary(at6) === 0 && mails.length === 0);
  const at8 = new Date(today.getTime() + 8 * 3600000);
  const sent = await runDailySummary(at8);
  const to = mails.map(m => m.to);
  ok('owner, branch manager and the cashier who opted in get it', to.includes(owner.email) && to.includes(mgrA.email) && to.includes(cashier.email), String(sent));
  ok('not someone who did not opt in', !to.includes(worker.email));
  const ownerMail = mails.find(m => m.to === owner.email); const mgrMail = mails.find(m => m.to === mgrA.email);
  ok('owner sees every branch: GHS 200.00 from 2 orders', ownerMail.text.includes('GHS 200.00 from 2 orders'), ownerMail.text.split('\n').find(l => l.startsWith('Sales')));
  ok('branch manager sees their branch: GHS 120.00 from 1 order', mgrMail.text.includes('GHS 120.00 from 1 order') && mgrMail.text.includes('Osu'));
  ok('waiting items listed', ownerMail.text.includes('Purchase orders to approve: 1') && ownerMail.text.includes('Products low or out of stock: 1'));
  mails.length = 0;
  ok('only once a day', await runDailySummary(new Date(at8.getTime() + 3600000)) === 0 && mails.length === 0);
  owner.last_summary_on = ''; owner.daily_summary = false; mgrA.last_summary_on = '';
  ok('switched off: not sent, while others still are', await runDailySummary(at8) === 1 && mails.length === 1 && mails[0].to === mgrA.email);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
