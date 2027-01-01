const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * The company's own workspace: notices, staff chat, calendar and documents.
 * Registered here and attached to the main models export (see index.js).
 */

const withJson = (schema) => schema.set('toJSON', {
  virtuals: true,
  transform: (_, ret) => { ret.id = ret._id; ret.created_at = ret.createdAt; ret.updated_at = ret.updatedAt; return ret; },
});

// ── ANNOUNCEMENT — the notice board ─────────────────────────────────────────
// Who sees it: everyone, or anyone matching one of the branches, departments
// or roles picked (an empty list in "custom" means nobody beyond the author).
const announcementSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  title:          { type: String, required: true, trim: true, maxlength: 150 },
  body:           { type: String, required: true, maxlength: 10000 },
  author_id:      { type: Schema.Types.ObjectId, ref: 'User', required: true },
  author_name:    String,
  audience:       { type: String, enum: ['everyone', 'custom'], default: 'everyone' },
  branch_ids:     [{ type: Schema.Types.ObjectId, ref: 'Branch' }],
  department_ids: [{ type: Schema.Types.ObjectId, ref: 'Department' }],
  roles:          [String],
  pinned:         { type: Boolean, default: false },
  important:      { type: Boolean, default: false },  // also emailed to everyone it reaches
  expires_at:     { type: Date, default: null },      // drops off the board after this
  read_by:        [{ user_id: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date, _id: false }],
  recipients:     { type: Number, default: 0 },       // how many it reached when posted
}, { timestamps: true });
announcementSchema.index({ tenant_id: 1, createdAt: -1 });

// ── STAFF CHAT ──────────────────────────────────────────────────────────────
// A conversation between colleagues: one to one, or a named group.
const staffConversationSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  kind:         { type: String, enum: ['direct', 'group'], required: true },
  name:         { type: String, trim: true, maxlength: 80 },  // groups only
  // A direct chat's two members, sorted, joined: one conversation per pair.
  pair_key:     { type: String, default: null },
  members:      [{
    user_id:      { type: Schema.Types.ObjectId, ref: 'User', required: true },
    last_read_at: { type: Date, default: null },
    _id: false,
  }],
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
  last_message_at:      { type: Date, default: null },
  last_message_preview: { type: String, default: '' },
  last_sender_name:     { type: String, default: '' },
}, { timestamps: true });
staffConversationSchema.index({ tenant_id: 1, 'members.user_id': 1, last_message_at: -1 });
staffConversationSchema.index({ tenant_id: 1, pair_key: 1 }, { unique: true, partialFilterExpression: { pair_key: { $type: 'string' } } });

const staffMessageSchema = new Schema({
  tenant_id:       { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  conversation_id: { type: Schema.Types.ObjectId, ref: 'StaffConversation', required: true },
  sender_id:       { type: Schema.Types.ObjectId, ref: 'User', required: true },
  sender_name:     String,
  body:            { type: String, maxlength: 4000, default: '' },
  deleted:         { type: Boolean, default: false },
}, { timestamps: true });
staffMessageSchema.index({ conversation_id: 1, createdAt: -1 });

// ── Shared calendar ──────────────────────────────────────────────────────────
// An all-day event holds midnight UTC of its first and last day (inclusive);
// a timed one holds real instants. A repeating event keeps its first
// occurrence here and is expanded when a range is read.
const calendarEventSchema = new Schema({
  tenant_id:       { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  title:           { type: String, required: true, trim: true, maxlength: 150 },
  description:     { type: String, maxlength: 4000, default: '' },
  location:        { type: String, maxlength: 200, default: '' },
  kind:            { type: String, enum: ['meeting', 'event', 'deadline', 'reminder'], default: 'event' },
  all_day:         { type: Boolean, default: false },
  start_at:        { type: Date, required: true },
  end_at:          { type: Date, required: true },
  repeat:          { type: String, enum: ['none', 'daily', 'weekly', 'monthly', 'yearly'], default: 'none' },
  repeat_until:    { type: Date, default: null },
  // Who it is for, as on the notice board, plus people invited by name.
  audience:        { type: String, enum: ['everyone', 'custom'], default: 'custom' },
  branch_ids:      [{ type: Schema.Types.ObjectId, ref: 'Branch' }],
  department_ids:  [{ type: Schema.Types.ObjectId, ref: 'Department' }],
  roles:           [String],
  user_ids:        [{ type: Schema.Types.ObjectId, ref: 'User' }],
  created_by:      { type: Schema.Types.ObjectId, ref: 'User', required: true },
  created_by_name: String,
  // Minutes before the start to remind people; null for none.
  reminder_minutes: { type: Number, default: null },
  // When the next reminder is due; cleared once the last one has gone.
  next_remind_at:  { type: Date, default: null },
  // The start (08:00 for an all-day event) of the occurrence that reminder is for.
  remind_for:      { type: Date, default: null },
}, { timestamps: true });
calendarEventSchema.index({ tenant_id: 1, start_at: 1 });
calendarEventSchema.index({ tenant_id: 1, repeat: 1 });
calendarEventSchema.index({ next_remind_at: 1 }, { partialFilterExpression: { next_remind_at: { $type: 'date' } } });

// ── Company documents ────────────────────────────────────────────────────────
// Each upload of a document is a version; the newest is the document's file.
const documentFileSchema = new Schema({
  version:          { type: Number, required: true },
  name:             { type: String, required: true },
  mime:             String,
  size:             Number,
  store:            { type: String, enum: ['cloudinary', 'gridfs'], required: true },
  key:              { type: String, required: true },
  note:             { type: String, maxlength: 300, default: '' },
  uploaded_by:      { type: Schema.Types.ObjectId, ref: 'User' },
  uploaded_by_name: String,
  uploaded_at:      { type: Date, default: Date.now },
}, { _id: false });

const companyDocumentSchema = new Schema({
  tenant_id:       { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  title:           { type: String, required: true, trim: true, maxlength: 150 },
  description:     { type: String, maxlength: 2000, default: '' },
  folder:          { type: String, trim: true, maxlength: 60, default: 'General' },
  tags:            [{ type: String, maxlength: 30 }],
  versions:        [documentFileSchema],
  // Who may open it, as on the notice board.
  audience:        { type: String, enum: ['everyone', 'custom'], default: 'everyone' },
  branch_ids:      [{ type: Schema.Types.ObjectId, ref: 'Branch' }],
  department_ids:  [{ type: Schema.Types.ObjectId, ref: 'Department' }],
  roles:           [String],
  // A policy people must confirm they have read; confirming covers one version.
  requires_ack:    { type: Boolean, default: false },
  acks:            [{ user_id: { type: Schema.Types.ObjectId, ref: 'User' }, version: Number, at: { type: Date, default: Date.now } }],
  // A licence, permit or certificate that runs out.
  expires_at:      { type: Date, default: null },
  expiry_alerted_for: { type: Date, default: null, select: false },
  created_by:      { type: Schema.Types.ObjectId, ref: 'User', required: true },
  created_by_name: String,
}, { timestamps: true });
companyDocumentSchema.index({ tenant_id: 1, folder: 1, updatedAt: -1 });
companyDocumentSchema.index({ expires_at: 1 }, { partialFilterExpression: { expires_at: { $type: 'date' } } });

// ── Quotes and proforma invoices ─────────────────────────────────────────────
// What a customer is offered before anything is owed. Accepted, it becomes an
// ordinary draft invoice; nothing reaches the books until then.
const quoteLineSchema = new Schema({
  description: { type: String, required: true, maxlength: 500 },
  quantity:    { type: Number, required: true },
  unit_price:  { type: Number, required: true },
  tax_rate:    { type: Number, default: 0 },
  total:       { type: Number, required: true },   // with tax
  product_id:  { type: Schema.Types.ObjectId, ref: 'Product', default: null },
}, { _id: false });

const quoteSchema = new Schema({
  tenant_id:       { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:       { type: Schema.Types.ObjectId, ref: 'Branch' },
  quote_number:    { type: String, required: true },
  kind:            { type: String, enum: ['quote', 'proforma'], default: 'quote' },
  customer_id:     { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
  customer_name:   { type: String, required: true, maxlength: 150 },
  customer_email:  { type: String, maxlength: 200, default: '' },
  customer_phone:  { type: String, maxlength: 40, default: '' },
  issue_date:      { type: Date, default: Date.now },
  valid_until:     { type: Date, required: true },
  lines:           [quoteLineSchema],
  subtotal:        { type: Number, default: 0 },
  tax_amount:      { type: Number, default: 0 },
  total:           { type: Number, default: 0 },
  notes:           { type: String, maxlength: 2000, default: '' },
  terms:           { type: String, maxlength: 4000, default: '' },
  status:          { type: String, enum: ['draft', 'sent', 'accepted', 'declined', 'expired', 'converted'], default: 'draft' },
  sent_at:         Date,
  viewed_at:       Date,
  decided_at:      Date,
  decided_by_name: { type: String, maxlength: 120, default: '' },   // who answered: the customer's name, or the staff member
  decided_online:  { type: Boolean, default: false },
  decline_reason:  { type: String, maxlength: 1000, default: '' },
  invoice_id:      { type: Schema.Types.ObjectId, ref: 'Invoice', default: null },
  converted_at:    Date,
  // The customer's private link to view and answer it.
  public_token:    { type: String, default: null },
  created_by:      { type: Schema.Types.ObjectId, ref: 'User' },
  created_by_name: String,
}, { timestamps: true });
quoteSchema.index({ tenant_id: 1, quote_number: 1 }, { unique: true });
quoteSchema.index({ tenant_id: 1, status: 1, issue_date: -1 });
quoteSchema.index({ public_token: 1 }, { unique: true, partialFilterExpression: { public_token: { $type: 'string' } } });

[announcementSchema, staffConversationSchema, staffMessageSchema, calendarEventSchema, companyDocumentSchema, quoteSchema].forEach(withJson);

// ── Receivables: recurring invoices and customer reminders ───────────────────
const recurringInvoiceSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  branch_id:      { type: Schema.Types.ObjectId, ref: 'Branch', default: null },
  name:           { type: String, default: '' },            // e.g. "Monthly retainer"
  // Set when the profile bills a project's retainer, so its invoices land on the project.
  project_id:     { type: Schema.Types.ObjectId, ref: 'Project', default: null },
  customer_id:    { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
  customer_name:  { type: String, required: true },
  customer_email: { type: String, default: '' },
  customer_phone: { type: String, default: '' },
  lines:          [{ _id: false, description: String, quantity: Number, unit_price: Number, tax_rate: { type: Number, default: 0 }, total: Number }],
  subtotal:       { type: Number, default: 0 },
  tax_amount:     { type: Number, default: 0 },
  total:          { type: Number, default: 0 },
  notes:          { type: String, default: '' },
  frequency:      { type: String, enum: ['weekly', 'monthly', 'quarterly', 'yearly'], default: 'monthly' },
  every:          { type: Number, default: 1, min: 1, max: 12 },
  start_date:     { type: Date, required: true },          // the first invoice date; later ones keep its day of the month
  end_date:       { type: Date, default: null },
  max_count:      { type: Number, default: null },
  due_days:       { type: Number, default: 14 },
  // draft: made for someone to check and send; send: sent and posted, and the customer told
  mode:           { type: String, enum: ['draft', 'send'], default: 'draft' },
  send_by:        { type: String, enum: ['none', 'email', 'sms'], default: 'email' },
  status:         { type: String, enum: ['active', 'paused', 'ended'], default: 'active' },
  next_run:       { type: Date, default: null },
  count:          { type: Number, default: 0 },            // invoices made so far
  last_invoice_id:{ type: Schema.Types.ObjectId, ref: 'Invoice', default: null },
  last_run_at:    { type: Date, default: null },
  last_error:     { type: String, default: '' },
  created_by:     { type: Schema.Types.ObjectId, ref: 'User' },
  created_by_name:{ type: String, default: '' },
}, { timestamps: true });
recurringInvoiceSchema.index({ status: 1, next_run: 1 });
withJson(recurringInvoiceSchema);

const receivableSettingsSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, unique: true },
  reminders_on:{ type: Boolean, default: false },
  by_email:    { type: Boolean, default: true },
  by_sms:      { type: Boolean, default: false },
  before_days: { type: Number, default: 3 },               // 0: no reminder before the due date
  after_days:  { type: [Number], default: [1, 7, 14, 30] },
  note:        { type: String, default: '' },              // e.g. how to pay: MoMo number, bank account
  updated_by_name: { type: String, default: '' },
}, { timestamps: true });
withJson(receivableSettingsSchema);

// ── Imports ──────────────────────────────────────────────────────────────────
const importLogSchema = new Schema({
  tenant_id:   { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  kind:        { type: String, required: true },
  file_name:   { type: String, default: '' },
  status:      { type: String, enum: ['running', 'done', 'failed'], default: 'running' },
  rows:        { type: Number, default: 0 },
  created:     { type: Number, default: 0 },
  updated:     { type: Number, default: 0 },
  skipped:     { type: Number, default: 0 },
  failed:      { type: Number, default: 0 },
  as_of:       { type: Date, default: null },
  message:     { type: String, default: '' },
  by:          { type: Schema.Types.ObjectId, ref: 'User' },
  by_name:     { type: String, default: '' },
  finished_at: { type: Date, default: null },
}, { timestamps: true });
// One import at a time per business: a second click cannot run the same file twice.
importLogSchema.index({ tenant_id: 1 }, { unique: true, partialFilterExpression: { status: 'running' }, name: 'one_running_import' });
importLogSchema.index({ tenant_id: 1, createdAt: -1 });
withJson(importLogSchema);

// ── Petty cash ───────────────────────────────────────────────────────────────
// A box of cash kept for small spending, topped up from the bank to a set
// float. Every movement is an entry; `balance` is kept in step with them.
const pettyCashBoxSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:      { type: Schema.Types.ObjectId, ref: 'Branch', default: null },
  name:           { type: String, required: true, trim: true, maxlength: 120 },
  custodian_id:   { type: Schema.Types.ObjectId, ref: 'User', default: null },
  custodian_name: { type: String, default: '' },
  float:          { type: Number, default: 0 },      // what a top-up brings it back to
  spend_limit:    { type: Number, default: 0 },      // largest single spend without a manager; 0 = none
  balance:        { type: Number, default: 0 },
  low_warned_at:  { type: Date, default: null },
  last_count:     { at: Date, counted: Number, difference: Number, by_name: String },
  is_active:      { type: Boolean, default: true },
  created_by:     { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
pettyCashBoxSchema.index({ tenant_id: 1, is_active: 1, name: 1 });
withJson(pettyCashBoxSchema);

const pettyCashEntrySchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  box_id:        { type: Schema.Types.ObjectId, ref: 'PettyCashBox', required: true },
  kind:          { type: String, enum: ['top_up', 'spend', 'count', 'return'], required: true },
  amount:        { type: Number, required: true },  // how much money moved; for a count, the difference
  change:        { type: Number, required: true },  // + into the box, − out of it
  balance_after: { type: Number, required: true },
  title:         { type: String, default: '' },
  category:      { type: String, default: '' },
  paid_to:       { type: String, default: '' },
  description:   { type: String, default: '' },
  date:          { type: Date, default: Date.now },
  receipt:       { file: String, mime_type: String, name: String },
  counted:       { type: Number, default: null },
  expense_id:    { type: Schema.Types.ObjectId, ref: 'Expense', default: null },
  journal_entry_id: { type: Schema.Types.ObjectId, ref: 'JournalEntry', default: null },
  by:            { type: Schema.Types.ObjectId, ref: 'User' },
  by_name:       { type: String, default: '' },
  voided:        { type: Boolean, default: false },
  voided_by_name:{ type: String, default: '' },
  voided_at:     { type: Date, default: null },
  void_reason:   { type: String, default: '' },
}, { timestamps: true });
pettyCashEntrySchema.index({ tenant_id: 1, box_id: 1, date: -1, createdAt: -1 });
withJson(pettyCashEntrySchema);

// ── Stock batches and serial numbers ─────────────────────────────────────────
// A batch is stock that arrived together with one expiry date: how much came
// and how much is left. Sales take from the batch that expires first.
const stockBatchSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  product_id:    { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  branch_id:     { type: Schema.Types.ObjectId, ref: 'Branch', default: null },
  batch_number:  { type: String, default: '' },
  expiry_date:   { type: Date, default: null },
  received_qty:  { type: Number, default: 0 },
  remaining_qty: { type: Number, default: 0 },
  cost_price:    { type: Number, default: null },
  supplier_name: { type: String, default: '' },
  reference:     { type: String, default: '' },     // the PO, transfer or adjustment it came in on
  received_at:   { type: Date, default: Date.now },
  warned_at:     { type: Date, default: null },     // when the business was told it is close to expiry
}, { timestamps: true });
stockBatchSchema.index({ tenant_id: 1, product_id: 1, branch_id: 1, remaining_qty: 1, expiry_date: 1 });
stockBatchSchema.index({ tenant_id: 1, remaining_qty: 1, expiry_date: 1 });
withJson(stockBatchSchema);

// One unit of a product, known by its serial number, from arrival to sale and
// any warranty work after.
const stockSerialSchema = new Schema({
  tenant_id:      { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  product_id:     { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  branch_id:      { type: Schema.Types.ObjectId, ref: 'Branch', default: null },
  serial:         { type: String, required: true, trim: true },
  status:         { type: String, enum: ['in_stock', 'sold', 'written_off'], default: 'in_stock' },
  cost_price:     { type: Number, default: null },
  received_at:    { type: Date, default: Date.now },
  received_ref:   { type: String, default: '' },
  order_id:       { type: Schema.Types.ObjectId, ref: 'Order', default: null },
  order_number:   { type: String, default: '' },
  customer_id:    { type: Schema.Types.ObjectId, ref: 'Customer', default: null },
  customer_name:  { type: String, default: '' },
  customer_phone: { type: String, default: '' },
  sold_at:        { type: Date, default: null },
  warranty_until: { type: Date, default: null },
  history: [{
    _id: false,
    at: { type: Date, default: Date.now },
    event: { type: String, enum: ['received', 'sold', 'returned', 'transferred', 'warranty_claim', 'repaired', 'replaced', 'note', 'written_off'] },
    note: { type: String, default: '' },
    ref: { type: String, default: '' },
    by_name: { type: String, default: '' },
  }],
}, { timestamps: true });
stockSerialSchema.index({ tenant_id: 1, product_id: 1, serial: 1 }, { unique: true });
stockSerialSchema.index({ tenant_id: 1, serial: 1 });
stockSerialSchema.index({ tenant_id: 1, product_id: 1, status: 1, branch_id: 1 });
stockSerialSchema.index({ tenant_id: 1, order_id: 1 });
withJson(stockSerialSchema);

// ── HR: recruitment, checklists, conduct, training, rota ─────────────────────
const fileSchema = new Schema({ data: String, name: String, mime: String, size: Number }, { _id: false });

const jobOpeningSchema = new Schema({
  tenant_id:       { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  title:           { type: String, required: true, trim: true },
  department:      { type: String, default: '' },
  branch_id:       { type: Schema.Types.ObjectId, ref: 'Branch', default: null },
  location:        { type: String, default: '' },
  employment_type: { type: String, enum: ['full_time', 'part_time', 'contract', 'intern'], default: 'full_time' },
  description:     { type: String, default: '' },
  requirements:    { type: String, default: '' },
  salary_text:     { type: String, default: '' },
  openings:        { type: Number, default: 1 },
  closing_date:    { type: Date, default: null },
  status:          { type: String, enum: ['draft', 'open', 'closed'], default: 'draft' },
  created_by:      { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
jobOpeningSchema.index({ tenant_id: 1, status: 1, createdAt: -1 });
withJson(jobOpeningSchema);

const STAGES = ['applied', 'shortlisted', 'interview', 'offer', 'hired', 'rejected'];
const applicantSchema = new Schema({
  tenant_id:          { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  job_id:             { type: Schema.Types.ObjectId, ref: 'JobOpening', required: true },
  name:               { type: String, required: true, trim: true },
  email:              { type: String, default: '', lowercase: true, trim: true },
  phone:              { type: String, default: '' },
  cover_note:         { type: String, default: '' },
  cv:                 { type: fileSchema, default: null },
  source:             { type: String, enum: ['careers_page', 'manual', 'referral'], default: 'manual' },
  stage:              { type: String, enum: STAGES, default: 'applied' },
  rating:             { type: Number, min: 0, max: 5, default: 0 },
  interview_at:       { type: Date, default: null },
  interview_place:    { type: String, default: '' },
  notes:              [{ _id: false, at: { type: Date, default: Date.now }, by_name: String, text: String }],
  hired_employee_id:  { type: Schema.Types.ObjectId, ref: 'Employee', default: null },
  ip:                 { type: String, default: '' },
}, { timestamps: true });
applicantSchema.index({ tenant_id: 1, job_id: 1, stage: 1, createdAt: -1 });
applicantSchema.index({ tenant_id: 1, job_id: 1, email: 1 });
withJson(applicantSchema);

const OWNERS = ['hr', 'manager', 'it', 'finance', 'employee'];
const checklistTemplateSchema = new Schema({
  tenant_id: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  kind:      { type: String, enum: ['onboarding', 'offboarding'], required: true },
  name:      { type: String, required: true, trim: true },
  items:     [{ _id: false, title: String, owner: { type: String, enum: OWNERS, default: 'hr' }, due_days: { type: Number, default: 0 } }],
}, { timestamps: true });
checklistTemplateSchema.index({ tenant_id: 1, kind: 1 });
withJson(checklistTemplateSchema);

const employeeChecklistSchema = new Schema({
  tenant_id:     { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  employee_id:   { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  employee_name: { type: String, default: '' },
  kind:          { type: String, enum: ['onboarding', 'offboarding'], required: true },
  name:          { type: String, default: '' },
  items: [{
    title:        String,
    owner:        { type: String, enum: OWNERS, default: 'hr' },
    due_date:     { type: Date, default: null },
    done:         { type: Boolean, default: false },
    done_at:      { type: Date, default: null },
    done_by_name: { type: String, default: '' },
    note:         { type: String, default: '' },
  }],
  status:        { type: String, enum: ['open', 'done', 'cancelled'], default: 'open' },
  started_by:    { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
employeeChecklistSchema.index({ tenant_id: 1, status: 1, kind: 1 });
employeeChecklistSchema.index({ tenant_id: 1, employee_id: 1 });
withJson(employeeChecklistSchema);

const conductCaseSchema = new Schema({
  tenant_id:         { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  employee_id:       { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  kind:              { type: String, enum: ['verbal_warning', 'written_warning', 'final_warning', 'suspension', 'dismissal', 'note', 'commendation'], required: true },
  title:             { type: String, required: true, trim: true },
  incident_date:     { type: Date, required: true },
  details:           { type: String, default: '' },
  action:            { type: String, default: '' },
  expires_at:        { type: Date, default: null },     // a warning stops counting after this
  issued_by:         { type: Schema.Types.ObjectId, ref: 'User' },
  issued_by_name:    { type: String, default: '' },
  share_with_employee: { type: Boolean, default: true },
  acknowledged_at:   { type: Date, default: null },
  employee_response: { type: String, default: '' },
  withdrawn_at:      { type: Date, default: null },
  withdrawn_reason:  { type: String, default: '' },
}, { timestamps: true });
conductCaseSchema.index({ tenant_id: 1, employee_id: 1, incident_date: -1 });
withJson(conductCaseSchema);

const trainingRecordSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  employee_id:  { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  title:        { type: String, required: true, trim: true },
  kind:         { type: String, enum: ['course', 'certification', 'licence'], default: 'course' },
  provider:     { type: String, default: '' },
  completed_on: { type: Date, default: null },
  expires_on:   { type: Date, default: null },
  cost:         { type: Number, default: 0 },
  certificate:  { type: fileSchema, default: null },
  notes:        { type: String, default: '' },
  warned_at:    { type: Date, default: null },
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
trainingRecordSchema.index({ tenant_id: 1, employee_id: 1 });
trainingRecordSchema.index({ expires_on: 1, warned_at: 1 });
withJson(trainingRecordSchema);

const rotaShiftSchema = new Schema({
  tenant_id:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:    { type: Schema.Types.ObjectId, ref: 'Branch', default: null },
  employee_id:  { type: Schema.Types.ObjectId, ref: 'Employee', required: true },
  date:         { type: String, required: true },   // YYYY-MM-DD, the day the shift starts
  start:        { type: String, required: true },   // HH:MM
  end:          { type: String, required: true },   // HH:MM; earlier than start means it ends the next day
  role:         { type: String, default: '' },
  note:         { type: String, default: '' },
  published_at: { type: Date, default: null },      // null: a draft, or changed since the staff were told
  created_by:   { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });
rotaShiftSchema.index({ tenant_id: 1, date: 1, branch_id: 1 });
rotaShiftSchema.index({ tenant_id: 1, employee_id: 1, date: 1 });
withJson(rotaShiftSchema);

// ── CAPITAL — money owners, partners and investors put in or take out ───────
// Each entry posts one journal entry (source 'capital'); voiding reverses it.
const capitalEntrySchema = new Schema({
  tenant_id:        { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:        { type: Schema.Types.ObjectId, ref: 'Branch' },
  type:             { type: String, enum: ['contribution', 'withdrawal'], required: true },
  contributor_name: { type: String, required: true, trim: true, maxlength: 120 },
  contributor_kind: { type: String, enum: ['owner', 'partner', 'investor'], default: 'owner' },
  amount:           { type: Number, required: true, min: 0.01 },
  method:           { type: String, enum: ['cash', 'mobile_money', 'bank_transfer', 'cheque', 'card'], default: 'bank_transfer' },
  entry_date:       { type: Date, required: true },
  reference:        { type: String, trim: true, maxlength: 60 },
  notes:            { type: String, maxlength: 1000 },
  status:           { type: String, enum: ['posted', 'voided'], default: 'posted' },
  journal_entry_id: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  void_reason:      String,
  voided_at:        Date,
  voided_by:        { type: Schema.Types.ObjectId, ref: 'User' },
  created_by:       { type: Schema.Types.ObjectId, ref: 'User' },
  created_by_name:  String,
}, { timestamps: true });
capitalEntrySchema.index({ tenant_id: 1, status: 1, entry_date: -1 });

// ── INVESTMENT — money the business puts to work elsewhere ──────────────────
// The placement posts one journal entry (source 'investment'); every return,
// cash-out or write-off is a movement with its own entry.
const investmentMovementSchema = new Schema({
  type:             { type: String, enum: ['return', 'cash_out', 'write_off'], required: true },
  amount:           { type: Number, required: true, min: 0.01 },
  principal_part:   { type: Number, default: 0 },   // how much of the original sum it settles
  gain_part:        { type: Number, default: 0 },   // above the principal: a gain; a write-off: a loss
  movement_date:    { type: Date, required: true },
  method:           { type: String, enum: ['cash', 'mobile_money', 'bank_transfer', 'cheque', 'card'], default: 'bank_transfer' },
  notes:            { type: String, maxlength: 500 },
  status:           { type: String, enum: ['posted', 'voided'], default: 'posted' },
  journal_entry_id: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  void_reason:      String,
  created_by:       { type: Schema.Types.ObjectId, ref: 'User' },
  created_by_name:  String,
}, { timestamps: true });

const investmentSchema = new Schema({
  tenant_id:        { type: Schema.Types.ObjectId, ref: 'Tenant', required: true },
  branch_id:        { type: Schema.Types.ObjectId, ref: 'Branch' },
  name:             { type: String, required: true, trim: true, maxlength: 150 },
  kind:             { type: String, enum: ['fixed_deposit', 'treasury_bill', 'bonds', 'shares', 'mutual_fund', 'property', 'business', 'other'], default: 'fixed_deposit' },
  institution:      { type: String, trim: true, maxlength: 150 },
  amount:           { type: Number, required: true, min: 0.01 },
  method:           { type: String, enum: ['cash', 'mobile_money', 'bank_transfer', 'cheque', 'card'], default: 'bank_transfer' },
  invested_on:      { type: Date, required: true },
  rate_pct:         { type: Number, min: 0, max: 1000 },
  maturity_date:    Date,
  reference:        { type: String, trim: true, maxlength: 60 },
  notes:            { type: String, maxlength: 1000 },
  status:           { type: String, enum: ['active', 'closed', 'voided'], default: 'active' },
  movements:        [investmentMovementSchema],
  journal_entry_id: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  void_reason:      String,
  voided_at:        Date,
  voided_by:        { type: Schema.Types.ObjectId, ref: 'User' },
  created_by:       { type: Schema.Types.ObjectId, ref: 'User' },
  created_by_name:  String,
}, { timestamps: true });
investmentSchema.index({ tenant_id: 1, status: 1, invested_on: -1 });
[capitalEntrySchema, investmentSchema, investmentMovementSchema].forEach(withJson);

module.exports = {
  Announcement:      mongoose.model('Announcement', announcementSchema),
  StaffConversation: mongoose.model('StaffConversation', staffConversationSchema),
  StaffMessage:      mongoose.model('StaffMessage', staffMessageSchema),
  CalendarEvent:     mongoose.model('CalendarEvent', calendarEventSchema),
  CompanyDocument:   mongoose.model('CompanyDocument', companyDocumentSchema),
  Quote:             mongoose.model('Quote', quoteSchema),
  RecurringInvoice:  mongoose.model('RecurringInvoice', recurringInvoiceSchema),
  ReceivableSettings: mongoose.model('ReceivableSettings', receivableSettingsSchema),
  ImportLog:         mongoose.model('ImportLog', importLogSchema),
  PettyCashBox:      mongoose.model('PettyCashBox', pettyCashBoxSchema),
  PettyCashEntry:    mongoose.model('PettyCashEntry', pettyCashEntrySchema),
  StockBatch:        mongoose.model('StockBatch', stockBatchSchema),
  StockSerial:       mongoose.model('StockSerial', stockSerialSchema),
  JobOpening:        mongoose.model('JobOpening', jobOpeningSchema),
  Applicant:         mongoose.model('Applicant', applicantSchema),
  ChecklistTemplate: mongoose.model('ChecklistTemplate', checklistTemplateSchema),
  EmployeeChecklist: mongoose.model('EmployeeChecklist', employeeChecklistSchema),
  ConductCase:       mongoose.model('ConductCase', conductCaseSchema),
  TrainingRecord:    mongoose.model('TrainingRecord', trainingRecordSchema),
  RotaShift:         mongoose.model('RotaShift', rotaShiftSchema),
  CapitalEntry:      mongoose.model('CapitalEntry', capitalEntrySchema),
  Investment:        mongoose.model('Investment', investmentSchema),
  withJson,
};
