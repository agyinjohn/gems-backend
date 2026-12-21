/**
 * Gthink Service API — the gateway GEMS sends texts and its own emails through.
 *
 * The API key decides the mode: a gth_test_ key mocks every provider call
 * (nothing leaves, no limits), a gth_live_ key sends for real. The key comes
 * from Platform settings, or GTHINK_API_KEY when none is saved there.
 *
 * Nothing here throws to the caller: each send resolves to
 * { sent, mode, ref } or { sent: false, reason, status }.
 */
const { PlatformSettings } = require('../models');

const BASE_URL = () => (process.env.GTHINK_BASE_URL || 'https://api.gthinkgroup.com/api/v1').replace(/\/$/, '');

// Settings are read on every send, so keep the key for a short while.
let cached = { key: null, at: 0 };
const CACHE_MS = 60 * 1000;

async function apiKey() {
  if (Date.now() - cached.at < CACHE_MS && cached.key !== null) return cached.key;
  let key = '';
  try {
    const s = await PlatformSettings.findOne().select('gthink_api_key').lean();
    key = (s?.gthink_api_key || '').trim();
  } catch { /* fall through to the environment */ }
  key = key || (process.env.GTHINK_API_KEY || '').trim();
  cached = { key, at: Date.now() };
  return key;
}
const forgetKey = () => { cached = { key: null, at: 0 }; };
const configured = async () => !!(await apiKey());
const modeOf = (key) => (key.startsWith('gth_test_') ? 'test' : 'live');

const REASONS = {
  401: 'The Gthink API key is missing, wrong or revoked.',
  422: 'Gthink rejected the request as incomplete or invalid.',
  429: 'The daily Gthink sending limit has been reached.',
  502: 'Gthink could not reach the SMS or email provider.',
};

/** JSON over HTTP(S), no extra dependency. Resolves { status, body }. */
function request(method, path, payload, key) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${BASE_URL()}${path}`);
    const lib = url.protocol === 'http:' ? require('http') : require('https');
    const data = payload ? JSON.stringify(payload) : null;
    const req = lib.request({
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method,
      headers: {
        Accept: 'application/json',
        'X-API-Key': key,
        ...(data && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }),
      },
      timeout: 20000,
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let body = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Gthink timed out.')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function call(path, payload) {
  const key = await apiKey();
  if (!key) return { sent: false, reason: 'Gthink is not configured.', status: 0 };
  try {
    const { status, body } = await request('POST', path, payload, key);
    const ok = status >= 200 && status < 300 && body?.status !== 'error';
    if (!ok) {
      const detail = body?.message && body.message !== REASONS[status] ? body.message : null;
      return { sent: false, status, reason: [REASONS[status], detail].filter(Boolean).join(' ') || `Gthink answered HTTP ${status}.` };
    }
    const d = body?.data || {};
    return { sent: true, mode: body?.mode || modeOf(key), ref: d.id || d.message_id || d.reference || d.batch_id || null };
  } catch (err) {
    return { sent: false, status: 0, reason: err.message };
  }
}

/** Gthink wants the number without the plus: 233241234567. */
const toGthinkPhone = (e164) => String(e164 || '').replace(/[^\d]/g, '');

// The documented API has no sender field yet; this is the name Gthink reads a
// business's own sender name from. Override with GTHINK_SENDER_FIELD if Gthink
// names it differently. Without a sender, Gthink uses its own name.
const SENDER_FIELD = () => process.env.GTHINK_SENDER_FIELD || 'sender_id';

const sendSms = ({ to, message, sender }) =>
  call('/sms/send', { to: toGthinkPhone(to), message, ...(sender && { [SENDER_FIELD()]: sender }) });

const sendEmail = ({ to, subject, html, text }) =>
  call('/email/send', { to, subject, body: html || text || '', html: !!html });

module.exports = { sendSms, sendEmail, configured, forgetKey, toGthinkPhone, modeOf, apiKey };
