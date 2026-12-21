// Who may open a till shift. Mounts the real router; only the database calls
// the POS routes touch are stubbed, so the role checks run exactly as in production.
const path = require('path'); const SRC = path.join(__dirname, '../src');
process.env.JWT_SECRET = 'test-secret'; process.env.NODE_ENV = 'test'; process.env.RATE_LIMIT_DISABLED = 'true';
const jwt = require('jsonwebtoken');
const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
require('express-async-errors');
mongoose.set('bufferCommands', false); // a query nobody stubbed fails fast instead of hanging

const models = require(path.join(SRC, 'models'));
const { User, Tenant, Branch, PosShift, PlatformSettings, AuditLog } = models;

// A thenable that also answers the chained query helpers the code uses.
const q = (value) => { const p = Promise.resolve(value); for (const m of ['populate', 'select', 'sort', 'lean', 'limit']) p[m] = () => p; return p; };
const id = () => new mongoose.Types.ObjectId();

const tenant = { _id: id(), is_active: true, plan: 'pro', subscription_status: 'active', removed_features: [] };
const branch = { _id: id(), tenant_id: tenant._id, slug: 'main' };
const users = new Map();
const shifts = [];
const mkUser = (role, permissions) => {
  const u = { _id: id(), name: role, email: `${role}${users.size}@biz.com`, role, tenant_id: tenant._id, branch_id: branch._id, is_active: true, token_version: 0 };
  if (permissions) u.custom_role_id = { _id: id(), name: 'Custom', permissions, is_active: true };
  users.set(String(u._id), u);
  return jwt.sign({ id: u._id, tv: 0 }, process.env.JWT_SECRET);
};

User.findById = (uid) => q(users.get(String(uid)) || null);
Tenant.findById = () => q(tenant);
Branch.findOne = () => q(branch);
PlatformSettings.findOne = () => q(null);
AuditLog.create = async () => ({});
PosShift.findOne = (f) => q(shifts.find(s => String(s.opened_by) === String(f.opened_by) && s.status === 'open') || null);
PosShift.create = async (d) => { const s = { _id: id(), ...d }; shifts.push(s); return s; };

const app = express();
app.use(express.json());
app.use('/api', require(path.join(SRC, 'routes')));
app.use((err, req, res, next) => res.status(err.status || 500).json({ success: false, message: err.message }));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(cond ? 'PASS' : 'FAIL', name, extra); };

(async () => {
  const server = http.createServer(app); await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const open = async (token) => {
    const res = await fetch(`${base}/pos/shifts/open`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ opening_float: 100 }) });
    return { s: res.status, j: await res.json().catch(() => ({})) };
  };

  let x = await open(mkUser('sales_staff'));
  ok('sales staff can open a shift', x.s === 201, x.j.message);
  x = await open(mkUser('custom', ['pages.v2', 'page:/pos']));
  ok('custom role with the POS page can open a shift', x.s === 201, x.j.message);
  x = await open(mkUser('custom', ['inventory.view', 'pos.view']));
  ok('older custom role with pos.view can open a shift', x.s === 201, x.j.message);
  x = await open(mkUser('custom', ['pages.v2', 'page:/pos/shifts']));
  ok('custom role with only shift history cannot open a shift', x.s === 403, x.j.message);
  x = await open(mkUser('custom', ['pages.v2', 'page:/inventory']));
  ok('custom role without the POS page cannot open a shift', x.s === 403, x.j.message);
  x = await open(mkUser('warehouse_staff'));
  ok('warehouse staff still cannot open a shift', x.s === 403, x.j.message);

  const reader = mkUser('custom', ['pages.v2', 'page:/pos/shifts']);
  const res = await fetch(`${base}/pos/shifts`, { headers: { authorization: `Bearer ${reader}` } });
  ok('shift-history page can list shifts', res.status !== 403, String(res.status));

  server.close();
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
