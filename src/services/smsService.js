const { Tenant, SmsTemplate, SmsMessage, PlatformSettings } = require('../models');

/**
 * SMS — prepaid credits, tenant-customisable templates, and sending.
 *
 * Tenants buy credits from the platform in bundles and spend one credit per
 * message segment. Sending is refused at zero rather than queued, and every
 * attempt is logged, including the refusals, so a tenant can see exactly why a
 * customer didn't get a message.
 *
 * Credits are debited atomically before the message goes out, so concurrent
 * sends can't push a balance negative.
 */

/* ── Built-in templates ────────────────────────────────────────────────────
 *
 * Only customised templates are stored per tenant; anything a tenant hasn't
 * touched falls back to these, so new templates ship without a migration.
 *
 * Deliberately GSM-7 only: no "₵", curly quotes or emoji. A single non-GSM
 * character switches the whole message to UCS-2, which cuts the segment from
 * 160 characters to 70 and so doubles or triples what the tenant is charged.
 */
const ORDER_VARIABLES = [
  '{{customer_name}}', '{{order_number}}', '{{total}}', '{{business_name}}', '{{status}}',
];
const PROJECT_VARIABLES = [
  '{{customer_name}}', '{{project_name}}', '{{project_code}}', '{{business_name}}',
];

const DEFAULT_TEMPLATES = {
  order_confirmed: {
    group: 'Orders',
    label: 'Order confirmed',
    description: 'Sent when a customer\'s payment succeeds.',
    variables: ORDER_VARIABLES,
    body: 'Hi {{customer_name}}, your order {{order_number}} of GHS {{total}} is confirmed. Thank you for shopping with {{business_name}}.',
  },
  order_shipped: {
    group: 'Orders',
    label: 'Order shipped',
    description: 'Sent when an order is marked shipped.',
    variables: ORDER_VARIABLES,
    body: 'Hi {{customer_name}}, your order {{order_number}} is on its way. Thank you for shopping with {{business_name}}.',
  },
  order_delivered: {
    group: 'Orders',
    label: 'Order delivered',
    description: 'Sent when an order is marked delivered.',
    variables: ORDER_VARIABLES,
    body: 'Hi {{customer_name}}, your order {{order_number}} has been delivered. Thank you for shopping with {{business_name}}.',
  },
  order_cancelled: {
    group: 'Orders',
    label: 'Order cancelled',
    description: 'Sent when an order is cancelled.',
    variables: ORDER_VARIABLES,
    body: 'Hi {{customer_name}}, your order {{order_number}} has been cancelled. Contact {{business_name}} if this is unexpected.',
  },
  order_completed: {
    group: 'Orders',
    label: 'Service completed',
    description: 'Sent when a service order is marked completed.',
    variables: ORDER_VARIABLES,
    body: 'Hi {{customer_name}}, your service request {{order_number}} has been completed. Thank you for choosing {{business_name}}.',
  },

  service_request_received: {
    group: 'Service Requests',
    label: 'Request received',
    description: 'Sent to the client when their service request is submitted.',
    variables: ['{{customer_name}}', '{{order_number}}', '{{business_name}}', '{{track_link}}', '{{services}}'],
    body: 'Hi {{customer_name}}, we have received your request {{order_number}} for {{services}}. We will send a quote shortly. Track it here: {{track_link}} - {{business_name}}',
  },
  service_request_quoted: {
    group: 'Service Requests',
    label: 'Quote sent',
    description: 'Sent to the client when the shop sends a quote.',
    variables: ['{{customer_name}}', '{{order_number}}', '{{total}}', '{{business_name}}', '{{track_link}}', '{{note}}'],
    body: 'Hi {{customer_name}}, your quote for {{order_number}} is ready: GHS {{total}}. Accept or decline here: {{track_link}} - {{business_name}}',
  },

  /* Project templates go to the client who awarded the contract, and only on
   * jobs where somebody has switched client updates on. They are deliberately
   * terse: the money and the dates live on the application itself, and a text
   * that tries to be the document instead of pointing at it just costs more
   * segments to say the same thing. */
  project_application_raised: {
    group: 'Projects',
    label: 'Application raised',
    description: 'Sent when a progress application is raised on a project.',
    variables: [...PROJECT_VARIABLES, '{{invoice_number}}', '{{amount}}', '{{due_date}}'],
    body: 'Hi {{customer_name}}, application {{invoice_number}} for GHS {{amount}} on {{project_name}} is now due {{due_date}}. {{business_name}}',
  },
  project_payment_received: {
    group: 'Projects',
    label: 'Payment received',
    description: 'Sent when a payment is recorded against a project invoice.',
    variables: [...PROJECT_VARIABLES, '{{invoice_number}}', '{{amount}}', '{{balance}}'],
    body: 'Hi {{customer_name}}, we have received GHS {{amount}} on {{project_name}}. Balance on {{invoice_number}} is GHS {{balance}}. Thank you. {{business_name}}',
  },
  project_milestone_completed: {
    group: 'Projects',
    label: 'Stage completed',
    description: 'Sent when a milestone on a project is marked complete.',
    variables: [...PROJECT_VARIABLES, '{{milestone_name}}', '{{progress}}'],
    body: 'Hi {{customer_name}}, {{milestone_name}} on {{project_name}} is complete. The job is now {{progress}} percent done. {{business_name}}',
  },
  project_message: {
    group: 'Projects',
    label: 'Message sent',
    description: 'Sent when your team writes to the client on a project.',
    variables: [...PROJECT_VARIABLES, '{{sender}}'],
    body: 'Hi {{customer_name}}, {{sender}} has sent you a message about {{project_name}}. Open your project link to read and reply. {{business_name}}',
  },
  project_retention_release: {
    group: 'Projects',
    label: 'Retention released',
    description: 'Sent when an invoice releasing retention is raised.',
    variables: [...PROJECT_VARIABLES, '{{invoice_number}}', '{{amount}}', '{{due_date}}'],
    body: 'Hi {{customer_name}}, invoice {{invoice_number}} releasing GHS {{amount}} retention on {{project_name}} is now due {{due_date}}. {{business_name}}',
  },
};

/** Every variable any template understands. Kept for callers that want one list. */
const TEMPLATE_VARIABLES = [...new Set(
  Object.values(DEFAULT_TEMPLATES).flatMap((t) => t.variables),
)];

/* ── Segment counting ─────────────────────────────────────────────────────── */

// The GSM 03.38 basic alphabet, plus the extension characters that each take
// two septets. Anything outside this forces the message to UCS-2.
const GSM_BASIC = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXTENDED = '^{}\\[~]|€';

function isGsm7(text) {
  for (const ch of text) {
    if (!GSM_BASIC.includes(ch) && !GSM_EXTENDED.includes(ch)) return false;
  }
  return true;
}

/**
 * Billable segments for a message — what the tenant is charged.
 * GSM-7: 160 in one segment, 153 each once concatenated.
 * UCS-2: 70 in one segment, 67 each once concatenated.
 */
function countSegments(text) {
  const body = text || '';
  if (!body.length) return 0;

  if (isGsm7(body)) {
    // Extension characters occupy two septets each.
    let septets = 0;
    for (const ch of body) septets += GSM_EXTENDED.includes(ch) ? 2 : 1;
    if (septets <= 160) return 1;
    return Math.ceil(septets / 153);
  }

  // UCS-2 counts UTF-16 code units, so astral characters cost two.
  const units = body.length;
  if (units <= 70) return 1;
  return Math.ceil(units / 67);
}

/* ── Templates ────────────────────────────────────────────────────────────── */

function renderTemplate(body, vars = {}) {
  return String(body || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => {
    const value = vars[key];
    return value === undefined || value === null ? '' : String(value);
  });
}

/** Built-in templates merged with the tenant's overrides. */
async function listTemplates(tenantId) {
  const overrides = await SmsTemplate.find({ tenant_id: tenantId }).lean();
  const byKey = Object.fromEntries(overrides.map((o) => [o.key, o]));

  return Object.entries(DEFAULT_TEMPLATES).map(([key, def]) => {
    const custom = byKey[key];
    return {
      key,
      group: def.group || 'Orders',
      label: def.label,
      description: def.description,
      // Only the variables this template actually understands — an order
      // placeholder in a project message renders as nothing at all.
      variables: def.variables || TEMPLATE_VARIABLES,
      body: custom?.body ?? def.body,
      default_body: def.body,
      enabled: custom?.enabled ?? true,
      is_customised: !!custom,
      segments: countSegments(custom?.body ?? def.body),
    };
  });
}

/** The template actually in force for a tenant, or null when switched off. */
async function resolveTemplate(tenantId, key) {
  const def = DEFAULT_TEMPLATES[key];
  if (!def) return null;
  const custom = await SmsTemplate.findOne({ tenant_id: tenantId, key }).lean();
  if (custom && custom.enabled === false) return null;
  return { key, body: custom?.body ?? def.body };
}

/* ── Sending ──────────────────────────────────────────────────────────────── */

/** Normalise a Ghanaian number to E.164 so the gateway accepts it. */
function normalisePhone(raw) {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (!digits) return null;
  if (digits.startsWith('+')) return digits;
  if (digits.startsWith('233')) return `+${digits}`;
  if (digits.startsWith('0')) return `+233${digits.slice(1)}`;
  if (digits.length === 9) return `+233${digits}`;
  return `+${digits}`;
}

/* ── mNotify gateway ──────────────────────────────────────────────────────── */

const MNOTIFY_BASE_URL = (process.env.MNOTIFY_BASE_URL || 'https://api.mnotify.com/api').replace(/\/$/, '');

// mNotify's documented response codes. 1003 matters most operationally: it is
// the *platform's* mNotify account running dry, not the tenant's credits, so it
// needs a top-up from us rather than from them.
const MNOTIFY_ERRORS = {
  1002: 'The SMS gateway rejected the request.',
  1003: 'The platform SMS account has run out of credit. Top up the mNotify account.',
  1004: 'The SMS gateway API key is invalid.',
  1005: 'The recipient phone number was rejected.',
  1006: 'The sender ID is not registered with the SMS gateway.',
  1007: 'The message was scheduled rather than sent.',
  1008: 'The message was empty.',
};

/**
 * mNotify expects a bare international number — no plus. Its own validator caps
 * length at 12 characters, so the E.164 form we store (+233…, 13 characters)
 * would be rejected outright.
 */
function formatForMnotify(e164) {
  return String(e164 || '').replace(/^\+/, '');
}

async function getSmsCredentials() {
  const settings = await PlatformSettings.findOne().select('mnotify_api_key sms_sender_id').lean();
  return {
    apiKey: (settings?.mnotify_api_key || process.env.MNOTIFY_API_KEY || '').trim(),
    defaultSender: settings?.sms_sender_id || 'GEMS',
  };
}

/** POST JSON and parse the JSON reply, without pulling in an HTTP dependency. */
function postJson(url, payload) {
  return new Promise((resolve, reject) => {
    const https = require('https');
    const target = new URL(url);
    const data = JSON.stringify(payload);

    const req = https.request({
      hostname: target.hostname,
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
      timeout: 20000,
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error(`SMS gateway returned an unreadable response (HTTP ${res.statusCode}).`));
        }
      });
    });

    req.on('timeout', () => { req.destroy(new Error('SMS gateway timed out.')); });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

/**
 * Hand the message to mNotify.
 *
 * Resolves { sent, provider, provider_ref } or { sent: false, reason }. Never
 * reports a send it isn't sure of: anything other than an explicit success is
 * treated as a failure, so the caller refunds the tenant's credits.
 */
async function dispatchToProvider({ to, body, senderId, ownSender }) {
  // Gthink is the gateway once its key is set; mNotify only until then.
  const gthink = require('./gthinkService');
  if (await gthink.configured()) {
    // A business's own name when it chose one and it is approved; otherwise
    // Gthink's sender name. If Gthink refuses the business's name, the text
    // goes again under Gthink's rather than not at all. A bad key, the daily
    // limit or no connection would fail either way, so those are not retried.
    let r = await gthink.sendSms({ to, message: body, sender: ownSender || undefined });
    let sender = ownSender || null;
    let fellBack = false;
    if (!r.sent && ownSender && ![0, 401, 429].includes(r.status)) {
      console.warn('[SMS:gthink] sender name refused, sending under the Gthink name:', ownSender, r.reason);
      r = await gthink.sendSms({ to, message: body });
      sender = null; fellBack = true;
    }
    if (!r.sent) return { sent: false, provider: 'gthink', reason: r.reason };
    if (r.mode === 'test') console.log('[SMS:gthink test mode]', { to, sender, body: body.slice(0, 80) });
    return { sent: true, provider: 'gthink', provider_ref: r.ref ? String(r.ref) : null, mode: r.mode, sender: sender || 'Gthink', fell_back: fellBack };
  }

  const { apiKey } = await getSmsCredentials();
  if (!apiKey) {
    console.log('[SMS:stub]', { to, senderId, body: body.slice(0, 80) });
    return { sent: false, provider: 'mnotify', reason: 'The SMS gateway is not configured.' };
  }

  const quick = (sender) => postJson(
    `${MNOTIFY_BASE_URL}/sms/quick?key=${encodeURIComponent(apiKey)}`,
    {
      recipient: [formatForMnotify(to)],
      sender,
      message: body,
      is_schedule: false,
      schedule_date: '',
    },
  );
  let sender = ownSender || senderId;
  let result = await quick(sender);
  // 1006: the business's name is not registered there; use the platform's.
  if (ownSender && Number(result?.code) === 1006 && senderId && senderId !== ownSender) {
    sender = senderId;
    result = await quick(sender);
  }

  const code = Number(result?.code);
  const ok = code === 2000 || result?.status === 'success';
  if (!ok) {
    return {
      sent: false,
      provider: 'mnotify',
      reason: MNOTIFY_ERRORS[code] || result?.message || 'The SMS gateway rejected the message.',
    };
  }

  return {
    sent: true,
    provider: 'mnotify',
    provider_ref: result?.summary?._id || result?.summary?.message_id || result?.message_id || null,
    sender,
    fell_back: !!ownSender && sender !== ownSender,
  };
}

/**
 * The platform's own credit balance at mNotify — the stock behind what tenants
 * buy. Distinct from any tenant's balance.
 */
async function getProviderBalance() {
  const gthink = require('./gthinkService');
  if (await gthink.configured()) {
    // Gthink has no balance endpoint; it reports limits by refusing (429) instead.
    return { configured: true, provider: 'gthink', mode: gthink.modeOf(await gthink.apiKey()), balance: null };
  }
  const { apiKey } = await getSmsCredentials();
  if (!apiKey) return { configured: false };

  const https = require('https');
  const url = `${MNOTIFY_BASE_URL}/balance/sms?key=${encodeURIComponent(apiKey)}`;

  const raw = await new Promise((resolve, reject) => {
    https.get(url, { timeout: 15000 }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve(out));
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('SMS gateway timed out.')); });
  });

  try {
    const parsed = JSON.parse(raw);
    return {
      configured: true,
      balance: parsed?.balance ?? parsed?.data?.balance ?? null,
      raw: parsed,
    };
  } catch {
    return { configured: true, balance: null, error: 'Unreadable response from the SMS gateway.' };
  }
}

/**
 * Send one SMS on a tenant's credit balance.
 *
 * Returns a result rather than throwing, so a failed notification never breaks
 * the order flow that triggered it. Every outcome is logged.
 */
async function sendSms({ tenantId, to, body, templateKey, source, userId, campaignId }) {
  const phone = normalisePhone(to);
  const log = async (status, extra = {}) => SmsMessage.create({
    tenant_id: tenantId,
    to: phone || String(to || ''),
    body: body || '',
    template_key: templateKey,
    source,
    campaign_id: campaignId || null,
    sent_by: userId || null,
    ...extra,
    status,
  });

  if (!phone) return { sent: false, reason: 'no_recipient' };
  if (!body?.trim()) return { sent: false, reason: 'empty_body' };

  const tenant = await Tenant.findById(tenantId).select('sms_settings business_name').lean();
  if (tenant?.sms_settings?.enabled === false) {
    await log('disabled', { segments: countSegments(body), credits_used: 0 });
    return { sent: false, reason: 'sms_disabled' };
  }

  // The business's own sender name is used only when it chose to send under
  // it and the name is approved. Otherwise — the platform's name chosen, or
  // its own still pending or rejected — texts go under the gateway's name
  // (Gthink's, or the platform default on mNotify) instead of being held back.
  const ownSender = ownSenderOf(tenant);

  const segments = countSegments(body);

  // Debit first, and only if the balance covers it. Doing it as one conditional
  // update means concurrent sends can't take the balance below zero.
  const debited = await Tenant.findOneAndUpdate(
    { _id: tenantId, sms_credits: { $gte: segments } },
    { $inc: { sms_credits: -segments } },
    { new: true },
  );

  if (!debited) {
    await log('insufficient_credits', { segments, credits_used: 0 });
    return { sent: false, reason: 'insufficient_credits', segments };
  }

  // Fire a low-balance alert if the tenant just crossed their threshold and
  // hasn't been alerted in the last 24 hours.
  const lowAt = debited.sms_settings?.low_balance_at ?? 20;
  const lastAlerted = debited.sms_settings?.low_balance_alerted_at;
  const alertCooldownPassed = !lastAlerted || (Date.now() - new Date(lastAlerted).getTime()) > 24 * 60 * 60 * 1000;
  if (debited.sms_credits <= lowAt && alertCooldownPassed) {
    // Fire-and-forget — never block the send on this.
    Tenant.findByIdAndUpdate(tenantId, { 'sms_settings.low_balance_alerted_at': new Date() }).catch(() => {});
    // Tell the owner, in the app and by email from GEMS (their own mailbox may not be set up).
    require('./staffNotifyService').notifyLater('sms_credits_low', {
      tenantId,
      title: `SMS credits low: ${debited.sms_credits} left`,
      message: `Your balance is below your alert level of ${lowAt}. Top up on the Messaging page to keep texts going out.`,
      link: '/sms',
    });
  }

  const settings = await PlatformSettings.findOne().select('sms_sender_id').lean();
  const senderId = settings?.sms_sender_id || 'GEMS';

  try {
    const result = await dispatchToProvider({ to: phone, body, senderId, ownSender });
    if (!result.sent) {
      // Nothing left the building, so give the credits back.
      await Tenant.findByIdAndUpdate(tenantId, { $inc: { sms_credits: segments } });
      await log('failed', { segments, credits_used: 0, error: result.reason, provider: result.provider });
      return { sent: false, reason: result.reason, segments };
    }

    await log('sent', {
      sender: result.sender || null,
      segments,
      credits_used: segments,
      provider: result.provider,
      provider_ref: result.provider_ref,
      // Only mNotify reports delivery back (via its webhook).
      delivery_status: result.provider === 'mnotify' && result.provider_ref ? 'pending' : null,
    });
    return { sent: true, segments, credits_remaining: debited.sms_credits };
  } catch (err) {
    await Tenant.findByIdAndUpdate(tenantId, { $inc: { sms_credits: segments } });
    await log('failed', { segments, credits_used: 0, error: err.message });
    return { sent: false, reason: err.message, segments };
  }
}

/** The business's own sender name, if it chose to send under it and it is approved. */
function ownSenderOf(tenant) {
  const s = tenant?.sms_settings || {};
  if (s.sender_choice === 'platform') return null;
  return s.sender_id && s.sender_id_status === 'approved' ? s.sender_id : null;
}

/** Send a templated message, skipping quietly when the tenant switched it off. */
async function sendTemplated({ tenantId, to, key, vars, userId }) {
  const template = await resolveTemplate(tenantId, key);
  if (!template) return { sent: false, reason: 'template_disabled' };

  const tenant = await Tenant.findById(tenantId).select('business_name').lean();
  const body = renderTemplate(template.body, { business_name: tenant?.business_name || '', ...vars });

  return sendSms({ tenantId, to, body, templateKey: key, source: key, userId });
}

/**
 * Send one message to many recipients on a tenant's credit balance.
 *
 * Each recipient is a separate send so the log shows individual delivery
 * status. All share a campaign_id so the history can be filtered by campaign.
 * Returns a summary rather than an array of results — callers don't need to
 * iterate, and the response stays small even for large lists.
 */
async function sendCampaign({ tenantId, recipients, body, userId, campaignName }) {
  if (!recipients?.length) return { sent: 0, failed: 0, total: 0 };
  if (!body?.trim()) return { sent: 0, failed: 0, total: 0, reason: 'empty_body' };

  const campaignId = `CAMP-${Date.now().toString(36).toUpperCase()}`;
  const source = campaignName ? `campaign:${campaignName}` : 'campaign';

  let sent = 0, failed = 0;
  for (const to of recipients) {
    const result = await sendSms({ tenantId, to, body, source, userId, campaignId });
    if (result.sent) sent++; else failed++;
    // Stop early if we run out of credits — no point continuing.
    if (result.reason === 'insufficient_credits') {
      failed += recipients.length - sent - failed - 1;
      break;
    }
  }

  return { sent, failed, total: recipients.length, campaign_id: campaignId };
}

module.exports = {
  DEFAULT_TEMPLATES,
  dispatchToProvider,
  formatForMnotify,
  getProviderBalance,
  TEMPLATE_VARIABLES,
  countSegments,
  isGsm7,
  normalisePhone,
  renderTemplate,
  listTemplates,
  resolveTemplate,
  sendSms,
  sendTemplated,
  ownSenderOf,
  sendCampaign,
};
