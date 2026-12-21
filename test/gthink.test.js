// Texts and GEMS's own emails through the Gthink Service API, against a local
// stand-in for Gthink that answers the way its documentation describes.
const path = require('path'); const http = require('http'); const SRC = path.join(__dirname, '../src');
process.env.JWT_SECRET = 'test-secret'; process.env.NODE_ENV = 'test';

// ── fake Gthink ──────────────────────────────────────────────────────────────
const hits = []; let answer = null; let answerFn = null;
const server = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    hits.push({ method: req.method, url: req.url, key: req.headers['x-api-key'], type: req.headers['content-type'], body: raw ? JSON.parse(raw) : null });
    const key = req.headers['x-api-key'] || '';
    const parsed = raw ? JSON.parse(raw) : {};
    const [status, body] = (answerFn && answerFn(parsed)) || answer || (key.startsWith('gth_')
      ? [200, { status: 'success', message: 'Sent', mode: key.startsWith('gth_test_') ? 'test' : 'live', data: { id: 77 } }]
      : [401, { status: 'error', message: 'Invalid API key', errors: null }]);
    res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body));
  });
});

// ── in-memory models ─────────────────────────────────────────────────────────
const settings = { gthink_api_key: '', mnotify_api_key: '' };
const q = (v) => ({ select() { return this; }, lean() { return this; }, then(a, b) { return Promise.resolve(v).then(a, b); } });
const tenant = { _id: 'T1', business_name: 'Kofi Stores', sms_credits: 10, sms_settings: { sender_id: 'KOFI', sender_id_status: 'pending', low_balance_at: 0 } };
const logged = [];
const models = {
  PlatformSettings: { findOne: () => q(settings) },
  Tenant: {
    findById: () => q(tenant),
    async findOneAndUpdate(f, u) { if (tenant.sms_credits < f.sms_credits.$gte) return null; tenant.sms_credits += u.$inc.sms_credits; return { ...tenant }; },
    findByIdAndUpdate(id, u) {
      if (u.$inc) tenant.sms_credits += u.$inc.sms_credits;
      for (const [k, v] of Object.entries(u.$set || {})) { const [a, b] = k.split('.'); if (b) tenant[a][b] = v; else tenant[a] = v; }
      return q(tenant);
    },
  },
  SmsMessage: { async create(d) { logged.push(d); return d; } },
  SmsTemplate: {},
  SmsPurchase: {},
  User: { find: () => q([{ _id: 'admin1' }]) },
};
const notified = [];
require.cache[path.join(SRC, 'services/staffNotifyService.js')] = { loaded: true, exports: { notifyLater: (e, p) => notified.push({ e, p }), money: (n) => `GHS ${n}` } };
require.cache[path.join(SRC, 'services/paymentService.js')] = { loaded: true, exports: { verifyPaystackTransaction: async () => ({}) } };
require.cache[path.join(SRC, 'models/index.js')] = { loaded: true, exports: models };

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(cond ? 'PASS' : 'FAIL', name, extra); };

server.listen(0, async () => {
  process.env.GTHINK_BASE_URL = `http://127.0.0.1:${server.address().port}/api/v1`;
  const gthink = require(path.join(SRC, 'services/gthinkService.js'));
  const sms = require(path.join(SRC, 'services/smsService.js'));
  const mail = require(path.join(SRC, 'services/platformMailService.js'));
  const useKey = (k) => { settings.gthink_api_key = k; gthink.forgetKey(); };

  try {
    // ── not configured: nothing goes to Gthink ──
    useKey('');
    ok('no key: not configured', !(await gthink.configured()));
    let r = await sms.dispatchToProvider({ to: '+233241234567', body: 'Hi', senderId: 'GEMS' });
    ok('no key: texts fall back to mNotify (stubbed here, no key either)', r.provider === 'mnotify' && hits.length === 0);

    // ── texts ──
    useKey('gth_live_abc123');
    r = await sms.dispatchToProvider({ to: '+233241234567', body: 'Your code is 123456', senderId: 'GEMS' });
    const h = hits.at(-1);
    ok('text goes to POST /api/v1/sms/send', h?.method === 'POST' && h.url === '/api/v1/sms/send');
    ok('with the key in X-API-Key, as JSON', h.key === 'gth_live_abc123' && h.type === 'application/json');
    ok('number without the plus, message as given', h.body.to === '233241234567' && h.body.message === 'Your code is 123456', JSON.stringify(h.body));
    ok('reports sent, provider gthink, live, with a reference', r.sent && r.provider === 'gthink' && r.mode === 'live' && r.provider_ref === '77');

    // A business's pending sender ID used to block its texts; Gthink has its own sender.
    r = await sms.sendSms({ tenantId: 'T1', to: '0241234567', body: 'Order ready', source: 'test' });
    ok('pending sender ID no longer blocks texts via Gthink', r.sent === true, JSON.stringify(r));
    ok('credits spent, logged as gthink, no delivery tracking', tenant.sms_credits === 9 && logged.at(-1).provider === 'gthink' && logged.at(-1).delivery_status === null);

    answer = [429, { status: 'error', message: 'Daily limit reached', errors: null }];
    r = await sms.sendSms({ tenantId: 'T1', to: '0241234567', body: 'Order ready', source: 'test' });
    ok('limit reached: not sent, reason explains, credits refunded', !r.sent && /daily Gthink sending limit/.test(r.reason) && tenant.sms_credits === 9, r.reason);
    answer = [401, { status: 'error', message: 'Invalid API key', errors: null }];
    r = await sms.dispatchToProvider({ to: '+233241234567', body: 'x' });
    ok('bad key: clear reason', !r.sent && /missing, wrong or revoked/.test(r.reason));
    answer = [200, { status: 'error', message: 'Something odd', errors: null }];
    r = await sms.dispatchToProvider({ to: '+233241234567', body: 'x' });
    ok('an error body is a failure even on HTTP 200', !r.sent && /Something odd/.test(r.reason));
    answer = null;

    useKey('gth_test_xyz');
    r = await sms.dispatchToProvider({ to: '+233241234567', body: 'x' });
    ok('test key: reported as test mode', r.sent && r.mode === 'test');
    const bal = await sms.getProviderBalance();
    ok('balance check says Gthink, test mode, no number', bal.provider === 'gthink' && bal.mode === 'test' && bal.balance === null);

    // ── email ──
    useKey('gth_live_abc123');
    r = await mail.sendPlatformMail({ to: 'ama@biz.test', subject: 'Your code', text: 'Code 1', html: '<p>Code 1</p>' });
    const e = hits.at(-1);
    ok('email goes to POST /api/v1/email/send', e.url === '/api/v1/email/send' && e.method === 'POST');
    ok('sends the HTML as the body with html: true', e.body.to === 'ama@biz.test' && e.body.subject === 'Your code' && e.body.body === '<p>Code 1</p>' && e.body.html === true);
    ok('reports sent', r.sent === true && r.provider === 'gthink');
    await mail.sendPlatformMail({ to: 'ama@biz.test', subject: 'Plain', text: 'Just text' });
    ok('plain text email: html false', hits.at(-1).body.body === 'Just text' && hits.at(-1).body.html === false);
    answer = [502, { status: 'error', message: 'SMTP failed', errors: null }];
    r = await mail.sendPlatformMail({ to: 'ama@biz.test', subject: 'x', text: 'x' });
    ok('provider down: not sent, never throws', r.sent === false && /could not reach/.test(r.reason));
    answer = null;
    ok('platform mail counts as configured with only a Gthink key', await mail.platformMailConfigured() === true);

    // ── the business's sender name ──
    useKey('gth_live_abc123');
    const send = () => sms.sendSms({ tenantId: 'T1', to: '0241234567', body: 'Hello', source: 'test' });
    tenant.sms_settings = { sender_id: 'KOFI', sender_id_status: 'approved', sender_choice: 'own', low_balance_at: 0 };
    let before = hits.length; r = await send();
    ok('own name chosen and approved: sent under it', r.sent && hits.at(-1).body.sender_id === 'KOFI' && hits.length === before + 1);
    ok('logged with the name it went out under', logged.at(-1).sender === 'KOFI');
    tenant.sms_settings.sender_id_status = 'pending';
    r = await send();
    ok('own name still pending: sent under the Gthink name, not held back', r.sent && !('sender_id' in hits.at(-1).body) && logged.at(-1).sender === 'Gthink');
    tenant.sms_settings.sender_id_status = 'rejected';
    r = await send();
    ok('own name declined: Gthink name', r.sent && !('sender_id' in hits.at(-1).body));
    tenant.sms_settings = { sender_id: 'KOFI', sender_id_status: 'approved', sender_choice: 'platform', low_balance_at: 0 };
    r = await send();
    ok('chose the Gthink name: used even though its own is approved', r.sent && !('sender_id' in hits.at(-1).body));

    tenant.sms_settings.sender_choice = 'own';
    answerFn = (b) => (b.sender_id ? [422, { status: 'error', message: 'Unknown sender ID', errors: { sender_id: ['not registered'] } }] : null);
    before = hits.length; const credits = tenant.sms_credits; r = await send();
    ok('Gthink refuses the name: sent again under the Gthink name', r.sent && hits.length === before + 2 && !('sender_id' in hits.at(-1).body));
    ok('…one text charged, logged under the Gthink name', tenant.sms_credits === credits - 1 && logged.at(-1).sender === 'Gthink');
    answerFn = (b) => (b.sender_id ? [429, { status: 'error', message: 'Daily limit reached', errors: null }] : null);
    before = hits.length; r = await send();
    ok('daily limit: not retried (it would fail the same way)', !r.sent && hits.length === before + 1);
    answerFn = null;
    process.env.GTHINK_SENDER_FIELD = 'from';
    await send();
    ok('sender field name can be changed to match Gthink', hits.at(-1).body.from === 'KOFI' && !('sender_id' in hits.at(-1).body));
    delete process.env.GTHINK_SENDER_FIELD;

    // ── the business's settings ──
    const smsCtl = require(path.join(SRC, 'controllers/smsController.js'));
    const callCtl = async (fn, body, params = {}) => { let status = 200, json; await fn({ tenant_id: 'T1', body, params }, { status(x) { status = x; return this; }, json(j) { json = j; return this; } }); return { status, json }; };
    let c = await callCtl(smsCtl.updateSettings, { sender_choice: 'own' });
    ok('settings show what texts go out as', c.json.data.sending_as === 'KOFI' && c.json.data.gateway === 'gthink' && c.json.data.platform_sender === 'Gthink');
    c = await callCtl(smsCtl.updateSettings, { sender_id: 'KOFI' });
    ok('saving the same name keeps its approval, nobody asked again', tenant.sms_settings.sender_id_status === 'approved' && notified.length === 0);
    c = await callCtl(smsCtl.updateSettings, { sender_id: 'KOFI SHOP' });
    ok('a new name waits for approval; texts fall back meanwhile', tenant.sms_settings.sender_id_status === 'pending' && c.json.data.sending_as === 'Gthink' && c.json.data.using_fallback === true);
    ok('platform admins are told a name is waiting', notified.at(-1)?.e === 'sender_name_requested' && notified.at(-1).p.users[0] === 'admin1');
    c = await callCtl(smsCtl.updateSettings, { sender_id: '9LIVES!' });
    ok('a name networks would refuse is rejected up front', c.status === 400);
    c = await callCtl(smsCtl.updateSettings, { sender_choice: 'mine' });
    ok('unknown choice rejected', c.status === 400);
    c = await callCtl(smsCtl.updateSettings, { sender_choice: 'platform' });
    ok('choosing the Gthink name', tenant.sms_settings.sender_choice === 'platform' && c.json.data.sending_as === 'Gthink' && c.json.data.using_fallback === false);

    // ── unreachable ──
    process.env.GTHINK_BASE_URL = 'http://127.0.0.1:1/api/v1';
    r = await sms.dispatchToProvider({ to: '+233241234567', body: 'x' });
    ok('gateway unreachable: not sent, no crash', r.sent === false && r.provider === 'gthink');
  } catch (err) {
    console.error(err); fail++;
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  server.close(); process.exit(fail ? 1 : 0);
});
