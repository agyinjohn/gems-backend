const { Tenant, CardAuthorization } = require('../models');
const { chargeCard } = require('../controllers/billingController');
const { notify } = require('../services/staffNotifyService');

const MS_DAY = 24 * 60 * 60 * 1000;
const day = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const planName = (t) => `${(t.plan || 'starter').replace(/^./, (c) => c.toUpperCase())} plan`;

// The owner hears in the app, by email and by text (GEMS pays for the text).
const tell = (event, tenant, title, message) =>
  notify(event, { tenantId: tenant._id, title, message, link: '/billing' }).catch(() => 0);

const runBillingCron = async () => {
  console.log('[Cron] Running billing check...');
  const now = new Date();
  const tomorrow = new Date(now.getTime() + MS_DAY);

  // ── 1. WARN tenants whose trial ends within 24 hours (and haven't been warned yet)
  const tenantsToWarn = await Tenant.find({
    is_active:           true,
    trial_warning_sent:  false,
    subscription_status: 'trial',
    trial_ends_at:       { $lte: tomorrow, $gt: now },
  });

  for (const tenant of tenantsToWarn) {
    console.log(`[Cron] ⚠️  Warning tenant: ${tenant.business_name} — trial ends ${tenant.trial_ends_at}`);
    await tell('subscription_trial_ending', tenant, 'Your free trial ends tomorrow',
      tenant.card_saved && tenant.auto_renew
        ? `We will charge your saved card for the ${planName(tenant)} on ${day(tenant.trial_ends_at)}.`
        : `Your trial ends on ${day(tenant.trial_ends_at)}. Choose a plan on the Billing page to keep using GEMS without a break.`);
    await Tenant.findByIdAndUpdate(tenant._id, { trial_warning_sent: true });
  }

  // ── 1b. REMIND paying tenants whose subscription ends within 3 days and won't renew by itself
  const renewSoon = await Tenant.find({
    is_active:               true,
    subscription_status:     'active',
    subscription_expires_at: { $lte: new Date(now.getTime() + 3 * MS_DAY), $gt: now },
    $or: [{ auto_renew: false }, { card_saved: false }],
  });
  for (const tenant of renewSoon) {
    // One reminder per expiry date; renewing moves the date, which arms the next one.
    if (tenant.renewal_warned_for && +new Date(tenant.renewal_warned_for) === +new Date(tenant.subscription_expires_at)) continue;
    await tell('subscription_renewal_due', tenant, `Your subscription ends on ${day(tenant.subscription_expires_at)}`,
      `Renew the ${planName(tenant)} on the Billing page to keep your account running.`);
    await Tenant.findByIdAndUpdate(tenant._id, { renewal_warned_for: tenant.subscription_expires_at });
  }

  // ── 2. CHARGE tenants whose trial/subscription has expired and card is saved
  const tenantsToCharge = await Tenant.find({
    auto_renew: true,
    card_saved:  true,
    is_active:   true,
    $or: [
      { subscription_status: 'trial',  trial_ends_at:           { $lte: now } },
      { subscription_status: 'active', subscription_expires_at: { $lte: now } },
    ],
  });

  console.log(`[Cron] Found ${tenantsToCharge.length} tenant(s) to charge.`);

  for (const tenant of tenantsToCharge) {
    console.log(`[Cron] Charging tenant: ${tenant.business_name} (${tenant.plan})`);
    const result = await chargeCard(tenant._id, tenant.plan, 30);
    if (result.success) {
      console.log(`[Cron] ✅ Charged ${tenant.business_name} — ref: ${result.reference}`);
      // Reset warning flag for next cycle
      await Tenant.findByIdAndUpdate(tenant._id, { trial_warning_sent: false });
    } else {
      console.log(`[Cron] ❌ Failed to charge ${tenant.business_name} — ${result.message}`);
      await Tenant.findByIdAndUpdate(tenant._id, { subscription_status: 'expired' });
      await tell('subscription_payment_failed', tenant, 'We could not renew your subscription',
        `Charging your saved card for the ${planName(tenant)} failed${result.message ? ` (${result.message})` : ''}. Update your card or pay on the Billing page to restore full access.`);
    }
  }

  // ── 3. EXPIRE tenants with no card whose trial ended (no auto-renew or no card)
  // ── 4. EXPIRE active tenants whose subscription_expires_at has passed and won't auto-charge
  const toExpire = await Tenant.find({
    is_active: true,
    $and: [
      { $or: [
        { subscription_status: 'trial',  trial_ends_at:           { $lte: now } },
        { subscription_status: 'active', subscription_expires_at: { $lte: now } },
      ] },
      { $or: [{ auto_renew: false }, { card_saved: false }] },
    ],
  });
  if (toExpire.length) {
    await Tenant.updateMany({ _id: { $in: toExpire.map((t) => t._id) } }, { subscription_status: 'expired' });
    for (const tenant of toExpire) {
      const wasTrial = tenant.subscription_status === 'trial';
      await tell('subscription_expired', tenant, wasTrial ? 'Your free trial has ended' : 'Your subscription has ended',
        'Your account is now limited. Choose a plan on the Billing page to pick up where you left off.');
    }
  }

  console.log('[Cron] Billing check complete.');
};

// Run every 24 hours
const startBillingCron = () => {
  runBillingCron().catch(console.error);
  setInterval(() => runBillingCron().catch(console.error), MS_DAY);
};

module.exports = { startBillingCron, runBillingCron };
