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

[announcementSchema, staffConversationSchema, staffMessageSchema, calendarEventSchema, companyDocumentSchema].forEach(withJson);

module.exports = {
  Announcement:      mongoose.model('Announcement', announcementSchema),
  StaffConversation: mongoose.model('StaffConversation', staffConversationSchema),
  StaffMessage:      mongoose.model('StaffMessage', staffMessageSchema),
  CalendarEvent:     mongoose.model('CalendarEvent', calendarEventSchema),
  CompanyDocument:   mongoose.model('CompanyDocument', companyDocumentSchema),
  withJson,
};
