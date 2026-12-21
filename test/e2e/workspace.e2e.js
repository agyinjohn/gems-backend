// End-to-end: the company's own workspace.
//
// Data export, and (as they are added) announcements, staff chat, the shared
// calendar and the documents library — each against the real server and a
// real MongoDB, as the people who would use them.
//
//   docker run -d --name gems-e2e-mongo -p 27018:27017 mongo:7
//   E2E_MONGO_URI=mongodb://127.0.0.1:27018/?directConnection=true npm run test:e2e
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const BASE_URI = process.env.E2E_MONGO_URI || 'mongodb://127.0.0.1:27018/?directConnection=true';
const DB = `gems_e2e_ws_${Date.now()}`;
const MONGO_URI = BASE_URI.replace(/\/(\?|$)/, `/${DB}$1`);
const PORT = 6600 + Math.floor(Math.random() * 90);
const API = `http://127.0.0.1:${PORT}/api`;
const PASSWORD = require('./throwawayLogin')();
const DAY = 86400000;

let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) pass++; else fail++; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : extra); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, url, token, body) {
  const res = await fetch(API + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = res.headers.get('content-type') || '';
  if (!type.includes('json')) return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

/** The files in a zip, by name: enough of the format to read what the export writes. */
function unzip(buf) {
  const files = {};
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip');
  let p = buf.readUInt32LE(end + 16);
  const count = buf.readUInt16LE(end + 10);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28); const extraLen = buf.readUInt16LE(p + 30); const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString();
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.slice(start, start + size);
    files[name] = (method === 8 ? zlib.inflateRawSync(raw) : raw).toString();
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

let server; let mongoose;

async function main() {
  const env = {
    ...process.env, NODE_ENV: 'test', PORT: String(PORT), MONGO_URI, JWT_SECRET: 'e2e-secret', RATE_LIMIT_DISABLED: 'true',
    FRONTEND_URL: 'http://localhost:3000', GTHINK_API_KEY: '', MNOTIFY_API_KEY: '', PLATFORM_GMAIL_USER: '', PLATFORM_GMAIL_APP_PASSWORD: '',
  };
  server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', (d) => { log += d; });
  server.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 200 && !/Connected to MongoDB/.test(log); i++) await sleep(150);
  if (!/Connected to MongoDB/.test(log)) throw new Error(`server did not start:\n${log}`);

  mongoose = require(path.join(ROOT, 'node_modules/mongoose'));
  await mongoose.connect(MONGO_URI);
  const M = require(path.join(ROOT, 'src/models'));
  const bcrypt = require(path.join(ROOT, 'node_modules/bcryptjs'));
  const hash = await bcrypt.hash(PASSWORD, 10);
  const now = Date.now();

  const business = async (name) => {
    const slug = `${name.toLowerCase().replace(/\W/g, '')}-${now}`;
    const t = await M.Tenant.create({ business_name: name, slug, email: `${slug}@e2e-ws.test`, max_users: 99, plan: 'enterprise', subscription_status: 'active', subscription_expires_at: new Date(now + 30 * DAY) });
    const branch = await M.Branch.create({ tenant_id: t._id, name: 'Main', slug: 'main' });
    return { t, branch };
  };
  const person = async (b, name, role, extra = {}) => {
    const email = `${name.toLowerCase()}-${b.t.slug}@e2e-ws.test`;
    const user = await M.User.create({ tenant_id: b.t._id, name, email, password_hash: hash, role, branch_id: role === 'business_owner' ? undefined : b.branch._id, ...extra });
    const token = (await api('POST', '/auth/login', null, { email, password: PASSWORD })).data?.token;
    return { user, token, email };
  };

  const abena = await business('Abena Stores');
  const other = await business('Other Shop');
  const owner = await person(abena, 'Abena', 'business_owner');
  const manager = await person(abena, 'Kwame', 'branch_manager');
  const clerk = await person(abena, 'Yaa', 'sales_staff');
  const otherOwner = await person(other, 'Esi', 'business_owner');
  ok('everyone signs in', owner.token && manager.token && clerk.token && otherOwner.token);

  // ── Data export ────────────────────────────────────────────────────────────
  console.log('\n# Data export');
  await M.User.updateOne({ _id: owner.user._id }, { $set: { twofa_secret: 'SECRET-TOTP-SEED', reset_code_hash: 'RESETHASH' } });
  await M.Tenant.updateOne({ _id: abena.t._id }, { $set: { 'email_settings.smtp.password': 'SMTP-PASS-XYZ', 'email_settings.api_key': 'MAIL-KEY-XYZ' } });
  await M.Customer.create([
    { tenant_id: abena.t._id, name: 'Kofi, "the" Buyer', phone: '0244000001', email: 'kofi@buyer.test' },
    { tenant_id: abena.t._id, name: 'Akua Mensah', phone: '0244000002' },
    { tenant_id: other.t._id, name: 'Not Abena Customer', phone: '0244999999' },
  ]);
  await M.Product.create({ tenant_id: abena.t._id, name: 'Rice 5kg', sku: 'RICE-5', price: 120, cost_price: 90, stock_qty: 40 });

  let r = await api('GET', '/company-data/export', manager.token);
  ok('a branch manager cannot export the business', r.status === 403, r.status);
  r = await api('GET', '/company-data/export', clerk.token);
  ok('sales staff cannot export the business', r.status === 403, r.status);
  r = await api('GET', '/company-data/export', owner.token);
  ok('the owner gets a zip', r.status === 200 && /application\/zip/.test(r.headers?.get('content-type')) && /attachment; filename=".*abenastores.*\.zip"/.test(r.headers?.get('content-disposition')), `${r.status} ${r.headers?.get('content-disposition')}`);
  const files = unzip(r.buffer);
  const names = Object.keys(files);
  ok('every table is in it', ['data/customer.json', 'data/product.json', 'data/user.json', 'data/tenant.json', 'data/branch.json', 'data/journal_entry.json'].every((f) => names.includes(f)), names.join(' '));
  ok('with a readme and spreadsheets', names.includes('README.txt') && names.includes('spreadsheets/customers.csv') && names.includes('spreadsheets/products.csv'));
  const customers = JSON.parse(files['data/customer.json']);
  ok('only this business\'s customers', customers.length === 2 && customers.every((c) => c.tenant_id === String(abena.t._id)), customers.map((c) => c.name).join());
  ok('the business record is its own', JSON.parse(files['data/tenant.json']).map((t) => t.business_name).join() === 'Abena Stores');
  const everything = Object.values(files).join('\n');
  ok('no passwords, sign-in secrets or provider keys anywhere', !/password_hash|SECRET-TOTP-SEED|RESETHASH|SMTP-PASS-XYZ|MAIL-KEY-XYZ|\$2[aby]\$/.test(everything));
  ok('nothing from the other business', !everything.includes('Not Abena Customer') && !everything.includes('Other Shop'));
  ok('people are still listed, by name and email', JSON.parse(files['data/user.json']).some((u) => u.email === owner.email && u.name === 'Abena'));
  const csv = files['spreadsheets/customers.csv'].trim().split('\n');
  ok('CSV has a header and one row per customer, quoted where needed', csv.length === 3 && csv[0].startsWith('name,') && csv.some((l) => l.startsWith('"Kofi, ""the"" Buyer"')), csv.join(' | '));
  ok('table cards hidden from the export are skipped', !names.includes('data/card_authorization.json') && !names.includes('data/cart.json'));
  await sleep(500);
  ok('the export is in the activity log', !!(await M.AuditLog.findOne({ tenant_id: abena.t._id, action: 'EXPORT_COMPANY_DATA', status: 'success' })));

  // ── Notice board ───────────────────────────────────────────────────────────
  console.log('\n# Notice board');
  const kumasi = await M.Branch.create({ tenant_id: abena.t._id, name: 'Kumasi', slug: 'kumasi' });
  const sales = await M.Department.create({ tenant_id: abena.t._id, name: 'Sales' });
  const accts = await M.Department.create({ tenant_id: abena.t._id, name: 'Accounts' });
  const hr = await person(abena, 'Efua', 'hr_manager');
  const kumasiClerk = await person(abena, 'Kojo', 'sales_staff', { branch_id: kumasi._id });
  const accountant = await person(abena, 'Ama', 'accountant');
  await M.Employee.create({ tenant_id: abena.t._id, user_id: accountant.user._id, name: 'Ama', employee_code: 'E-AMA', department_id: accts._id, gross_salary: 1 });
  await M.Employee.create({ tenant_id: abena.t._id, user_id: clerk.user._id, name: 'Yaa', employee_code: 'E-YAA', department_id: sales._id, gross_salary: 1 });

  r = await api('POST', '/announcements', clerk.token, { title: 'Hi', body: 'x' });
  ok('sales staff cannot post notices', r.status === 403, JSON.stringify(r));
  r = await api('POST', '/announcements', owner.token, { title: '', body: 'x' });
  ok('a notice needs a title', r.status === 400);
  r = await api('POST', '/announcements', owner.token, { title: 'Office closed Friday', body: 'Public holiday. Shops open as usual.', pinned: true });
  const everyoneNotice = r.data;
  ok('owner posts to everyone', r.status === 201 && everyoneNotice.recipients === 5 && everyoneNotice.read === true, JSON.stringify(r));
  r = await api('POST', '/announcements', owner.token, { title: 'Month end', body: 'Invoices by the 28th.', audience: 'custom', department_ids: [String(accts._id)] });
  const acctNotice = r.data;
  ok('owner posts to one department', r.status === 201 && acctNotice.recipients === 1, JSON.stringify(r));
  r = await api('POST', '/announcements', manager.token, { title: 'Main branch stock count', body: 'Saturday 7am.', audience: 'everyone' });
  const branchNotice = r.data;
  ok('a branch manager\'s notice goes only to their branch', r.status === 201 && branchNotice.audience === 'custom' && branchNotice.branch_ids.join() === String(abena.branch._id), JSON.stringify(r));
  r = await api('POST', '/announcements', hr.token, { title: 'Payslips out', body: 'Check your portal.', important: true, audience: 'custom', roles: ['sales_staff'] });
  ok('HR posts an important notice to a role', r.status === 201 && r.data.recipients === 2, JSON.stringify(r));
  r = await api('POST', '/announcements', owner.token, { title: 'Nobody', body: 'x', audience: 'custom' });
  ok('a custom audience needs someone in it', r.status === 400);

  const board = async (who) => (await api('GET', '/announcements', who.token)).data.map((a) => a.title).sort().join(' | ');
  ok('the accountant sees everyone + their department + their branch', await board(accountant) === 'Main branch stock count | Month end | Office closed Friday', await board(accountant));
  ok('a Kumasi clerk does not see the main branch notice', await board(kumasiClerk) === 'Office closed Friday | Payslips out', await board(kumasiClerk));
  ok('a main-branch clerk sees the branch notice', (await board(clerk)).includes('Main branch stock count'));
  ok('the owner sees every notice', (await api('GET', '/announcements', owner.token)).data.length === 4);
  r = await api('GET', '/announcements', clerk.token);
  ok('pinned first', r.data[0].title === 'Office closed Friday', r.data.map((a) => a.title).join());
  ok('readers do not see read counts', r.data.every((a) => a.read_count === undefined && a.can_manage === false));
  r = await api('GET', '/announcements/unread-count', clerk.token);
  ok('clerk has 3 unread', r.data.count === 3, JSON.stringify(r));
  await api('POST', `/announcements/${everyoneNotice.id}/read`, clerk.token);
  await api('POST', `/announcements/${everyoneNotice.id}/read`, clerk.token);
  ok('reading one leaves 2', (await api('GET', '/announcements/unread-count', clerk.token)).data.count === 2);
  r = await api('POST', `/announcements/${acctNotice.id}/read`, clerk.token);
  ok('cannot open a notice not addressed to you', r.status === 404);
  r = await api('GET', `/announcements/${everyoneNotice.id}/readers`, owner.token);
  ok('the owner sees who read it, once each', r.data.length === 5 && r.data.filter((p) => p.read_at).map((p) => p.name).join() === 'Yaa', JSON.stringify(r.data));
  r = await api('GET', `/announcements/${everyoneNotice.id}/readers`, clerk.token);
  ok('a reader cannot see the read list', r.status === 403);
  r = await api('PUT', `/announcements/${branchNotice.id}`, hr.token, { title: 'Changed' });
  ok('only the author or owner can edit', r.status === 403);
  r = await api('PUT', `/announcements/${branchNotice.id}`, manager.token, { title: 'Main branch stock count (moved to Sunday)', expires_at: '2000-01-01' });
  ok('the author edits it, and an end date in the past takes it off the board', r.success && !(await board(clerk)).includes('stock count'), JSON.stringify(r));
  ok('still there with ?all=1', (await api('GET', '/announcements?all=1', manager.token)).data.some((a) => a.title.includes('Sunday')));
  await sleep(600);
  ok('everyone it reached got a notification', (await M.Notification.countDocuments({ tenant_id: abena.t._id, event: 'announcement', title: 'Office closed Friday' })) === 5);
  ok('the important one is its own event', (await M.Notification.countDocuments({ event: 'announcement_important', title: /^Important: Payslips out/ })) === 2);
  r = await api('GET', '/announcements', otherOwner.token);
  ok('another business sees none of it', r.data.length === 0);
  r = await api('DELETE', `/announcements/${acctNotice.id}`, owner.token);
  ok('the owner removes a notice', r.success && !(await board(accountant)).includes('Month end'));

  // ── Staff chat ─────────────────────────────────────────────────────────────
  console.log('\n# Staff chat');
  const { io } = require(path.join(ROOT, 'node_modules/socket.io-client'));
  const live = (who) => new Promise((resolve) => {
    const got = [];
    const sock = io(`http://127.0.0.1:${PORT}`, { transports: ['websocket'], auth: { token: who.token }, forceNew: true });
    sock.on('staff_message', (m) => got.push(m));
    sock.on('connect', () => resolve({ sock, got }));
  });
  const yaaLive = await live(clerk);
  const kwameLive = await live(manager);

  r = await api('GET', '/staff-chat/people', clerk.token);
  ok('colleagues listed, not yourself or other businesses', r.data.length === 5 && !r.data.some((p) => p.id === String(clerk.user._id)) && !r.data.some((p) => p.name === 'Esi'), r.data.map((p) => p.name).join());
  r = await api('POST', '/staff-chat/direct', clerk.token, { user_id: String(otherOwner.user._id) });
  ok('cannot message someone in another business', r.status === 400);
  r = await api('POST', '/staff-chat/direct', clerk.token, { user_id: String(manager.user._id) });
  const dm = r.data;
  ok('Yaa opens a chat with Kwame', r.success && dm.kind === 'direct' && dm.name === 'Kwame', JSON.stringify(r));
  r = await api('POST', '/staff-chat/direct', manager.token, { user_id: String(clerk.user._id) });
  ok('Kwame opening it gets the same chat', r.data.id === dm.id && r.data.name === 'Yaa');
  r = await api('POST', `/staff-chat/conversations/${dm.id}/messages`, clerk.token, { body: 'Can I leave at 4 today?' });
  ok('Yaa sends a message', r.status === 201 && r.data.sender_name === 'Yaa');
  await sleep(400);
  ok('Kwame gets it live', kwameLive.got.some((m) => m.body === 'Can I leave at 4 today?'), JSON.stringify(kwameLive.got));
  ok('Yaa\'s other tabs get it too', yaaLive.got.some((m) => m.body === 'Can I leave at 4 today?'));
  r = await api('GET', '/staff-chat/unread', manager.token);
  ok('Kwame has one unread chat', r.data.count === 1, JSON.stringify(r));
  ok('Yaa has none (her own message)', (await api('GET', '/staff-chat/unread', clerk.token)).data.count === 0);
  r = await api('GET', '/staff-chat/conversations', manager.token);
  ok('Kwame\'s list shows it with the preview and 1 unread', r.data[0].id === dm.id && r.data[0].unread === 1 && r.data[0].last_message_preview === 'Can I leave at 4 today?', JSON.stringify(r.data[0]));
  await api('POST', `/staff-chat/conversations/${dm.id}/read`, manager.token);
  ok('reading clears it', (await api('GET', '/staff-chat/unread', manager.token)).data.count === 0);
  r = await api('GET', `/staff-chat/conversations/${dm.id}/messages`, accountant.token);
  ok('someone outside the chat cannot read it', r.status === 404);
  r = await api('POST', `/staff-chat/conversations/${dm.id}/messages`, otherOwner.token, { body: 'hi' });
  ok('nor can another business write to it', r.status === 404);

  // the connection drops and comes back: messages still arrive
  kwameLive.sock.disconnect();
  const kwameAgain = await live(manager);
  await api('POST', `/staff-chat/conversations/${dm.id}/messages`, clerk.token, { body: 'After the reconnect' });
  await sleep(400);
  ok('after reconnecting, messages still arrive live', kwameAgain.got.some((m) => m.body === 'After the reconnect'));

  r = await api('POST', '/staff-chat/groups', owner.token, { name: 'Managers', member_ids: [String(manager.user._id), String(hr.user._id), String(otherOwner.user._id)] });
  const group = r.data;
  ok('owner makes a group (other businesses quietly left out)', r.status === 201 && group.members.length === 3 && group.name === 'Managers', JSON.stringify(r));
  await api('POST', `/staff-chat/conversations/${group.id}/messages`, hr.token, { body: 'Payroll on Thursday' });
  await sleep(300);
  ok('group members get group messages live', kwameAgain.got.some((m) => m.body === 'Payroll on Thursday'));
  ok('non-members do not', !yaaLive.got.some((m) => m.body === 'Payroll on Thursday'));
  r = await api('PATCH', `/staff-chat/groups/${group.id}`, hr.token, { remove: [String(manager.user._id)] });
  ok('a member cannot remove others', r.status === 403);
  r = await api('PATCH', `/staff-chat/groups/${group.id}`, hr.token, { add: [String(accountant.user._id)], name: 'Managers & accounts' });
  ok('a member adds someone and renames it', r.success && r.data.members.length === 4 && r.data.name === 'Managers & accounts', JSON.stringify(r));
  r = await api('PATCH', `/staff-chat/groups/${group.id}`, manager.token, { remove: [String(manager.user._id)] });
  ok('anyone can leave', r.success && r.data === null);
  ok('and then cannot read it', (await api('GET', `/staff-chat/conversations/${group.id}/messages`, manager.token)).status === 404);
  r = await api('GET', `/staff-chat/conversations/${group.id}/messages`, accountant.token);
  ok('a newcomer reads the history', r.data.map((m) => m.body).join() === 'Payroll on Thursday');

  const mine = (await api('GET', `/staff-chat/conversations/${dm.id}/messages`, clerk.token)).data[0];
  r = await api('DELETE', `/staff-chat/messages/${mine.id}`, manager.token);
  ok('you cannot remove someone else\'s message', r.status === 403);
  r = await api('DELETE', `/staff-chat/messages/${mine.id}`, clerk.token);
  const after = (await api('GET', `/staff-chat/conversations/${dm.id}/messages`, manager.token)).data;
  ok('the sender removes their own; it shows as removed', r.success && after[0].deleted && after[0].body === '', JSON.stringify(after[0]));

  for (let i = 0; i < 60; i++) await api('POST', `/staff-chat/conversations/${dm.id}/messages`, clerk.token, { body: `msg ${i}` });
  r = await api('GET', `/staff-chat/conversations/${dm.id}/messages`, manager.token);
  ok('messages come 50 at a time, newest last', r.data.length === 50 && r.more && r.data.at(-1).body === 'msg 59', `${r.data.length} ${r.data.at(-1)?.body}`);
  const older = await api('GET', `/staff-chat/conversations/${dm.id}/messages?before=${encodeURIComponent(r.data[0].created_at)}`, manager.token);
  ok('and older ones page back', older.data.length === 12 && !older.more, `${older.data.length}`);
  [yaaLive, kwameAgain].forEach((l) => l.sock.disconnect());
}

main()
  .catch((err) => { fail++; console.error('FAIL crashed:', err); })
  .finally(async () => {
    try { if (mongoose?.connection?.readyState === 1) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); } } catch {}
    server?.kill();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
