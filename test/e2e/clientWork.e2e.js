// End-to-end client sign-off and client requests: the real server and a real
// MongoDB, with the client using nothing but their project link.
//
// The office asks the client to sign off a phase; the client approves it or
// asks for changes. The client reports problems and asks for changes; the
// office takes them on as tasks, declines them or answers them, and the client
// sees where each stands without seeing anything internal.
//
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true node test/e2e/clientWork.e2e.js
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_cw_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6501 + Math.floor(Math.random() * 89);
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
    { business_name: 'Kofi Builds', slug: `kofib-${now}`, email: `kofib-${now}@e2e-cw.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
    { business_name: 'Other Co', slug: `otherp-${now}`, email: `otherp-${now}@e2e-cw.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
  ]);
  const T = tenant._id;
  const mk = (key, role, t = T) => M.User.create({ tenant_id: t, name: key[0].toUpperCase() + key.slice(1), email: `${key}-${now}@e2e-cw.test`, password_hash: hash, role });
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
  const pub = async (method, url, body) => {
    const res = await fetch(API + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };

  console.log('\n# Setup');
  let r = await api('POST', '/projects', tok.owner, { name: 'Clinic app', project_type: 'software', status: 'active', manager_id: emp.lead._id, team: [emp.dev._id], customer_name: 'Adom Health' });
  const P = r.data.id;
  const S1 = (await api('POST', `/projects/${P}/milestones`, tok.lead, { name: 'Designs', weight: 1 })).data;
  const S1id = S1.id || S1._id;
  const S2 = (await api('POST', `/projects/${P}/milestones`, tok.lead, { name: 'Build', weight: 2 })).data;
  const S2id = S2.id || S2._id;
  ok('a project with two phases', !!S1id && !!S2id);

  // ── sign-off ─────────────────────────────────────────────────────────────
  console.log('\n# Sign-off');
  r = await api('POST', `/projects/${P}/milestones/${S1id}/signoff`, tok.lead, { note: 'Please check the screens.' });
  ok('there must be a client link first', r.status === 400 && /client link/.test(r.message), r.message);
  const token = (await api('POST', `/projects/${P}/track-link`, tok.owner, {})).data.token;
  r = await api('POST', `/projects/${P}/milestones/${S1id}/signoff`, tok.dev, {});
  ok('a team member cannot ask', r.status === 403);
  r = await api('POST', `/projects/${P}/milestones/${S1id}/signoff`, tok.lead, { note: 'Please check the screens.' });
  ok('the lead asks the client to sign off a phase', r.status === 200 && r.data.signoff.status === 'requested', r.message);
  r = await api('POST', `/projects/${P}/milestones/${S1id}/signoff`, tok.lead, {});
  ok('asking twice is refused', r.status === 409);
  let t = await pub('GET', `/track/${token}`);
  let st = t.data.stages.find((s) => s.name === 'Designs');
  ok('the client sees it waiting, with the note', st.signoff?.status === 'requested' && st.signoff.note === 'Please check the screens.' && t.data.signoffs_waiting === 1);
  ok('the client view shows nothing internal', !('requested_by' in st.signoff) && !('weight' in st) && !('billable_amount' in st));
  r = await pub('POST', `/track/${token}/stages/${st.id}/signoff`, { decision: 'approve' });
  ok('signing needs a name', r.status === 400);
  r = await pub('POST', `/track/${token}/stages/${st.id}/signoff`, { decision: 'changes', name: 'Akua Mensah' });
  ok('asking for changes needs to say what', r.status === 400);
  r = await pub('POST', `/track/${token}/stages/${st.id}/signoff`, { decision: 'changes', name: 'Akua Mensah', note: 'Bigger buttons please.' });
  ok('the client asks for changes', r.status === 200 && r.data.status === 'changes', r.message);
  ok('the lead is told', await got(U.lead, 'client_signoff'));
  r = await pub('POST', `/track/${token}/stages/${st.id}/signoff`, { decision: 'approve', name: 'Akua Mensah' });
  ok('the client cannot answer what is not asked', r.status === 409);
  r = await pub('POST', `/track/${token}/stages/${S2id}/signoff`, { decision: 'approve', name: 'Akua' });
  ok('nor sign a phase nobody asked about', r.status === 409);
  await api('POST', `/projects/${P}/milestones/${S1id}/signoff`, tok.lead, { note: 'Buttons are bigger now.' });
  const [a1, a2] = await Promise.all([
    pub('POST', `/track/${token}/stages/${st.id}/signoff`, { decision: 'approve', name: 'Akua Mensah' }),
    pub('POST', `/track/${token}/stages/${st.id}/signoff`, { decision: 'approve', name: 'Kofi Mensah' }),
  ]);
  ok('two answers at once count once', [a1.status, a2.status].sort().join() === '200,409', `${a1.status},${a2.status}`);
  r = await api('GET', `/projects/${P}`, tok.lead);
  const m1 = (r.data.milestones || []).find((m) => m.name === 'Designs');
  ok('the office sees the sign-off and every round', m1.signoff.status === 'approved' && m1.signoff.history.map((h) => h.status).join() === 'requested,changes,requested,approved', JSON.stringify(m1.signoff?.history));
  r = await api('POST', `/projects/${P}/milestones/${S1id}/signoff`, tok.lead, {});
  ok('a signed-off phase is not asked again', r.status === 409);
  await api('POST', `/projects/${P}/milestones/${S2id}/signoff`, tok.owner, {});
  r = await api('DELETE', `/projects/${P}/milestones/${S2id}/signoff`, tok.owner);
  ok('an unanswered request can be taken back', r.status === 200 && !r.data.signoff);
  t = await pub('GET', `/track/${token}`);
  ok('and the client no longer sees it', !t.data.stages.find((s) => s.name === 'Build').signoff && t.data.signoffs_waiting === 0);
  r = await pub('POST', `/track/nope-nope-nope/stages/${st.id}/signoff`, { decision: 'approve', name: 'X' });
  ok('a bad link does nothing', r.status === 404);

  // ── requests ─────────────────────────────────────────────────────────────
  console.log('\n# Requests');
  r = await pub('POST', `/track/${token}/requests`, { kind: 'bug', title: 'Booking page crashes on Safari', details: 'Tap Book, it goes blank.', urgent: true, name: 'Akua Mensah' });
  const B = r.data;
  ok('the client reports a problem', r.status === 201 && B.ref === '#1' && B.status.label === 'Received', r.message);
  ok('the lead is told', await got(U.lead, 'client_request'));
  r = await pub('POST', `/track/${token}/requests`, { kind: 'change', title: 'Add a dark mode' });
  const C = r.data;
  r = await pub('POST', `/track/${token}/requests`, { kind: 'question', title: 'Can we export bookings?' });
  const Qn = r.data;
  r = await pub('POST', `/track/${token}/requests`, { kind: 'bug', title: '' });
  ok('a request needs a title', r.status === 400);
  r = await pub('POST', `/track/${token}/requests`, { kind: 'hack', title: 'x' });
  ok('only known kinds', r.status === 400);

  r = await api('GET', `/projects/${P}/client-requests`, tok.dev);
  ok('the team sees the requests, new and urgent first', r.status === 200 && r.data.length === 3 && r.data[0].id === B.id && r.counts.new === 3);
  r = await api('POST', `/projects/${P}/client-requests/${B.id}/accept`, tok.dev, {});
  ok('only the lead or a manager decides', r.status === 403);
  r = await api('POST', `/projects/${P}/client-requests/${B.id}/accept`, tok.lead, { assignee_id: String(emp.dev._id), due_date: D(3) });
  const task = r.data?.task;
  ok('the lead takes it on as a task', r.status === 201 && task?.name === 'Booking page crashes on Safari', r.message);
  const tk = await M.ProjectTask.findById(task.id).lean();
  ok('a bug, urgent so high priority, with the client\'s words', tk.type === 'bug' && tk.priority === 'high' && /Akua Mensah/.test(tk.description) && /goes blank/.test(tk.description));
  ok('the person given it is told', await got(U.dev, 'project_task_assigned'));
  r = await api('POST', `/projects/${P}/client-requests/${B.id}/accept`, tok.lead, {});
  ok('taking it on twice is refused', r.status === 409);
  let cl = await pub('GET', `/track/${token}/requests`);
  let b = cl.data.find((x) => x.id === B.id);
  ok('the client sees it planned, with a date', b.status.label === 'Planned' && ymd(b.expected) === D(3));
  ok('but nothing internal', !('task' in b) && !('decided_by_name' in b) && !('task_id' in b));
  await api('PUT', `/projects/${P}/tasks/${task.id}`, tok.dev, { status: 'in_progress' });
  cl = await pub('GET', `/track/${token}/requests`);
  ok('then being worked on', cl.data.find((x) => x.id === B.id).status.label === 'Being worked on');
  await api('PUT', `/projects/${P}/tasks/${task.id}`, tok.dev, { status: 'done' });
  cl = await pub('GET', `/track/${token}/requests`);
  b = cl.data.find((x) => x.id === B.id);
  ok('then done', b.status.label === 'Done' && !b.expected);

  r = await api('POST', `/projects/${P}/client-requests/${C.id}/reply`, tok.lead, { action: 'decline' });
  ok('declining needs a reason', r.status === 400);
  r = await api('POST', `/projects/${P}/client-requests/${C.id}/reply`, tok.lead, { action: 'decline', reply: 'Not in this contract; we can quote for it.' });
  ok('the lead declines with a reason', r.status === 200 && r.data.status === 'declined');
  r = await api('POST', `/projects/${P}/client-requests/${Qn.id}/reply`, tok.owner, { action: 'answer', reply: 'Yes, from Reports.' });
  ok('a manager answers a question', r.status === 200 && r.data.status === 'answered');
  cl = await pub('GET', `/track/${token}/requests`);
  ok('the client sees the reasons and answers', cl.data.find((x) => x.id === C.id).status.label === 'Not taken on' && cl.data.find((x) => x.id === C.id).reply.startsWith('Not in this contract') && cl.data.find((x) => x.id === Qn.id).reply === 'Yes, from Reports.');
  r = await api('POST', `/projects/${P}/client-requests/${B.id}/reply`, tok.lead, { action: 'decline', reply: 'x' });
  ok('a request already a task cannot be declined', r.status === 409);

  r = await api('GET', `/projects/${P}/client-requests`, tok.stranger);
  ok('someone off the project cannot see them', r.status === 404);
  r = await api('GET', `/projects/${P}/client-requests`, tok.outsider);
  ok('nor can another business', r.status === 404);
  const S1other = await M.ProjectMilestone.create({ tenant_id: other._id, project_id: new mongoose.Types.ObjectId(), name: 'X', signoff: { status: 'requested' } });
  r = await pub('POST', `/track/${token}/stages/${S1other._id}/signoff`, { decision: 'approve', name: 'X' });
  ok('a link cannot sign another project\'s phase', r.status === 409 && (await M.ProjectMilestone.findById(S1other._id).lean()).signoff.status === 'requested');

  await api('PUT', `/projects/${P}`, tok.owner, { status: 'completed' });
  r = await pub('POST', `/track/${token}/requests`, { kind: 'bug', title: 'Late one' });
  ok('a closed project takes no new requests', r.status === 400);
  t = await pub('GET', `/track/${token}`);
  ok('and says so to the client page', t.data.can_request === false);
  await api('PUT', `/projects/${P}`, tok.owner, { status: 'active' });
  await M.ProjectClientRequest.updateMany({ project_id: P }, { createdAt: new Date(now - 2 * 3600000) });
  for (let i = 0; i < 20; i++) await pub('POST', `/track/${token}/requests`, { kind: 'change', title: `Spam ${i}` });
  r = await pub('POST', `/track/${token}/requests`, { kind: 'change', title: 'One too many' });
  ok('a flood from one link is stopped', r.status === 429);

  await M.Invoice.deleteMany({ project_id: P });
  r = await api('DELETE', `/projects/${P}`, tok.owner);
  ok('deleting the project takes its requests', r.status === 200 && (await M.ProjectClientRequest.countDocuments({ project_id: P })) === 0, r.message);

  console.log(`\n${pass} passed, ${fail} failed`);
}

main()
  .catch((err) => { console.error(err); fail++; })
  .finally(async () => {
    if (server) server.kill();
    if (mongoose) { await mongoose.connection.db?.dropDatabase().catch(() => {}); await mongoose.disconnect(); }
    process.exit(fail ? 1 : 0);
  });
