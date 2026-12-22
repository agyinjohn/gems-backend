// End-to-end project tasks: the real server and a real MongoDB.
//
// A project with a lead and a team. Checks the richer task fields and their
// checks, the board order, the history kept on each task, comments with
// @mentions and who hears about them, files attached to a task, each person's
// project work on My Tasks, the due reminders, and that nobody off the project
// (or in another business) can reach any of it.
//
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true node test/e2e/projectTasks.e2e.js
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_ptasks_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6101 + Math.floor(Math.random() * 89);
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
    { business_name: 'Kofi Builds', slug: `kofib-${now}`, email: `kofib-${now}@e2e-pt.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
    { business_name: 'Other Co', slug: `otherp-${now}`, email: `otherp-${now}@e2e-pt.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
  ]);
  const T = tenant._id;
  const mk = (key, role, t = T) => M.User.create({ tenant_id: t, name: key[0].toUpperCase() + key.slice(1), email: `${key}-${now}@e2e-pt.test`, password_hash: hash, role });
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

  // ── setup ────────────────────────────────────────────────────────────────
  console.log('\n# A software project');
  let r = await api('POST', '/projects', tok.owner, {
    name: 'Clinic booking app', project_type: 'software', status: 'active',
    manager_id: String(emp.lead._id), team: [String(emp.dev._id), String(emp.tester._id)],
  });
  const P = r.data?.id || r.data?._id;
  ok('project created', r.status === 201 && !!P, r.message);
  r = await api('POST', `/projects/${P}/milestones`, tok.owner, { name: 'Phase 1', weight: 1 });
  const phase = r.data?.id || r.data?._id;

  // ── creating tasks ───────────────────────────────────────────────────────
  console.log('\n# Creating tasks');
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, {
    name: 'Login screen', milestone_id: phase, assignee_id: String(emp.dev._id),
    priority: 'high', start_date: ymd(now), due_date: ymd(now + 3 * DAY), estimate_hours: 6,
    labels: ['frontend', 'Frontend', ' auth '], checklist: [{ text: 'Design' }, { text: 'Build' }, { text: '' }],
  });
  const login = r.data;
  ok('lead adds a task with the new fields', r.status === 201 && login?.priority === 'high' && login?.estimate_hours === 6, r.message);
  ok('labels trimmed and de-duplicated ignoring case', JSON.stringify(login?.labels) === JSON.stringify(['frontend', 'auth']), JSON.stringify(login?.labels));
  ok('empty checklist items dropped', login?.checklist?.length === 2);
  ok('the person given it is told', await got(U.dev, 'project_task_assigned'));
  ok('the notification opens the task', (await notes(U.dev, 'project_task_assigned'))[0]?.link === `/projects/${P}?tab=progress&task=${login.id}`);

  r = await api('POST', `/projects/${P}/tasks`, tok.dev, { name: 'Signup screen' });
  const signup = r.data;
  ok('a team member can add a task', r.status === 201);
  ok('new tasks go to the bottom of their column', signup?.position === login?.position + 1, `${login?.position} ${signup?.position}`);
  ok('defaults: normal priority, to do', signup?.priority === 'normal' && signup?.status === 'todo');

  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'X', assignee_id: String(emp.stranger._id) });
  ok('a task cannot go to someone off the project', r.status === 400 && /team/.test(r.message), r.message);
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'X', priority: 'whenever' });
  ok('an unknown priority is refused', r.status === 400);
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'X', start_date: ymd(now + 5 * DAY), due_date: ymd(now) });
  ok('due before start is refused', r.status === 400 && /before the start/.test(r.message));
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'X', labels: Array.from({ length: 9 }, (_, i) => `l${i}`) });
  ok('too many labels refused', r.status === 400);
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: '' });
  ok('a task needs a name', r.status === 400);

  // ── changes and history ──────────────────────────────────────────────────
  console.log('\n# Changes and their history');
  const cl = login.checklist;
  r = await api('PUT', `/projects/${P}/tasks/${login.id}`, tok.dev, {
    status: 'review', checklist: [{ id: cl[0]._id || cl[0].id, text: 'Design', done: true }, { id: cl[1]._id || cl[1].id, text: 'Build', done: true }, { text: 'Test on a phone' }],
  });
  ok('moved to review with the checklist ticked', r.status === 200 && r.data?.status === 'review' && r.data?.checklist.filter((c) => c.done).length === 2, r.message);
  ok('ticked items keep their ids', String(r.data?.checklist[0]._id) === String(cl[0]._id));
  ok('review counts toward progress like work under way', r.project_progress > 0 && r.project_progress < 100, String(r.project_progress));

  r = await api('PUT', `/projects/${P}/tasks/${login.id}`, tok.lead, { assignee_id: String(emp.tester._id), due_date: ymd(now + 5 * DAY), priority: 'urgent' });
  ok('lead passes it to the tester', r.status === 200);
  ok('the tester is told', await got(U.tester, 'project_task_assigned'));
  r = await api('PUT', `/projects/${P}/tasks/${login.id}`, tok.lead, { priority: 'urgent' });
  ok('saving with no real change is fine', r.status === 200);

  r = await api('GET', `/projects/${P}/tasks/${login.id}`, tok.tester);
  const changes = (r.data?.activity || []).filter((a) => a.kind === 'change');
  const flat = changes.flatMap((c) => c.changes.map((x) => `${x.field}:${x.from}>${x.to}`));
  ok('one task opens with its history', r.status === 200 && r.data?.task?.name === 'Login screen', r.message);
  ok('history records creation', flat.some((x) => x.startsWith('created:')));
  ok('history records status in words', flat.includes('status:To do>In review'), JSON.stringify(flat));
  ok('history records who it went to by name', flat.includes('assignee:Dev>Tester'), JSON.stringify(flat));
  ok('history records priority and due date', flat.includes('priority:high>urgent') && flat.some((x) => x.startsWith('due_date:')));
  ok('an unchanged save adds no history', changes.length === 3, String(changes.length));
  ok('history says who', changes[1]?.author_name === 'Dev');

  // ── board order ──────────────────────────────────────────────────────────
  console.log('\n# Board');
  r = await api('PUT', `/projects/${P}/tasks/${signup.id}`, tok.dev, { status: 'in_progress', position: 2.5 });
  ok('dragging sets column and place', r.status === 200 && r.data?.status === 'in_progress' && r.data?.position === 2.5);
  r = await api('GET', `/projects/${P}`, tok.dev);
  ok('project tasks come back in board order', r.data?.tasks?.[0]?.position <= r.data?.tasks?.[1]?.position);

  // ── comments ─────────────────────────────────────────────────────────────
  console.log('\n# Comments');
  r = await api('POST', `/projects/${P}/tasks/${login.id}/comments`, tok.dev, { body: 'Ready for you @Tester', mentions: [String(emp.tester._id), String(emp.stranger._id)] });
  const c1 = r.data;
  ok('comment posted', r.status === 201 && c1?.body === 'Ready for you @Tester', r.message);
  ok('only people on the project can be mentioned', c1?.mentions?.length === 1 && c1.mentions[0].name === 'Tester');
  ok('the mentioned person hears "mentioned you"', await got(U.tester, 'project_task_comment') && /mentioned you/.test((await notes(U.tester, 'project_task_comment'))[0].title));
  ok('the mentioned person hears once', (await count(U.tester, 'project_task_comment')) === 1);
  ok('the one who made the task hears', await got(U.lead, 'project_task_comment'));
  ok('the writer is not told about their own comment', (await count(U.dev, 'project_task_comment')) === 0);
  ok('the stranger hears nothing', (await count(U.stranger, 'project_task_comment')) === 0);

  r = await api('POST', `/projects/${P}/tasks/${login.id}/comments`, tok.tester, { body: 'Found a bug on small phones' });
  ok('the earlier commenter now follows the task', await got(U.dev, 'project_task_comment'));
  ok('the assignee hears as a follower too (already counted once)', (await count(U.tester, 'project_task_comment')) === 1);
  r = await api('POST', `/projects/${P}/tasks/${login.id}/comments`, tok.tester, { body: '   ' });
  ok('an empty comment is refused', r.status === 400);

  r = await api('PUT', `/projects/${P}/tasks/${login.id}/comments/${c1.id}`, tok.tester, { body: 'hijack' });
  ok('nobody changes someone else\'s comment', r.status === 403);
  r = await api('PUT', `/projects/${P}/tasks/${login.id}/comments/${c1.id}`, tok.dev, { body: 'Ready for review @Tester' });
  ok('the writer can edit their comment', r.status === 200 && r.data?.edited_at);
  r = await api('DELETE', `/projects/${P}/tasks/${login.id}/comments/${c1.id}`, tok.tester);
  ok('a team member cannot remove someone else\'s comment', r.status === 403);
  r = await api('DELETE', `/projects/${P}/tasks/${login.id}/comments/${c1.id}`, tok.lead);
  ok('the lead can remove any comment', r.status === 200);

  r = await api('GET', `/projects/${P}`, tok.dev);
  const loginRow = r.data?.tasks?.find((t) => t.id === login.id);
  ok('the project lists a comment count per task', loginRow?.comment_count === 1, String(loginRow?.comment_count));

  // ── files on a task ──────────────────────────────────────────────────────
  console.log('\n# Files on a task');
  const upload = async (taskId, token) => {
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from('%PDF-1.4 spec')], { type: 'application/pdf' }), 'spec.pdf');
    fd.append('category', 'specification');
    fd.append('task_id', taskId);
    const res = await fetch(`${API}/projects/${P}/documents`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };
  r = await upload(login.id, tok.dev);
  if (r.status === 503) {
    // Project files go to Cloudinary, which a test run has no keys for. The
    // checks before the upload still ran; put the file in as an upload would.
    ok('with no file store, the upload says so', /not configured/.test(r.message));
    await M.ProjectDocument.create({ tenant_id: T, project_id: P, task_id: login.id, name: 'spec.pdf', category: 'specification', url: 'https://example.invalid/spec.pdf', uploaded_by: U.dev._id });
  } else {
    ok('a file attaches to a task', r.status === 201 && String(r.data?.task_id) === login.id, r.message);
  }
  r = await upload('0123456789abcdef01234567', tok.dev);
  ok('a file cannot attach to a task that is not on the project', r.status === 400);
  r = await api('GET', `/projects/${P}/tasks/${login.id}`, tok.dev);
  ok('the task shows its files', r.data?.files?.length === 1 && r.data.files[0].name === 'spec.pdf');
  r = await api('GET', `/projects/${P}`, tok.dev);
  ok('and a file count on the list', r.data?.tasks?.find((t) => t.id === login.id)?.file_count === 1);

  // ── My Tasks ─────────────────────────────────────────────────────────────
  console.log('\n# My Tasks');
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Write tests', assignee_id: String(emp.tester._id), due_date: ymd(now + DAY) });
  const tests = r.data;
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Release notes', assignee_id: String(emp.tester._id) });
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Old work', assignee_id: String(emp.tester._id), status: 'done' });
  r = await api('GET', '/project-tasks/mine', tok.tester);
  const names = (r.data || []).map((t) => t.name);
  ok('my project work lists what is mine and not done', r.status === 200 && names.includes('Login screen') && names.includes('Write tests') && !names.includes('Old work'), JSON.stringify(names));
  ok('soonest due first, undated last', names[0] === 'Write tests' && names[names.length - 1] === 'Release notes', JSON.stringify(names));
  ok('each row names its project', r.data?.[0]?.project?.name === 'Clinic booking app');
  r = await api('GET', '/project-tasks/mine', tok.stranger);
  ok('someone with no project work gets an empty list', r.status === 200 && r.data.length === 0);

  await M.Project.updateOne({ _id: P }, { $pull: { team: emp.tester._id } });
  r = await api('GET', '/project-tasks/mine', tok.tester);
  ok('taken off the project, its tasks leave their list', r.data.length === 0);
  await M.Project.updateOne({ _id: P }, { $push: { team: emp.tester._id } });

  // ── access ───────────────────────────────────────────────────────────────
  console.log('\n# Access');
  r = await api('GET', `/projects/${P}/tasks/${login.id}`, tok.stranger);
  ok('someone off the project cannot open a task', r.status === 404);
  r = await api('POST', `/projects/${P}/tasks/${login.id}/comments`, tok.stranger, { body: 'hi' });
  ok('or comment on it', r.status === 404);
  r = await api('GET', `/projects/${P}/tasks/${login.id}`, tok.outsider);
  ok('another business cannot open it', r.status === 404);
  r = await api('DELETE', `/projects/${P}/tasks/${login.id}`, tok.dev);
  ok('a team member cannot delete a task', r.status === 403);

  // ── due reminders ────────────────────────────────────────────────────────
  console.log('\n# Due reminders');
  const { runDueAlerts } = require(path.join(ROOT, 'src/utils/dueAlerts'));
  await M.ProjectTask.updateOne({ _id: login.id }, { $set: { due_date: new Date(`${ymd(now - 2 * DAY)}T00:00:00Z`) } });
  let res = await runDueAlerts(new Date());
  ok('the daily run sends project task reminders', res.projectTasks === 2, JSON.stringify(res));
  const due = await notes(U.tester, 'project_task_due');
  ok('overdue said plainly', due.some((n) => /^Overdue on .*Login screen/.test(n.title)), JSON.stringify(due.map((n) => n.title)));
  ok('due tomorrow said plainly', due.some((n) => /^Due tomorrow on .*Write tests/.test(n.title)));
  res = await runDueAlerts(new Date());
  ok('each reminder is sent once', res.projectTasks === 0, JSON.stringify(res));
  r = await api('PUT', `/projects/${P}/tasks/${tests.id}`, tok.lead, { due_date: ymd(now) });
  res = await runDueAlerts(new Date());
  ok('moving the date starts it over', res.projectTasks === 1, JSON.stringify(res));
  await M.Project.updateOne({ _id: P }, { $set: { status: 'on_hold' } });
  await M.ProjectTask.updateMany({ project_id: P }, { $unset: { due_alert: '' } });
  res = await runDueAlerts(new Date());
  ok('no reminders on a project on hold', res.projectTasks === 0);
  await M.Project.updateOne({ _id: P }, { $set: { status: 'active' } });

  // ── dependencies ─────────────────────────────────────────────────────────
  console.log('\n# Waiting for other tasks');
  const D = (n) => ymd(now + n * DAY);
  const mkTask = async (name, extra) => (await api('POST', `/projects/${P}/tasks`, tok.lead, { name, ...extra })).data;
  const api1 = await mkTask('Build the API', { start_date: D(1), due_date: D(5) });
  const ui = await mkTask('Wire the screens to the API', { start_date: D(6), due_date: D(8), depends_on: [api1.id] });
  ok('a new task can wait for another', String(ui?.depends_on?.[0]) === api1.id, JSON.stringify(ui));
  const qa = await mkTask('Test end to end', { start_date: D(9), due_date: D(10) });
  r = await api('PUT', `/projects/${P}/tasks/${qa.id}`, tok.dev, { depends_on: [ui.id] });
  ok('an existing task can be made to wait', r.status === 200 && r.knock_on.length === 0);
  r = await api('GET', `/projects/${P}/tasks/${qa.id}`, tok.dev);
  ok('the history names what it waits for', r.data.activity.some((a) => (a.changes || []).some((c) => c.field === 'waits_for' && c.to === 'Wire the screens to the API')));

  r = await api('PUT', `/projects/${P}/tasks/${api1.id}`, tok.dev, { depends_on: [qa.id] });
  ok('a circle is refused', r.status === 400 && /circle/.test(r.message), r.message);
  r = await api('PUT', `/projects/${P}/tasks/${api1.id}`, tok.dev, { depends_on: [api1.id] });
  ok('waiting for itself is refused', r.status === 400);
  const elsewhere = await api('POST', '/projects', tok.owner, { name: 'Other job', status: 'active', manager_id: String(emp.lead._id) });
  const foreign = (await api('POST', `/projects/${elsewhere.data.id}/tasks`, tok.lead, { name: 'Elsewhere' })).data;
  r = await api('PUT', `/projects/${P}/tasks/${qa.id}`, tok.dev, { depends_on: [foreign.id] });
  ok('a task on another project cannot be waited for', r.status === 400);

  r = await api('PUT', `/projects/${P}/tasks/${api1.id}`, tok.dev, { due_date: D(7) });
  ok('moving a task later reports what now clashes', r.knock_on.length === 1 && r.knock_on[0].task_name === 'Wire the screens to the API' && r.knock_on[0].days_short === 2, JSON.stringify(r.knock_on));
  r = await api('GET', `/projects/${P}`, tok.dev);
  ok('the project lists the clash too', r.data.dependency_issues.some((i) => i.task_id === ui.id));

  r = await api('PUT', `/projects/${P}/tasks/${ui.id}`, tok.dev, { status: 'in_progress' });
  ok('starting work whose turn has not come warns', r.status === 200 && /waits for Build the API/.test(r.warnings[0] || ''), JSON.stringify(r.warnings));

  r = await api('POST', `/projects/${P}/tasks/${api1.id}/push-back-waiting`, tok.dev);
  const moved = Object.fromEntries((r.data?.moved || []).map((m) => [m.name, m]));
  ok('pushing back moves the waiting task, keeping its length', moved['Wire the screens to the API']?.start_date === D(8) && moved['Wire the screens to the API']?.due_date === D(10), JSON.stringify(r.data));
  ok('and the task waiting on that one', moved['Test end to end']?.start_date === D(11) && moved['Test end to end']?.due_date === D(12));
  ok('no clashes are left', r.data.dependency_issues.length === 0);
  r = await api('GET', `/projects/${P}/tasks/${ui.id}`, tok.dev);
  ok('the move is in the moved task\'s history', r.data.activity.some((a) => (a.changes || []).some((c) => c.field === 'pushed_back' && c.from === 'Build the API')));

  r = await api('DELETE', `/projects/${P}/tasks/${ui.id}`, tok.lead);
  ok('deleting a task frees what waited for it', (await M.ProjectTask.findById(qa.id).lean()).depends_on.length === 0);

  // ── removal ──────────────────────────────────────────────────────────────
  console.log('\n# Removing a task');
  r = await api('DELETE', `/projects/${P}/tasks/${login.id}`, tok.lead);
  ok('the lead deletes the task', r.status === 200);
  ok('its history goes with it', (await M.ProjectTaskActivity.countDocuments({ task_id: login.id })) === 0);
  ok('its file stays with the project', (await M.ProjectDocument.countDocuments({ project_id: P, name: 'spec.pdf', task_id: { $exists: false } })) === 1);

  console.log(`\n${pass} passed, ${fail} failed`);
}

main()
  .catch((err) => { console.error(err); fail++; })
  .finally(async () => {
    if (server) server.kill();
    if (mongoose) { await mongoose.connection.db?.dropDatabase().catch(() => {}); await mongoose.disconnect(); }
    process.exit(fail ? 1 : 0);
  });
