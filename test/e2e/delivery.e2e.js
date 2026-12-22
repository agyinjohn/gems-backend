// End-to-end sprints and releases: the real server and a real MongoDB.
//
// A software project plans work into sprints from a backlog, starts one (which
// records what was taken on), ends it (moving unfinished work on and keeping
// its burndown), and ships releases with notes written from finished work.
// Other kinds of project don't have any of it.
//
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true node test/e2e/delivery.e2e.js
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_deliv_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6301 + Math.floor(Math.random() * 89);
const API = `http://127.0.0.1:${PORT}/api`;
const PASSWORD = require('./throwawayLogin')();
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
    { business_name: 'Kofi Builds', slug: `kofib-${now}`, email: `kofib-${now}@e2e-dl.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
    { business_name: 'Other Co', slug: `otherp-${now}`, email: `otherp-${now}@e2e-dl.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
  ]);
  const T = tenant._id;
  const mk = (key, role, t = T) => M.User.create({ tenant_id: t, name: key[0].toUpperCase() + key.slice(1), email: `${key}-${now}@e2e-dl.test`, password_hash: hash, role });
  const U = {
    owner: await mk('owner', 'business_owner'),
    lead: await mk('lead', 'employee'),
    dev: await mk('dev', 'employee'),
    tester: await mk('tester', 'employee'),
    stranger: await mk('stranger', 'employee'),
    outsider: await mk('outsider', 'business_owner', other._id),
  };
  const emp = {};
  let code = 1;
  for (const k of ['lead', 'dev', 'tester', 'stranger']) {
    emp[k] = await M.Employee.create({ tenant_id: T, user_id: U[k]._id, name: k[0].toUpperCase() + k.slice(1), employee_code: `E${code++}`, gross_salary: 2000 });
  }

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
  const count = async (u, event) => { await sleep(500); return (await notes(u, event)).length; };

  const D = (n) => ymd(now + n * DAY);
  console.log('\n# Setup');
  let r = await api('POST', '/projects', tok.owner, {
    name: 'Clinic booking app', project_type: 'software', status: 'active',
    manager_id: String(emp.lead._id), team: [String(emp.dev._id), String(emp.tester._id)],
  });
  const P = r.data?.id || r.data?._id;
  r = await api('POST', '/projects', tok.owner, { name: 'Office block', project_type: 'construction', status: 'active', manager_id: String(emp.lead._id) });
  const B = r.data?.id || r.data?._id;
  ok('projects created', !!P && !!B);

  r = await api('GET', `/projects/${B}/delivery`, tok.owner);
  ok('a building project has no sprints', r.status === 400 && /software/.test(r.message));
  r = await api('POST', `/projects/${B}/sprints`, tok.owner, {});
  ok('and cannot make one', r.status === 400);

  // ── backlog ──────────────────────────────────────────────────────────────
  console.log('\n# Backlog');
  const task = async (name, extra) => (await api('POST', `/projects/${P}/tasks`, tok.lead, { name, ...extra })).data;
  const login = await task('Login screen', { type: 'feature', story_points: 5 });
  const bug = await task('Crash on booking', { type: 'bug', story_points: 3 });
  const api1 = await task('Booking API', { type: 'feature', story_points: 8 });
  const chore = await task('Set up CI', { type: 'chore' });
  ok('tasks carry a kind and points', login?.type === 'feature' && login.story_points === 5 && chore?.type === 'chore' && chore.story_points === null);
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'X', type: 'epic' });
  ok('an unknown kind is refused', r.status === 400);
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'X', story_points: 500 });
  ok('points over 100 are refused', r.status === 400);
  r = await api('GET', `/projects/${P}/delivery`, tok.dev);
  ok('the backlog counts its work and points', r.data.backlog.count === 4 && r.data.backlog.points === 16 && r.data.backlog.unestimated === 1, JSON.stringify(r.data.backlog));
  ok('no velocity before a sprint ends', r.data.velocity.average === null);

  // ── sprints ──────────────────────────────────────────────────────────────
  console.log('\n# Sprints');
  r = await api('POST', `/projects/${P}/sprints`, tok.dev, {});
  ok('a team member cannot plan sprints', r.status === 403);
  r = await api('POST', `/projects/${P}/sprints`, tok.lead, { goal: 'People can book' });
  const s1 = r.data;
  ok('the lead makes the first sprint: two weeks from today', r.status === 201 && s1.name === 'Sprint 1' && ymd(s1.start_date) === D(0) && ymd(s1.end_date) === D(13), JSON.stringify(s1));
  r = await api('POST', `/projects/${P}/sprints`, tok.lead, {});
  const s2 = r.data;
  ok('the next one follows straight on', s2.name === 'Sprint 2' && ymd(s2.start_date) === D(14) && ymd(s2.end_date) === D(27));
  r = await api('POST', `/projects/${P}/sprints`, tok.lead, { start_date: D(0), end_date: D(-2) });
  ok('a sprint cannot end before it starts', r.status === 400);
  r = await api('POST', `/projects/${P}/sprints`, tok.lead, { start_date: D(0), end_date: D(90) });
  ok('nor run longer than 60 days', r.status === 400);
  r = await api('POST', `/projects/${P}/sprints/${s1.id}/start`, tok.lead);
  ok('an empty sprint cannot start', r.status === 400 && /Plan some work/.test(r.message));

  for (const t of [login, bug, chore]) await api('PUT', `/projects/${P}/tasks/${t.id}`, tok.lead, { sprint_id: s1.id });
  r = await api('GET', `/projects/${P}/tasks/${login.id}`, tok.dev);
  ok('moving work into a sprint is in its history', r.data.activity.some((a) => (a.changes || []).some((c) => c.field === 'sprint' && c.from === 'backlog' && c.to === 'Sprint 1')));
  r = await api('PUT', `/projects/${P}/tasks/${api1.id}`, tok.lead, { sprint_id: B });
  ok('a sprint from elsewhere is refused', r.status === 400);

  r = await api('POST', `/projects/${P}/sprints/${s1.id}/start`, tok.lead);
  ok('the lead starts the sprint', r.status === 200 && r.data.status === 'active' && r.data.committed_points === 8, JSON.stringify(r.data || r.message));
  ok('it warns about work with no points', /1 task has no points/.test(r.warnings?.[0] || ''));
  r = await api('POST', `/projects/${P}/sprints/${s2.id}/start`, tok.lead);
  ok('only one sprint runs at a time', r.status === 400 && /still running/.test(r.message));
  r = await api('PUT', `/projects/${P}/sprints/${s1.id}`, tok.lead, { start_date: D(1) });
  ok('a running sprint keeps its start', r.status === 400);
  r = await api('DELETE', `/projects/${P}/sprints/${s1.id}`, tok.lead);
  ok('a running sprint cannot be deleted', r.status === 400);

  await api('PUT', `/projects/${P}/tasks/${login.id}`, tok.dev, { status: 'done' });
  r = await api('GET', `/projects/${P}/delivery`, tok.dev);
  const cur = r.data.sprints.find((s) => s.id === s1.id);
  ok('the sprint shows what is done', cur.done_count === 1 && cur.completed_points === 5 && cur.points === 8);
  ok('the burndown starts at what was committed', r.data.burndown.committed === 8 && r.data.burndown.days.length === 14);
  ok('and today shows what is left', r.data.burndown.days[0].remaining === 3 && r.data.burndown.days[1].remaining === null, JSON.stringify(r.data.burndown.days.slice(0, 2)));
  ok('the ideal line runs down to nothing', r.data.burndown.days[0].ideal === 8 && r.data.burndown.days[13].ideal === 0);

  r = await api('POST', `/projects/${P}/sprints/${s1.id}/complete`, tok.dev, {});
  ok('a team member cannot end it', r.status === 403);
  r = await api('POST', `/projects/${P}/sprints/${s1.id}/complete`, tok.lead, { move_to: s1.id });
  ok('unfinished work cannot go to the sprint that is ending', r.status === 400);
  const [c1, c2] = await Promise.all([
    api('POST', `/projects/${P}/sprints/${s1.id}/complete`, tok.lead, { move_to: s2.id }),
    api('POST', `/projects/${P}/sprints/${s1.id}/complete`, tok.lead, { move_to: s2.id }),
  ]);
  const ended = [c1, c2].filter((x) => x.status === 200);
  ok('ending it twice at once ends it once', ended.length === 1, `${c1.status} ${c2.status}`);
  ok('it records what got done and what moved on', ended[0]?.data.completed_points === 5 && ended[0].data.carried_count === 2 && ended[0].data.moved_to === 'Sprint 2');
  ok('unfinished work moved to the next sprint', String((await M.ProjectTask.findById(bug.id).lean()).sprint_id) === s2.id);
  ok('finished work stays in the sprint it was done in', String((await M.ProjectTask.findById(login.id).lean()).sprint_id) === s1.id);
  r = await api('GET', `/projects/${P}/tasks/${bug.id}`, tok.dev);
  ok('the move is in the moved task\'s history', r.data.activity.some((a) => (a.changes || []).some((c) => c.field === 'sprint' && c.from === 'Sprint 1' && c.to === 'Sprint 2')));
  r = await api('GET', `/projects/${P}/delivery`, tok.dev);
  ok('velocity comes from finished sprints', r.data.velocity.average === 5 && r.data.velocity.recent[0].committed === 8);
  ok('no sprint is running now', r.data.active_sprint_id === null && r.data.burndown === null);
  r = await api('GET', `/projects/${P}/sprints/${s1.id}/burndown`, tok.dev);
  ok('the finished sprint keeps its line', r.data.days[0].remaining === 3 && r.data.days[1].remaining === null);
  r = await api('PUT', `/projects/${P}/tasks/${api1.id}`, tok.lead, { sprint_id: s1.id });
  ok('nothing new goes into a finished sprint', r.status === 400 && /finished/.test(r.message));
  r = await api('PUT', `/projects/${P}/sprints/${s1.id}`, tok.lead, { name: 'Renamed' });
  ok('a finished sprint cannot be changed', r.status === 400);

  const s3 = (await api('POST', `/projects/${P}/sprints`, tok.lead, {})).data;
  await api('PUT', `/projects/${P}/tasks/${api1.id}`, tok.lead, { sprint_id: s3.id });
  r = await api('DELETE', `/projects/${P}/sprints/${s3.id}`, tok.lead);
  ok('deleting a planned sprint sends its work back to the backlog', r.status === 200 && r.data.returned_to_backlog === 1 && !(await M.ProjectTask.findById(api1.id).lean()).sprint_id);

  // ── releases ─────────────────────────────────────────────────────────────
  console.log('\n# Releases');
  r = await api('POST', `/projects/${P}/releases`, tok.lead, { name: 'v1.0', description: 'First booking release', target_date: D(30) });
  const v1 = r.data;
  ok('the lead plans a release', r.status === 201 && v1.status === 'planned');
  r = await api('POST', `/projects/${P}/releases`, tok.lead, { name: 'v1.0' });
  ok('release names are unique on a project', r.status === 400);
  r = await api('POST', `/projects/${P}/releases`, tok.dev, { name: 'v9' });
  ok('a team member cannot plan releases', r.status === 403);
  for (const t of [login, bug, chore]) await api('PUT', `/projects/${P}/tasks/${t.id}`, tok.dev, { release_id: v1.id });
  r = await api('GET', `/projects/${P}/delivery`, tok.dev);
  const rel = r.data.releases.find((x) => x.id === v1.id);
  ok('the release shows its progress and open bugs', rel.task_count === 3 && rel.done_count === 1 && rel.open_bugs === 1, JSON.stringify(rel));
  r = await api('POST', `/projects/${P}/releases/${v1.id}/ship`, tok.lead, {});
  ok('shipping with open work stops and says what', r.status === 409 && r.open.length === 2 && /Crash on booking/.test(r.message));
  await api('PUT', `/projects/${P}/tasks/${bug.id}`, tok.dev, { status: 'done' });
  r = await api('POST', `/projects/${P}/releases/${v1.id}/ship`, tok.lead, { leave_out_open: true });
  ok('or ships, leaving the open work out', r.status === 200 && r.data.status === 'released' && r.left_out === 1 && !(await M.ProjectTask.findById(chore.id).lean()).release_id);
  ok('its notes are written from what was finished', r.data.notes === 'v1.0 — First booking release\n\nNew:\n- Login screen\n\nFixed:\n- Crash on booking', JSON.stringify(r.data.notes));
  r = await api('POST', `/projects/${P}/releases/${v1.id}/ship`, tok.lead, {});
  ok('it cannot ship twice', r.status === 400);
  r = await api('PUT', `/projects/${P}/releases/${v1.id}`, tok.lead, { name: 'v1.0.1' });
  ok('a shipped release keeps its name', r.status === 400);
  r = await api('PUT', `/projects/${P}/releases/${v1.id}`, tok.lead, { notes: 'v1.0\n\nTidied notes' });
  ok('but its notes can be tidied', r.status === 200 && r.data.notes === 'v1.0\n\nTidied notes');
  r = await api('PUT', `/projects/${P}/tasks/${chore.id}`, tok.dev, { release_id: v1.id });
  ok('nothing new goes into a shipped release', r.status === 400 && /shipped/.test(r.message));
  r = await api('DELETE', `/projects/${P}/releases/${v1.id}`, tok.lead);
  ok('a shipped release stays on record', r.status === 400);
  const v2 = (await api('POST', `/projects/${P}/releases`, tok.lead, { name: 'v1.1' })).data;
  await api('PUT', `/projects/${P}/tasks/${chore.id}`, tok.dev, { release_id: v2.id });
  r = await api('DELETE', `/projects/${P}/releases/${v2.id}`, tok.lead);
  ok('deleting a planned release frees its work', r.status === 200 && !(await M.ProjectTask.findById(chore.id).lean()).release_id);

  // ── reach ────────────────────────────────────────────────────────────────
  console.log('\n# Reach');
  r = await api('GET', `/projects/${P}/delivery`, tok.stranger);
  ok('someone off the project cannot see it', r.status === 404);
  r = await api('GET', `/projects/${P}/delivery`, tok.outsider);
  ok('nor can another business', r.status === 404);
  r = await api('DELETE', `/projects/${P}`, tok.owner);
  ok('deleting the project takes its sprints and releases', r.status === 200 && (await M.ProjectSprint.countDocuments({ project_id: P })) === 0 && (await M.ProjectRelease.countDocuments({ project_id: P })) === 0, r.message);

  console.log(`\n${pass} passed, ${fail} failed`);
}

main()
  .catch((err) => { console.error(err); fail++; })
  .finally(async () => {
    if (server) server.kill();
    if (mongoose) { await mongoose.connection.db?.dropDatabase().catch(() => {}); await mongoose.disconnect(); }
    process.exit(fail ? 1 : 0);
  });
