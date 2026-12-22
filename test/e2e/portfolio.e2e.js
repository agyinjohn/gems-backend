// End-to-end work across projects: the real server and a real MongoDB.
//
// Each person's planned hours per week against what they have free (less
// approved leave), every project's health at a glance, a project's risks and
// issues, and templates that lay a proven project's stages and tasks onto a
// new one.
//
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true node test/e2e/portfolio.e2e.js
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_port_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6401 + Math.floor(Math.random() * 89);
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
    { business_name: 'Kofi Builds', slug: `kofib-${now}`, email: `kofib-${now}@e2e-pf.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
    { business_name: 'Other Co', slug: `otherp-${now}`, email: `otherp-${now}@e2e-pf.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
  ]);
  const T = tenant._id;
  const mk = (key, role, t = T) => M.User.create({ tenant_id: t, name: key[0].toUpperCase() + key.slice(1), email: `${key}-${now}@e2e-pf.test`, password_hash: hash, role });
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
  const monday = (d) => { const x = new Date(`${ymd(d)}T00:00:00Z`); return new Date(x.getTime() - ((x.getUTCDay() + 6) % 7) * DAY); };
  const thisWeek = ymd(monday(now));
  const nextWeek = ymd(monday(now).getTime() + 7 * DAY);

  console.log('\n# Setup');
  let r = await api('POST', '/projects', tok.owner, {
    name: 'Clinic app', project_type: 'software', status: 'active', manager_id: emp.lead._id, team: [emp.dev._id, emp.tester._id],
    start_date: D(-20), planned_end_date: D(-1), budget_lines: [{ category: 'labour', description: 'Build', budget: 100 }],
  });
  const P = r.data.id;
  ok('a project to work on', r.status === 201, r.message);
  r = await api('POST', '/projects', tok.owner, { name: 'Quiet job', status: 'active', manager_id: emp.lead._id, start_date: D(-5), planned_end_date: D(200) });
  const Q = r.data.id;

  // ── workload ─────────────────────────────────────────────────────────────
  console.log('\n# Workload');
  const big = (await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Booking screens', assignee_id: emp.dev._id, estimate_hours: 20, due_date: D(10) })).data;
  await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Undated docs', assignee_id: emp.dev._id, estimate_hours: 6 });
  await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'No estimate', assignee_id: emp.dev._id, due_date: D(3) });
  await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Late fix', assignee_id: emp.tester._id, estimate_hours: 4, due_date: D(-3) });
  r = await api('POST', `/projects/${P}/time`, tok.owner, { employee_id: String(emp.dev._id), task_id: big.id, hours: 5, work_date: D(0) });
  ok('hours are booked on the task', r.status === 201, r.message);
  await M.LeaveRequest.create({ tenant_id: T, employee_id: emp.tester._id, start_date: new Date(`${nextWeek}T00:00:00Z`), end_date: new Date(new Date(`${nextWeek}T00:00:00Z`).getTime() + 4 * DAY), status: 'approved' });

  r = await api('GET', '/projects/workload', tok.owner);
  ok('the workload lists everyone on running projects', r.status === 200 && r.data.people.length === 3 && r.data.weeks.length === 6 && r.data.weeks[0] === thisWeek, JSON.stringify(r.data?.weeks));
  const dev = r.data.people.find((p) => p.employee.id === String(emp.dev._id));
  const tester = r.data.people.find((p) => p.employee.id === String(emp.tester._id));
  const sum = (p) => Math.round(p.weeks.reduce((s, w) => s + w.planned, 0) * 10) / 10;
  ok('hours left on a task are planned across the weeks to its due date', Math.abs(sum(dev) - 15) < 0.3, String(sum(dev)));
  ok('the hours booked this week show', dev.weeks[0].booked === 5, String(dev.weeks[0].booked));
  ok('undated work is counted apart', dev.unscheduled_hours === 6);
  ok('work with no estimate is counted', dev.no_estimate === 1);
  ok('the week names the tasks behind the hours', dev.weeks.some((w) => w.tasks.some((t) => t.name === 'Booking screens' && t.project.code)));
  ok('overdue work lands this week', tester.weeks[0].planned === 4);
  ok('approved leave takes the week away', tester.weeks[1].capacity === 0 && tester.weeks[2].capacity > 0, JSON.stringify(tester.weeks.map((w) => w.capacity)));
  r = await api('GET', `/projects/workload?weeks=2&from=${nextWeek}`, tok.owner);
  ok('it can look further ahead', r.data.weeks.length === 2 && r.data.weeks[0] === nextWeek);
  r = await api('GET', '/projects/workload', tok.dev);
  ok('someone on the team sees only themselves', r.status === 200 && r.data.people.length === 1 && r.data.people[0].employee.id === String(emp.dev._id) && r.data.scope === 'me');
  r = await api('GET', '/projects/workload', tok.lead);
  ok('a lead sees the people on their projects', r.data.people.length === 3 && r.data.scope === 'my_team');
  r = await api('GET', '/projects/workload', tok.stranger);
  ok('someone on no project sees only themselves, with nothing planned', r.data.people.length === 1 && r.data.people[0].open_tasks === 0);
  r = await api('GET', '/projects/workload', tok.outsider);
  ok('another business sees none of it', r.status === 200 && r.data.people.length === 0);
  await M.ProjectTask.updateOne({ _id: big.id }, { status: 'done' });
  r = await api('GET', '/projects/workload', tok.owner);
  ok('finished work drops out', Math.round(sum(r.data.people.find((p) => p.employee.id === String(emp.dev._id))) * 10) / 10 === 0);

  // ── risks ────────────────────────────────────────────────────────────────
  console.log('\n# Risks and issues');
  r = await api('POST', `/projects/${P}/risks`, tok.dev, { title: 'Payment provider may change its API', likelihood: 4, impact: 5, owner_id: emp.lead._id, response: 'Wrap it so a change is one file.' });
  const R1 = r.data;
  ok('anyone on the project can raise a risk', r.status === 201 && R1.ref === 'R-1' && R1.score === 20 && R1.owner?.name === 'Lead', r.message);
  ok('its owner is told', await got(U.lead, 'project_risk_owned'));
  r = await api('POST', `/projects/${P}/risks`, tok.lead, { kind: 'issue', title: 'Staging server down', impact: 3 });
  const I1 = r.data;
  ok('an issue is scored on its impact', r.status === 201 && I1.ref === 'I-2' && I1.score === 15);
  r = await api('POST', `/projects/${P}/risks`, tok.lead, { title: '' });
  ok('a risk needs a title', r.status === 400);
  r = await api('POST', `/projects/${P}/risks`, tok.lead, { title: 'X', likelihood: 9 });
  ok('scores are 1 to 5', r.status === 400);
  r = await api('POST', `/projects/${P}/risks`, tok.lead, { title: 'X', owner_id: String(emp.stranger._id) });
  ok('the owner must be on the project', r.status === 400);
  const before = (await notes(U.lead, 'project_risk_owned')).length;
  r = await api('PUT', `/projects/${P}/risks/${R1.id}`, tok.lead, { likelihood: 2 });
  ok('changing a score works it out again', r.data.score === 10);
  ok('editing your own does not notify you again', (await count(U.lead, 'project_risk_owned')) === before);
  r = await api('PUT', `/projects/${P}/risks/${I1.id}`, tok.lead, { status: 'closed', closed_note: 'Restarted and monitored.' });
  ok('an issue can be closed with a note', r.data.status === 'closed' && !!r.data.closed_at && r.data.closed_note);
  r = await api('GET', `/projects/${P}/risks`, tok.tester);
  ok('the log lists open ones first', r.status === 200 && r.data.length === 2 && r.data[0].id === R1.id);
  r = await api('GET', `/projects/${P}/risks`, tok.stranger);
  ok('someone off the project cannot see it', r.status === 404);
  r = await api('DELETE', `/projects/${P}/risks/${R1.id}`, tok.dev);
  ok('only the lead or a manager can delete one', r.status === 403);
  const R3 = (await api('POST', `/projects/${P}/risks`, tok.lead, { title: 'Key developer may leave', likelihood: 5, impact: 5 })).data;
  ok('numbers carry on', R3.ref === 'R-3');

  // ── portfolio ────────────────────────────────────────────────────────────
  console.log('\n# Portfolio');
  await M.ProjectMilestone.create({ tenant_id: T, project_id: P, name: 'Design', planned_end: new Date(now - 4 * DAY), status: 'in_progress' });
  await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Overdue thing', due_date: D(-2) });
  r = await api('GET', '/projects/portfolio', tok.owner);
  const rowP = r.data?.projects.find((x) => x.id === P);
  const rowQ = r.data?.projects.find((x) => x.id === Q);
  ok('the portfolio lists every running project', r.status === 200 && rowP && rowQ, r.message);
  ok('a late, troubled project is red', rowP.health.rating === 'red', JSON.stringify(rowP.health));
  ok('with the reasons in words', rowP.health.reasons.some((x) => /Past its end date/.test(x)) && rowP.health.reasons.some((x) => /1 stage late/.test(x)) && rowP.health.reasons.some((x) => /severe risk/.test(x)) && rowP.health.reasons.some((x) => /overdue/.test(x)), JSON.stringify(rowP.health.reasons));
  ok('a healthy one is green', rowQ.health.rating === 'green', JSON.stringify(rowQ.health));
  ok('red comes first', r.data.projects[0].id === P);
  ok('it counts open risks and issues', rowP.open_risks === 2 && rowP.open_issues === 0);
  ok('and tasks', rowP.tasks.total >= 5 && rowP.tasks.overdue >= 1);
  ok('the counts add up', r.data.counts.red === 1 && r.data.counts.green === 1);
  await api('PUT', `/projects/${Q}`, tok.owner, { status: 'on_hold' });
  r = await api('GET', '/projects/portfolio', tok.owner);
  ok('on hold is amber', r.data.projects.find((x) => x.id === Q).health.rating === 'amber');
  r = await api('GET', '/projects/portfolio', tok.dev);
  ok('a team member sees only their projects', r.data.projects.length === 1 && r.data.projects[0].id === P);
  r = await api('GET', '/projects/portfolio', tok.outsider);
  ok('another business sees none', r.data.projects.length === 0);

  // ── templates ────────────────────────────────────────────────────────────
  console.log('\n# Templates');
  const S1 = (await M.ProjectMilestone.findOne({ project_id: P, name: 'Design' }).lean())._id;
  await M.ProjectMilestone.updateOne({ _id: S1 }, { planned_start: new Date(`${D(-20)}T00:00:00Z`), planned_end: new Date(`${D(-10)}T00:00:00Z`), billable_amount: 500 });
  const t1 = (await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Wireframes', milestone_id: String(S1), start_date: D(-20), due_date: D(-15), estimate_hours: 8, labels: ['ux'] })).data;
  const t2 = (await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Sign-off', milestone_id: String(S1), due_date: D(-12), depends_on: [t1.id] })).data;
  await api('PUT', `/projects/${P}/tasks/${t1.id}`, tok.lead, { checklist: [{ text: 'Home' }, { text: 'Booking' }] });
  ok('tasks to copy are set up', !!t2?.id);
  r = await api('POST', '/project-templates', tok.lead, { project_id: P, name: 'Small app' });
  ok('only managers save templates', r.status === 403);
  r = await api('POST', '/project-templates', tok.owner, { project_id: P, name: 'Small app', description: 'Our usual app build' });
  const TPL = r.data;
  ok('a project is saved as a template', r.status === 201 && TPL.stages === 1 && TPL.tasks >= 6, r.message);
  r = await api('POST', '/project-templates', tok.owner, { project_id: P, name: 'Small app' });
  ok('template names are unique', r.status === 400);
  r = await api('GET', '/project-templates', tok.owner);
  ok('templates are listed', r.data.length === 1 && r.data[0].stage_names[0] === 'Design' && r.data[0].project_type === 'software');

  const start = D(30);
  r = await api('POST', '/projects', tok.owner, { name: 'Pharmacy app', template_id: TPL.id, start_date: start, manager_id: emp.lead._id });
  const N = r.data?.id;
  ok('a new project starts from the template', r.status === 201 && r.data.from_template?.tasks === TPL.tasks, r.message);
  ok('it takes the template\'s kind of project', r.data.project_type === 'software');
  ok('and an end date the same length after its start', ymd(r.data.planned_end_date) === D(30 + 19), ymd(r.data.planned_end_date || 0));
  const nStages = await M.ProjectMilestone.find({ project_id: N }).lean();
  const nTasks = await M.ProjectTask.find({ project_id: N }).lean();
  const wf = nTasks.find((t) => t.name === 'Wireframes');
  const so = nTasks.find((t) => t.name === 'Sign-off');
  ok('stages come across with their billing', nStages.length === 1 && nStages[0].billable_amount === 500 && ymd(nStages[0].planned_end) === D(40));
  ok('tasks land on the same days from the start', ymd(wf.start_date) === start && ymd(wf.due_date) === D(35));
  ok('in the right stage', String(wf.milestone_id) === String(nStages[0]._id));
  ok('with their estimate, labels and checklist, unticked', wf.estimate_hours === 8 && wf.labels[0] === 'ux' && wf.checklist.length === 2 && wf.checklist.every((c) => !c.done));
  ok('and what they wait for', String(so.depends_on[0]) === String(wf._id));
  ok('everything starts to do and unassigned', nTasks.every((t) => t.status === 'todo' && !t.assignee_id));
  ok('nothing is left pointing at the old project', !nTasks.some((t) => (t.depends_on || []).some((d) => String(d) === t1.id)));
  r = await api('GET', '/project-templates', tok.owner);
  ok('the template counts its use', r.data[0].used_count === 1);
  r = await api('POST', '/projects', tok.outsider, { name: 'Copy', template_id: TPL.id });
  ok('another business cannot use it', r.status === 404);
  r = await api('DELETE', `/project-templates/${TPL.id}`, tok.owner);
  ok('a template can be deleted', r.status === 200);
  ok('the projects made from it stay', (await M.ProjectTask.countDocuments({ project_id: N })) === nTasks.length);

  r = await api('DELETE', `/projects/${N}`, tok.owner);
  r = await api('DELETE', `/projects/${P}`, tok.owner);
  ok('deleting a project takes its risks', r.status === 200 && (await M.ProjectRisk.countDocuments({ project_id: P })) === 0, r.message);

  console.log(`\n${pass} passed, ${fail} failed`);
}

main()
  .catch((err) => { console.error(err); fail++; })
  .finally(async () => {
    if (server) server.kill();
    if (mongoose) { await mongoose.connection.db?.dropDatabase().catch(() => {}); await mongoose.disconnect(); }
    process.exit(fail ? 1 : 0);
  });
