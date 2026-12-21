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

[announcementSchema, staffConversationSchema, staffMessageSchema].forEach(withJson);

module.exports = {
  Announcement:      mongoose.model('Announcement', announcementSchema),
  StaffConversation: mongoose.model('StaffConversation', staffConversationSchema),
  StaffMessage:      mongoose.model('StaffMessage', staffMessageSchema),
  withJson,
};
