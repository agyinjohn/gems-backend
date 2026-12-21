// Texts and GEMS's own emails through the Gthink Service API, against a local
// stand-in for Gthink that answers the way its documentation describes.
const path = require('path'); const http = require('http'); const SRC = path.join(__dirname, '../src');
process.env.JWT_SECRET = 'test-secret'; process.env.NODE_ENV = 'test';

// ── fake Gthink ──────────────────────────────────────────────────────────────
const hits = []; let answer = null;
const server = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    hits.push({ method: req.method, url: req.url, key: req.headers['x-api-key'], type: req.headers['content-type'], body: raw ? JSON.parse(raw) : null });
    const key = req.headers['x-api-key'] || '';
    const [status, body] = answer || (key.startsWith('gth_')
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
    async findByIdAndUpdate(id, u) { if (u.$inc) tenant.sms_credits += u.$inc.sms_credits; return tenant; },
  },
  SmsMessage: { async create(d) { logged.push(d); return d; } },
  SmsTemplate: {},
};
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
