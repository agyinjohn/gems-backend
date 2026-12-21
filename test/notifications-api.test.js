// The notifications API: everyone sees and marks only their own. Mounts the
// real router; only the database calls these routes touch are stubbed.
const path = require('path'); const SRC = path.join(__dirname, '../src');
process.env.JWT_SECRET = 'test-secret'; process.env.NODE_ENV = 'test'; process.env.RATE_LIMIT_DISABLED = 'true';
const jwt = require('jsonwebtoken');
const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
require('express-async-errors');
mongoose.set('bufferCommands', false);

const { User, Tenant, Notification, AuditLog, PlatformSettings } = require(path.join(SRC, 'models'));
const id = () => new mongoose.Types.ObjectId();
const q = (value) => { const p = Promise.resolve(value); for (const m of ['populate', 'select', 'sort', 'lean', 'limit']) p[m] = () => p; return p; };

const tenant = { _id: id(), is_active: true, plan: 'pro', subscription_status: 'active' };
const users = new Map();
const mkUser = (role) => {
  const u = { _id: id(), name: role, role, tenant_id: tenant._id, is_active: true, token_version: 0 };
  users.set(String(u._id), u);
  return { user: u, token: jwt.sign({ id: u._id, tv: 0 }, process.env.JWT_SECRET) };
};
const rows = [];
const mine = (f) => rows.filter(n => String(n.user_id) === String(f.user_id)
  && (f.read_at === null ? !n.read_at : true)
  && (!f.category || n.category === f.category)
  && (!f._id || String(n._id) === String(f._id)));

User.findById = (uid) => q(users.get(String(uid)) || null);
Tenant.findById = () => q(tenant);
PlatformSettings.findOne = () => q(null);
AuditLog.create = async () => ({});
Notification.find = (f) => { let r = mine(f).sort((a, b) => b.createdAt - a.createdAt); const p = q(r); p.limit = (n) => q(r.slice(0, n)); return p; };
Notification.countDocuments = async (f) => mine(f).length;
Notification.updateMany = async (f, u) => { mine(f).forEach(n => Object.assign(n, u.$set)); return {}; };
Notification.findOneAndUpdate = (f, u) => { const n = mine(f)[0]; if (n) Object.assign(n, u.$set); return q(n || null); };

const app = express();
app.use(express.json());
app.use('/api', require(path.join(SRC, 'routes')));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(cond ? 'PASS' : 'FAIL', name, extra); };

(async () => {
  const server = http.createServer(app); await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, p, token) => {
    const res = await fetch(base + p, { method, headers: { authorization: `Bearer ${token}` } });
    return { s: res.status, j: await res.json().catch(() => ({})) };
  };
  const ama = mkUser('sales_staff'), kofi = mkUser('custom');
  // A custom role with no pages at all must still reach its own notifications.
  kofi.user.custom_role_id = { _id: id(), permissions: ['pages.v2'], is_active: true };
  const add = (u, i, category = 'work') => rows.push({ _id: id(), user_id: u._id, category, title: `n${i}`, createdAt: new Date(Date.now() + i * 1000) });
  for (let i = 0; i < 3; i++) add(ama.user, i);
  add(ama.user, 3, 'stock');
  add(kofi.user, 9);

  let x = await call('GET', '/notifications', ama.token);
  ok('lists only my own, newest first', x.s === 200 && x.j.data.length === 4 && x.j.data[0].title === 'n3', JSON.stringify(x.j.data?.map(n => n.title)));
  ok('says how many are unread', x.j.unread === 4);
  x = await call('GET', '/notifications?category=stock', ama.token);
  ok('filters by category', x.j.data.length === 1 && x.j.data[0].title === 'n3');
  x = await call('GET', '/notifications', kofi.token);
  ok('a custom role with no pages still sees its own', x.s === 200 && x.j.data.length === 1, String(x.s));

  const kofisId = String(rows.find(n => String(n.user_id) === String(kofi.user._id))._id);
  x = await call('PATCH', `/notifications/${kofisId}/read`, ama.token);
  ok("cannot mark someone else's as read", x.s === 404 && !rows.find(n => String(n._id) === kofisId).read_at);
  x = await call('PATCH', '/notifications/not-an-id/read', ama.token);
  ok('a bad id is a 404, not a crash', x.s === 404);
  const first = String(rows[0]._id);
  x = await call('PATCH', `/notifications/${first}/read`, ama.token);
  ok('marks one of mine as read', x.s === 200 && rows[0].read_at);
  x = await call('GET', '/notifications/unread-count', ama.token);
  ok('unread count drops', x.j.data.unread === 3, JSON.stringify(x.j));
  await call('POST', '/notifications/read-all', ama.token);
  x = await call('GET', '/notifications/unread-count', ama.token);
  ok('mark all read clears mine', x.j.data.unread === 0);
  x = await call('GET', '/notifications/unread-count', kofi.token);
  ok("and leaves other people's alone", x.j.data.unread === 1);

  server.close();
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
