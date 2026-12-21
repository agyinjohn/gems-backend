// End-to-end personal todos: the real server and a real MongoDB.
//
// A worker keeps todos that their supervisor sees by default; they share some
// with a colleague, keep some private, and change their usual list. Checks who
// sees what, that viewers may comment but not change anything, the
// notifications for sharing, comments, completion and going overdue, and that
// nothing leaks to another business.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_todos_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6000 + Math.floor(Math.random() * 90);
const API = `http://127.0.0.1:${PORT}/api`;
// Made up each run: these users live in a throwaway database.
const PASSWORD = `Aa1!${require('crypto').randomBytes(9).toString('hex')}`;
const DAY = 86400000;
const ymd = (d) => new Date(d).toISOString().slice(0, 10);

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
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const hash = await bcrypt.hash(PASSWORD, 10);
  const now = Date.now();

  const [tenant, other] = await M.Tenant.create([
    { business_name: 'Kofi Works', slug: `kofi-${now}`, email: `kofi-${now}@e2e-todo.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
    { business_name: 'Other Co', slug: `other-${now}`, email: `other-${now}@e2e-todo.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
  ]);
  const T = tenant._id;
  const mk = (key, role, t = T, extra = {}) => M.User.create({ tenant_id: t, name: key[0].toUpperCase() + key.slice(1), email: `${key}-${now}@e2e-todo.test`, password_hash: hash, role, ...extra });
  const clerkRole = await M.Role.create({ tenant_id: T, name: 'Clerk', permissions: ['pages.v2', 'page:/orders'] });
  const U = {
    owner: await mk('owner', 'business_owner'),
    boss: await mk('boss', 'branch_manager'),
    worker: await mk('worker', 'employee'),
    mate: await mk('mate', 'sales_staff'),
    clerk: await mk('clerk', 'custom', T, { custom_role_id: clerkRole._id }),
    outsider: await mk('outsider', 'business_owner', other._id),
  };
  const bossEmp = await M.Employee.create({ tenant_id: T, user_id: U.boss._id, name: 'Boss', employee_code: 'E1', gross_salary: 3000 });
  await M.Employee.create({ tenant_id: T, user_id: U.worker._id, manager_id: bossEmp._id, name: 'Worker', employee_code: 'E2', gross_salary: 1500 });
  await M.Employee.create({ tenant_id: T, user_id: U.mate._id, name: 'Mate', employee_code: 'E3', gross_salary: 1500 });

  server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), RATE_LIMIT_DISABLED: 'true', GTHINK_API_KEY: '', MNOTIFY_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 150 && !/Connected to MongoDB/.test(log); i++) await sleep(200);
  await sleep(300);

  const tok = {};
  for (const [k, u] of Object.entries(U)) {
    const r = await (await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: u.email, password: PASSWORD }) })).json();
    tok[k] = r.data?.token;
  }
  ok('everyone signs in', Object.values(tok).every(Boolean));

  const notes = (u, event) => M.Notification.find({ user_id: u._id, event }).lean();
  const got = async (u, event, n = 1) => { for (let i = 0; i < 40; i++) { if ((await notes(u, event)).length >= n) return true; await sleep(100); } return false; };
  const count = async (u, event) => { await sleep(400); return (await notes(u, event)).length; };

  // ── defaults ───────────────────────────────────────────────────────────────
  console.log('\n# Defaults');
  let r = await api('GET', '/todos/people', tok.worker);
  ok('worker\'s supervisor is found', r.data?.supervisor?.name === 'Boss', JSON.stringify(r.data?.supervisor));
  ok('shared with the supervisor by default', r.data?.settings.share_with_supervisor === true);
  ok('colleagues listed, not other businesses', r.data?.people.some((p) => p.name === 'Mate') && !r.data.people.some((p) => p.name === 'Outsider') && !r.data.people.some((p) => p.name === 'Worker'));

  r = await api('POST', '/todos', tok.worker, { title: 'Call the supplier', notes: 'About the late rice', due_date: ymd(now - 2 * DAY), priority: 'high' });
  const first = r.data;
  ok('todo created', r.status === 201 && first?.mine === true, r.message);
  ok('supervisor added as viewer automatically', first?.viewers.length === 1 && first.viewers[0].name === 'Boss');
  ok('supervisor told it was shared', await got(U.boss, 'todo_shared'));
  ok('it shows as overdue', first?.overdue === true);

  r = await api('GET', '/todos/shared', tok.boss);
  ok('supervisor sees it under shared', r.data?.some((t) => t.title === 'Call the supplier' && t.owner_name === 'Worker' && !t.mine));
  r = await api('GET', '/todos/shared', tok.owner);
  ok('business owner does not see it (not shared with them)', r.success && !r.data.some((t) => t.title === 'Call the supplier'));
  r = await api('GET', '/todos/shared', tok.mate);
  ok('colleague does not see it', r.success && r.data.length === 0);

  // ── what viewers may do ────────────────────────────────────────────────────
  console.log('\n# Viewers');
  r = await api('PUT', `/todos/${first.id}`, tok.boss, { title: 'Changed by boss' });
  ok('viewer cannot edit', r.status === 403);
  r = await api('PATCH', `/todos/${first.id}/status`, tok.boss, { status: 'done' });
  ok('viewer cannot tick it off', r.status === 403);
  r = await api('DELETE', `/todos/${first.id}`, tok.boss);
  ok('viewer cannot delete', r.status === 403);
  r = await api('POST', `/todos/${first.id}/comments`, tok.boss, { body: 'Ask about the discount too' });
  ok('viewer can comment', r.status === 201 && r.data.comments.length === 1);
  ok('owner told of the comment', await got(U.worker, 'todo_comment'));
  r = await api('POST', `/todos/${first.id}/comments`, tok.worker, { body: 'Will do' });
  ok('owner replies', r.status === 201);
  ok('viewer told of the reply', await got(U.boss, 'todo_comment'));
  r = await api('POST', `/todos/${first.id}/comments`, tok.mate, { body: 'Nosy' });
  ok('someone it is not shared with cannot comment', r.status === 403);
  r = await api('POST', `/todos/${first.id}/comments`, tok.outsider, { body: 'Hi' });
  ok('another business cannot find it', r.status === 404);

  // ── sharing with more people ───────────────────────────────────────────────
  console.log('\n# Sharing');
  r = await api('PUT', `/todos/${first.id}`, tok.worker, { viewer_ids: [String(U.boss._id), String(U.mate._id), String(U.outsider._id), String(U.worker._id)] });
  ok('owner adds a colleague', r.success && r.data.viewers.map((v) => v.name).sort().join() === 'Boss,Mate', JSON.stringify(r.data?.viewers));
  ok('other businesses and yourself are dropped', !r.data.viewers.some((v) => v.name === 'Outsider' || v.name === 'Worker'));
  ok('the colleague is told', await got(U.mate, 'todo_shared'));
  ok('the supervisor is not told twice', (await count(U.boss, 'todo_shared')) === 1);
  r = await api('GET', '/todos/shared', tok.mate);
  ok('colleague now sees it', r.data?.some((t) => t.id === first.id));

  r = await api('POST', '/todos', tok.worker, { title: 'Private thought', viewer_ids: [] });
  ok('a todo can be kept private', r.status === 201 && r.data.viewers.length === 0);
  const privateId = r.data.id;
  r = await api('GET', '/todos/shared', tok.boss);
  ok('supervisor does not see the private one', !r.data.some((t) => t.id === privateId));

  r = await api('PUT', '/todos/settings', tok.worker, { share_with_supervisor: false, default_viewer_ids: [String(U.mate._id)] });
  ok('usual list changed', r.success, r.message);
  r = await api('POST', '/todos', tok.worker, { title: 'Restock shelf 4' });
  ok('new todo follows the usual list: colleague only', r.data?.viewers.map((v) => v.name).join() === 'Mate', JSON.stringify(r.data?.viewers));
  r = await api('GET', '/todos/people', tok.worker);
  ok('settings read back', r.data.settings.share_with_supervisor === false && r.data.settings.default_viewer_ids[0] === String(U.mate._id));

  r = await api('POST', '/todos', tok.clerk, { title: 'Custom role todo' });
  ok('a custom role can keep todos', r.status === 201, r.message);
  r = await api('POST', '/todos', tok.owner, { title: 'Owner todo' });
  ok('the business owner (no staff record) can keep todos, private by default', r.status === 201 && r.data.viewers.length === 0);

  // ── overdue ────────────────────────────────────────────────────────────────
  console.log('\n# Overdue');
  await api('PUT', `/todos/${privateId}`, tok.worker, { due_date: ymd(now - DAY) });
  const { runDueAlerts } = require(path.join(ROOT, 'src/utils/dueAlerts'));
  let sweep = await runDueAlerts(new Date());
  ok('the sweep finds the one shared overdue todo', sweep.todos === 1, JSON.stringify(sweep));
  ok('supervisor told it is overdue', await got(U.boss, 'todo_overdue'));
  ok('colleague told it is overdue', await got(U.mate, 'todo_overdue'));
  sweep = await runDueAlerts(new Date());
  ok('a second sweep does not repeat it', sweep.todos === 0);
  await api('PUT', `/todos/${first.id}`, tok.worker, { due_date: ymd(now + DAY) });
  await api('PUT', `/todos/${first.id}`, tok.worker, { due_date: ymd(now - DAY) });
  sweep = await runDueAlerts(new Date());
  ok('moving the date re-arms it', sweep.todos === 1);

  // ── done and gone ──────────────────────────────────────────────────────────
  console.log('\n# Done');
  r = await api('PATCH', `/todos/${first.id}/status`, tok.worker, { status: 'done' });
  ok('owner ticks it off', r.success && r.data.status === 'done' && !r.data.overdue);
  ok('supervisor told it is done', await got(U.boss, 'todo_done'));
  ok('colleague told it is done', await got(U.mate, 'todo_done'));
  r = await api('GET', '/todos/mine', tok.worker);
  ok('done todos sink to the bottom', r.data.at(-1)?.id === first.id);
  r = await api('DELETE', `/todos/${first.id}`, tok.worker);
  ok('owner deletes it', r.success);
  r = await api('GET', '/todos/shared', tok.boss);
  ok('gone for viewers too', !r.data.some((t) => t.id === first.id));
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    try { if (mongoose?.connection?.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
