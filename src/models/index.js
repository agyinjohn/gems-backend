const mongoose = require('mongoose');
const {
  TYPE_KEYS: PROJECT_TYPE_KEYS,
  ALL_DELAY_CAUSES,
  ALL_DOCUMENT_CATEGORIES,
} = require('../config/projectTypes');
const {
  TYPE_KEYS: SERVICE_TYPE_KEYS,
  ALL_STAGE_KEYS: SERVICE_STAGE_KEYS,
  DEFAULT_TYPE: DEFAULT_SERVICE_TYPE,
} = require('../config/serviceTypes');
const { Schema } = mongoose;

/**
 * Unique, but only among the rows that actually carry a value.
 *
 * `sparse` looks like it does this and does not: it skips a document only when
 * the field is *missing*, so a field defaulted to null — or set to null on
 * purpose, which is how a service says it has no SKU — is indexed like any
 * other value, and the second null collides with the first. On a compound
 * sparse index it is worse still, since a document is indexed when *any* of the
 * fields is present, and tenant_id always is.
 *
 * A partial index says what was meant: index it when there is something there.
 */
const UNIQUE_WHEN_SET = (field) => ({
  unique: true,
  partialFilterExpression: { [field]: { $type: 'string' } },
});

// TENANT
const tenantSchema = new Schema({
  business_name:           { type: String, required: true },
  slug:                    { type: String, required: true, unique: true, lowercase: true },
  email:                   { type: String, required: true, unique: true, lowercase: true },
  phone:                   String,
  address:                 String,
  logo:                    String,
  plan:                    { type: String, enum: ['starter','pro','enterprise','custom'], default: 'starter' },
  subscription_status:     { type: String, enum: ['trial','active','expired','suspended'], default: 'trial' },
  subscription_expires_at: { type: Date, default: () => new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) },
  subscription_type:       { type: String, enum: ['plan','custom'], default: 'plan' },
  modules:                 { type: [String], default: [] },
  addons:                  { type: [String], default: [] },
  // Features the tenant explicitly removed from their plan at subscription time.
  // requireModule reads this to block access to removed modules.
  removed_features:        { type: [String], default: [] },
  max_branches:            { type: Number, default: 1 },
  max_users:               { type: Number, default: 5 },
  is_active:               { type: Boolean, default: true },
  card_saved:              { type: Boolean, default: false },
  trial_ends_at:           Date,
  auto_renew:              { type: Boolean, default: true },
  trial_warning_sent:      { type: Boolean, default: false },
  // The expiry date a renewal reminder was last sent for; a new expiry date
  // means a new reminder is due.
  renewal_warned_for:      Date,
  // Staff text alerts spend this business's SMS credits; the owner can stop them.
  staff_sms_alerts:        { type: Boolean, default: true },
  // Statutory payroll deductions — some tenants (informal/non-registered
  // employers, contractor-only shops) don't run formal SSNIT/PAYE. Lets a
  // business owner turn either off; payroll then computes gross-to-net
  // without that deduction.
  payroll_settings: {
    apply_ssnit: { type: Boolean, default: true },
    apply_paye:  { type: Boolean, default: true },
    // Statutory figures, dated, overriding the national schedule in
    // config/payrollRates.js. Empty means "use the national one", which is what
    // almost every business wants — this exists so a change to the law can be
    // applied on the day it takes effect rather than on the day of the next
    // release. Payroll for a period uses whichever entry was in force then.
    paye_bands: [{
      effective_from: { type: Date, required: true },
      label:          String,
      // Ceiling of each slice; the last must be null, meaning everything above.
      bands: [{
        up_to: { type: Number, default: null },
        rate:  { type: Number, required: true, min: 0, max: 1 },
      }],
    }],
    pension_rates: [{
      effective_from: { type: Date, required: true },
      label:          String,
      // What is contributed…
      employee_rate:  { type: Number, required: true, min: 0, max: 1 },
      employer_rate:  { type: Number, required: true, min: 0, max: 1 },
      // …and where it goes. The two pairs must total the same.
      tier1_rate:     { type: Number, required: true, min: 0, max: 1 },
      tier2_rate:     { type: Number, required: true, min: 0, max: 1 },
    }],
  },
  attendance_settings: {
    standard_hours_per_day: { type: Number, default: 8 },
    // Used to turn a monthly salary into an hourly cost when allocating
    // attended time to projects. 26 is the common Ghanaian convention.
    working_days_per_month: { type: Number, default: 26 },
    // What an overtime hour costs relative to a normal one.
    overtime_multiplier:    { type: Number, default: 1.5 },
  },
  hr_settings: {
    // Default leave entitlements applied to every new employee.
    default_annual_leave:  { type: Number, default: 21 },
    default_sick_leave:    { type: Number, default: 10 },
    // Tier 3 voluntary pension (provident fund).
    tier3_enabled:         { type: Boolean, default: false },
    tier3_employee_rate:   { type: Number, default: 0.05 },  // 5% employee
    tier3_employer_rate:   { type: Number, default: 0.05 },  // 5% employer
    // Payslip branding — printed on every payslip.
    payslip_address:       { type: String, default: '' },
    payslip_signatory_name:  { type: String, default: '' },
    payslip_signatory_title: { type: String, default: '' },
    payslip_footer:        { type: String, default: '' },
  },
  storefront_settings: {
    delivery_fee:              { type: Number, default: 30 },
    free_delivery_threshold:   { type: Number, default: 500 },
    store_enabled:             { type: Boolean, default: true },
    announcement:              { type: String, default: '' },
    min_order_amount:          { type: Number, default: 0 },
    custom_domain:             { type: String, default: '', lowercase: true, trim: true },
    tax_rate:                  { type: Number, default: 0 },
    tax_name:                  { type: String, default: 'Tax' },
    // How the shop looks, rather than how it charges.
    //
    // Every GEMS storefront was the same navy, which is fine for a demo and
    // wrong for a business: the shop a customer lands on should look like that
    // shop. One colour rather than a palette — the rest is derived from it, so
    // a shop owner cannot pick six that fight each other.
    brand_color:               { type: String, default: '' },
    // The picture across the top. Empty falls back to a wash of the brand
    // colour, which still looks deliberate.
    banner_image:              { type: String, default: '' },
    // One line under the name. What the shop wants said about itself. Empty
    // falls back to a general line about ordering and paying, so a shop that
    // has written nothing still advertises rather than saying nothing.
    tagline:                   { type: String, default: '' },
    // The big line over the picture. Empty falls back to the business name,
    // which is the right default and always true — but a shop that would
    // rather sell a season, an offer or a promise can say so instead.
    hero_headline:             { type: String, default: '' },
  },
  // Prepaid SMS credits. One credit is one message segment; sending is blocked
  // at zero. Bought from the platform in bundles (PlatformSettings.sms_bundles)
  // and only ever moved by smsService, atomically.
  sms_credits: { type: Number, default: 0, min: 0 },
  sms_settings: {
    // Shown as the message sender. Falls back to the platform default.
    sender_id:        { type: String, default: '' },
    // 'none' = not set, 'pending' = submitted to mNotify awaiting approval,
    // 'approved' = cleared to send, 'rejected' = mNotify declined it.
    // Sends are blocked unless approved or sender_id is empty (uses platform default).
    sender_id_status: { type: String, enum: ['none','pending','approved','rejected'], default: 'none' },
    // Which name texts go out under: 'own' (sender_id, once approved) or
    // 'platform' (the gateway's — Gthink's, or the platform default). Anything
    // that cannot go under the business's own name falls back to the platform's.
    sender_choice:    { type: String, enum: ['own', 'platform'], default: 'own' },
    // Per-event switches live on the templates themselves; this is the master.
    enabled:          { type: Boolean, default: true },
    low_balance_at:   { type: Number, default: 20 },
    // Set when a low-balance alert was last fired, so we don't spam the owner.
    low_balance_alerted_at: { type: Date, default: null },
  },
  // Email goes out through the tenant's own mailbox rather than the platform's.
  // A quote from Ama's Prints should arrive from Ama's Prints — mail sent as
  // somebody else lands in spam, and replies have to reach the business, not us.
  // Nothing is charged for it, so unlike SMS there are no credits to spend.
  email_settings: {
    enabled:    { type: Boolean, default: true },
    // What the customer sees in their inbox. from_name falls back to the
    // business name; from_email is what makes sending possible at all.
    from_name:  { type: String, default: '' },
    from_email: { type: String, default: '', lowercase: true, trim: true },
    reply_to:   { type: String, default: '', lowercase: true, trim: true },
    // How it leaves the building. SMTP is the mailbox the business already has,
    // and is the right answer whenever it works. It cannot work everywhere:
    // most hosting providers block outgoing SMTP on their cheaper plans, and no
    // setting on this page can undo that. The others post over HTTPS, which
    // nobody blocks, at the cost of signing up for one more thing.
    provider:   { type: String, enum: ['smtp', 'brevo', 'resend'], default: 'smtp' },
    // For the HTTPS providers. Encrypted at rest, like the mailbox password.
    api_key:    { type: String, default: '' },
    smtp: {
      host:     { type: String, default: '', trim: true },
      port:     { type: Number, default: 587 },
      // True for port 465, which is TLS from the first byte. 587 starts plain
      // and upgrades, which is what almost every mailbox wants.
      secure:   { type: Boolean, default: false },
      username: { type: String, default: '', trim: true },
      // Encrypted at rest and never sent back to a browser. See emailService.
      password: { type: String, default: '' },
    },
    // Set when a test send actually succeeded, so the page can say whether this
    // has ever worked rather than whether it has been filled in.
    verified_at: { type: Date, default: null },
    last_error:  { type: String, default: '' },
  },
  // Paystack subaccount. When set, storefront payments are split at the
  // gateway: the tenant's share settles directly to their own bank account and
  // only the platform's commission reaches the platform account. Tenants
  // without one keep collecting into the platform balance and withdrawing from
  // it (see payoutService).
  paystack_subaccount: {
    subaccount_code: String,
    account_number:  String,
    account_name:    String,
    bank_code:       String,
    is_active:       { type: Boolean, default: false },
    connected_at:    Date,
  },
  payout_settings: {
    // When false (default) takings accumulate as a withdrawable balance and a
    // business owner / branch manager requests payouts on demand. When true,
    // each paid order is transferred out immediately on fulfillment — the
    // original behaviour, kept as an opt-in.
    auto_payout:        { type: Boolean, default: false },
    // When false a single organisation-wide payout method serves every branch.
    // When true each branch keeps its own method and branch payouts go there,
    // falling back to the org-wide default if a branch has not set one up.
    per_branch_methods: { type: Boolean, default: false },
    // Smallest amount that may be withdrawn in one request.
    min_payout_amount:  { type: Number, default: 10 },
  },
}, { timestamps: true });

// BRANCH
const branchSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:       { type: String, required: true },
  address:    String,
  phone:      String,
  email:      String,
  manager_id: { type: Schema.Types.ObjectId, ref: 'User' },
  slug:       { type: String, required: true },
  is_active:  { type: Boolean, default: true },
}, { timestamps: true });
branchSchema.index({ tenant_id: 1, slug: 1 }, { unique: true });

// USER
const userSchema = new Schema({
  tenant_id:            { type: Schema.Types.ObjectId, ref: 'Tenant' },
  branch_id:            { type: Schema.Types.ObjectId, ref: 'Branch' },
  name:                 { type: String, required: true },
  email:                { type: String, required: true, unique: true, lowercase: true },
  password_hash:        { type: String, required: true },
  role:                 { type: String, enum: [
    'platform_admin',
    'business_owner',
    'branch_manager',
    'sales_staff',
    'warehouse_staff',
    'accountant',
    'hr_manager',
    'procurement_officer',
    'employee',
    'custom',
  ], default: 'sales_staff' },
  custom_role_id:       { type: Schema.Types.ObjectId, ref: 'Role' },
  is_active:            { type: Boolean, default: true },
  token_version:        { type: Number, default: 0 },
  // Legacy reset fields, no longer written; kept so old documents still load.
  verification_id:      { type: String, select: false },
  verification_code:    { type: String, select: false },
  verification_expires: { type: Date, select: false },

  // Guessing protection: five wrong passwords lock the account for a while.
  failed_login_attempts: { type: Number, default: 0 },
  locked_until:          Date,
  last_login_at:         Date,

  // Password reset: the code is kept only as a hash, and dies after a few wrong tries.
  reset_code_hash:  { type: String, select: false },
  reset_expires:    { type: Date,   select: false },
  reset_attempts:   { type: Number, default: 0, select: false },
  reset_sent_at:    { type: Date,   select: false },

  // Two-factor sign-in: an authenticator app, a text message or an email code.
  // The app key is encrypted, the codes hashed; none of it is returned unless
  // asked for by name.
  twofa_enabled:        { type: Boolean, default: false },
  twofa_method:         { type: String, enum: ['totp', 'sms', 'email'], default: 'totp' },
  twofa_phone:          { type: String, select: false },
  twofa_secret:         { type: String, select: false },
  twofa_pending_secret: { type: String, select: false },
  twofa_pending_method: { type: String, select: false },
  twofa_pending_phone:  { type: String, select: false },
  twofa_last_step:      { type: Number, default: 0, select: false },
  twofa_recovery:       { type: [String], default: [], select: false },
  // The one-time code sent by text or email, kept only as a hash.
  twofa_otp_hash:       { type: String, select: false },
  twofa_otp_expires:    { type: Date,   select: false },
  twofa_otp_attempts:   { type: Number, default: 0, select: false },
  twofa_otp_sent_at:    { type: Date,   select: false },

  // How this person wants to hear about things. notify_prefs holds only what
  // they changed, keyed by event: { po_submitted: { email: false, sms: true } };
  // anything missing falls back to the event's defaults.
  notify_prefs:         { type: Schema.Types.Mixed, default: {} },
  notify_phone:         { type: String, default: '' },
  // null = the default for their role (on for owners and branch managers).
  daily_summary:        { type: Boolean, default: null },
  last_summary_on:      { type: String, default: '' },   // YYYY-MM-DD of the last one sent
  // Who sees a new todo unless the person changes it for that todo: their
  // supervisor (when on) and the people listed here.
  todo_share_supervisor: { type: Boolean, default: true },
  todo_default_viewers:  [{ type: Schema.Types.ObjectId, ref: 'User' }],
}, { timestamps: true, minimize: false });
userSchema.index({ tenant_id: 1, email: 1 });

// CATEGORY
const categoryFieldSchema = new Schema({
  label:    { type: String, required: true },
  key:      { type: String, required: true },   // snake_case identifier
  type:     { type: String, enum: ['text','number','select','boolean'], default: 'text' },
  options:  [String],                            // for select type
  required: { type: Boolean, default: false },
}, { _id: false });

/**
 * A choice a customer has to make before they can order.
 *
 * Distinct from custom_fields above, and the difference is what the answer is
 * for. A custom field describes: "Material: cotton" tells you about the shirt.
 * An option decides: "Size: M" says which shirt you are buying, and the shop
 * has a different number of each one on the shelf.
 *
 * Defined on the category so a shop that sells forty clothing lines types
 * "S, M, L, XL" once rather than forty times — and so the fortieth product
 * cannot quietly be given "Medium" where the other thirty-nine say "M".
 */
const categoryOptionSchema = new Schema({
  name:   { type: String, required: true },   // "Size"
  values: { type: [String], default: [] },    // ["S", "M", "L", "XL"]
}, { _id: false });

const categorySchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:          { type: String, required: true },
  description:   String,
  scope:         { type: String, enum: ['product', 'service'], default: 'product' },
  custom_fields: { type: [categoryFieldSchema], default: [] },
  // What a customer must choose. The category owns the vocabulary; each
  // product says which of the values it actually stocks.
  options:       { type: [categoryOptionSchema], default: [] },
}, { timestamps: true });
categorySchema.index({ tenant_id: 1, name: 1 }, { unique: true });

/**
 * One buyable combination of a product's options.
 *
 * A navy medium polo shirt. It has its own stock, because that is the whole
 * point: a shop with forty shirts does not have forty of every size, and a
 * storefront that only knows "forty shirts" will happily sell the medium it
 * ran out of on Tuesday.
 *
 * Stored on the product rather than as products of its own. Six sizes in four
 * colours is twenty-four rows in a catalogue if each is its own product, and
 * every one of them needs a name, a photograph and a description that are all
 * the same. Here it is one product with twenty-four numbers under it.
 *
 * key is the canonical identity — option names and values, lower-cased and
 * sorted, joined. It is generated rather than typed, so the same combination
 * always resolves to the same row no matter what order the client sent the
 * selections in. See services/variantService.
 */
const variantSchema = new Schema({
  key:         { type: String, required: true },
  // The selections in full, so a cart line, an invoice and a picking list can
  // print "Size: M, Colour: Navy" without having to parse the key back apart.
  selections:  { type: [{ name: String, value: String, _id: false }], default: [] },
  sku:         { type: String, default: '' },
  // Added to the product's price. A difference rather than a price, because a
  // shop that raises the price of a shirt should not then have to re-enter it
  // once per size — and because zero, the common case, means "same as the
  // product" and stays right on its own.
  price_delta: { type: Number, default: 0 },
  stock_qty:   { type: Number, default: 0 },
  reserved_qty: { type: Number, default: 0 },
  is_active:   { type: Boolean, default: true },
}, { _id: false });

// BUNDLE COMPONENT — one line inside a bundle's composition
const bundleItemSchema = new Schema({
  product_id: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  quantity:   { type: Number, required: true, min: 1, default: 1 },
}, { _id: false });

// PRODUCT / SERVICE / BUNDLE CATALOG ITEM
// item_type drives behaviour throughout the system:
//   'product' — physical item, stock tracked, deducted on sale
//   'service' — intangible, no stock, no stock movements, billed by time/unit
//   'bundle'  — a named package of products + services sold together
const productSchema = new Schema({
  tenant_id:           { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:           { type: Schema.Types.ObjectId, ref: 'Branch' },
  name:                { type: String, required: true },
  // The product's public address. Generated from the name when it is created
  // and then left alone: a slug that follows a rename would break every link
  // a shop had already shared. Editable on purpose, never on accident.
  slug:                { type: String },
  sku:                 { type: String, sparse: true },
  barcode:             { type: String, sparse: true },
  description:         String,
  category_id:         { type: Schema.Types.ObjectId, ref: 'Category' },
  // --- catalog type ---
  item_type:           { type: String, enum: ['product', 'service', 'bundle'], default: 'product' },
  // --- service-specific fields (ignored for products) ---
  // What kind of work this is, which decides the stages a request for it runs
  // through and the words the client is shown. See config/serviceTypes.js.
  service_type:        { type: String, enum: SERVICE_TYPE_KEYS, default: DEFAULT_SERVICE_TYPE },
  // Whether a client must send something in before the request can be taken.
  // Printing cannot start without artwork; a site visit has nothing to attach.
  // Per service rather than per type, because one shop's survey wants photos
  // and another's does not.
  requires_file:       { type: Boolean, default: false },
  // How the service is billed: per hour, per day, as a fixed fee, or per unit
  unit_type:           { type: String, enum: ['hour', 'day', 'fixed', 'unit'], default: 'fixed' },
  // Estimated duration (e.g. 2 hours, 3 days). Informational only.
  duration:            { type: Number, default: null },
  // GL revenue account to post to. Defaults to 4001 (Sales Revenue) for
  // products and 4010 (Service Revenue) for services when not set.
  revenue_account_code: { type: String, default: null },
  // --- pricing ---
  // 'fixed'  — the catalog price is what is charged, always.
  // 'open'   — no set price; whoever rings it up enters the amount (repairs,
  //            quotes, bespoke jobs). The server only honours a price sent by
  //            the client for items marked this way — everything else is priced
  //            server-side, so a tampered client cannot change what is charged.
  pricing_mode:        { type: String, enum: ['fixed', 'open'], default: 'fixed' },
  // Optional bounds for open pricing, so a mistyped amount can't ring up as
  // GHS 5 instead of GHS 500. Zero means unbounded.
  min_price:           { type: Number, default: 0 },
  max_price:           { type: Number, default: 0 },
  price:               { type: Number, required: true, default: 0 },
  compare_price:       { type: Number, default: 0 },
  cost_price:          { type: Number, default: 0 },
  // --- where this item is offered ---
  // Reach used to be a side effect: an item appeared in the shop unless it was
  // open-priced, and could be requested if it happened to be a service. So a
  // site survey you wanted clients to *ask* for but not *add to a cart* had no
  // setting — the only levers were pricing it by hand or switching it off
  // everywhere. These make reach a decision.
  //
  // Both default true, which is what everything did before.
  sell_online:         { type: Boolean, default: true },
  requestable:         { type: Boolean, default: true },
  // --- inventory (products only, ignored for services/bundles) ---
  stock_qty:           { type: Number, default: 0 },
  reserved_qty:        { type: Number, default: 0 },
  low_stock_threshold: { type: Number, default: 10 },
  // Who it is normally bought from; set when a suggested order is made.
  preferred_supplier_id: { type: Schema.Types.ObjectId, ref: 'Supplier', default: null },
  // Kept by batch with an expiry date (food, drugs, cosmetics), and/or one by
  // one by serial number (phones, appliances), with a warranty from the sale.
  track_batches:   { type: Boolean, default: false },
  track_serials:   { type: Boolean, default: false },
  warranty_months: { type: Number, default: 0 },
  unit:                { type: String, default: 'piece' },
  images:              [String],
  // Values for the custom fields the item's category defines. The category
  // owns the labels, the types and the order; this owns the answers.
  attributes:          { type: Schema.Types.Mixed, default: {} },
  // --- storefront copy ---
  // One line for cards, search results and link previews. The long
  // description gets truncated into those places today, which reads badly.
  short_description:   { type: String, default: '' },
  // Maker or label. A trust signal, and the filter customers ask for first.
  brand:               { type: String, default: '' },
  // The three or four reasons to buy, scannable without reading a paragraph.
  highlights:          { type: [String], default: [] },
  // --- what customers said ---
  // Kept on the product rather than counted on read: a grid of twenty-four
  // cards would otherwise be twenty-four aggregations to draw two decimal
  // places and a number. Recomputed whenever a review lands — see
  // services/reviewService.
  rating_avg:          { type: Number, default: 0 },
  rating_count:        { type: Number, default: 0 },
  // --- options a customer chooses between (products only) ---
  // Empty for the great majority of products, which come one way. When it is
  // not empty, stock_qty above is the sum of these rather than a figure of its
  // own, and nothing can be ordered without naming one of them.
  variants:            { type: [variantSchema], default: [] },
  // --- bundle composition (bundle only, ignored for products/services) ---
  bundle_items:        { type: [bundleItemSchema], default: [] },
  location_id:         { type: Schema.Types.ObjectId, ref: 'StorageLocation' },
  /**
   * Per-branch stock breakdown.
   *
   * stock_qty (above) is always the sum of these entries and is kept in step
   * by branchStockHelper — nothing should write stock_qty directly any more.
   * It stays on the document so every existing read (reports, dashboard,
   * storefront availability) continues to work without change.
   *
   * One entry per branch that has ever held this product. qty may be zero
   * (branch ran out) but the entry is kept so the history is readable.
   */
  branch_stock:        { type: [{ branch_id: { type: Schema.Types.ObjectId, ref: 'Branch' }, qty: { type: Number, default: 0 } }], default: [] },
  // Where a low-stock alert has already gone out ('all' or a branch id), so
  // staff hear once when stock runs low, and again only after it is restocked.
  low_alerted:         { type: [String], default: [], select: false },
  is_active:           { type: Boolean, default: true },
  created_by:          { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
productSchema.index({ tenant_id: 1, sku: 1 }, UNIQUE_WHEN_SET('sku'));
// Scoped per tenant: two shops may both sell a kente stole.
productSchema.index({ tenant_id: 1, slug: 1 }, UNIQUE_WHEN_SET('slug'));
productSchema.index({ tenant_id: 1, item_type: 1, is_active: 1 });

/**
 * What a customer thought of something they bought.
 *
 * Every review is tied to the order it came from, and that is not bookkeeping —
 * it is the whole design. A star rating anybody can post is worth nothing to
 * the customer reading it and worth a great deal to whoever is willing to write
 * forty of them, so there is no path here that does not start with a paid order
 * containing the product. "Verified purchase" is not a badge some reviews earn;
 * it is the only kind that exists.
 *
 * One per customer per product per order: buying the same shirt twice is two
 * chances to speak, buying it once is one.
 */
const reviewSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  product_id:  { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  // The proof. Without it there is no review.
  order_id:    { type: Schema.Types.ObjectId, ref: 'Order', required: true },
  // Which one of it they bought, when the product is sold in options — a
  // review of the 2XL is useful in a way a review of "the shirt" is not.
  variant_label: { type: String, default: '' },
  customer_name:  { type: String, required: true },
  // Never published. Kept to identify the reviewer and to stop a second review
  // of the same line.
  customer_email: { type: String, required: true, lowercase: true, trim: true },
  rating:      { type: Number, required: true, min: 1, max: 5 },
  body:        { type: String, default: '', maxlength: 1500 },
  // A shop can take down a review that is abusive or names somebody. It cannot
  // take down a review for being two stars — hidden reviews still count toward
  // the average, so hiding one changes nothing about the score.
  is_hidden:   { type: Boolean, default: false },
  // The shop's answer, shown under the review.
  //
  // The one thing a business can actually do about a bad review, and the reason
  // this is worth having: a two-star review with "sorry — we've refunded the
  // postage and sent a replacement" under it reads better to the next customer
  // than four stars with nothing.
  reply:       { type: String, default: '', maxlength: 1000 },
  replied_at:  { type: Date, default: null },
}, { timestamps: true });
// One review per customer per product per order.
reviewSchema.index({ tenant_id: 1, product_id: 1, order_id: 1, customer_email: 1 }, { unique: true });
reviewSchema.index({ tenant_id: 1, product_id: 1, createdAt: -1 });

// STOCK MOVEMENT
const stockMovementSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:    { type: Schema.Types.ObjectId, ref: 'Branch' },
  product_id:   { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  type:         { type: String, enum: ['sale','purchase','adjustment','return'], required: true },
  quantity:     { type: Number, required: true },
  reference:    String,   // order number, PO number, etc.
  notes:        String,
  // Who did it and when (createdAt covers when)
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
  // Sale context
  order_id:     { type: Schema.Types.ObjectId, ref: 'Order' },
  shift_id:     { type: Schema.Types.ObjectId, ref: 'PosShift' },
  source:       { type: String, enum: ['pos','storefront','internal','service_request','manual','purchase'], default: 'manual' },
  // Stock-in context (purchase / adjustment)
  batch_number: { type: String, default: '' },
  supplier_name:{ type: String, default: '' },
  // Which batches a sale or write-off took from, so a recall can be traced.
  batches:      { type: [{ _id: false, batch_id: Schema.Types.ObjectId, batch_number: String, expiry_date: Date, qty: Number }], default: undefined },
  serials:      { type: [String], default: undefined },
  cost_price:   { type: Number, default: null },   // unit cost at time of receipt
  expiry_date:  { type: Date, default: null },
  purchase_order_id: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder' },
}, { timestamps: true });
stockMovementSchema.index({ tenant_id: 1, product_id: 1, createdAt: -1 });
stockMovementSchema.index({ tenant_id: 1, type: 1, createdAt: -1 });
stockMovementSchema.index({ tenant_id: 1, shift_id: 1 });
stockMovementSchema.index({ tenant_id: 1, source: 1, createdAt: -1 });
stockMovementSchema.index({ tenant_id: 1, createdAt: -1 });

// CUSTOMER
const customerSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:  { type: Schema.Types.ObjectId, ref: 'Branch' },
  name:       { type: String, required: true },
  email:      String,
  phone:      String,
  company:    String,
  address:    String,
  segment:    { type: String, default: 'general' },
  notes:      String,
  // A customer with orders, invoices or other history is archived rather than deleted.
  is_active:  { type: Boolean, default: true },
  archived_at: Date,
  created_by: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
customerSchema.index({ tenant_id: 1, createdAt: -1 });

// LEAD
const leadSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:     { type: Schema.Types.ObjectId, ref: 'Branch' },
  customer_id:   { type: Schema.Types.ObjectId, ref: 'Customer' },
  title:         { type: String, required: true },
  stage:         { type: String, enum: ['new','contacted','qualified','proposal','negotiation','won','lost'], default: 'new' },
  value:         { type: Number, default: 0 },
  assigned_to:   { type: Schema.Types.ObjectId, ref: 'User' },
  next_followup: Date,
  notes:         String,
}, { timestamps: true });
leadSchema.index({ tenant_id: 1, stage: 1 });

// CONTACT HISTORY
const contactHistorySchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:    { type: Schema.Types.ObjectId, ref: 'Branch' },
  customer_id:  { type: Schema.Types.ObjectId, ref: 'Customer' },
  type:         { type: String, enum: ['call','sms','email','meeting','whatsapp','other'], default: 'call' },
  notes:        String,
  contact_date: { type: Date, default: Date.now },
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

// ORDER
const orderItemSchema = new Schema({
  // Which one of it. Empty for anything sold one way, which is most things.
  // Carried on the line rather than looked up later, because a shop that stops
  // stocking navy mediums next month must not thereby change what an invoice
  // from today says was sold.
  variant_key:   { type: String, default: '' },
  variant_label: { type: String, default: '' },

  product_id:   { type: Schema.Types.ObjectId, ref: 'Product' },
  product_name: { type: String, required: true },
  quantity:     { type: Number, required: true },
  unit_price:   { type: Number, required: true },
  total:        { type: Number, required: true },
  refunded_qty: { type: Number, default: 0 },
  // Serial numbers of the units sold on this line, when the product has them.
  serials:      { type: [String], default: undefined },
  // Snapshot of the catalog item type at the time of sale so fulfillment
  // logic knows whether to deduct stock without re-fetching the product.
  item_type:    { type: String, enum: ['product', 'service', 'bundle'], default: 'product' },
  // For services: the GL revenue account code to post to (e.g. '4010').
  // Null means fall back to the default for the item_type.
  revenue_account_code: { type: String, default: null },
  // What was asked for on this line — paper and finishing on a print job, the
  // fault on a repair, the brief on a design. Free-form rather than an enum:
  // every trade words these differently, and a fixed list would need editing
  // before a shop could sell anything new.
  spec:         { type: String, default: '' },
});

const orderSchema = new Schema({
  tenant_id:        { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:        { type: Schema.Types.ObjectId, ref: 'Branch' },
  order_number:     { type: String, required: true },
  customer_id:      { type: Schema.Types.ObjectId, ref: 'Customer' },
  customer_name:    { type: String, required: true },
  customer_email:   String,
  customer_phone:   String,
  delivery_address: String,
  // What the customer wrote when asking, or a note kept by staff.
  notes:            { type: String, default: '' },
  subtotal:         { type: Number, default: 0 },
  tax_amount:       { type: Number, default: 0 },
  total:            { type: Number, default: 0 },
  payment_ref:      String,
  payment_method:   String,
  paystack_checkout_url: String,
  pending_expires_at:    Date,
  payment_failure_reason: String,
  payment_status:   { type: String, enum: ['pending','paid','failed','refunded'], default: 'pending' },
  // Product orders:  pending → processing → shipped → delivered
  // Service orders:  pending → in_progress → completed
  // Either type:     → cancelled
  status:           { type: String, enum: ['pending','processing','in_progress','shipped','delivered','completed','cancelled'], default: 'pending' },
  source:           { type: String, enum: ['storefront','internal','pos','service_request'], default: 'storefront' },
  // Which trade's vocabulary this request runs in — see config/serviceTypes.js.
  // Derived from the services asked for, not chosen by the client.
  service_type:     { type: String, enum: SERVICE_TYPE_KEYS, default: DEFAULT_SERVICE_TYPE },
  // The same read-only key projects use, so one public page serves both.
  track_token:      { type: String, default: null },
  // The internal job this request became, once the client accepted the quote.
  // The request stays as the client's record — it holds the tracking link and
  // the conversation; the job is what the shop works from.
  job_id:           { type: Schema.Types.ObjectId, ref: 'Job' },
  // What the client sent in with the request — artwork to print, a photo of
  // the fault, a brief. Held on the order rather than a separate upload record
  // because the files are part of the job, and should go when it does.
  files: [{
    name:        String,
    url:         String,
    public_id:   String,
    mime_type:   String,
    size:        Number,
    uploaded_at: { type: Date, default: Date.now },
  }],
  // A service request arrives without an agreed price. It is quoted, the client
  // agrees, and only then is it work. Separate from payment_status because a
  // job can be accepted and done before the money arrives.
  quote_status:     { type: String, enum: ['awaiting_quote', 'quoted', 'accepted', 'declined'], default: null },
  quote_note:       { type: String, default: '' },
  quoted_at:        Date,
  quoted_by:        { type: Schema.Types.ObjectId, ref: 'User' },
  accepted_at:      Date,
  // Where the job actually is. Distinct from `status`, which is the retail
  // lifecycle every order shares — "shipped" says nothing useful about a job
  // sitting on the guillotine or a generator waiting on a part.
  //
  // The enum is every stage any service type defines, because one column holds
  // them all. Which of them a given request may use is decided by its
  // service_type, and enforced where the stage is set rather than here.
  production_stage: {
    type: String,
    enum: SERVICE_STAGE_KEYS,
    default: null,
  },
  // Order was placed via the cross-tenant marketplace directory rather than
  // a direct visit to the tenant's own storefront URL — the platform takes
  // a commission (platform_fee) out of the payout for these.
  via_marketplace:  { type: Boolean, default: false },
  platform_fee:     { type: Number, default: 0 },
  // Paystack actually collected this money, whichever channel it arrived on.
  // POS records payment_method as the channel the customer used ('momo',
  // 'card'), which does not say whether the funds reached Paystack — a MoMo
  // transfer straight to the shop looks identical. This flag is what the
  // withdrawable balance keys off, so takings can't be missed or invented.
  paystack_settled: { type: Boolean, default: false },
  // Paid through a Paystack split — the tenant's share went straight to their
  // own subaccount and never reached the platform balance. These orders are
  // excluded from the withdrawable balance so they can't be paid out twice.
  split_settled:    { type: Boolean, default: false },
  subaccount_code:  String,
  refund_amount:    { type: Number, default: 0 },
  // Set when the order is voided: why, when and by whom.
  void_reason:      { type: String, default: '' },
  voided_at:        Date,
  voided_by:        { type: Schema.Types.ObjectId, ref: 'User' },
  discount_amount:  { type: Number, default: 0 },
  coupon_code:      String,
  shift_id:         { type: Schema.Types.ObjectId, ref: 'PosShift' },
  items:            [orderItemSchema],
  created_by:       { type: Schema.Types.ObjectId, ref: 'User' },
  // The till's own id for a sale, so a sale sent twice (a retry after a
  // dropped connection, or an offline sale sent again) is recorded once.
  client_sale_id:   String,
  // Rung up with no connection and sent later. offline_note says what the
  // till could not check at the time: stock it did not have, a price that
  // had changed, a total that differed from what was charged.
  sold_offline:     { type: Boolean, default: false },
  offline_note:     { type: String, default: '' },
}, { timestamps: true });
orderSchema.index({ tenant_id: 1, order_number: 1 }, { unique: true });
orderSchema.index({ track_token: 1 }, UNIQUE_WHEN_SET('track_token'));
orderSchema.index({ tenant_id: 1, client_sale_id: 1 }, UNIQUE_WHEN_SET('client_sale_id'));
// Lists, the dashboard, reports and the analysis all read orders newest first
// within a window, often narrowed to a branch or to what has been paid.
// _id settles ties so a page never repeats or skips an order.
orderSchema.index({ tenant_id: 1, createdAt: -1, _id: -1 });
orderSchema.index({ tenant_id: 1, branch_id: 1, createdAt: -1, _id: -1 });
orderSchema.index({ tenant_id: 1, payment_status: 1, createdAt: -1 });
orderSchema.index({ tenant_id: 1, source: 1, createdAt: -1 });

// SUPPLIER
const supplierSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:          { type: String, required: true },
  email:         String,
  phone:         String,
  address:       String,
  payment_terms: String,
  notes:         String,
  is_active:     { type: Boolean, default: true },
}, { timestamps: true });

// PURCHASE ORDER
const poItemSchema = new Schema({
  product_id:        { type: Schema.Types.ObjectId, ref: 'Product' },
  product_name:      { type: String, required: true },
  quantity_ordered:  { type: Number, required: true },
  quantity_received: { type: Number, default: 0 },
  unit_cost:         { type: Number, required: true },
  total:             { type: Number, required: true },
});

const purchaseOrderSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:      { type: Schema.Types.ObjectId, ref: 'Branch' },
  po_number:      { type: String, required: true },
  supplier_id:    { type: Schema.Types.ObjectId, ref: 'Supplier' },
  total_cost:     { type: Number, default: 0 },
  amount_paid:    { type: Number, default: 0 },
  status:         { type: String, enum: ['draft','pending_approval','approved','sent','partially_received','completed','cancelled'], default: 'draft' },
  payment_status: { type: String, enum: ['unpaid','partial','paid'], default: 'unpaid' },
  payments:       [{ amount: Number, method: String, reference: String, note: String, date: { type: Date, default: Date.now } }],
  paid_at:        Date,
  project_id:     { type: Schema.Types.ObjectId, ref: 'Project' },
  notes:          String,
  expected_date:  Date,
  items:          [poItemSchema],
  created_by:     { type: Schema.Types.ObjectId, ref: 'User' },
  approved_by:    { type: Schema.Types.ObjectId, ref: 'User' },
  approved_at:    Date,
}, { timestamps: true });
purchaseOrderSchema.index({ tenant_id: 1, po_number: 1 }, { unique: true });
purchaseOrderSchema.index({ tenant_id: 1, createdAt: -1 });
purchaseOrderSchema.index({ tenant_id: 1, status: 1 });
purchaseOrderSchema.index({ tenant_id: 1, project_id: 1 });

// ACCOUNT
const accountSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  code:        { type: String, required: true },
  name:        { type: String, required: true },
  type:        { type: String, enum: ['asset','liability','equity','revenue','expense'], required: true },
  // balance field removed — balances are computed live from journal entries (GL source of truth)
  description: String,
  is_active:   { type: Boolean, default: true },
  // Hierarchy
  parent_id:   { type: Schema.Types.ObjectId, ref: 'Account', default: null },
  level:       { type: Number, default: 1 },   // 1 = group header, 2 = sub-group, 3 = posting account
  is_group:    { type: Boolean, default: false }, // group accounts cannot be posted to directly
}, { timestamps: true });
accountSchema.index({ tenant_id: 1, code: 1 }, { unique: true });

// JOURNAL ENTRY
const journalLineSchema = new Schema({
  account_id:  { type: Schema.Types.ObjectId, ref: 'Account' },
  debit:       { type: Number, default: 0 },
  credit:      { type: Number, default: 0 },
  description: String,
});

const journalEntrySchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  reference:    { type: String, required: true },
  description:  { type: String, required: true },
  total_debit:  { type: Number, default: 0 },
  total_credit: { type: Number, default: 0 },
  source:       { type: String, enum: ['manual','sale','purchase','payroll','expense','vendor_bill','receipt','capital','investment'], default: 'manual' },
  source_id:    Schema.Types.ObjectId,
  entry_date:   { type: Date, default: Date.now },
  lines:        [journalLineSchema],
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
  // Immutability & audit
  status:       { type: String, enum: ['posted','voided'], default: 'posted' },
  voided_by:    { type: Schema.Types.ObjectId, ref: 'User' },
  voided_at:    Date,
  void_reason:  String,
}, { timestamps: true });
journalEntrySchema.index({ tenant_id: 1, reference: 1 }, { unique: true });
// Performance indexes for GL aggregation queries used by all financial reports
journalEntrySchema.index({ tenant_id: 1, status: 1, entry_date: -1 });
journalEntrySchema.index({ tenant_id: 1, 'lines.account_id': 1, status: 1 });
journalEntrySchema.index({ tenant_id: 1, source: 1, source_id: 1 });

// EXPENSE
const expenseSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:    { type: Schema.Types.ObjectId, ref: 'Branch' },
  title:        { type: String, required: true },
  category:     String,
  amount:       { type: Number, required: true },
  account_id:   { type: Schema.Types.ObjectId, ref: 'Account' },
  description:  String,
  expense_date: { type: Date, default: Date.now },
  receipt:           { file: String, mime_type: String, name: String },
  // Set when this belongs to a project, so project cost is read off the
  // records already kept rather than a parallel ledger that drifts.
  project_id:   { type: Schema.Types.ObjectId, ref: 'Project' },
  // Or to a job or a contract: what it cost to deliver that work.
  job_id:       { type: Schema.Types.ObjectId, ref: 'Job' },
  contract_id:  { type: Schema.Types.ObjectId, ref: 'Contract' },
  journal_entry_id:  { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  created_by:        { type: Schema.Types.ObjectId, ref: 'User' },
  method:            { type: String, enum: ['cash', 'mobile_money', 'bank_transfer', 'card', 'cheque'] },
  approved_by:       { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
expenseSchema.index({ tenant_id: 1, expense_date: -1 });
expenseSchema.index({ tenant_id: 1, branch_id: 1, expense_date: -1 });
expenseSchema.index({ tenant_id: 1, project_id: 1 });
expenseSchema.index({ tenant_id: 1, job_id: 1 }, { sparse: true });
expenseSchema.index({ tenant_id: 1, contract_id: 1 }, { sparse: true });

// EXPENSE REQUEST — an expense a manager recorded, waiting for the owner or
// accountant. It only becomes an Expense (and so reaches reports, the
// dashboard and the ledger) once approved, so nothing that totals expenses
// has to know about pending ones.
const expenseRequestSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:    { type: Schema.Types.ObjectId, ref: 'Branch' },
  title:        { type: String, required: true, maxlength: 200 },
  category:     { type: String, default: 'other' },
  amount:       { type: Number, required: true },
  description:  { type: String, maxlength: 2000 },
  expense_date: { type: Date, default: Date.now },
  method:       { type: String, enum: ['cash', 'mobile_money', 'bank_transfer', 'card', 'cheque'], default: 'cash' },
  receipt:      { file: String, mime_type: String, name: String },
  // The work it is for, carried onto the expense once approved.
  project_id:   { type: Schema.Types.ObjectId, ref: 'Project' },
  job_id:       { type: Schema.Types.ObjectId, ref: 'Job' },
  contract_id:  { type: Schema.Types.ObjectId, ref: 'Contract' },
  status:       { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  created_by:   { type: Schema.Types.ObjectId, ref: 'User', required: true },
  created_by_name: String,
  reviewed_by:  { type: Schema.Types.ObjectId, ref: 'User' },
  reviewed_by_name: String,
  reviewed_at:  Date,
  review_note:  { type: String, maxlength: 500 },
  expense_id:   { type: Schema.Types.ObjectId, ref: 'Expense' },
}, { timestamps: true });
expenseRequestSchema.index({ tenant_id: 1, status: 1, createdAt: -1 });

// DEPARTMENT
const departmentSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:        { type: String, required: true },
  description: String,
}, { timestamps: true });
departmentSchema.index({ tenant_id: 1, name: 1 }, { unique: true });

// EMPLOYEE
const employeeSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:     { type: Schema.Types.ObjectId, ref: 'Branch' },
  user_id:       { type: Schema.Types.ObjectId, ref: 'User' },
  manager_id:    { type: Schema.Types.ObjectId, ref: 'Employee' },
  employee_code: { type: String, required: true },
  name:          { type: String, required: true },
  email:         String,
  phone:         String,
  department_id: { type: Schema.Types.ObjectId, ref: 'Department' },
  job_title:     String,
  gross_salary:  { type: Number, required: true, default: 0 },
  // What an hour of this person's time costs a project. Left at zero it is
  // derived from the monthly salary, which is right for salaried staff; set it
  // directly for day labour and subcontracted trades, whose cost has nothing
  // to do with a monthly figure.
  hourly_rate:   { type: Number, default: 0, min: 0 },
  start_date:    Date,
  end_date:      Date,
  termination_reason: String,
  // Set when a termination is reversed; the audit log keeps the full story.
  reinstated_at: Date,
  reinstatement_reason: String,
  status:        { type: String, enum: ['active','on_leave','terminated'], default: 'active' },
  // Legacy annual/sick fields — superseded by leave_entitlements below, kept
  // for backward compatibility (used as a fallback when an employee has no
  // leave_entitlements entry yet for 'annual'/'sick').
  annual_leave_entitlement: { type: Number, default: 21 },
  sick_leave_entitlement:   { type: Number, default: 10 },
  leave_balances: {
    annual_used: { type: Number, default: 0 },
    sick_used:   { type: Number, default: 0 },
  },
  // Per leave-type entitlement + usage (one entry per LeaveType.code this
  // employee has taken or been granted a specific allowance for).
  leave_entitlements: [{
    code:            String,
    entitlement_days:{ type: Number, default: 0 },
    used_days:       { type: Number, default: 0 },
  }],
  // Personal
  photo:            String, // base64
  date_of_birth:    Date,
  gender:           { type: String, enum: ['male','female','other'] },
  nationality:      String,
  marital_status:   { type: String, enum: ['single','married','divorced','widowed'] },
  national_id:      String,
  address:          String,
  employment_type:  { type: String, enum: ['full_time','part_time','contract','intern'], default: 'full_time' },
  // Statutory (Ghana) — required for SSNIT & GRA PAYE filing
  ssnit_number:     String,
  tin:              String, // Tax Identification Number
  // Payment / bank details — how the employee is paid
  payment_method:   { type: String, enum: ['bank','momo','cash'], default: 'bank' },
  bank_name:        String,
  bank_account_name:String,
  bank_account_number: String,
  bank_branch:      String,
  momo_number:      String,
  // Emergency contact
  emergency_name:   String,
  emergency_phone:  String,
  emergency_relation: String,
  // Documents (base64)
  documents: [{
    name:      String,
    type:      String, // id_card, passport, certificate, contract, other
    file:      String, // base64
    mime_type: String,
    uploaded_at: { type: Date, default: Date.now },
  }],
}, { timestamps: true });
employeeSchema.index({ tenant_id: 1, employee_code: 1 }, { unique: true });
// "Which employee is the person signed in?" is asked on many pages.
employeeSchema.index({ tenant_id: 1, user_id: 1 });
employeeSchema.index({ tenant_id: 1, status: 1 });

// EMPLOYEE LOAN / SALARY ADVANCE
const employeeLoanSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:   { type: Schema.Types.ObjectId, ref: 'Branch' },
  employee_id: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  type:        { type: String, enum: ['loan', 'advance'], default: 'loan' },
  reason:      String,
  principal:         { type: Number, required: true }, // original amount disbursed
  balance:           { type: Number, required: true }, // amount still owed
  monthly_deduction: { type: Number, required: true }, // installment taken from each pay run
  status:      { type: String, enum: ['active', 'completed', 'cancelled'], default: 'active' },
  disbursed_date: { type: Date, default: Date.now },
  repayments: [{
    month:          Number,
    year:           Number,
    amount:         Number,
    payroll_run_id: { type: Schema.Types.ObjectId, ref: 'PayrollRun' },
    date:           { type: Date, default: Date.now },
  }],
  created_by:  { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
employeeLoanSchema.index({ tenant_id: 1, employee_id: 1, status: 1 });

// ATTENDANCE
const attendanceSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:   { type: Schema.Types.ObjectId, ref: 'Branch' },
  employee_id: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  date:        { type: Date, required: true },
  status:      { type: String, enum: ['present','absent','half_day','leave','holiday'], default: 'present' },
  clock_in:       Date,
  clock_out:      Date,
  hours_worked:   Number, // computed from clock_in/clock_out
  overtime_hours: Number, // hours_worked beyond the tenant's standard_hours_per_day
  notes:       String,
}, { timestamps: true });
attendanceSchema.index({ tenant_id: 1, employee_id: 1, date: 1 }, { unique: true });

// LEAVE TYPE — tenant-configurable leave categories with their own entitlement
const leaveTypeSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:          { type: String, required: true },
  code:          { type: String, required: true }, // slug, e.g. 'maternity'
  default_days:  { type: Number, default: 0 },      // standard entitlement per employee per year
  paid:          { type: Boolean, default: true },
  is_active:     { type: Boolean, default: true },
  created_by:    { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
leaveTypeSchema.index({ tenant_id: 1, code: 1 }, { unique: true });

// PUBLIC HOLIDAY — excluded from leave-day counts and attendance expectations
const publicHolidaySchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:          { type: String, required: true },
  date:          { type: Date, required: true },
  is_recurring:  { type: Boolean, default: false }, // repeats on this month/day every year
  created_by:    { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
publicHolidaySchema.index({ tenant_id: 1, date: 1 });

// LEAVE REQUEST
const leaveRequestSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:   { type: Schema.Types.ObjectId, ref: 'Branch' },
  employee_id: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  leave_type:  { type: String, default: 'annual' },
  start_date:  { type: Date, required: true },
  end_date:    { type: Date, required: true },
  reason:      String,
  status:      { type: String, enum: ['pending','approved','rejected','cancelled'], default: 'pending' },
  reviewed_by: { type: Schema.Types.ObjectId, ref: 'User' },
  cancelled_by: { type: Schema.Types.ObjectId, ref: 'User' },
  cancel_reason: String,
}, { timestamps: true });
leaveRequestSchema.index({ tenant_id: 1, status: 1, start_date: 1 });

// PERFORMANCE APPRAISAL — simple periodic rating + comments
// Fixed set of standard rating competencies — not tenant-configurable.
const APPRAISAL_CATEGORIES = [
  'Job Knowledge',
  'Quality of Work',
  'Productivity',
  'Communication',
  'Teamwork',
  'Initiative & Problem-Solving',
  'Punctuality & Attendance',
];

const appraisalCategoryRatingSchema = new Schema({
  category: { type: String, required: true, enum: APPRAISAL_CATEGORIES },
  rating:   { type: Number, required: true, min: 1, max: 5 },
}, { _id: false });

const appraisalSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:    { type: Schema.Types.ObjectId, ref: 'Branch' },
  employee_id:  { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  reviewer_id:  { type: Schema.Types.ObjectId, ref: 'User' },
  period_start: { type: Date, required: true },
  period_end:   { type: Date, required: true },
  category_ratings: {
    type: [appraisalCategoryRatingSchema],
    validate: {
      validator: (v) => v.length === APPRAISAL_CATEGORIES.length,
      message: `category_ratings must include a rating for every one of the ${APPRAISAL_CATEGORIES.length} standard categories.`,
    },
  },
  overall_rating: { type: Number, min: 1, max: 5 }, // computed average of category_ratings
  strengths:             String,
  areas_for_improvement: String,
  goals_next_period:     String,
  status:            { type: String, enum: ['draft','submitted','acknowledged'], default: 'draft' },
  employee_comments: String,
  submitted_at:      Date,
  acknowledged_at:   Date,
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
appraisalSchema.index({ tenant_id: 1, employee_id: 1, createdAt: -1 });

// PAYROLL RUN
const payrollRunSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:    { type: Schema.Types.ObjectId, ref: 'Branch' },
  employee_id:  { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  month:        { type: Number, required: true },
  year:         { type: Number, required: true },
  gross_salary: { type: Number, required: true },
  allowances:   { type: Number, default: 0 },
  // `pensionable` marks an allowance the employer treats as attracting pension.
  // Most do not — SSNIT is on basic salary — so it is off unless said otherwise.
  allowance_lines: [{ name: String, amount: Number, pensionable: { type: Boolean, default: false } }],
  deductions:   { type: Number, default: 0 },
  deduction_lines: [{ name: String, amount: Number, loan_id: { type: Schema.Types.ObjectId, ref: 'EmployeeLoan' } }],
  // Set only when this run covers a partial period (mid-month joiner/leaver).
  proration: {
    worked_days:       Number,
    total_days:        Number,
    full_gross_salary: Number, // the employee's normal (unprorated) monthly salary
  },
  paye:         { type: Number, default: 0 },
  ssnit_employee: { type: Number, default: 0 },
  ssnit_employer: { type: Number, default: 0 },
  // The same pension money seen as remittances rather than as contributions:
  // Tier 1 goes to SSNIT, Tier 2 to the employer's private trustee. Stored per
  // payslip rather than derived later, because the rates that produced them can
  // change and a payslip must keep meaning what it meant when it was issued.
  ssnit_tier1:  { type: Number, default: 0 },
  ssnit_tier2:  { type: Number, default: 0 },
  // Tier 3, the voluntary provident fund. Both sides go to the scheme; only the
  // employee's half comes off the payslip.
  tier3_employee: { type: Number, default: 0 },
  tier3_employer: { type: Number, default: 0 },
  // What pension was charged on: basic pay plus any pensionable allowance.
  // Stored so a payslip can show it and nobody has to reconstruct it from a
  // rate that may since have changed.
  pensionable_base: { type: Number, default: 0 },
  net_salary:   { type: Number, required: true },
  status:       { type: String, enum: ['draft','submitted','approved','paid'], default: 'submitted' },
  approved_by:  { type: Schema.Types.ObjectId, ref: 'User' },
  batch_id:     { type: Schema.Types.ObjectId, ref: 'PayrollBatch' },
}, { timestamps: true });
payrollRunSchema.index({ tenant_id: 1, employee_id: 1, month: 1, year: 1 }, { unique: true });
payrollRunSchema.index({ tenant_id: 1, status: 1, year: -1, month: -1 });

// PAYROLL BATCH — one pay run for a period grouping all employees' payslips
const payrollBatchSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:    { type: Schema.Types.ObjectId, ref: 'Branch' },
  month:        { type: Number, required: true },
  year:         { type: Number, required: true },
  label:        String, // e.g. "January 2025"
  status:       { type: String, enum: ['draft','approved','paid'], default: 'draft' },
  employee_count:       { type: Number, default: 0 },
  total_gross:          { type: Number, default: 0 },
  total_allowances:     { type: Number, default: 0 },
  total_deductions:     { type: Number, default: 0 },
  total_paye:           { type: Number, default: 0 },
  total_ssnit_employee: { type: Number, default: 0 },
  total_ssnit_employer: { type: Number, default: 0 },
  // What has to be paid to each institution for this period.
  total_ssnit_tier1:    { type: Number, default: 0 },
  total_ssnit_tier2:    { type: Number, default: 0 },
  total_tier3_employee: { type: Number, default: 0 },
  total_tier3_employer: { type: Number, default: 0 },
  total_net:            { type: Number, default: 0 },
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
  approved_by:  { type: Schema.Types.ObjectId, ref: 'User' },
  approved_at:  Date,
  paid_at:      Date,
  journal_entry_id: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
}, { timestamps: true });
payrollBatchSchema.index({ tenant_id: 1, year: -1, month: -1 });

// CARD AUTHORIZATION
const cardAuthorizationSchema = new Schema({
  tenant_id:          { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  user_id:            { type: Schema.Types.ObjectId, ref: 'User', required: true },
  authorization_code: { type: String, required: true },
  card_type:          String,
  last4:              String,
  exp_month:          String,
  exp_year:           String,
  bank:               String,
  email:              String,
  is_active:          { type: Boolean, default: true },
}, { timestamps: true });

// BILLING TRANSACTION
const billingTransactionSchema = new Schema({
  tenant_id:         { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  plan:              { type: String, enum: ['starter','pro','enterprise','custom'], required: true },
  subscription_type: { type: String, enum: ['plan','custom'], default: 'plan' },
  modules:           { type: [String], default: [] },
  addons:            { type: [String], default: [] },
  removed_features:  { type: [String], default: [] },
  discount_pct:      { type: Number, default: 0 },
  amount:          { type: Number, required: true },
  currency:        { type: String, default: 'USD' },
  status:          { type: String, enum: ['pending','success','failed'], default: 'pending' },
  payment_ref:     String,
  payment_method:  String,
  duration_days:   { type: Number, default: 30 },
  expires_at:      Date,
  initiated_by:    { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
billingTransactionSchema.index({ tenant_id: 1, createdAt: -1 });

// PAYMENT LOG
const paymentLogSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant' },
  // 'received' = money taken by hand outside the till or store (a service
  // paid in cash, a deposit), recorded on the Payments page.
  source:         { type: String, enum: ['storefront','pos','internal_order','purchase_order','payroll','received'], required: true },
  reference:      { type: String, required: true },
  amount:         { type: Number, required: true },
  currency:       { type: String, default: 'GHS' },
  method:         { type: String, enum: ['paystack','cash','mobile_money','bank_transfer','card','cheque','manual'], default: 'manual' },
  status:         { type: String, enum: ['success','failed','pending','refunded','voided'], default: 'success' },
  payer_name:     String,
  payer_email:    String,
  description:    String,
  source_id:      { type: Schema.Types.ObjectId },  // order_id, po_id, payroll_id etc
  recorded_by:    { type: Schema.Types.ObjectId, ref: 'User' },
  // Hand-recorded money ('received') only:
  branch_id:      { type: Schema.Types.ObjectId, ref: 'Branch' },
  kind:           { type: String, enum: ['sale', 'service', 'deposit', 'other'] },
  payer_phone:    String,
  received_at:    Date,
  recorded_by_name: String,
  journal_entry_id: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  voided_at:      Date,
  voided_by:      { type: Schema.Types.ObjectId, ref: 'User' },
  void_reason:    String,
}, { timestamps: true });
paymentLogSchema.index({ tenant_id: 1, createdAt: -1 });
paymentLogSchema.index({ reference: 1 });

// PLATFORM SETTINGS
const platformSettingsSchema = new Schema({
  // Subscription plans
  trial_days:   { type: Number, default: 14 },
  grace_days:   { type: Number, default: 7 },
  auto_renew_default: { type: Boolean, default: true },
  currency:     { type: String, default: 'GHS' },
  plans:        { type: Schema.Types.Mixed, default: {
    starter:    { price: 29,  max_branches: 1,   max_users: 5   },
    pro:        { price: 79,  max_branches: 5,   max_users: 20  },
    enterprise: { price: 199, max_branches: 999, max_users: 999 },
  }},
  // Platform identity
  platform_name:  { type: String, default: 'GEMS' },
  support_email:  { type: String, default: 'support@gthink.com' },
  // Where the public website's texts go, and the number it shows for calls,
  // texts and WhatsApp. Empty until set: the website then offers email only.
  support_phone:  { type: String, default: '' },
  platform_logo:  { type: String, default: '' },
  // Payment gateway
  paystack_public_key:  { type: String, default: '' },
  paystack_secret_key:  { type: String, default: '' },
  paystack_webhook_url: { type: String, default: '' },
  paystack_virtual_terminal_code: { type: String, default: '' },
  paystack_terminal_whatsapp:     { type: String, default: '' },
  // Alerts
  trial_warning_days:   { type: Number, default: 3 },
  expiry_alert_days:    { type: Number, default: 7 },
  // Audit & data retention
  audit_retention_days: { type: Number, default: 90 },
  // Marketplace: platform commission (%) deducted from the tenant payout
  // for orders placed via the cross-tenant marketplace directory.
  marketplace_commission_pct: { type: Number, default: 5 },
  // SMS resold to tenants in prepaid bundles. Price is what the tenant pays;
  // the platform's margin is that price less what the SMS gateway charges.
  sms_bundles: { type: Schema.Types.Mixed, default: [
    { label: 'Starter',  credits: 100,  price: 15 },
    { label: 'Business', credits: 500,  price: 65 },
    { label: 'Bulk',     credits: 2000, price: 230 },
  ]},
  sms_sender_id: { type: String, default: 'GEMS' },
  // mNotify account the platform buys SMS through and resells from. Treated as
  // a secret: masked on read, only overwritten when a real value is sent.
  mnotify_api_key: { type: String, default: '' },
  // Gthink Service API key (gth_live_… or gth_test_…). Once set, every text and
  // every email GEMS sends itself goes through Gthink. Masked like the others.
  gthink_api_key: { type: String, default: '' },
  // Whether the demo account picker is shown on the public login page.
  // Off by default — only a platform admin should turn this on for demos.
  show_demo_accounts: { type: Boolean, default: false },
  // Feature flags per plan
  feature_flags: { type: Schema.Types.Mixed, default: {
    starter:    { pos: true, crm: false, accounting: false, hr: false, procurement: false, reports: false, storefront: true, projects: false },
    pro:        { pos: true, crm: true,  accounting: true,  hr: true,  procurement: true,  reports: true,  storefront: true, projects: true },
    enterprise: { pos: true, crm: true,  accounting: true,  hr: true,  procurement: true,  reports: true,  storefront: true, projects: true },
  }},
}, { timestamps: true });

// CUSTOM ROLE
const roleSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:        { type: String, required: true },
  permissions: { type: [String], default: [] },
  is_active:   { type: Boolean, default: true },
}, { timestamps: true });
roleSchema.index({ tenant_id: 1, name: 1 }, { unique: true });

// AUDIT LOG
// NOTIFICATION — one row per person per event, so each person has their own
// read state. Who gets which event is decided in services/staffNotifyService.
const notificationSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant' },
  user_id:    { type: Schema.Types.ObjectId, ref: 'User', required: true },
  branch_id:  { type: Schema.Types.ObjectId, ref: 'Branch' },
  event:      { type: String, required: true },   // e.g. task_assigned, low_stock
  category:   { type: String, required: true },   // sales, stock, procurement, hr, work
  title:      { type: String, required: true },
  message:    { type: String, default: '' },
  link:       { type: String, default: '' },
  actor_name: String,
  read_at:    Date,
}, { timestamps: true });
notificationSchema.index({ user_id: 1, createdAt: -1 });
notificationSchema.index({ user_id: 1, read_at: 1 });
// Old notifications are cleared after 180 days.
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 86400 });

const auditLogSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant' },
  branch_id:   { type: Schema.Types.ObjectId, ref: 'Branch' },
  user_id:     { type: Schema.Types.ObjectId, ref: 'User' },
  user_name:   String,
  user_email:  String,
  user_role:   String,
  action:      { type: String, required: true }, // e.g. LOGIN, CREATE_ORDER, UPDATE_PRODUCT
  module:      { type: String, required: true }, // e.g. auth, orders, inventory
  description: { type: String, required: true }, // human readable
  metadata:    { type: Schema.Types.Mixed },      // extra data e.g. { order_number, total }
  ip:          String,
  user_agent:  String,                            // raw browser/device user-agent
  device:      String,                            // parsed label e.g. "Chrome on Windows · Desktop"
  status:      { type: String, enum: ['success','failed'], default: 'success' },
}, { timestamps: true });
auditLogSchema.index({ tenant_id: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: -1 });

// STORAGE LOCATION (shelf / zone / bin / warehouse area)
const storageLocationSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:   { type: Schema.Types.ObjectId, ref: 'Branch' },
  name:        { type: String, required: true },
  code:        { type: String },
  type:        { type: String, enum: ['warehouse','zone','shelf','bin','room','other'], default: 'shelf' },
  description: String,
  is_active:   { type: Boolean, default: true },
}, { timestamps: true });
storageLocationSchema.index({ tenant_id: 1, code: 1 }, UNIQUE_WHEN_SET('code'));

// ASSET CATEGORY
const assetCategorySchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:        { type: String, required: true },
  description: String,
}, { timestamps: true });
assetCategorySchema.index({ tenant_id: 1, name: 1 }, { unique: true });

// ASSET
const assetSchema = new Schema({
  tenant_id:       { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:       { type: Schema.Types.ObjectId, ref: 'Branch' },
  asset_code:      { type: String, required: true },
  name:            { type: String, required: true },
  category_id:     { type: Schema.Types.ObjectId, ref: 'AssetCategory' },
  description:     String,
  purchase_date:   Date,
  purchase_value:  { type: Number, default: 0 },
  // How it was paid for: from Cash & Bank, on credit (Payables), or already
  // owned / paid by the owner (capital). Unset on older assets means cash.
  paid_with:       { type: String, enum: ['cash', 'credit', 'owner'] },
  current_value:   { type: Number, default: 0 },
  condition:       { type: String, enum: ['excellent','good','fair','poor','disposed'], default: 'good' },
  status:          { type: String, enum: ['active','under_repair','disposed','lost'], default: 'active' },
  assigned_to:     { type: Schema.Types.ObjectId, ref: 'Employee' },
  location_id:     { type: Schema.Types.ObjectId, ref: 'StorageLocation' },
  serial_number:   String,
  warranty_expiry: Date,
  notes:           String,
  images:          [String],
  created_by:      { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
assetSchema.index({ tenant_id: 1, asset_code: 1 }, { unique: true });

// ASSET LOG (maintenance / repair / transfer history)
const assetLogSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  asset_id:      { type: Schema.Types.ObjectId, ref: 'Asset', required: true },
  type:          { type: String, enum: ['maintenance','repair','transfer','condition_change','disposal','note'], required: true },
  notes:         { type: String, required: true },
  cost:          { type: Number, default: 0 },
  from_location: { type: Schema.Types.ObjectId, ref: 'StorageLocation' },
  to_location:   { type: Schema.Types.ObjectId, ref: 'StorageLocation' },
  from_employee: { type: Schema.Types.ObjectId, ref: 'Employee' },
  to_employee:   { type: Schema.Types.ObjectId, ref: 'Employee' },
  created_by:    { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
assetLogSchema.index({ tenant_id: 1, asset_id: 1, createdAt: -1 });

// CHAT CONVERSATION
const chatConversationSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  opened_by:   { type: Schema.Types.ObjectId, ref: 'User', required: true },
  subject:     { type: String, default: 'Support Request' },
  status:      { type: String, enum: ['open','resolved'], default: 'open' },
  last_message_at: { type: Date, default: Date.now },
  unread_admin: { type: Number, default: 0 }, // unread count for platform admin
  unread_tenant:{ type: Number, default: 0 }, // unread count for tenant user
}, { timestamps: true });

// CHAT MESSAGE
const chatMessageSchema = new Schema({
  conversation_id: { type: Schema.Types.ObjectId, ref: 'ChatConversation', required: true },
  tenant_id:       { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  sender_id:       { type: Schema.Types.ObjectId, ref: 'User', required: true },
  sender_role:     { type: String, enum: ['tenant','admin'], required: true },
  message:         { type: String, required: true },
  read:            { type: Boolean, default: false },
}, { timestamps: true });
chatMessageSchema.index({ conversation_id: 1, createdAt: 1 });
const cartItemSchema = new Schema({
  // Which one of it. Empty for anything sold one way, which is most things.
  // Carried on the line rather than looked up later, because a shop that stops
  // stocking navy mediums next month must not thereby change what an invoice
  // from today says was sold.
  variant_key:   { type: String, default: '' },
  variant_label: { type: String, default: '' },

  product_id:          { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  product_name:        String,
  price:               Number,
  quantity:            { type: Number, required: true, min: 1 },
  images:              [String],
  category_name:       String,
  stock_qty:           Number,
  low_stock_threshold: Number,
  sku:                 String,
  branch_id:           { type: Schema.Types.ObjectId, ref: 'Branch' },
  branch_name:         String,
  branch_slug:         String,
  item_type:           { type: String, enum: ['product', 'service', 'bundle'], default: 'product' },
  unit_type:           String,
  duration:            Number,
});

const cartSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:  { type: Schema.Types.ObjectId, ref: 'Branch' },
  cart_id:    { type: String, required: true, unique: true },
  items:      [cartItemSchema],
  expires_at: { type: Date, default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
}, { timestamps: true });

// TAX RATE
const taxRateSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:       { type: String, required: true },
  rate:       { type: Number, required: true },
  applies_to: { type: String, enum: ['sales','purchases','both'], default: 'both' },
  is_active:  { type: Boolean, default: true },
}, { timestamps: true });

// INVOICE
const invoicePaymentSchema = new Schema({
  date:      { type: Date, default: Date.now },
  amount:    { type: Number, required: true },
  method:    { type: String, enum: ['cash','card','mobile_money','bank_transfer','paystack','manual'], default: 'cash' },
  reference: String,
  note:      String,
});

const invoiceLineSchema = new Schema({
  description: { type: String, required: true },
  quantity:    { type: Number, required: true, default: 1 },
  unit_price:  { type: Number, required: true },
  tax_rate:    { type: Number, default: 0 },   // % e.g. 15
  total:       { type: Number, required: true },
});

const invoiceSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:      { type: Schema.Types.ObjectId, ref: 'Branch' },
  invoice_number: { type: String, required: true },
  customer_id:    { type: Schema.Types.ObjectId, ref: 'Customer' },
  customer_name:  { type: String, required: true },
  customer_email: String,
  customer_phone: String,
  issue_date:     { type: Date, default: Date.now },
  due_date:       { type: Date, required: true },
  lines:          [invoiceLineSchema],
  subtotal:       { type: Number, default: 0 },
  tax_amount:     { type: Number, default: 0 },
  total:          { type: Number, default: 0 },
  amount_paid:    { type: Number, default: 0 },
  amount_due:     { type: Number, default: 0 },
  payments:       [invoicePaymentSchema],
  status:         { type: String, enum: ['draft','sent','partially_paid','paid','overdue','void'], default: 'draft' },
  overdue_alerted: { type: Boolean, default: false, select: false },   // staff told it is overdue
  notes:          String,
  order_id:       { type: Schema.Types.ObjectId, ref: 'Order' },
  project_id:     { type: Schema.Types.ObjectId, ref: 'Project' },
  quote_id:       { type: Schema.Types.ObjectId, ref: 'Quote', default: null },   // the quote it was made from
  recurring_id:   { type: Schema.Types.ObjectId, ref: 'RecurringInvoice', default: null },
  // The customer's private link to see the invoice, made the first time it is shared.
  public_token:   { type: String, default: undefined, select: false },
  // Payment reminders to the customer: each scheduled step once ('before', 'after:7'), and any sent by hand.
  reminders_paused: { type: Boolean, default: false },
  reminder_log:   [{ _id: false, step: String, at: Date, channel: String, sent: Boolean, reason: String, by_name: String }],
  // Progress billing. Construction valuations are cumulative — the gross value
  // of work certified in this application, before the client's retention is
  // withheld. `total` is what is actually due, i.e. work_value less retention.
  work_value:       { type: Number, default: 0 },
  retention_amount: { type: Number, default: 0 },
  // An invoice that bills back retention held on earlier applications, rather
  // than certifying new work. Carries no work_value of its own.
  is_retention_release: { type: Boolean, default: false },
  journal_entry_id: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  created_by:     { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
invoiceSchema.index({ tenant_id: 1, invoice_number: 1 }, { unique: true });
invoiceSchema.index({ tenant_id: 1, status: 1, issue_date: -1 });
invoiceSchema.index({ tenant_id: 1, project_id: 1 });
invoiceSchema.index({ public_token: 1 }, { unique: true, partialFilterExpression: { public_token: { $type: 'string' } } });
invoiceSchema.index({ tenant_id: 1, customer_id: 1, issue_date: 1 });
// The overdue reminder looks across every business at once.
invoiceSchema.index({ status: 1, due_date: 1 });

// CREDIT NOTE
const creditNoteSchema = new Schema({
  tenant_id:         { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:         { type: Schema.Types.ObjectId, ref: 'Branch' },
  credit_note_number:{ type: String, required: true },
  invoice_id:        { type: Schema.Types.ObjectId, ref: 'Invoice', required: true },
  customer_id:       { type: Schema.Types.ObjectId, ref: 'Customer' },
  customer_name:     { type: String, required: true },
  amount:            { type: Number, required: true },
  reason:            { type: String, required: true },
  status:            { type: String, enum: ['draft','applied','void'], default: 'draft' },
  created_by:        { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
creditNoteSchema.index({ tenant_id: 1, credit_note_number: 1 }, { unique: true });

// ACCOUNTING PERIOD
const accountingPeriodSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:       { type: String, required: true },       // e.g. 'January 2025', 'FY 2025'
  type:       { type: String, enum: ['month','year'], default: 'month' },
  start_date: { type: Date, required: true },
  end_date:   { type: Date, required: true },
  status:     { type: String, enum: ['open','closed'], default: 'open' },
  closed_by:  { type: Schema.Types.ObjectId, ref: 'User' },
  closed_at:  Date,
}, { timestamps: true });
accountingPeriodSchema.index({ tenant_id: 1, start_date: 1 }, { unique: true });

const vendorBillLineSchema = new Schema({
  description: String,
  quantity:    { type: Number, default: 1 },
  unit_price:  { type: Number, default: 0 },
  tax_rate:    { type: Number, default: 0 },
  total:       { type: Number, default: 0 },
}, { _id: false });

const vendorBillPaymentSchema = new Schema({
  amount:    { type: Number, required: true },
  method:    { type: String, default: 'bank_transfer' },
  reference: String,
  note:      String,
  date:      { type: Date, default: Date.now },
}, { _id: true });

const vendorBillSchema = new Schema({
  tenant_id:        { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:        { type: Schema.Types.ObjectId, ref: 'Branch' },
  bill_number:      { type: String, required: true },
  vendor_name:      { type: String, required: true },
  supplier_id:      { type: Schema.Types.ObjectId, ref: 'Supplier' },
  issue_date:       { type: Date, default: Date.now },
  due_date:         { type: Date, required: true },
  lines:            [vendorBillLineSchema],
  subtotal:         { type: Number, default: 0 },
  tax_amount:       { type: Number, default: 0 },
  total:            { type: Number, default: 0 },
  amount_paid:      { type: Number, default: 0 },
  amount_due:       { type: Number, default: 0 },
  expense_account_id: { type: Schema.Types.ObjectId, ref: 'Account' },
  journal_entry_id: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  payments:         [vendorBillPaymentSchema],
  status:           { type: String, enum: ['draft','posted','partially_paid','paid','void'], default: 'draft' },
  notes:            String,
  created_by:       { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
vendorBillSchema.index({ tenant_id: 1, bill_number: 1 }, { unique: true });
vendorBillSchema.index({ tenant_id: 1, status: 1, issue_date: -1 });

const bankReconLineSchema = new Schema({
  line_id:       String,
  date:          String,
  description:   String,
  amount:        Number,
  matched_gl_id: String,
  matched:       { type: Boolean, default: false },
}, { _id: true });

const bankReconGlLineSchema = new Schema({
  gl_line_id:           String,
  entry_id:             String,
  date:                 String,
  reference:            String,
  description:          String,
  source:               String,
  amount:               Number,
  matched:              { type: Boolean, default: false },
  matched_bank_line_id: String,
}, { _id: true });

const bankReconMatchedPairSchema = new Schema({
  bank_line_id:     String,
  gl_line_id:       String,
  bank_date:        String,
  bank_description: String,
  bank_amount:      Number,
  gl_date:          String,
  gl_reference:     String,
  gl_description:   String,
  gl_amount:        Number,
  match_score:      Number,
}, { _id: false });

const bankReconciliationSchema = new Schema({
  tenant_id:         { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  account_id:        { type: Schema.Types.ObjectId, ref: 'Account', required: true },
  statement_date:    { type: Date, required: true },
  period_from:       Date,
  period_to:         Date,
  opening_balance:   { type: Number, default: null },
  closing_balance:   { type: Number, default: null },
  bank_total:        { type: Number, default: null },
  gl_period_total:   { type: Number, default: null },
  bank_line_count:   { type: Number, default: null },
  gl_line_count:     { type: Number, default: null },
  matched_count:     { type: Number, default: null },
  match_rate:        { type: Number, default: null },
  period_difference: { type: Number, default: null },
  bank_lines:        [bankReconLineSchema],
  gl_lines:          [bankReconGlLineSchema],
  matched_pairs:     [bankReconMatchedPairSchema],
  status:            { type: String, enum: ['draft','completed'], default: 'draft' },
  completed_by:      { type: Schema.Types.ObjectId, ref: 'User' },
  completed_at:      Date,
  notes:             String,
}, { timestamps: true });

// BUDGET
const budgetSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  category:   { type: String, required: true },
  period:     { type: String, required: true }, // e.g. '2024-01', '2024' for annual
  period_type:{ type: String, enum: ['monthly','annual'], default: 'monthly' },
  amount:     { type: Number, required: true },
}, { timestamps: true });
budgetSchema.index({ tenant_id: 1, category: 1, period: 1 }, { unique: true });

// POS SHIFT
const posShiftSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:      { type: Schema.Types.ObjectId, ref: 'Branch' },
  shift_number:   { type: String, required: true },
  cashier_name:   String,
  opened_by:      { type: Schema.Types.ObjectId, ref: 'User', required: true },
  closed_by:      { type: Schema.Types.ObjectId, ref: 'User' },
  status:         { type: String, enum: ['open', 'closed'], default: 'open' },
  opened_at:      { type: Date, default: Date.now },
  closed_at:      Date,
  opening_float:  { type: Number, default: 0 },
  expected_cash:  { type: Number, default: 0 },
  actual_cash:    { type: Number, default: 0 },
  cash_variance:  { type: Number, default: 0 },
  sales_count:    { type: Number, default: 0 },
  sales_total:    { type: Number, default: 0 },
  refunds_total:  { type: Number, default: 0 },
  card_total:     { type: Number, default: 0 },
  momo_total:     { type: Number, default: 0 },
  notes:          String,
}, { timestamps: true });
posShiftSchema.index({ tenant_id: 1, opened_by: 1, status: 1 });

// POS CUSTOMER DISPLAY (one active session per branch)
const posCustomerDisplaySchema = new Schema({
  tenant_id:          { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:          { type: Schema.Types.ObjectId, ref: 'Branch' },
  branch_key:         { type: String, required: true, default: 'default' },
  order_id:           { type: Schema.Types.ObjectId, ref: 'Order', required: true },
  order_number:       String,
  customer_name:      String,
  amount:             Number,
  authorization_url:  String,
  reference:          String,
  payment_method:     String,
  published_by:       { type: Schema.Types.ObjectId, ref: 'User' },
  published_at:       Date,
  expires_at:         Date,
  status:             { type: String, enum: ['active', 'cleared', 'expired'], default: 'active' },
  paid_flash: {
    order_id:       { type: Schema.Types.ObjectId, ref: 'Order' },
    order_number:   String,
    customer_name:  String,
    amount:         Number,
    at:             Date,
  },
}, { timestamps: true });
posCustomerDisplaySchema.index({ tenant_id: 1, branch_key: 1 }, { unique: true });

// STOREFRONT CUSTOMER
const storeCustomerSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:          { type: String, required: true },
  email:         { type: String, required: true, lowercase: true, trim: true },
  password_hash: { type: String, default: '' },
  phone:         String,
  google_id:     { type: String, sparse: true },
  avatar:        String,
  auth_provider: { type: String, enum: ['local', 'google'], default: 'local' },
}, { timestamps: true });
storeCustomerSchema.index({ tenant_id: 1, email: 1 }, { unique: true });

// SMS PURCHASE — a tenant buying a prepaid credit bundle from the platform.
const smsPurchaseSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  credits:        { type: Number, required: true },
  amount:         { type: Number, required: true },
  currency:       { type: String, default: 'GHS' },
  bundle_label:   String,
  status:         { type: String, enum: ['pending', 'success', 'failed'], default: 'pending' },
  reference:      { type: String, required: true },
  payment_ref:    String,
  payment_method: String,
  initiated_by:   { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
smsPurchaseSchema.index({ tenant_id: 1, createdAt: -1 });
smsPurchaseSchema.index({ reference: 1 }, { unique: true });

// SMS TEMPLATE — a tenant's override of a built-in message.
//
// Only customised templates are stored; anything absent falls back to the
// built-in default in smsService, so new templates ship without a migration.
const smsTemplateSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  key:        { type: String, required: true },
  body:       { type: String, required: true },
  enabled:    { type: Boolean, default: true },
  updated_by: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
smsTemplateSchema.index({ tenant_id: 1, key: 1 }, { unique: true });

// SMS MESSAGE — one row per send attempt, including blocked ones, so a tenant
// can see what went out and what didn't and why.
const smsMessageSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  to:            { type: String, required: true },
  body:          { type: String, required: true },
  template_key:  String,
  segments:      { type: Number, default: 1 },
  credits_used:  { type: Number, default: 0 },
  status:        { type: String, enum: ['sent', 'failed', 'insufficient_credits', 'disabled'], required: true },
  error:         String,
  sender:        String,                                       // the name it went out under
  provider:      String,
  provider_ref:  String,
  // Updated by the mNotify delivery webhook. 'pending' = accepted but not yet
  // delivered, 'delivered' = handset confirmed, 'failed' = undeliverable.
  delivery_status: { type: String, enum: ['pending','delivered','failed'], default: null },
  delivered_at:  Date,
  source:        String,                                       // e.g. 'order_confirmed', 'campaign'
  campaign_id:   String,                                       // groups bulk sends together
  sent_by:       { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
smsMessageSchema.index({ tenant_id: 1, createdAt: -1 });

// EMAIL TEMPLATE — the same idea as an SMS template, with a subject line.
//
// Kept as its own collection rather than a channel column on the SMS one: the
// two are written differently. A text is rationed by the segment and reads like
// a note; an email is free to send and is expected to look like a letter from
// the business.
const emailTemplateSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  key:        { type: String, required: true },
  subject:    { type: String, required: true },
  body:       { type: String, required: true },
  enabled:    { type: Boolean, default: true },
  updated_by: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
emailTemplateSchema.index({ tenant_id: 1, key: 1 }, { unique: true });

// EMAIL MESSAGE — one row per attempt, refusals included, so "did the customer
// get it" has an answer that isn't a shrug.
const emailMessageSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  to:           { type: String, required: true },
  subject:      { type: String, default: '' },
  body:         { type: String, default: '' },
  template_key: String,
  status:       { type: String, enum: ['sent', 'failed', 'not_configured', 'disabled'], required: true },
  error:        String,
  provider:     String,
  provider_ref: String,
  source:       String,
  sent_by:      { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
emailMessageSchema.index({ tenant_id: 1, createdAt: -1 });

// ── PROJECTS ──────────────────────────────────────────────────────────────
//
// Contract work tracked from award to completion. Three numbers have to stay
// honest: how much work is actually done, what it has cost, and what is owed
// under the contract. Progress is therefore derived from weighted milestones
// rather than typed in, and cost is captured by tagging records that already
// exist (expenses, purchase orders) instead of a parallel ledger that drifts
// out of step with accounting.

const projectCostLineSchema = new Schema({
  // Free-form so the same module suits site work (materials, plant,
  // subcontractors) and professional services (labour, licences, travel).
  category:  { type: String, required: true },
  budget:    { type: Number, default: 0 },
  notes:     String,
}, { _id: true });

const projectSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:      { type: Schema.Types.ObjectId, ref: 'Branch' },
  code:           { type: String, required: true },
  name:           { type: String, required: true },
  description:    String,
  // What kind of job this is. Decides which tabs exist, what things are called
  // on screen, and which pick-lists are offered — never any arithmetic.
  // See src/config/projectTypes.js. Absent on projects predating types, which
  // are read as construction.
  project_type:   { type: String, enum: PROJECT_TYPE_KEYS, default: 'construction' },
  // The contract this project was awarded under, if any.
  contract_id:    { type: Schema.Types.ObjectId, ref: 'Contract' },
  // The client who awarded the contract.
  customer_id:    { type: Schema.Types.ObjectId, ref: 'Customer' },
  customer_name:  String,
  // Original contract sum. Approved variations are held separately so the
  // agreed figure and what changed since stay distinguishable.
  contract_value: { type: Number, default: 0 },
  currency:       { type: String, default: 'GHS' },
  budget_lines:   { type: [projectCostLineSchema], default: [] },
  // Percentage the client withholds until completion — standard on
  // construction contracts, zero for most service work.
  retention_pct:  { type: Number, default: 0 },
  // How long the client takes to pay a certified application. The single
  // biggest driver of a contractor's cash position — work certified in March
  // on 60-day terms is May's money, and the wages in between still fall due.
  payment_terms_days: { type: Number, default: 30 },
  // Gap between completion and retention being released. Typically the
  // defects liability period, six or twelve months on most contracts.
  defects_liability_days: { type: Number, default: 0 },
  // Used to turn hours lost on site into days of extension claimed.
  working_hours_per_day: { type: Number, default: 8 },
  // Unguessable key for the read-only page a client is given. Minted only when
  // somebody asks for the link, so a job nobody shares never carries one.
  track_token:    { type: String, default: null },
  // Texting a client who never asked to be texted is a good way to lose one,
  // and every message spends the tenant's credits — so this stays off until
  // somebody turns it on for this particular job.
  client_sms_enabled: { type: Boolean, default: false },
  // Who to text. Falls back to the client record's number; set here when the
  // day-to-day contact on site isn't whoever the account was opened with.
  client_phone:       { type: String, default: '' },
  start_date:     Date,
  planned_end_date: Date,
  actual_end_date:  Date,
  status:         { type: String, enum: ['draft', 'active', 'on_hold', 'completed', 'cancelled'], default: 'draft' },
  // The project lead. Sees the project, runs its stages and tasks, and files
  // the progress reports below on the cadence set here.
  manager_id:     { type: Schema.Types.ObjectId, ref: 'Employee' },
  team:           [{ type: Schema.Types.ObjectId, ref: 'Employee' }],
  report_frequency: { type: String, enum: ['weekly', 'biweekly', 'monthly', 'none'], default: 'weekly' },
  // Baseline programme, time claims and the cash-flow forecast. Left unset on
  // projects that predate the switch, which read it from their type instead.
  advanced_tools: { type: Boolean },
  site_address:   String,
  // Cached from the milestone weights so lists don't have to aggregate.
  // projectService.recalculate is the only thing that writes it.
  progress_pct:   { type: Number, default: 0 },
  // How the client pays: by stage (milestone invoices), by the hour (approved
  // billable time), or a fixed monthly retainer with hours included.
  billing_mode:   { type: String, enum: ['stages', 'hourly', 'retainer'], default: 'stages' },
  // What an hour is billed at; a person's own rate on this project wins.
  default_bill_rate: { type: Number, default: 0, min: 0 },
  bill_rates: [{
    _id: false,
    employee_id: { type: Schema.Types.ObjectId, ref: 'Employee' },
    rate:        { type: Number, min: 0 },
  }],
  retainer: {
    amount:         { type: Number, default: 0 },
    included_hours: { type: Number, default: 0 },
    // An hour over what's included is billed at this.
    overage_rate:   { type: Number, default: 0 },
    // The recurring invoice that bills the retainer each month.
    recurring_id:   { type: Schema.Types.ObjectId, ref: 'RecurringInvoice' },
    // Months ('YYYY-MM') whose hours over the retainer have been billed.
    overage_billed: { type: [String], default: [] },
  },
  created_by:     { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
projectSchema.index({ tenant_id: 1, branch_id: 1, status: 1 });
projectSchema.index({ tenant_id: 1, code: 1 }, { unique: true });
projectSchema.index({ track_token: 1 }, UNIQUE_WHEN_SET('track_token'));

// A stage of work. Weight is its share of the whole job, so overall progress
// is the weighted average rather than a figure somebody felt like typing.
const projectMilestoneSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:    { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  name:          { type: String, required: true },
  description:   String,
  weight:        { type: Number, default: 1, min: 0 },
  sequence:      { type: Number, default: 0 },
  planned_start: Date,
  planned_end:   Date,
  actual_start:  Date,
  actual_end:    Date,
  status:        { type: String, enum: ['not_started', 'in_progress', 'completed', 'blocked'], default: 'not_started' },
  // Set directly when a milestone has no tasks; otherwise rolled up from them.
  progress_pct:  { type: Number, default: 0, min: 0, max: 100 },
  // What may be invoiced when this stage is certified complete.
  billable_amount: { type: Number, default: 0 },
  // Set once the stage has been billed, so it can't be certified twice.
  billed_invoice_id: { type: Schema.Types.ObjectId, ref: 'Invoice' },
  // The client's sign-off, asked for by the office and given on their link.
  signoff: {
    status:       { type: String, enum: ['requested', 'approved', 'changes'] },
    requested_at: Date,
    requested_by: { type: Schema.Types.ObjectId, ref: 'User' },
    requested_by_name: String,
    note:         { type: String, maxlength: 2000 },   // what the office asks them to look at
    decided_at:   Date,
    client_name:  { type: String, maxlength: 120 },     // who signed, as they typed it
    client_note:  { type: String, maxlength: 2000 },
    history: [{
      _id: false, status: String, at: Date, by: String, note: String,
    }],
  },
}, { timestamps: true });
projectMilestoneSchema.index({ tenant_id: 1, project_id: 1, sequence: 1 });

const projectTaskSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:   { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  milestone_id: { type: Schema.Types.ObjectId, ref: 'ProjectMilestone' },
  name:         { type: String, required: true },
  description:  String,
  weight:       { type: Number, default: 1, min: 0 },
  assignee_id:  { type: Schema.Types.ObjectId, ref: 'Employee' },
  start_date:   Date,
  due_date:     Date,
  completed_at: Date,
  // 'review' is work handed over and waiting for someone to check it — done
  // from the doer's side, not yet accepted.
  status:       { type: String, enum: ['todo', 'in_progress', 'review', 'done', 'blocked'], default: 'todo' },
  priority:     { type: String, enum: ['low', 'normal', 'high', 'urgent'], default: 'normal' },
  // The doer's guess at the effort, so hours booked can be read against it.
  estimate_hours: { type: Number, min: 0 },
  labels:       { type: [String], default: [] },
  // Small steps that don't deserve a task of their own.
  checklist: [{
    text:    { type: String, required: true, maxlength: 300 },
    done:    { type: Boolean, default: false },
    done_at: Date,
  }],
  // Order within its column on the board; lower comes first.
  position:     { type: Number, default: 0 },
  // Tasks on the same project that must finish before this one can start.
  depends_on:   [{ type: Schema.Types.ObjectId, ref: 'ProjectTask' }],
  // Software delivery: what kind of work it is, its size in points, the
  // sprint it is planned into (none = the backlog) and the release it ships in.
  type:         { type: String, enum: ['task', 'feature', 'bug', 'chore'], default: 'task' },
  story_points: { type: Number, min: 0, max: 100, default: null },
  sprint_id:    { type: Schema.Types.ObjectId, ref: 'ProjectSprint', default: null },
  release_id:   { type: Schema.Types.ObjectId, ref: 'ProjectRelease', default: null },
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
  // "<stage>:<due date>" of the last due reminder, so each is sent once and
  // moving the date re-arms it.
  due_alert:    { type: String, select: false },
}, { timestamps: true });
projectTaskSchema.index({ tenant_id: 1, project_id: 1, milestone_id: 1 });
// A person's work across every project, and the daily due reminder.
projectTaskSchema.index({ tenant_id: 1, assignee_id: 1, status: 1 });
projectTaskSchema.index({ status: 1, due_date: 1 });
projectTaskSchema.index({ tenant_id: 1, project_id: 1, sprint_id: 1 });

// A fixed stretch of work on a software project. One runs at a time; when it
// ends, unfinished work moves on and what was done becomes its velocity.
const projectSprintSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  name:       { type: String, required: true, maxlength: 80 },
  goal:       { type: String, maxlength: 500, default: '' },
  start_date: { type: Date, required: true },
  end_date:   { type: Date, required: true },
  status:     { type: String, enum: ['planned', 'active', 'completed'], default: 'planned' },
  started_at: Date,
  completed_at: Date,
  // Snapshot when it starts: what the team took on.
  committed_points: { type: Number, default: 0 },
  committed_count:  { type: Number, default: 0 },
  // Snapshot when it ends: what got done, and what moved on.
  completed_points: { type: Number, default: 0 },
  completed_count:  { type: Number, default: 0 },
  carried_count:    { type: Number, default: 0 },
  // Points left at the end of each day, kept when it ends because the
  // unfinished work then leaves the sprint.
  burndown: [{ _id: false, day: String, remaining: Number }],
  created_by: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
projectSprintSchema.index({ tenant_id: 1, project_id: 1, start_date: 1 });

// A version that ships to the client, with notes written from what went in.
const projectReleaseSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  name:        { type: String, required: true, maxlength: 60 },
  description: { type: String, maxlength: 1000, default: '' },
  target_date: Date,
  status:      { type: String, enum: ['planned', 'released'], default: 'planned' },
  released_at: Date,
  released_by: { type: Schema.Types.ObjectId, ref: 'User' },
  notes:       { type: String, maxlength: 20000, default: '' },
  created_by:  { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
projectReleaseSchema.index({ tenant_id: 1, project_id: 1, name: 1 }, { unique: true });

// What a client asked for on their project link: a bug, a change, or a
// question. The office turns one into a task, or declines it with a reason.
const projectClientRequestSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  number:      { type: Number, required: true },
  kind:        { type: String, enum: ['bug', 'change', 'question'], default: 'change' },
  title:       { type: String, required: true, maxlength: 200 },
  details:     { type: String, maxlength: 4000, default: '' },
  urgent:      { type: Boolean, default: false },
  client_name: { type: String, maxlength: 120, default: '' },
  status:      { type: String, enum: ['new', 'accepted', 'declined', 'answered'], default: 'new' },
  task_id:     { type: Schema.Types.ObjectId, ref: 'ProjectTask', default: null },
  reply:       { type: String, maxlength: 2000, default: '' },   // shown to the client
  decided_by:  { type: Schema.Types.ObjectId, ref: 'User' },
  decided_by_name: String,
  decided_at:  Date,
}, { timestamps: true });
projectClientRequestSchema.index({ project_id: 1, number: 1 }, { unique: true });
projectClientRequestSchema.index({ tenant_id: 1, project_id: 1, status: 1 });

// Risks (what might go wrong) and issues (what has gone wrong) on a project,
// each with someone who owns it and what is being done about it.
const projectRiskSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  number:      { type: Number, required: true },          // R-1, I-2… per project
  kind:        { type: String, enum: ['risk', 'issue'], default: 'risk' },
  title:       { type: String, required: true, maxlength: 200 },
  description: { type: String, maxlength: 4000, default: '' },
  // 1 (low) to 5 (high). An issue has already happened, so only impact.
  likelihood:  { type: Number, min: 1, max: 5, default: 3 },
  impact:      { type: Number, min: 1, max: 5, default: 3 },
  // Likelihood x impact for a risk; impact x 5 for an issue. 1 to 25.
  score:       { type: Number, default: 9 },
  status:      { type: String, enum: ['open', 'mitigating', 'closed'], default: 'open' },
  owner_id:    { type: Schema.Types.ObjectId, ref: 'Employee', default: null },
  response:    { type: String, maxlength: 2000, default: '' },
  due_date:    { type: Date, default: null },
  closed_at:   Date,
  closed_note: { type: String, maxlength: 1000, default: '' },
  created_by:  { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
projectRiskSchema.index({ tenant_id: 1, project_id: 1, status: 1, score: -1 });
projectRiskSchema.index({ project_id: 1, number: 1 }, { unique: true });

// A project's shape, kept to start new ones from: its stages and tasks, with
// dates stored as days from the start so they land right on any start date.
const projectTemplateSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:         { type: String, required: true, maxlength: 120 },
  description:  { type: String, maxlength: 1000, default: '' },
  project_type: { type: String, default: 'general' },
  length_days:  { type: Number, default: null },
  report_frequency: { type: String, default: 'weekly' },
  milestones: [{
    _id: false, name: String, description: String, weight: Number, billable_amount: Number,
    start_offset: Number, end_offset: Number,
  }],
  tasks: [{
    _id: false, name: String, description: String, milestone_index: Number,
    type: { type: String }, priority: String, weight: Number, estimate_hours: Number, story_points: Number,
    labels: [String], checklist: [String], start_offset: Number, due_offset: Number,
    depends_on: [Number],
  }],
  source_project_id: { type: Schema.Types.ObjectId, ref: 'Project' },
  used_count:   { type: Number, default: 0 },
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
  created_by_name: { type: String, default: '' },
}, { timestamps: true });
projectTemplateSchema.index({ tenant_id: 1, name: 1 }, { unique: true });

// What happened on a task: comments, and changes to what matters (who has it,
// its status, when it is due), so "who moved this and when" has an answer.
const projectTaskActivitySchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  task_id:     { type: Schema.Types.ObjectId, ref: 'ProjectTask', required: true },
  kind:        { type: String, enum: ['comment', 'change'], required: true },
  body:        { type: String, maxlength: 4000 },
  // Employees named with @ in a comment; each is told.
  mentions:    [{ type: Schema.Types.ObjectId, ref: 'Employee' }],
  changes: [{
    _id: false,
    field: String,
    from:  String,
    to:    String,
  }],
  author_id:   { type: Schema.Types.ObjectId, ref: 'User' },
  author_name: String,
  edited_at:   Date,
}, { timestamps: true });
projectTaskActivitySchema.index({ tenant_id: 1, task_id: 1, createdAt: 1 });

// A change to the agreed scope. Without these the contract value is fiction
// within a month, and every budget comparison built on it is wrong.
const projectVariationSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:   { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  reference:    { type: String, required: true },
  description:  { type: String, required: true },
  // Signed: a negative amount is an omission from the contract.
  amount:       { type: Number, required: true },
  status:       { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  raised_on:    { type: Date, default: Date.now },
  decided_on:   Date,
  decided_by:   { type: Schema.Types.ObjectId, ref: 'User' },
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
projectVariationSchema.index({ tenant_id: 1, project_id: 1, status: 1 });

// Labour against a project. Attendance records when someone clocked in, not
// what they worked on, so time has to be booked separately to be costed.
const projectTimeLogSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  task_id:     { type: Schema.Types.ObjectId, ref: 'ProjectTask' },
  employee_id: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  work_date:   { type: Date, required: true },
  hours:       { type: Number, required: true, min: 0 },
  // Snapshot, so historic cost doesn't move when a rate is revised. Where the
  // day carried overtime this is the blended rate for that day, not the base.
  hourly_rate: { type: Number, default: 0 },
  cost:        { type: Number, default: 0 },
  // 'attendance' — split out of a day the person was recorded as present, and
  //                so replaceable as a block when that day is re-allocated.
  // 'manual'     — booked directly against a project by someone who knew what
  //                was worked on, and never overwritten by an allocation.
  source:        { type: String, enum: ['manual', 'attendance', 'timesheet', 'timer'], default: 'manual' },
  attendance_id: { type: Schema.Types.ObjectId, ref: 'Attendance' },
  // Hours a person books for themselves go through their lead before they
  // count: draft -> submitted -> approved (or rejected, with a reason, and
  // back to draft to fix). Hours booked by a manager, or split out of
  // attendance, are approved as they are made.
  status:        { type: String, enum: ['draft', 'submitted', 'approved', 'rejected'], default: 'approved' },
  submitted_at:  Date,
  decided_by:    { type: Schema.Types.ObjectId, ref: 'User' },
  decided_at:    Date,
  rejected_reason: { type: String, maxlength: 500 },
  // Whether the client pays for this hour.
  billable:      { type: Boolean, default: true },
  // The invoice it was billed on. An hour on a voided invoice is billable again.
  invoice_id:    { type: Schema.Types.ObjectId, ref: 'Invoice' },
  bill_rate:     Number,
  notes:       String,
  created_by:  { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
projectTimeLogSchema.index({ tenant_id: 1, project_id: 1, work_date: -1 });
// Reading a person's day back across every project they touched — the query
// behind both the allocation board and the guard against booking more hours
// than were actually worked.
projectTimeLogSchema.index({ tenant_id: 1, employee_id: 1, work_date: 1 });
// Waiting for approval, and hours ready to bill.
projectTimeLogSchema.index({ tenant_id: 1, status: 1, project_id: 1 });

// A running clock: one per person. Stopping it books the time as a draft
// timesheet entry, so a forgotten clock is caught at submission, not paid.
const projectTimerSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  employee_id: { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  task_id:     { type: Schema.Types.ObjectId, ref: 'ProjectTask' },
  started_at:  { type: Date, required: true },
  billable:    { type: Boolean, default: true },
  notes:       { type: String, maxlength: 500 },
}, { timestamps: true });
projectTimerSchema.index({ tenant_id: 1, employee_id: 1 }, { unique: true });

// A day on site. Beyond being a record of what happened, this is the evidence
// base for an extension-of-time claim — which is why weather and delays are
// captured as structured fields with hours lost, rather than buried in prose.
// A claim argued from "it rained a lot in March" goes nowhere; one argued from
// dated entries with hours attributed to a cause is answerable.
const projectDelaySchema = new Schema({
  // The union across every project type — which of them a given project may
  // actually use is enforced against its type when the entry is saved.
  cause:       { type: String, enum: ALL_DELAY_CAUSES, required: true },
  hours_lost:  { type: Number, default: 0, min: 0 },
  description: String,
}, { _id: true });

const projectDiarySchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  entry_date:  { type: Date, required: true },
  weather:     { type: String, enum: ['fine', 'overcast', 'light_rain', 'heavy_rain', 'storm'], default: 'fine' },
  temperature: Number,
  // False when the site could not be worked at all — the strongest single
  // signal when totalling lost time.
  worked:      { type: Boolean, default: true },
  labour_count: { type: Number, default: 0 },
  labour_notes: String,
  plant_notes:  String,
  work_done:    String,
  materials_received: String,
  delays:       { type: [projectDelaySchema], default: [] },
  visitors:     String,
  instructions: String,
  recorded_by:  { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
// One entry per site per day — a second entry for the same date would double
// count lost hours in any claim built from these.
projectDiarySchema.index({ tenant_id: 1, project_id: 1, entry_date: -1 }, { unique: true });

// Drawings, contracts, permits, certificates and site photographs.
const projectDocumentSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  name:        { type: String, required: true },
  category:    { type: String, enum: ALL_DOCUMENT_CATEGORIES, default: 'other' },
  url:         { type: String, required: true },
  public_id:   String,
  mime_type:   String,
  size:        Number,
  notes:       String,
  // Site photographs belong to the day they were taken.
  diary_id:    { type: Schema.Types.ObjectId, ref: 'ProjectDiary' },
  // Attached to one task rather than filed with the project at large.
  task_id:     { type: Schema.Types.ObjectId, ref: 'ProjectTask' },
  uploaded_by: { type: Schema.Types.ObjectId, ref: 'User' },
  // Everything here is internal until somebody says otherwise. A project's
  // documents include subcontractor quotes and marked-up drawings the client
  // has no business seeing, so sharing is a decision taken per document rather
  // than a category being trusted to be safe.
  shared_with_client: { type: Boolean, default: false },
  // Sent in by the client rather than filed by the office. Always visible to
  // both sides — it is theirs, and hiding it from them would be absurd.
  from_client:  { type: Boolean, default: false },
  client_name:  String,
}, { timestamps: true });
projectDocumentSchema.index({ tenant_id: 1, project_id: 1, category: 1 });
projectDocumentSchema.index({ tenant_id: 1, task_id: 1 }, { partialFilterExpression: { task_id: { $exists: true } } });

// A conversation about the job, kept with the job.
//
// Not a chat feature. It is the record of what was asked and answered on a
// contract — the thing people currently keep in WhatsApp, where it is lost the
// moment somebody changes phone, and cannot be produced when a dispute turns
// on who approved what.
// A piece of day-to-day work handed to an employee.
const workTaskSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:    { type: Schema.Types.ObjectId, ref: 'Branch' },
  title:        { type: String, required: true, trim: true, maxlength: 200 },
  description:  { type: String, maxlength: 4000 },
  assignee_id:  { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  assigned_by:  { type: Schema.Types.ObjectId, ref: 'User' },
  assigned_by_name: String,
  // The day it is due, held as midnight UTC of that calendar date.
  due_date:     { type: Date, required: true },
  priority:     { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
  status:       { type: String, enum: ['todo', 'in_progress', 'done'], default: 'todo' },
  completed_at: Date,
  completion_note: { type: String, maxlength: 2000 },
}, { timestamps: true });
workTaskSchema.index({ tenant_id: 1, assignee_id: 1, due_date: 1 });
workTaskSchema.index({ tenant_id: 1, status: 1, due_date: 1 });

// A person's own todo. Owned by a login (owners often have no staff record),
// seen by the people they chose — their supervisor unless they untick them —
// who may read it and comment, never change it.
const todoSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  owner_id:     { type: Schema.Types.ObjectId, ref: 'User', required: true },
  owner_name:   String,
  title:        { type: String, required: true, trim: true, maxlength: 200 },
  notes:        { type: String, maxlength: 4000, default: '' },
  // Optional; held as midnight UTC of the calendar day, like tasks.
  due_date:     { type: Date, default: null },
  priority:     { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
  status:       { type: String, enum: ['todo', 'in_progress', 'done'], default: 'todo' },
  completed_at: Date,
  viewers:      [{ type: Schema.Types.ObjectId, ref: 'User' }],
  comments: [{
    body:        { type: String, required: true, maxlength: 2000 },
    author_id:   { type: Schema.Types.ObjectId, ref: 'User' },
    author_name: String,
    created_at:  { type: Date, default: Date.now },
  }],
  // Viewers are told once when it goes overdue; moving the date re-arms it.
  overdue_alerted: { type: Boolean, default: false, select: false },
}, { timestamps: true });
todoSchema.index({ tenant_id: 1, owner_id: 1, status: 1, due_date: 1 });
todoSchema.index({ tenant_id: 1, viewers: 1, status: 1 });
// The overdue reminder looks across every business at once.
todoSchema.index({ status: 1, due_date: 1 });

// A periodic status report written by the project lead (or a manager).
const projectReportSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  report_date: { type: Date, default: Date.now },
  title:       { type: String, required: true, trim: true, maxlength: 200 },
  summary:     { type: String, required: true, maxlength: 8000 },
  progress_pct: { type: Number, min: 0, max: 100 },
  issues:      { type: String, maxlength: 4000 },
  next_steps:  { type: String, maxlength: 4000 },
  // The lead's own read of the project: green, amber, red.
  health:      { type: String, enum: ['on_track', 'at_risk', 'off_track'], default: 'on_track' },
  author_id:   { type: Schema.Types.ObjectId, ref: 'User' },
  author_name: String,
  // Management's replies, so a report is a conversation rather than a drop box.
  comments: [{
    body:        { type: String, required: true, maxlength: 2000 },
    author_id:   { type: Schema.Types.ObjectId, ref: 'User' },
    author_name: String,
    created_at:  { type: Date, default: Date.now },
  }],
}, { timestamps: true });
projectReportSchema.index({ tenant_id: 1, project_id: 1, report_date: -1 });

const projectMessageSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  body:       { type: String, required: true, maxlength: 4000 },
  // Which side of the table it came from. The client has no user account, so
  // authorship is a name captured at the time rather than a reference.
  from:       { type: String, enum: ['client', 'staff'], required: true },
  author_id:  { type: Schema.Types.ObjectId, ref: 'User' },
  author_name: String,
  attachments: [{
    name: String, url: String, public_id: String, mime_type: String, size: Number,
  }],
  // Unread counts on each side, so neither has to scroll to find out whether
  // anything happened.
  read_by_staff:  { type: Boolean, default: false },
  read_by_client: { type: Boolean, default: false },
}, { timestamps: true });
projectMessageSchema.index({ tenant_id: 1, project_id: 1, createdAt: -1 });

// A frozen copy of the programme as it stood when it was agreed.
//
// Dates on the live milestones get edited as a job moves — that is what they
// are for. The cost of editing them in place is that the original commitment
// disappears, and "we are three weeks behind the award programme" becomes
// unanswerable. Freezing a copy is what makes slip measurable at all, and it
// is also the only thing that turns progress into a schedule metric: without a
// baseline there is no planned-to-date figure to compare actual progress with.
const projectBaselineMilestoneSchema = new Schema({
  milestone_id:    { type: Schema.Types.ObjectId, ref: 'ProjectMilestone' },
  name:            String,
  weight:          { type: Number, default: 1 },
  planned_start:   Date,
  planned_end:     Date,
  billable_amount: { type: Number, default: 0 },
}, { _id: false });

const projectBaselineSchema = new Schema({
  tenant_id:  { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  // Rises with each re-baseline. Superseded versions are kept rather than
  // overwritten — a programme revised three times is itself the evidence, and
  // an extension of time is argued from the version it was granted against.
  version:    { type: Number, required: true },
  name:       { type: String, required: true },
  reason:     String,
  start_date:       Date,
  planned_end_date: Date,
  // The contract sum at the moment of freezing, so planned value is measured
  // against what was agreed then rather than what it has since become.
  contract_value:   { type: Number, default: 0 },
  milestones: { type: [projectBaselineMilestoneSchema], default: [] },
  is_current: { type: Boolean, default: true },
  set_by:     { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
projectBaselineSchema.index({ tenant_id: 1, project_id: 1, version: -1 });
// Exactly one live baseline per project — two would make every variance figure
// depend on which one happened to be read.
projectBaselineSchema.index(
  { tenant_id: 1, project_id: 1, is_current: 1 },
  { unique: true, partialFilterExpression: { is_current: true } },
);

// A claim for more time.
//
// Running late is not by itself a claim. What matters is whether the delay was
// the contractor's own risk or the client's: rain and a late client
// instruction both stop work, but only one of them earns an extension, and
// only some of those also earn the cost of standing around. The diary already
// records lost hours against a cause, which is the hard part — this is the
// claim built from them, and the decision made on it.
//
// The snapshot matters as much as the claim. Diary entries can be edited after
// the fact, so what was argued has to be frozen at submission or the record of
// the claim quietly drifts away from the claim that was actually made.
const projectEotCauseSchema = new Schema({
  cause:           String,
  hours_lost:      { type: Number, default: 0 },
  days_equivalent: { type: Number, default: 0 },
  // 'time_and_cost' — client's risk, earns an extension and prolongation cost
  // 'time_only'     — neutral event, earns an extension but no money
  // 'no_entitlement'— contractor's own risk
  // 'unclassified'  — needs a human to decide which of the above it is
  entitlement:     String,
}, { _id: false });

const projectEotClaimSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  project_id:  { type: Schema.Types.ObjectId, ref: 'Project', required: true },
  reference:   { type: String, required: true },
  title:       { type: String, required: true },
  description: String,
  // The window of the diary the claim is argued from.
  period_from: { type: Date, required: true },
  period_to:   { type: Date, required: true },

  // Frozen at submission, from the diary as it read that day.
  causes:            { type: [projectEotCauseSchema], default: [] },
  hours_lost_total:  { type: Number, default: 0 },
  claimable_hours:   { type: Number, default: 0 },
  working_hours_per_day: { type: Number, default: 8 },
  // The diary entries relied on. Cited entries are what stops two claims
  // being argued from the same lost afternoon.
  diary_entry_ids:   [{ type: Schema.Types.ObjectId, ref: 'ProjectDiary' }],
  document_ids:      [{ type: Schema.Types.ObjectId, ref: 'ProjectDocument' }],

  days_claimed: { type: Number, required: true, min: 0 },
  // Prolongation cost, claimable only where the delay was the client's risk.
  cost_claimed: { type: Number, default: 0 },

  status: {
    type: String,
    enum: ['draft', 'submitted', 'granted', 'partially_granted', 'rejected', 'withdrawn'],
    default: 'draft',
  },
  submitted_on:   Date,
  decided_on:     Date,
  decided_by:     { type: Schema.Types.ObjectId, ref: 'User' },
  days_granted:   { type: Number, default: 0 },
  cost_granted:   { type: Number, default: 0 },
  decision_notes: String,

  // What the completion date was before this claim moved it, so a decision can
  // be undone without guessing.
  previous_end_date: Date,
  new_end_date:      Date,
  // The programme the claim was assessed against, and the one cut afterwards.
  baseline_id:    { type: Schema.Types.ObjectId, ref: 'ProjectBaseline' },
  rebaselined_to: { type: Schema.Types.ObjectId, ref: 'ProjectBaseline' },

  created_by: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
projectEotClaimSchema.index({ tenant_id: 1, project_id: 1, createdAt: -1 });
projectEotClaimSchema.index({ tenant_id: 1, project_id: 1, reference: 1 }, { unique: true });

// PAYOUT METHOD
const payoutMethodSchema = new Schema({
  tenant_id:        { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  // null = organisation-wide, usable by every branch. Set = belongs to that
  // branch only (used when payout_settings.per_branch_methods is on).
  branch_id:        { type: Schema.Types.ObjectId, ref: 'Branch', default: null },
  type:             { type: String, enum: ['mobile_money', 'bank'], required: true },
  label:            { type: String, required: true },          // e.g. "MTN MoMo - 024..."
  recipient_code:   { type: String, required: true },          // Paystack transfer recipient code
  account_number:   { type: String, required: true },
  account_name:     { type: String, required: true },
  bank_code:        { type: String, required: true },          // network code for momo, bank code for bank
  currency:         { type: String, default: 'GHS' },
  is_default:       { type: Boolean, default: false },
  is_active:        { type: Boolean, default: true },
}, { timestamps: true });
payoutMethodSchema.index({ tenant_id: 1, branch_id: 1 });

// PAYOUT — a withdrawal of collected takings to a payout method.
//
// Every transfer out of the Paystack balance, whether requested by a user or
// fired automatically on fulfillment, gets a row here. Withdrawable balance is
// derived as (paid Paystack takings) − (payouts not in a failed state), so the
// ledger stays correct no matter which path moved the money.
const payoutSchema = new Schema({
  tenant_id:        { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:        { type: Schema.Types.ObjectId, ref: 'Branch', default: null },
  amount:           { type: Number, required: true },
  currency:         { type: String, default: 'GHS' },
  status:           { type: String, enum: ['pending', 'processing', 'paid', 'failed', 'reversed'], default: 'pending' },
  trigger:          { type: String, enum: ['manual', 'auto'], default: 'manual' },
  // Snapshot of the destination at the time of transfer, so history stays
  // readable even if the payout method is later edited or removed.
  payout_method_id: { type: Schema.Types.ObjectId, ref: 'PayoutMethod' },
  method_label:     String,
  recipient_code:   String,
  reference:        { type: String, required: true },          // our own reference
  transfer_code:    String,                                    // Paystack transfer code
  failure_reason:   String,
  requested_by:     { type: Schema.Types.ObjectId, ref: 'User' },
  completed_at:     Date,
  // True only while a *requested* payout is still in flight. Backs the unique
  // index below, which is what actually stops a scope having two withdrawals
  // running at once — a read-then-write check cannot, since two concurrent
  // requests can both read "none in flight". Automatic per-order payouts are
  // left unflagged: they are driven by orders rather than by a person, and
  // must not serialise behind one another.
  is_open:          { type: Boolean },
}, { timestamps: true });
payoutSchema.index({ tenant_id: 1, branch_id: 1, status: 1 });
payoutSchema.index({ reference: 1 }, { unique: true });
payoutSchema.index({ transfer_code: 1 });
payoutSchema.index(
  { tenant_id: 1, branch_id: 1 },
  { unique: true, partialFilterExpression: { is_open: true } },
);

// STORE BANNER — inline promotional image injected between products in the storefront grid
const storeBannerSchema = new Schema({
  tenant_id: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  title:     { type: String, default: '' },
  image_url: { type: String, required: true },
  link_url:  { type: String, default: '' },
  position:  { type: Number, default: 8 },   // inject after every N products
  is_active: { type: Boolean, default: true },
  created_by:{ type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
storeBannerSchema.index({ tenant_id: 1, is_active: 1 });

// COUPON
const couponSchema = new Schema({
  tenant_id:         { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  code:              { type: String, required: true, uppercase: true, trim: true },
  discount_type:     { type: String, enum: ['percent', 'fixed'], default: 'percent' },
  discount_value:    { type: Number, required: true },
  min_order_amount:  { type: Number, default: 0 },
  max_uses:          { type: Number, default: 0 },
  used_count:        { type: Number, default: 0 },
  expires_at:        Date,
  is_active:         { type: Boolean, default: true },
}, { timestamps: true });
couponSchema.index({ tenant_id: 1, code: 1 }, { unique: true });

const promotionSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  name:           { type: String, required: true, trim: true },
  discount_type:  { type: String, enum: ['percent', 'fixed'], default: 'percent' },
  discount_value: { type: Number, required: true },
  applies_to:     { type: String, enum: ['all', 'category', 'products'], default: 'all' },
  category_ids:   [{ type: Schema.Types.ObjectId, ref: 'Category' }],
  product_ids:    [{ type: Schema.Types.ObjectId, ref: 'Product' }],
  starts_at:      { type: Date, default: Date.now },
  ends_at:        Date,
  is_active:      { type: Boolean, default: true },
}, { timestamps: true });
promotionSchema.index({ tenant_id: 1, is_active: 1 });

// DAILY JOB
// A small, fast-turnaround piece of work assigned internally — no quote cycle,
// no client approval needed. Staff create it, price it on the spot, do it,
// then raise an invoice when it is done.
const jobItemSchema = new Schema({
  description: { type: String, required: true },
  quantity:    { type: Number, default: 1 },
  unit_price:  { type: Number, default: 0 },
  total:       { type: Number, default: 0 },
}, { _id: true });

const jobSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:      { type: Schema.Types.ObjectId, ref: 'Branch' },
  code:           { type: String, required: true },
  title:          { type: String, required: true },
  description:    String,
  customer_id:    { type: Schema.Types.ObjectId, ref: 'Customer' },
  customer_name:  String,
  job_type:       { type: String, enum: SERVICE_TYPE_KEYS, default: DEFAULT_SERVICE_TYPE },
  items:          { type: [jobItemSchema], default: [] },
  // Where this work came from, and what it belongs to. All optional: plenty of
  // work walks in off the street under no contract and from no request, and
  // forcing a parent on it would mean inventing one.
  //
  // service_request_id is the client's own record of asking — the thing they
  // hold a tracking link to. Set when accepting a quote turns the request into
  // work, so the two halves of one job stay joined instead of being typed twice.
  service_request_id: { type: Schema.Types.ObjectId, ref: 'Order' },
  contract_id:    { type: Schema.Types.ObjectId, ref: 'Contract' },
  project_id:     { type: Schema.Types.ObjectId, ref: 'Project' },
  // Who is doing the work.
  assigned_to:    { type: Schema.Types.ObjectId, ref: 'Employee' },
  assigned_name:  String,
  // Walk-in customers who are not in the CRM. When set, these take precedence
  // over customer_id for display and invoicing.
  walk_in_name:   String,
  walk_in_phone:  String,
  status:         { type: String, enum: ['open', 'in_progress', 'done', 'invoiced'], default: 'open' },
  due_date:       Date,
  completed_date: Date,
  notes:          String,
  // Set once the job is invoiced — links back to the accounting record.
  invoice_id:     { type: Schema.Types.ObjectId, ref: 'Invoice' },
  created_by:     { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
jobSchema.index({ tenant_id: 1, branch_id: 1, status: 1 });
jobSchema.index({ tenant_id: 1, contract_id: 1 });
jobSchema.index({ tenant_id: 1, service_request_id: 1 });
jobSchema.index({ tenant_id: 1, code: 1 }, { unique: true });

// CONTRACT
const contractDocumentSchema = new Schema({
  name:        { type: String, required: true },
  url:         { type: String, required: true },
  public_id:   String,
  size:        Number,
  category:    { type: String, enum: ['contract', 'amendment', 'nda', 'sow', 'invoice', 'correspondence', 'other'], default: 'contract' },
  uploaded_by: { type: Schema.Types.ObjectId, ref: 'User' },
  uploaded_at: { type: Date, default: Date.now },
});

const contractNoteSchema = new Schema({
  body:       { type: String, required: true },
  created_by: { type: Schema.Types.ObjectId, ref: 'User' },
  created_at: { type: Date, default: Date.now },
});

// A single milestone in the payment schedule — e.g. "30% on signing".
// Percentage and fixed amount are both stored; the UI uses whichever the
// contract was set up with. due_date is optional: some milestones are
// event-driven rather than calendar-driven.
const contractPaymentMilestoneSchema = new Schema({
  label:       { type: String, required: true },
  pct:         { type: Number, default: 0 },   // % of contract value
  amount:      { type: Number, default: 0 },   // fixed override; 0 = derive from pct
  due_date:    Date,
  status:      { type: String, enum: ['pending', 'invoiced', 'paid'], default: 'pending' },
  invoice_id:  { type: Schema.Types.ObjectId, ref: 'Invoice' },
}, { _id: true });

// A person at the client or GTHINK side who is named on the contract.
const contractSignatorySchema = new Schema({
  party:    { type: String, enum: ['client', 'internal'], required: true },
  name:     { type: String, required: true },
  role:     String,   // e.g. "CEO", "Project Manager"
  email:    String,
  phone:    String,
  signed:   { type: Boolean, default: false },
  signed_at: Date,
}, { _id: true });

const contractSchema = new Schema({
  tenant_id:       { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:       { type: Schema.Types.ObjectId, ref: 'Branch' },
  contract_number: { type: String, required: true },
  title:           { type: String, required: true },
  description:     String,
  // The external party — always a Customer record.
  customer_id:     { type: Schema.Types.ObjectId, ref: 'Customer' },
  customer_name:   String,
  // Financial terms.
  value:           { type: Number, default: 0 },
  currency:        { type: String, default: 'GHS' },
  // Lifecycle.
  status:          { type: String, enum: ['draft', 'active', 'on_hold', 'completed', 'terminated'], default: 'draft' },
  signed_date:     Date,
  start_date:      Date,
  end_date:        Date,
  ending_alerted_for: { type: Date, select: false },   // the end date staff were warned about
  // Retainer / recurring contracts: when the contract rolls over and whether
  // it does so automatically. Ignored for one-off engagements.
  renewal_date:    Date,
  auto_renew:      { type: Boolean, default: false },
  // What kind of engagement this is.
  contract_type:   { type: String, enum: ['service', 'supply', 'maintenance', 'retainer', 'partnership', 'other'], default: 'service' },
  // Internal owner.
  owner_id:        { type: Schema.Types.ObjectId, ref: 'User' },
  // Milestone-based payment schedule. Empty means pay on invoice as normal.
  payment_schedule: { type: [contractPaymentMilestoneSchema], default: [] },
  // Named people on both sides of the contract.
  signatories:     { type: [contractSignatorySchema], default: [] },
  documents:       { type: [contractDocumentSchema], default: [] },
  notes:           { type: [contractNoteSchema], default: [] },
  created_by:      { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
contractSchema.index({ tenant_id: 1, contract_number: 1 }, { unique: true });
contractSchema.index({ tenant_id: 1, status: 1 });
// The renewal reminder looks across every business at once.
contractSchema.index({ status: 1, end_date: 1 });

// toJSON aliases for all schemas
const allSchemas = [
  tenantSchema, branchSchema, userSchema, categorySchema, productSchema,
  stockMovementSchema, customerSchema, leadSchema, contactHistorySchema,
  orderSchema, supplierSchema, purchaseOrderSchema, accountSchema,
  journalEntrySchema, expenseSchema, expenseRequestSchema, departmentSchema, employeeSchema,
  attendanceSchema, leaveRequestSchema, appraisalSchema, payrollRunSchema, payrollBatchSchema, employeeLoanSchema,
  leaveTypeSchema, publicHolidaySchema, taxRateSchema,
  cartSchema, auditLogSchema, notificationSchema, paymentLogSchema, budgetSchema,
  invoiceSchema, creditNoteSchema, accountingPeriodSchema, vendorBillSchema, bankReconciliationSchema,
  chatConversationSchema, chatMessageSchema, roleSchema,
  storageLocationSchema, assetCategorySchema, assetSchema, assetLogSchema,
  posShiftSchema, posCustomerDisplaySchema, storeCustomerSchema, storeBannerSchema, couponSchema, promotionSchema,
  jobSchema, jobItemSchema,
  payoutMethodSchema, payoutSchema,
  smsPurchaseSchema, smsTemplateSchema, smsMessageSchema,
  emailTemplateSchema, emailMessageSchema,
  projectSchema, projectMilestoneSchema, projectTaskSchema, projectTaskActivitySchema, projectTimerSchema, projectSprintSchema, projectReleaseSchema, projectRiskSchema, projectTemplateSchema, projectClientRequestSchema, projectVariationSchema, projectTimeLogSchema,
  projectDiarySchema, projectDocumentSchema, projectBaselineSchema, projectEotClaimSchema,
  projectMessageSchema, projectReportSchema, workTaskSchema,
  contractSchema, contractDocumentSchema, contractNoteSchema,
  contractPaymentMilestoneSchema, contractSignatorySchema,
];
allSchemas.forEach(schema => {
  schema.set('toJSON', {
    virtuals: true,
    transform: (_, ret) => {
      ret.id = ret._id;
      ret.created_at = ret.createdAt;
      ret.updated_at = ret.updatedAt;
      return ret;
    },
  });
});

module.exports = {
  Tenant:         mongoose.model('Tenant', tenantSchema),
  Branch:         mongoose.model('Branch', branchSchema),
  User:           mongoose.model('User', userSchema),
  Category:       mongoose.model('Category', categorySchema),
  Product:        mongoose.model('Product', productSchema),
  Review:         mongoose.model('Review', reviewSchema),
  StockMovement:  mongoose.model('StockMovement', stockMovementSchema),
  Customer:       mongoose.model('Customer', customerSchema),
  Lead:           mongoose.model('Lead', leadSchema),
  ContactHistory: mongoose.model('ContactHistory', contactHistorySchema),
  Order:          mongoose.model('Order', orderSchema),
  Supplier:       mongoose.model('Supplier', supplierSchema),
  PurchaseOrder:  mongoose.model('PurchaseOrder', purchaseOrderSchema),
  Account:        mongoose.model('Account', accountSchema),
  JournalEntry:   mongoose.model('JournalEntry', journalEntrySchema),
  Expense:        mongoose.model('Expense', expenseSchema),
  ExpenseRequest: mongoose.model('ExpenseRequest', expenseRequestSchema),
  Department:     mongoose.model('Department', departmentSchema),
  Employee:       mongoose.model('Employee', employeeSchema),
  Attendance:     mongoose.model('Attendance', attendanceSchema),
  LeaveRequest:   mongoose.model('LeaveRequest', leaveRequestSchema),
  Appraisal:      mongoose.model('Appraisal', appraisalSchema),
  APPRAISAL_CATEGORIES,
  PayrollRun:     mongoose.model('PayrollRun', payrollRunSchema),
  PayrollBatch:   mongoose.model('PayrollBatch', payrollBatchSchema),
  EmployeeLoan:   mongoose.model('EmployeeLoan', employeeLoanSchema),
  LeaveType:      mongoose.model('LeaveType', leaveTypeSchema),
  PublicHoliday:  mongoose.model('PublicHoliday', publicHolidaySchema),
  TaxRate:        mongoose.model('TaxRate', taxRateSchema),
  Cart:           mongoose.model('Cart', cartSchema),
  PaymentLog:        mongoose.model('PaymentLog', paymentLogSchema),
  AuditLog:          mongoose.model('AuditLog', auditLogSchema),
  Notification:      mongoose.model('Notification', notificationSchema),
  PlatformSettings:      mongoose.model('PlatformSettings', platformSettingsSchema),
  BillingTransaction:    mongoose.model('BillingTransaction', billingTransactionSchema),
  CardAuthorization:     mongoose.model('CardAuthorization', cardAuthorizationSchema),
  Budget:                mongoose.model('Budget', budgetSchema),
  Invoice:               mongoose.model('Invoice', invoiceSchema),
  CreditNote:            mongoose.model('CreditNote', creditNoteSchema),
  AccountingPeriod:      mongoose.model('AccountingPeriod', accountingPeriodSchema),
  VendorBill:            mongoose.model('VendorBill', vendorBillSchema),
  BankReconciliation:    mongoose.model('BankReconciliation', bankReconciliationSchema),
  ChatConversation:      mongoose.model('ChatConversation', chatConversationSchema),
  ChatMessage:           mongoose.model('ChatMessage', chatMessageSchema),
  Role:                  mongoose.model('Role', roleSchema),
  StorageLocation:       mongoose.model('StorageLocation', storageLocationSchema),
  AssetCategory:         mongoose.model('AssetCategory', assetCategorySchema),
  Asset:                 mongoose.model('Asset', assetSchema),
  AssetLog:              mongoose.model('AssetLog', assetLogSchema),
  PosShift:              mongoose.model('PosShift', posShiftSchema),
  PosCustomerDisplay:    mongoose.model('PosCustomerDisplay', posCustomerDisplaySchema),
  StoreCustomer:         mongoose.model('StoreCustomer', storeCustomerSchema),
  StoreBanner:           mongoose.model('StoreBanner', storeBannerSchema),
  Coupon:                mongoose.model('Coupon', couponSchema),
  Promotion:             mongoose.model('Promotion', promotionSchema),
  PayoutMethod:          mongoose.model('PayoutMethod', payoutMethodSchema),
  Payout:                mongoose.model('Payout', payoutSchema),
  SmsPurchase:           mongoose.model('SmsPurchase', smsPurchaseSchema),
  SmsTemplate:           mongoose.model('SmsTemplate', smsTemplateSchema),
  SmsMessage:            mongoose.model('SmsMessage', smsMessageSchema),
  EmailTemplate:         mongoose.model('EmailTemplate', emailTemplateSchema),
  EmailMessage:          mongoose.model('EmailMessage', emailMessageSchema),
  Project:               mongoose.model('Project', projectSchema),
  ProjectMilestone:      mongoose.model('ProjectMilestone', projectMilestoneSchema),
  ProjectTask:           mongoose.model('ProjectTask', projectTaskSchema),
  ProjectTaskActivity:   mongoose.model('ProjectTaskActivity', projectTaskActivitySchema),
  ProjectTimer:          mongoose.model('ProjectTimer', projectTimerSchema),
  ProjectSprint:         mongoose.model('ProjectSprint', projectSprintSchema),
  ProjectRelease:        mongoose.model('ProjectRelease', projectReleaseSchema),
  ProjectRisk:           mongoose.model('ProjectRisk', projectRiskSchema),
  ProjectClientRequest:  mongoose.model('ProjectClientRequest', projectClientRequestSchema),
  ProjectTemplate:       mongoose.model('ProjectTemplate', projectTemplateSchema),
  ProjectVariation:      mongoose.model('ProjectVariation', projectVariationSchema),
  ProjectTimeLog:        mongoose.model('ProjectTimeLog', projectTimeLogSchema),
  ProjectDiary:          mongoose.model('ProjectDiary', projectDiarySchema),
  ProjectDocument:       mongoose.model('ProjectDocument', projectDocumentSchema),
  ProjectBaseline:       mongoose.model('ProjectBaseline', projectBaselineSchema),
  ProjectEotClaim:       mongoose.model('ProjectEotClaim', projectEotClaimSchema),
  ProjectMessage:        mongoose.model('ProjectMessage', projectMessageSchema),
  ProjectReport:         mongoose.model('ProjectReport', projectReportSchema),
  WorkTask:              mongoose.model('WorkTask', workTaskSchema),
  Todo:                  mongoose.model('Todo', todoSchema),
  Job:                   mongoose.model('Job', jobSchema),
  Contract:              mongoose.model('Contract', contractSchema),
  ContractDocument:      mongoose.model('ContractDocument', contractDocumentSchema),
};

// OTP_VERIFICATION — lightweight pre-registration verification (phone + email)
// Stored in DB so it survives server restarts and works across multiple processes.
const otpVerificationSchema = new Schema({
  phone:        { type: String, lowercase: true, trim: true },
  email:        { type: String, lowercase: true, trim: true },
  otp_hash:     { type: String, required: true },
  verified:     { type: Boolean, default: false },
  attempts:     { type: Number, default: 0 },
  send_count:   { type: Number, default: 1 },
  last_sent_at: { type: Date, default: Date.now },
  expires_at:   { type: Date, required: true },
}, { timestamps: true });
otpVerificationSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });
otpVerificationSchema.index({ phone: 1 }, { unique: true, sparse: true });
otpVerificationSchema.index({ email: 1 }, { unique: true, sparse: true });
const OtpVerification = mongoose.model('OtpVerification', otpVerificationSchema);

Object.assign(module.exports, { OtpVerification });

// The company workspace (notices, staff chat, calendar, documents) lives in its own file.
const { withJson: _withJson, ...workspaceModels } = require('./workspace');
Object.assign(module.exports, workspaceModels);
