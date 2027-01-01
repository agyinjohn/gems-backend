const express = require('express');
const router = express.Router();
const { authenticate, requireTenant, authorize } = require('../middleware/auth');
const limits = require('../middleware/rateLimits');
const audit = require('../utils/audit');
const bcrypt = require('bcryptjs');
const { Tenant, User } = require('../models');
const dataClear = require('../services/dataClearService');
const { writeCompanyExport } = require('../services/companyExportService');
const team = require('../controllers/teamController');

/**
 * The company's own workspace: its data, its people talking to each other,
 * its calendar and its documents. Mounted at the root; every route signs in on
 * its own path so nothing here runs for other requests.
 */

// ── Company data export ──────────────────────────────────────────────────────
// The owner's own copy of everything the business holds.
// ── Clearing data (owner only) ───────────────────────────────────────────────
const ownerOnly = [authenticate, requireTenant, authorize('business_owner')];
const CONFIRM_WORD = 'CLEAR';

router.get('/company-data/clear/options', ...ownerOnly, (req, res) => {
  res.json({ success: true, data: { categories: dataClear.listCategories(), confirm_word: CONFIRM_WORD } });
});

router.post('/company-data/clear/preview', ...ownerOnly, async (req, res) => {
  let choice;
  try { choice = dataClear.readChoice(req.body); } catch (e) { return res.status(400).json({ success: false, message: e.message }); }
  const data = await dataClear.preview(req.tenant_id, choice.keys, choice.range);
  res.json({ success: true, data });
});

router.post('/company-data/clear', ...ownerOnly, limits.dataClear, async (req, res) => {
  let choice;
  try { choice = dataClear.readChoice(req.body); } catch (e) { return res.status(400).json({ success: false, message: e.message }); }
  if (req.body.confirm !== CONFIRM_WORD) {
    return res.status(400).json({ success: false, message: `Type ${CONFIRM_WORD} to confirm.` });
  }
  const me = await User.findById(req.user._id).select('+password_hash');
  const password = req.body.password;
  if (!me || typeof password !== 'string' || !(await bcrypt.compare(password, me.password_hash || ''))) {
    audit(req, 'CLEAR_COMPANY_DATA', 'settings', 'Clearing data refused: wrong password', { categories: choice.keys }, 'failed');
    return res.status(401).json({ success: false, message: 'That password is not right.' });
  }
  const closed = await dataClear.closedPeriodsHit(req.tenant_id, choice.keys, choice.range);
  if (closed.length) {
    return res.status(409).json({
      success: false,
      message: `This reaches into a closed accounting period (${closed.map((p) => p.name).join(', ')}). Reopen it under Accounting first, or pick dates outside it.`,
    });
  }
  const result = await dataClear.clear(req.tenant_id, choice.keys, choice.range);
  const when = choice.range ? `${req.body.from} to ${req.body.to}` : 'all time';
  const labels = choice.keys.map((k) => dataClear.byKey.get(k).label).join(', ');
  audit(req, 'CLEAR_COMPANY_DATA', 'settings', `Cleared ${result.total} records (${labels}) for ${when}`,
    { categories: choice.keys, period: when, counts: result.counts, journal_entries: result.journal_entries });
  res.json({ success: true, data: result });
});

router.get('/company-data/export', authenticate, requireTenant, authorize('business_owner'), limits.companyExport, async (req, res) => {
  const tenant = await Tenant.findById(req.tenant_id).select('business_name slug').lean();
  if (!tenant) return res.status(404).json({ success: false, message: 'Business not found.' });
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${tenant.slug || 'business'}-gems-export-${stamp}.zip"`);
  res.setHeader('Cache-Control', 'no-store');
  try {
    const counts = await writeCompanyExport(tenant, res);
    const records = Object.values(counts).reduce((a, b) => a + b, 0);
    audit(req, 'EXPORT_COMPANY_DATA', 'settings', `Downloaded a full data export (${records} records)`, { tables: Object.keys(counts).length, records });
  } catch (err) {
    console.error('[EXPORT] failed:', err.message);
    audit(req, 'EXPORT_COMPANY_DATA', 'settings', 'Data export failed part-way', { error: err.message }, 'failed');
    // Headers are gone by now; cutting the stream makes the download fail visibly.
    res.destroy(err);
  }
});

// ── Notice board ─────────────────────────────────────────────────────────────
const signedIn = [authenticate, requireTenant];
router.get('/announcements', signedIn, team.listAnnouncements);
router.get('/announcements/unread-count', signedIn, team.unreadAnnouncements);
router.post('/announcements', signedIn, team.createAnnouncement);
router.put('/announcements/:id', signedIn, team.updateAnnouncement);
router.delete('/announcements/:id', signedIn, team.deleteAnnouncement);
router.post('/announcements/:id/read', signedIn, team.readAnnouncement);
router.get('/announcements/:id/readers', signedIn, team.announcementReaders);

// ── Staff chat ───────────────────────────────────────────────────────────────
router.get('/staff-chat/people', signedIn, team.chatPeople);
router.get('/staff-chat/conversations', signedIn, team.listConversations);
router.get('/staff-chat/unread', signedIn, team.chatUnread);
router.post('/staff-chat/direct', signedIn, team.openDirect);
router.post('/staff-chat/groups', signedIn, team.createGroup);
router.patch('/staff-chat/groups/:id', signedIn, team.updateGroup);
router.get('/staff-chat/conversations/:id/messages', signedIn, team.listMessages);
router.post('/staff-chat/conversations/:id/messages', signedIn, team.sendMessage);
router.post('/staff-chat/conversations/:id/read', signedIn, team.markConversationRead);
router.delete('/staff-chat/messages/:id', signedIn, team.deleteMessage);

// ── Shared calendar ──────────────────────────────────────────────────────────
const calendar = require('../controllers/calendarController');
router.get('/calendar', signedIn, calendar.listCalendar);
router.post('/calendar/events', signedIn, calendar.createEvent);
router.get('/calendar/events/:id', signedIn, calendar.getEvent);
router.put('/calendar/events/:id', signedIn, calendar.updateEvent);
router.delete('/calendar/events/:id', signedIn, calendar.deleteEvent);

// ── Company documents ────────────────────────────────────────────────────────
const docs = require('../controllers/documentController');
const { libraryFile } = require('../middleware/uploadMiddleware');
router.get('/documents', signedIn, docs.listDocuments);
router.post('/documents', signedIn, limits.documentUpload, libraryFile, docs.createDocument);
router.get('/documents/:id', signedIn, docs.getDocument);
router.put('/documents/:id', signedIn, docs.updateDocument);
router.delete('/documents/:id', signedIn, docs.deleteDocument);
router.post('/documents/:id/versions', signedIn, limits.documentUpload, libraryFile, docs.addVersion);
router.get('/documents/:id/download', signedIn, docs.downloadDocument);
router.post('/documents/:id/acknowledge', signedIn, docs.acknowledge);
router.get('/documents/:id/acknowledgements', signedIn, docs.acknowledgements);

// ── Imports ──────────────────────────────────────────────────────────────────
const imports = require('../controllers/importController');
router.get('/imports', signedIn, imports.kinds);
router.get('/imports/history', signedIn, imports.history);
router.post('/imports/:kind/check', signedIn, limits.importRows, imports.checkRows);
router.post('/imports/:kind/run', signedIn, limits.importRows, imports.runRows);

// ── Quotes and proforma invoices ─────────────────────────────────────────────
const quotes = require('../controllers/quoteController');
const { requireFeature } = require('../middleware/featureFlags');
const selling = [...signedIn, requireFeature('accounting')];

// ── Suggested purchase orders ────────────────────────────────────────────────
const { requireModule } = require('../middleware/moduleAccess');
const reorder = require('../services/reorderService');
const { resolveWriteBranchId } = require('../middleware/branchScope');
const buying = [...signedIn, requireModule('procurement'), requireFeature('procurement')];
const ORDERERS = ['business_owner', 'procurement_officer', 'branch_manager', 'warehouse_staff'];
const ordersFail = (res, err) => res.status(err.status || 500).json({ success: false, message: err.message || 'Request failed.' });
router.get('/reorder/suggestions', buying, authorize(...ORDERERS), async (req, res) => {
  res.json({ success: true, data: await reorder.suggestions(req.tenant_id, req.branchFilter?.branch_id || null, req.query) });
});
router.post('/reorder/orders', buying, authorize('business_owner', 'procurement_officer'), async (req, res) => {
  try {
    const made = await reorder.createOrders(req.tenant_id, req.user._id, await resolveWriteBranchId(req), req.body);
    audit(req, 'CREATE', 'procurement', `Made ${made.length} draft purchase order${made.length === 1 ? '' : 's'} from suggestions`, { orders: made.map((m) => m.po_number) });
    res.status(201).json({ success: true, data: made });
  } catch (err) { ordersFail(res, err); }
});

// ── Petty cash ───────────────────────────────────────────────────────────────
const petty = require('../controllers/pettyCashController');
router.get('/petty-cash', signedIn, petty.list);
router.post('/petty-cash', signedIn, petty.create);
router.put('/petty-cash/:id', signedIn, petty.update);
router.get('/petty-cash/:id/entries', signedIn, petty.entries);
router.get('/petty-cash/:id/entries/:entryId/receipt', signedIn, petty.receipt);
router.post('/petty-cash/:id/spend', signedIn, petty.spend);
router.post('/petty-cash/:id/top-up', signedIn, petty.topUp);
router.post('/petty-cash/:id/return', signedIn, petty.returnToBank);
router.post('/petty-cash/:id/count', signedIn, petty.count);
router.post('/petty-cash/:id/entries/:entryId/void', signedIn, petty.voidEntry);

router.get('/quotes', selling, quotes.listQuotes);
router.post('/quotes', selling, quotes.createQuote);
router.get('/quotes/:id', selling, quotes.getQuote);
router.put('/quotes/:id', selling, quotes.updateQuote);
router.delete('/quotes/:id', selling, quotes.deleteQuote);
router.post('/quotes/:id/send', selling, quotes.sendQuote);
router.post('/quotes/:id/decision', selling, quotes.recordDecision);
router.post('/quotes/:id/convert', selling, quotes.convertQuote);
router.post('/quotes/:id/duplicate', selling, quotes.duplicateQuote);
// ── Receivables: who owes, statements, reminders, recurring invoices ─────────
const recv = require('../controllers/receivablesController');
router.get('/receivables', selling, recv.summary);
router.get('/receivables/invoices', selling, recv.customerInvoices);
router.get('/receivables/statement', selling, recv.statement);
router.post('/receivables/statement/send', selling, recv.sendStatement);
router.post('/receivables/invoices/:id/remind', selling, recv.remindNow);
router.put('/receivables/invoices/:id/reminders', selling, recv.pauseReminders);
router.get('/receivables/invoices/:id/link', selling, recv.shareLink);
router.get('/receivables/settings', selling, recv.getSettings);
router.put('/receivables/settings', selling, recv.putSettings);
router.get('/recurring-invoices', selling, recv.listRecurring);
router.post('/recurring-invoices', selling, recv.createRecurring);
router.get('/recurring-invoices/:id', selling, recv.getRecurring);
router.put('/recurring-invoices/:id', selling, recv.updateRecurring);
router.delete('/recurring-invoices/:id', selling, recv.deleteRecurring);
router.post('/recurring-invoices/:id/status', selling, recv.setRecurringStatus);
router.post('/recurring-invoices/:id/run', selling, recv.runNow);
router.get('/invoice-link/:token', limits.quoteLink, recv.publicInvoice);
// The customer's own link: no sign-in, so rate-limited by address.
router.get('/quote-link/:token', limits.quoteLink, quotes.publicQuote);
router.post('/quote-link/:token/respond', limits.quoteLink, quotes.publicRespond);

// ── People: recruitment, checklists, conduct, training, rota ─────────────────
const people = require('../controllers/peopleController');
const hrTeam = [...signedIn, requireModule('hr'), authorize('business_owner', 'hr_manager')];
const rotaTeam = [...signedIn, requireModule('hr'), authorize('business_owner', 'hr_manager', 'branch_manager')];
router.get('/hr/jobs', hrTeam, people.listJobs);
router.post('/hr/jobs', hrTeam, people.createJob);
router.put('/hr/jobs/:id', hrTeam, people.updateJob);
router.delete('/hr/jobs/:id', hrTeam, people.deleteJob);
router.get('/hr/jobs/:id/applicants', hrTeam, people.listApplicants);
router.post('/hr/jobs/:id/applicants', hrTeam, people.addApplicant);
router.put('/hr/applicants/:id', hrTeam, people.updateApplicant);
router.get('/hr/applicants/:id/cv', hrTeam, people.applicantCv);
router.post('/hr/applicants/:id/hire', hrTeam, people.hire);
router.get('/careers/:slug', limits.quoteLink, people.publicJobs);
router.post('/careers/:slug/jobs/:jobId/apply', limits.careersApply, people.publicApply);

router.get('/hr/checklist-templates', hrTeam, people.listTemplates);
router.post('/hr/checklist-templates', hrTeam, people.createTemplate);
router.put('/hr/checklist-templates/:id', hrTeam, people.updateTemplate);
router.delete('/hr/checklist-templates/:id', hrTeam, people.deleteTemplate);
router.get('/hr/checklists', hrTeam, people.listChecklists);
router.post('/hr/checklists', hrTeam, people.startChecklist);
router.patch('/hr/checklists/:id/items/:itemId', hrTeam, people.tickChecklist);
router.post('/hr/checklists/:id/cancel', hrTeam, people.cancelChecklist);

router.get('/hr/conduct', hrTeam, people.listConduct);
router.post('/hr/conduct', hrTeam, people.createConduct);
router.post('/hr/conduct/:id/withdraw', hrTeam, people.withdrawConduct);

router.get('/hr/training', hrTeam, people.listTraining);
router.post('/hr/training', hrTeam, people.createTraining);
router.put('/hr/training/:id', hrTeam, people.updateTraining);
router.delete('/hr/training/:id', hrTeam, people.deleteTraining);
router.get('/hr/training/:id/certificate', hrTeam, people.trainingCertificate);

router.get('/rota', rotaTeam, people.getRota);
router.post('/rota/shifts', rotaTeam, people.createShift);
router.put('/rota/shifts/:id', rotaTeam, people.updateShift);
router.delete('/rota/shifts/:id', rotaTeam, people.deleteShift);
router.post('/rota/copy', rotaTeam, people.copyWeek);
router.post('/rota/publish', rotaTeam, people.publishWeek);

// ── Timesheets: hours booked on projects, and their approval ────────────────
const timesheets = require('../controllers/timesheetController');
const timeTrack = [...signedIn, requireFeature('projects')];
router.get('/timesheets/mine', timeTrack, timesheets.myWeek);
router.post('/timesheets/entries', timeTrack, timesheets.addEntry);
router.put('/timesheets/entries/:entryId', timeTrack, timesheets.updateEntry);
router.delete('/timesheets/entries/:entryId', timeTrack, timesheets.removeEntry);
router.post('/timesheets/submit', timeTrack, timesheets.submitWeek);
router.post('/timesheets/timer/start', timeTrack, timesheets.startTimer);
router.post('/timesheets/timer/stop', timeTrack, timesheets.stopTimer);
router.get('/timesheets/approvals', timeTrack, timesheets.listApprovals);
router.post('/timesheets/approvals', timeTrack, timesheets.decide);

module.exports = router;
