const { Tenant, PlatformSettings, SmsPurchase, SmsTemplate, SmsMessage } = require('../models');
const { verifyPaystackTransaction } = require('../services/paymentService');
const sms = require('../services/smsService');

const DEFAULT_BUNDLES = [
  { label: 'Starter',  credits: 100,  price: 15 },
  { label: 'Business', credits: 500,  price: 65 },
  { label: 'Bulk',     credits: 2000, price: 230 },
];

async function getBundles() {
  const settings = await PlatformSettings.findOne().select('sms_bundles').lean();
  const bundles = Array.isArray(settings?.sms_bundles) && settings.sms_bundles.length
    ? settings.sms_bundles
    : DEFAULT_BUNDLES;
  return bundles
    .filter((b) => Number(b?.credits) > 0 && Number(b?.price) >= 0)
    .map((b) => ({
      label: b.label || `${b.credits} SMS`,
      credits: Number(b.credits),
      price: Number(b.price),
      // Shown so a tenant can compare bundles rather than guess.
      unit_price: Math.round((Number(b.price) / Number(b.credits)) * 100) / 100,
    }));
}

/* ── Balance & bundles ────────────────────────────────────────────────────── */

const getBalance = async (req, res) => {
  const tenant = await Tenant.findById(req.tenant_id).select('sms_credits sms_settings').lean();
  const credits = tenant?.sms_credits || 0;
  const lowAt = tenant?.sms_settings?.low_balance_at ?? 20;

  const [sent, blocked] = await Promise.all([
    SmsMessage.countDocuments({ tenant_id: req.tenant_id, status: 'sent' }),
    SmsMessage.countDocuments({ tenant_id: req.tenant_id, status: 'insufficient_credits' }),
  ]);

  res.json({
    success: true,
    data: {
      credits,
      is_low: credits <= lowAt,
      low_balance_at: lowAt,
      enabled: tenant?.sms_settings?.enabled !== false,
      sender_id: tenant?.sms_settings?.sender_id || '',
      sender_id_status: tenant?.sms_settings?.sender_id_status || 'none',
      ...(await senderView(tenant)),
      messages_sent: sent,
      messages_blocked: blocked,
      bundles: await getBundles(),
    },
  });
};

/**
 * Which name texts go out under, as the business sees it: what it chose, and
 * what is actually used right now (its own name only once approved).
 */
async function senderView(tenant) {
  const gthink = require('../services/gthinkService');
  const viaGthink = await gthink.configured();
  const settings = viaGthink ? null : await PlatformSettings.findOne().select('sms_sender_id').lean();
  const platformName = viaGthink ? 'Gthink' : (settings?.sms_sender_id || 'GEMS');
  const own = sms.ownSenderOf(tenant);
  return {
    sender_choice: tenant?.sms_settings?.sender_choice || 'own',
    gateway: viaGthink ? 'gthink' : 'mnotify',
    platform_sender: platformName,
    sending_as: own || platformName,
    using_fallback: (tenant?.sms_settings?.sender_choice || 'own') === 'own' && !!tenant?.sms_settings?.sender_id && !own,
  };
}

const updateSettings = async (req, res) => {
  const { sender_id, sender_choice, enabled, low_balance_at } = req.body;
  const update = {};
  let requested = null;
  if (sender_choice !== undefined) {
    if (!['own', 'platform'].includes(sender_choice)) {
      return res.status(400).json({ success: false, message: "sender_choice must be 'own' or 'platform'." });
    }
    update['sms_settings.sender_choice'] = sender_choice;
  }
  if (sender_id !== undefined) {
    const id = String(sender_id).trim();
    if (id.length > 11) {
      return res.status(400).json({ success: false, message: 'Sender ID cannot be longer than 11 characters.' });
    }
    // Networks only accept letters, numbers and spaces, starting with a letter.
    if (id && !/^[A-Za-z][A-Za-z0-9 ]{2,10}$/.test(id)) {
      return res.status(400).json({ success: false, message: 'Use 3 to 11 letters, numbers or spaces, starting with a letter.' });
    }
    const current = await Tenant.findById(req.tenant_id).select('sms_settings.sender_id').lean();
    // Saving the same name again keeps its approval; a new name needs its own.
    if (id !== (current?.sms_settings?.sender_id || '')) {
      update['sms_settings.sender_id'] = id;
      update['sms_settings.sender_id_status'] = id ? 'pending' : 'none';
      if (id) requested = id;
    }
  }
  if (enabled !== undefined) update['sms_settings.enabled'] = !!enabled;
  if (low_balance_at !== undefined) {
    const n = Number(low_balance_at);
    if (!Number.isFinite(n) || n < 0) {
      return res.status(400).json({ success: false, message: 'low_balance_at must be a positive number.' });
    }
    update['sms_settings.low_balance_at'] = n;
  }
  if (!Object.keys(update).length) {
    return res.status(400).json({ success: false, message: 'Nothing to update.' });
  }
  const tenant = await Tenant.findByIdAndUpdate(req.tenant_id, { $set: update }, { new: true }).select('sms_settings business_name').lean();
  res.json({ success: true, data: { sender_id: tenant?.sms_settings?.sender_id || '', sender_id_status: tenant?.sms_settings?.sender_id_status || 'none', ...(await senderView(tenant)) } });

  if (requested) {
    // Platform admins decide on sender names; let them know one is waiting.
    const { User } = require('../models');
    const admins = await User.find({ role: 'platform_admin', is_active: true }).select('_id').lean();
    require('../services/staffNotifyService').notifyLater('sender_name_requested', {
      users: admins.map((a) => a._id),
      title: `${tenant?.business_name || 'A business'} asked to send as "${requested}"`,
      message: 'Approve or decline it under Platform settings > SMS & Messaging.',
      link: '/platform/settings?tab=sms',
    });
  }
};

/* ── Buying credits ───────────────────────────────────────────────────────── */

const purchase = async (req, res) => {
  const { credits } = req.body;
  const wanted = Number(credits);

  const bundles = await getBundles();
  const bundle = bundles.find((b) => b.credits === wanted);
  if (!bundle) {
    return res.status(400).json({ success: false, message: 'Choose one of the available bundles.' });
  }

  const tenant = await Tenant.findById(req.tenant_id).select('email').lean();
  const reference = `SMS-${String(req.tenant_id).slice(-6)}-${Date.now().toString(36).toUpperCase()}`;

  const tx = await SmsPurchase.create({
    tenant_id: req.tenant_id,
    credits: bundle.credits,
    amount: bundle.price,
    bundle_label: bundle.label,
    status: 'pending',
    reference,
    initiated_by: req.user._id,
  });

  const settings = await PlatformSettings.findOne().select('paystack_public_key').lean();

  res.status(201).json({
    success: true,
    data: {
      purchase_id: tx._id,
      credits: bundle.credits,
      amount: bundle.price,
      label: bundle.label,
      email: tenant?.email,
      reference,
      paystack_public_key: settings?.paystack_public_key || process.env.PAYSTACK_PUBLIC_KEY,
    },
  });
};

/**
 * Confirm a bundle purchase and credit the tenant.
 *
 * Verifies against Paystack rather than trusting the client, and the status
 * check makes it idempotent so a repeated callback can't credit twice.
 */
const verifyPurchase = async (req, res) => {
  const { reference, purchase_id } = req.body;
  if (!reference || !purchase_id) {
    return res.status(400).json({ success: false, message: 'reference and purchase_id are required.' });
  }

  const tx = await SmsPurchase.findOne({ _id: purchase_id, tenant_id: req.tenant_id });
  if (!tx) return res.status(404).json({ success: false, message: 'Purchase not found.' });
  if (tx.status === 'success') {
    return res.status(400).json({ success: false, message: 'This purchase has already been credited.' });
  }

  try {
    const txData = await verifyPaystackTransaction(reference);

    // Claim the row before crediting, so two concurrent callbacks can't both
    // pass the status check above and add the credits twice.
    const claimed = await SmsPurchase.findOneAndUpdate(
      { _id: tx._id, status: { $ne: 'success' } },
      { status: 'success', payment_ref: reference, payment_method: txData?.channel || 'paystack' },
      { new: true },
    );
    if (!claimed) {
      return res.status(400).json({ success: false, message: 'This purchase has already been credited.' });
    }

    const updated = await Tenant.findByIdAndUpdate(
      req.tenant_id,
      { $inc: { sms_credits: tx.credits } },
      { new: true },
    ).select('sms_credits');

    res.json({
      success: true,
      message: `${tx.credits} SMS credits added.`,
      data: { credits: updated?.sms_credits || 0, added: tx.credits },
    });
  } catch (err) {
    tx.status = 'failed';
    await tx.save();
    res.status(400).json({ success: false, message: err.message || 'Payment verification failed.' });
  }
};

const listPurchases = async (req, res) => {
  const purchases = await SmsPurchase.find({ tenant_id: req.tenant_id })
    .populate('initiated_by', 'name')
    .sort({ createdAt: -1 })
    .limit(50);
  res.json({ success: true, data: purchases });
};

/* ── Templates ────────────────────────────────────────────────────────────── */

const listTemplates = async (req, res) => {
  res.json({
    success: true,
    data: await sms.listTemplates(req.tenant_id),
    variables: sms.TEMPLATE_VARIABLES,
  });
};

const updateTemplate = async (req, res) => {
  const { key } = req.params;
  const { body, enabled } = req.body;

  if (!sms.DEFAULT_TEMPLATES[key]) {
    return res.status(404).json({ success: false, message: 'Unknown template.' });
  }

  const update = { updated_by: req.user._id };
  if (body !== undefined) {
    const text = String(body).trim();
    if (!text) return res.status(400).json({ success: false, message: 'Message cannot be empty.' });
    if (text.length > 640) {
      return res.status(400).json({ success: false, message: 'Message is too long — keep it under 640 characters.' });
    }
    update.body = text;
  }
  if (enabled !== undefined) update.enabled = !!enabled;

  // Seed from the built-in default so switching a template off without editing
  // it still writes a valid row.
  await SmsTemplate.findOneAndUpdate(
    { tenant_id: req.tenant_id, key },
    { $set: update, $setOnInsert: { tenant_id: req.tenant_id, key, body: sms.DEFAULT_TEMPLATES[key].body } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  const templates = await sms.listTemplates(req.tenant_id);
  res.json({ success: true, data: templates.find((t) => t.key === key) });
};

/** Drop the override so the built-in default applies again. */
const resetTemplate = async (req, res) => {
  const { key } = req.params;
  if (!sms.DEFAULT_TEMPLATES[key]) {
    return res.status(404).json({ success: false, message: 'Unknown template.' });
  }
  await SmsTemplate.deleteOne({ tenant_id: req.tenant_id, key });
  const templates = await sms.listTemplates(req.tenant_id);
  res.json({ success: true, data: templates.find((t) => t.key === key) });
};

/** Preview what a template will actually send, and what it will cost. */
const previewTemplate = async (req, res) => {
  const { body } = req.body;
  const tenant = await Tenant.findById(req.tenant_id).select('business_name').lean();
  const rendered = sms.renderTemplate(body || '', {
    customer_name: 'Ama Mensah',
    order_number: 'ORD-1042',
    total: '250.00',
    status: 'confirmed',
    business_name: tenant?.business_name || 'Your business',
  });
  res.json({
    success: true,
    data: {
      preview: rendered,
      characters: rendered.length,
      segments: sms.countSegments(rendered),
      unicode: !sms.isGsm7(rendered),
    },
  });
};

/* ── Messages ─────────────────────────────────────────────────────────────── */

const listMessages = async (req, res) => {
  const { status } = req.query;
  const filter = { tenant_id: req.tenant_id };
  if (status) filter.status = status;
  const messages = await SmsMessage.find(filter).sort({ createdAt: -1 }).limit(100);
  res.json({ success: true, data: messages });
};

/** Send an ad-hoc message — spends credits like any other send. */
const sendTest = async (req, res) => {
  const { to, body } = req.body;
  if (!to || !body?.trim()) {
    return res.status(400).json({ success: false, message: 'A recipient and message are required.' });
  }
  const result = await sms.sendSms({
    tenantId: req.tenant_id,
    to,
    body: body.trim(),
    source: 'manual',
    userId: req.user._id,
  });
  if (!result.sent) {
    const message = result.reason === 'insufficient_credits'
      ? 'Not enough SMS credits. Buy a bundle to continue sending.'
      : result.reason || 'Could not send the message.';
    return res.status(400).json({ success: false, message, data: result });
  }
  res.json({ success: true, data: result });
};

/**
 * Send one message to a list of recipients (campaign / broadcast).
 * Accepts either a raw phone list or a CRM segment filter.
 */
const sendCampaign = async (req, res) => {
  const { recipients, body, name } = req.body;
  if (!Array.isArray(recipients) || !recipients.length) {
    return res.status(400).json({ success: false, message: 'recipients must be a non-empty array of phone numbers.' });
  }
  if (!body?.trim()) {
    return res.status(400).json({ success: false, message: 'Message body is required.' });
  }
  if (recipients.length > 500) {
    return res.status(400).json({ success: false, message: 'Maximum 500 recipients per campaign.' });
  }

  const result = await sms.sendCampaign({
    tenantId: req.tenant_id,
    recipients,
    body: body.trim(),
    userId: req.user._id,
    campaignName: name || '',
  });

  res.json({ success: true, data: result });
};

/**
 * mNotify delivery receipt webhook.
 * mNotify POSTs to this URL when a message is delivered or fails.
 * Configure the callback URL in your mNotify dashboard.
 */
const deliveryWebhook = async (req, res) => {
  // mNotify sends either query params or a JSON body depending on version.
  const payload = req.body || {};
  const messageId = payload.message_id || payload.msg_id || payload.id;
  const status    = String(payload.status || payload.delivery_status || '').toLowerCase();

  if (!messageId) return res.status(200).json({ received: true }); // ack unknown

  const deliveryStatus = status.includes('deliver') ? 'delivered'
    : (status.includes('fail') || status.includes('undeliver')) ? 'failed'
    : null;

  if (deliveryStatus) {
    await SmsMessage.findOneAndUpdate(
      { provider_ref: String(messageId) },
      {
        delivery_status: deliveryStatus,
        ...(deliveryStatus === 'delivered' ? { delivered_at: new Date() } : {}),
      },
    );
  }

  res.status(200).json({ received: true });
};

/**
 * Platform admin: approve or reject a tenant's sender ID.
 * In production you'd also call mNotify's registration endpoint here.
 */
const approveSenderId = async (req, res) => {
  const { tenantId } = req.params;
  const { status } = req.body; // 'approved' | 'rejected'
  if (!['approved', 'rejected'].includes(status)) {
    return res.status(400).json({ success: false, message: 'status must be approved or rejected.' });
  }
  const tenant = await Tenant.findOneAndUpdate(
    { _id: tenantId, 'sms_settings.sender_id': { $nin: [null, ''] } },
    { 'sms_settings.sender_id_status': status },
    { new: true },
  ).select('sms_settings business_name').lean();
  if (!tenant) return res.status(404).json({ success: false, message: 'That business has no sender name to decide on.' });
  res.json({ success: true, message: `Sender ID ${status}.` });

  const name = tenant.sms_settings.sender_id;
  require('../services/staffNotifyService').notifyLater('sender_name_decided', {
    tenantId,
    title: status === 'approved' ? `Your sender name "${name}" was approved` : `Your sender name "${name}" was not approved`,
    message: status === 'approved'
      ? (tenant.sms_settings.sender_choice === 'platform'
        ? 'Choose "Your sender name" on the Messaging page to start sending under it.'
        : 'Your texts now go out under this name.')
      : 'Your texts keep going out under the GEMS sender name. You can request a different name on the Messaging page.',
    link: '/sms',
  });
};

/** Platform admin: businesses that have asked for a sender name, waiting ones first. */
const listSenderIds = async (req, res) => {
  const rows = await Tenant.find({ 'sms_settings.sender_id': { $nin: [null, ''] } })
    .select('business_name slug sms_settings.sender_id sms_settings.sender_id_status sms_settings.sender_choice updatedAt')
    .sort({ updatedAt: -1 })
    .limit(200)
    .lean();
  const order = { pending: 0, rejected: 1, approved: 2, none: 3 };
  const data = rows
    .map((t) => ({
      tenant_id: t._id,
      business_name: t.business_name,
      slug: t.slug,
      sender_id: t.sms_settings.sender_id,
      status: t.sms_settings.sender_id_status || 'none',
      choice: t.sms_settings.sender_choice || 'own',
    }))
    .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
  res.json({ success: true, data });
};

module.exports = {
  getBalance,
  updateSettings,
  purchase,
  verifyPurchase,
  listPurchases,
  listTemplates,
  updateTemplate,
  resetTemplate,
  previewTemplate,
  listMessages,
  sendTest,
  sendCampaign,
  deliveryWebhook,
  approveSenderId,
  listSenderIds,
};
