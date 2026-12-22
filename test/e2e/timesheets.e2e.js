// End-to-end timesheets and hourly billing: the real server and a real MongoDB.
//
// People book their hours (by hand and with a clock), send the week in, and
// their lead approves or turns it down. Only approved hours cost the project
// or reach an invoice; billing them marks them so they can't be billed twice;
// a retainer runs as a monthly recurring invoice and bills the hours over it.
//
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true node test/e2e/timesheets.e2e.js
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_tsheet_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6201 + Math.floor(Math.random() * 89);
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
    { business_name: 'Kofi Builds', slug: `kofib-${now}`, email: `kofib-${now}@e2e-ts.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
    { business_name: 'Other Co', slug: `otherp-${now}`, email: `otherp-${now}@e2e-ts.test`, plan: 'enterprise', subscription_status: 'trial', trial_ends_at: new Date(now + 10 * DAY), max_users: 99 },
  ]);
  const T = tenant._id;
  const mk = (key, role, t = T) => M.User.create({ tenant_id: t, name: key[0].toUpperCase() + key.slice(1), email: `${key}-${now}@e2e-ts.test`, password_hash: hash, role });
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
  const yest = D(-1);
  const client = await M.Customer.create({ tenant_id: T, name: 'Asante Clinic', email: 'clinic@e2e-ts.test' });

  console.log('\n# Setup');
  let r = await api('POST', '/projects', tok.owner, {
    name: 'Clinic booking app', project_type: 'software', status: 'active', customer_id: String(client._id),
    manager_id: String(emp.lead._id), team: [String(emp.dev._id), String(emp.tester._id)],
  });
  const P = r.data?.id || r.data?._id;
  ok('project created', r.status === 201 && !!P, r.message);
  r = await api('POST', `/projects/${P}/tasks`, tok.lead, { name: 'Login screen', assignee_id: String(emp.dev._id) });
  const task = r.data;
  r = await api('POST', '/projects', tok.owner, { name: 'Not mine', status: 'active', manager_id: String(emp.stranger._id) });
  const offP = r.data?.id || r.data?._id;

  // ── my week ──────────────────────────────────────────────────────────────
  console.log('\n# My week');
  r = await api('GET', '/timesheets/mine', tok.dev);
  ok('the week lists the projects I am on', r.linked && r.data.projects.length === 1 && r.data.projects[0].id === P, JSON.stringify(r.data?.projects));
  ok('with their open tasks, mine marked', r.data.projects[0].tasks.some((t) => t.id === task.id && t.mine));
  ok('seven days from Monday', r.data.days.length === 7 && new Date(`${r.data.days[0]}T00:00:00Z`).getUTCDay() === 1);
  r = await api('GET', '/timesheets/mine', tok.owner);
  ok('a login with no staff record has no timesheet', r.success && r.linked === false);

  r = await api('POST', '/timesheets/entries', tok.dev, { project_id: P, task_id: task.id, work_date: yest, hours: 3, notes: 'Built the form' });
  const e1 = r.data?.id;
  ok('I book hours on my project', r.status === 201 && r.data.status === 'draft', r.message);
  r = await api('POST', '/timesheets/entries', tok.dev, { project_id: P, work_date: yest, hours: 1.5, billable: false, notes: 'Team meeting' });
  const e2 = r.data?.id;
  ok('and non-billable hours', r.status === 201);
  r = await api('POST', '/timesheets/entries', tok.dev, { project_id: offP, work_date: yest, hours: 1 });
  ok('not on a project I am not on', r.status === 400 && /projects you are on/.test(r.message), r.message);
  r = await api('POST', '/timesheets/entries', tok.dev, { project_id: P, work_date: D(5), hours: 1 });
  ok('not for a day that has not come', r.status === 400);
  r = await api('POST', '/timesheets/entries', tok.dev, { project_id: P, work_date: yest, hours: 20 });
  ok('not more than 24 hours in a day', r.status === 400 && /24 hours/.test(r.message), r.message);
  r = await api('POST', '/timesheets/entries', tok.dev, { project_id: P, work_date: yest, hours: 0 });
  ok('not zero hours', r.status === 400);
  r = await api('PUT', `/timesheets/entries/${e1}`, tok.tester, { hours: 9 });
  ok('nobody else can change my hours', r.status === 404);
  r = await api('PUT', `/timesheets/entries/${e1}`, tok.dev, { hours: 4 });
  ok('I can change a draft', r.status === 200 && (await M.ProjectTimeLog.findById(e1).lean()).hours === 4);

  let fin = await api('GET', `/projects/${P}/financials`, tok.owner);
  const labourBefore = fin.data?.actual?.labour ?? fin.data?.labour_cost ?? null;
  r = await api('GET', `/projects/${P}/billing`, tok.owner);
  ok('stage billing shows no hours section', r.data.billing_mode === 'stages' && r.data.hours === null);

  // ── the clock ────────────────────────────────────────────────────────────
  console.log('\n# The clock');
  r = await api('POST', '/timesheets/timer/start', tok.dev, { project_id: P, task_id: task.id });
  ok('I start a clock', r.status === 201 && !r.data.booked);
  r = await api('GET', '/timesheets/mine', tok.dev);
  ok('the week shows it running', r.data.timer?.project?.id === P && r.data.timer?.task?.id === task.id);
  await M.ProjectTimer.updateOne({ employee_id: emp.dev._id }, { started_at: new Date(Date.now() - 50 * 60000) });
  r = await api('POST', '/timesheets/timer/start', tok.dev, { project_id: P });
  ok('starting another books the first, rounded up to the quarter hour', r.data.booked?.hours === 1, JSON.stringify(r.data));
  r = await api('POST', '/timesheets/timer/stop', tok.dev, { discard: true });
  ok('a clock can be thrown away', r.data?.discarded && !(await M.ProjectTimer.exists({ employee_id: emp.dev._id })));
  r = await api('POST', '/timesheets/timer/stop', tok.dev);
  ok('stopping with no clock says so', r.status === 404);
  r = await api('POST', '/timesheets/timer/start', tok.dev, { project_id: offP });
  ok('no clock on a project I am not on', r.status === 400);
  const timed = await M.ProjectTimeLog.findOne({ employee_id: emp.dev._id, source: 'timer' }).lean();
  ok('the clock booked a draft entry', timed?.status === 'draft' && timed.hours === 1);
  r = await api('GET', `/projects/${P}/tasks/${task.id}`, tok.dev);
  ok('the task shows the hours booked on it', r.data.hours?.booked === 5 && r.data.hours.approved === 0, JSON.stringify(r.data.hours));

  // Clocked time is today's; move it into yesterday so the week sums are fixed.
  await M.ProjectTimeLog.updateOne({ _id: timed._id }, { work_date: new Date(`${yest}T00:00:00Z`) });

  // ── sending it in ────────────────────────────────────────────────────────
  console.log('\n# Sending the week');
  r = await api('POST', '/timesheets/submit', tok.dev, { week: yest });
  ok('I send the week in', r.status === 200 && r.data.submitted === 3 && r.data.hours === 6.5, JSON.stringify(r.data || r.message));
  ok('the lead is told', await got(U.lead, 'timesheet_submitted'));
  ok('the note opens approvals', (await notes(U.lead, 'timesheet_submitted'))[0]?.link === '/timesheets?view=approvals');
  r = await api('POST', '/timesheets/submit', tok.dev, { week: yest });
  ok('sending again with nothing new says so', r.status === 400);
  r = await api('PUT', `/timesheets/entries/${e1}`, tok.dev, { hours: 5 });
  ok('sent hours cannot be changed', r.status === 400 && /waiting for approval/.test(r.message));
  r = await api('DELETE', `/timesheets/entries/${e1}`, tok.dev);
  ok('or removed', r.status === 400);
  fin = await api('GET', `/projects/${P}/financials`, tok.owner);
  const labourSent = fin.data?.actual?.labour ?? fin.data?.labour_cost ?? null;
  ok('hours waiting for approval are not a cost yet', labourSent === labourBefore, `${labourBefore} ${labourSent}`);

  // ── approval ─────────────────────────────────────────────────────────────
  console.log('\n# Approval');
  r = await api('GET', '/timesheets/approvals', tok.lead);
  ok('the lead sees the hours to approve', r.can_approve && r.data.length === 3, JSON.stringify(r.data?.length));
  r = await api('GET', '/timesheets/approvals', tok.tester);
  ok('a team member has none to approve', !r.can_approve && r.data.length === 0);
  r = await api('POST', '/timesheets/approvals', tok.tester, { ids: [e1], decision: 'approve' });
  ok('and cannot approve them', r.status === 409);
  r = await api('POST', '/timesheets/approvals', tok.outsider, { ids: [e1], decision: 'approve' });
  ok('nor can another business', r.status === 409);
  r = await api('POST', '/timesheets/approvals', tok.lead, { ids: [e2], decision: 'reject' });
  ok('turning down needs a reason', r.status === 400);
  r = await api('POST', '/timesheets/approvals', tok.lead, { ids: [e2], decision: 'reject', reason: 'Meetings go on the internal project' });
  ok('the lead turns one down with a reason', r.status === 200);
  ok('I am told why', await got(U.dev, 'timesheet_decided') && /internal project/.test((await notes(U.dev, 'timesheet_decided'))[0]?.message || ''));
  r = await api('POST', '/timesheets/approvals', tok.lead, { ids: [e1, String(timed._id)], decision: 'approve' });
  ok('and approves the rest', r.status === 200 && r.data.decided === 2);
  r = await api('POST', '/timesheets/approvals', tok.lead, { ids: [e1], decision: 'approve' });
  ok('decided hours cannot be decided again', r.status === 409);
  r = await api('GET', '/timesheets/mine', tok.dev);
  const mine = Object.fromEntries(r.data.entries.map((e) => [e.id, e]));
  ok('my week shows what was approved and what came back', mine[e1].status === 'approved' && !mine[e1].editable && mine[e2].status === 'rejected' && mine[e2].editable && /internal/.test(mine[e2].rejected_reason));
  r = await api('PUT', `/timesheets/entries/${e2}`, tok.dev, { hours: 1 });
  ok('fixing turned-down hours makes them a draft again', r.data?.status === 'draft');
  fin = await api('GET', `/projects/${P}/financials`, tok.owner);
  const labourAfter = fin.data?.actual?.labour ?? fin.data?.labour_cost ?? null;
  ok('approved hours now cost the project', labourAfter > labourSent, `${labourSent} ${labourAfter}`);

  // The lead's own hours go to the owner, not to themselves.
  r = await api('POST', '/timesheets/entries', tok.lead, { project_id: P, work_date: yest, hours: 2 });
  const leadEntry = r.data?.id;
  await api('POST', '/timesheets/submit', tok.lead, { week: yest });
  ok('the lead\'s own hours go to the owner', await got(U.owner, 'timesheet_submitted'));
  r = await api('POST', '/timesheets/approvals', tok.lead, { ids: [leadEntry], decision: 'approve' });
  ok('nobody approves their own hours', r.status === 409);
  r = await api('POST', '/timesheets/approvals', tok.owner, { ids: [leadEntry], decision: 'approve' });
  ok('the owner approves them', r.status === 200);

  // ── billing the hours ────────────────────────────────────────────────────
  console.log('\n# Billing by the hour');
  r = await api('PUT', `/projects/${P}`, tok.lead, { billing_mode: 'hourly' });
  ok('only managers change how a project bills', r.status === 403);
  r = await api('PUT', `/projects/${P}`, tok.owner, { billing_mode: 'monthly' });
  ok('an unknown billing mode is refused', r.status === 400);
  r = await api('PUT', `/projects/${P}`, tok.owner, { bill_rates: [{ employee_id: String(emp.stranger._id), rate: 100 }] });
  ok('rates only for people on the project', r.status === 400);
  r = await api('PUT', `/projects/${P}`, tok.owner, { billing_mode: 'hourly', default_bill_rate: 0, bill_rates: [{ employee_id: String(emp.dev._id), rate: 150 }] });
  ok('the project bills by the hour, with a rate for the developer', r.status === 200);
  r = await api('GET', `/projects/${P}/billing`, tok.owner);
  ok('billing shows the approved billable hours waiting', r.data.hours?.unbilled?.hours === 7 && r.data.hours.unbilled.people.length === 2, JSON.stringify(r.data.hours));
  ok('non-billable and unapproved hours are left out', r.data.hours.totals.approved_billable === 7);
  ok('it names who has no rate', JSON.stringify(r.data.hours.unbilled.missing_rate) === '["Lead"]');
  r = await api('POST', `/projects/${P}/invoices/hours`, tok.owner, {});
  ok('billing is refused until everyone has a rate', r.status === 400 && /Lead/.test(r.message), r.message);
  await api('PUT', `/projects/${P}`, tok.owner, { default_bill_rate: 200 });
  r = await api('POST', `/projects/${P}/invoices/hours`, tok.lead, {});
  ok('only managers bill', r.status === 403);
  r = await api('POST', `/projects/${P}/invoices/hours`, tok.owner, {});
  const inv = r.data;
  ok('the hours are billed', r.status === 201 && inv?.total === 5 * 150 + 2 * 200, JSON.stringify(inv?.total || r.message));
  ok('one line per person at their rate', inv.lines.length === 2 && inv.lines.some((l) => l.quantity === 5 && l.unit_price === 150 && /^Dev: 5 hours/.test(l.description)));
  ok('the invoice is on the project', String(inv.project_id) === P);
  ok('each hour is marked with it', (await M.ProjectTimeLog.countDocuments({ project_id: P, invoice_id: inv._id || inv.id })) === 3);
  r = await api('POST', `/projects/${P}/invoices/hours`, tok.owner, {});
  ok('the same hours cannot be billed twice', r.status === 400);
  const billedLog = await M.ProjectTimeLog.findOne({ project_id: P, invoice_id: inv._id || inv.id }).lean();
  r = await api('DELETE', `/projects/${P}/time/${billedLog._id}`, tok.owner);
  ok('billed hours cannot be deleted while the invoice stands', r.status === 400 && /on an invoice/.test(r.message));
  await M.Invoice.updateOne({ _id: inv._id || inv.id }, { status: 'void' });
  r = await api('GET', `/projects/${P}/billing`, tok.owner);
  ok('voiding the invoice frees the hours to bill again', r.data.hours.unbilled.hours === 7);
  r = await api('POST', `/projects/${P}/invoices/hours`, tok.owner, {});
  ok('and they bill again', r.status === 201);

  // ── retainer ─────────────────────────────────────────────────────────────
  console.log('\n# Retainer');
  r = await api('POST', '/projects', tok.owner, {
    name: 'Clinic support', status: 'active', customer_id: String(client._id),
    manager_id: String(emp.lead._id), team: [String(emp.dev._id)],
  });
  const S = r.data?.id || r.data?._id;
  r = await api('PUT', `/projects/${S}/retainer`, tok.owner, { amount: 0 });
  ok('a retainer needs an amount', r.status === 400);
  r = await api('PUT', `/projects/${S}/retainer`, tok.owner, { amount: 3000, included_hours: 10, overage_rate: 120, start_date: D(-40) });
  ok('a monthly retainer is set up', r.status === 200 && !!r.data.recurring_id, r.message);
  const prof = await M.RecurringInvoice.findById(r.data.recurring_id).lean();
  ok('it runs as a monthly recurring invoice for the client', prof.frequency === 'monthly' && prof.total === 3000 && String(prof.project_id) === S && prof.customer_name === 'Asante Clinic');
  const recv = require(path.join(ROOT, 'src/services/receivablesService'));
  await recv.runRecurring();
  const made = await M.Invoice.find({ recurring_id: prof._id }).lean();
  ok('its invoices land on the project', made.length >= 1 && made.every((i) => String(i.project_id) === S), String(made.length));
  r = await api('PUT', `/projects/${S}/retainer`, tok.owner, { amount: 3500, included_hours: 10, overage_rate: 120 });
  ok('changing it updates the same schedule', r.data.recurring_id === String(prof._id) && (await M.RecurringInvoice.findById(prof._id).lean()).total === 3500);

  // Last month: 14 approved billable hours (4 over), 2 non-billable.
  const lm = new Date(); lm.setUTCDate(1); lm.setUTCMonth(lm.getUTCMonth() - 1);
  const lmKey = lm.toISOString().slice(0, 7);
  const lmDay = (d) => new Date(`${lmKey}-${String(d).padStart(2, '0')}T00:00:00Z`);
  await M.ProjectTimeLog.insertMany([
    { tenant_id: T, project_id: S, employee_id: emp.dev._id, work_date: lmDay(3), hours: 8, cost: 0, status: 'approved', source: 'timesheet' },
    { tenant_id: T, project_id: S, employee_id: emp.dev._id, work_date: lmDay(9), hours: 6, cost: 0, status: 'approved', source: 'timesheet' },
    { tenant_id: T, project_id: S, employee_id: emp.dev._id, work_date: lmDay(10), hours: 2, cost: 0, status: 'approved', billable: false, source: 'timesheet' },
    { tenant_id: T, project_id: S, employee_id: emp.dev._id, work_date: lmDay(11), hours: 3, cost: 0, status: 'submitted', source: 'timesheet' },
  ]);
  r = await api('GET', `/projects/${S}/billing`, tok.owner);
  const last = r.data.hours?.retainer_months?.[0];
  ok('billing shows last month against the retainer', last?.used_hours === 14 && last.over_hours === 4 && last.overage_amount === 480 && last.pending_hours === 3, JSON.stringify(last));
  ok('and the schedule', r.data.hours.retainer_schedule?.status === 'active');
  r = await api('POST', `/projects/${S}/retainer/overage`, tok.owner, { month: lmKey });
  ok('extra hours wait until pending ones are decided', r.status === 400 && /waiting for approval/.test(r.message), r.message);
  await M.ProjectTimeLog.updateMany({ project_id: S, status: 'submitted' }, { status: 'rejected' });
  r = await api('POST', `/projects/${S}/retainer/overage`, tok.owner, { month: ymd(now).slice(0, 7) });
  ok('this month cannot be billed until it is over', r.status === 400);
  const [a, b] = await Promise.all([
    api('POST', `/projects/${S}/retainer/overage`, tok.owner, { month: lmKey }),
    api('POST', `/projects/${S}/retainer/overage`, tok.owner, { month: lmKey }),
  ]);
  const won = [a, b].filter((x) => x.status === 201);
  ok('the extra hours are billed once, even on two clicks', won.length === 1 && won[0].data.total === 480, `${a.status} ${b.status}`);
  ok('the invoice says what it covers', /14 worked, 10 included/.test(won[0].data.lines[0].description));
  r = await api('GET', `/projects/${S}/billing`, tok.owner);
  ok('the month shows as billed', r.data.hours.retainer_months[0].billed === true);
  r = await api('DELETE', `/projects/${S}/retainer`, tok.owner);
  ok('the retainer can be ended', r.status === 200 && (await M.RecurringInvoice.findById(prof._id).lean()).status === 'ended');

  // ── reach ────────────────────────────────────────────────────────────────
  console.log('\n# Reach');
  r = await api('GET', '/timesheets/approvals', tok.outsider);
  ok('another business sees none of these hours', r.data.length === 0);
  r = await api('POST', '/timesheets/entries', tok.outsider, { project_id: P, work_date: yest, hours: 1 });
  ok('and cannot book on these projects', r.status === 403 || r.status === 400);

  console.log(`\n${pass} passed, ${fail} failed`);
}

main()
  .catch((err) => { console.error(err); fail++; })
  .finally(async () => {
    if (server) server.kill();
    if (mongoose) { await mongoose.connection.db?.dropDatabase().catch(() => {}); await mongoose.disconnect(); }
    process.exit(fail ? 1 : 0);
  });
