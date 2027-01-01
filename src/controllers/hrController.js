const hr = require('../services/hrService');
const audit = require('../utils/audit');
const { notifyLater } = require('../services/staffNotifyService');

const listEmployees = async (req, res) => {
  const data = await hr.listEmployees(req.tenant_id, req.branchFilter);
  res.json({ success: true, data });
};

const getEmployee = async (req, res) => {
  const data = await hr.getEmployee(req.tenant_id, req.params.id);
  res.json({ success: true, data });
};

const listLinkableUsers = async (req, res) => {
  const data = await hr.listLinkableUsers(req.tenant_id, req.query.employee_id);
  res.json({ success: true, data });
};

const createEmployee = async (req, res) => {
  const data = await hr.createEmployee(req.tenant_id, req.body);
  await audit(req, 'CREATE_EMPLOYEE', 'hr', `${req.user.name} added employee "${data.name}"`, { employee_id: data._id });
  res.status(201).json({ success: true, data });
};

const reinstateEmployee = async (req, res) => {
  const { emp, was } = await hr.reinstateEmployee(req.tenant_id, req.params.id, req.body);
  await audit(req, 'REINSTATE_EMPLOYEE', 'hr', `${req.user.name} reinstated employee "${emp.name}": ${emp.reinstatement_reason}`, {
    employee_id: emp._id, reason: emp.reinstatement_reason,
    previous_end_date: was.end_date || null, previous_termination_reason: was.termination_reason || '',
  });
  res.json({ success: true, message: `${emp.name} is active again.`, data: emp });
};

const updateEmployee = async (req, res) => {
  const data = await hr.updateEmployee(req.tenant_id, req.params.id, req.body);
  await audit(req, 'UPDATE_EMPLOYEE', 'hr', `${req.user.name} updated employee "${data.name}"`, { employee_id: data.id });
  res.json({ success: true, data });
};

const terminateEmployee = async (req, res) => {
  const data = await hr.terminateEmployee(req.tenant_id, req.params.id, req.body);
  await audit(req, 'TERMINATE_EMPLOYEE', 'hr', `${req.user.name} terminated employee "${data.name}"`, { employee_id: data._id });
  res.json({ success: true, message: 'Employee terminated.', data });
};

const deleteEmployee = async (req, res) => {
  const data = await hr.deleteEmployee(req.tenant_id, req.params.id);
  await audit(req, 'DELETE_EMPLOYEE', 'hr', `${req.user.name} deleted employee "${data.name}"`, { employee_id: data._id });
  res.json({ success: true, message: 'Employee deleted.' });
};

const approveLeave = async (req, res) => {
  const data = await hr.approveLeaveRequest(req.tenant_id, req.params.id, req.user._id, req.body.status);
  res.json({ success: true, data });
  const approved = data.status === 'approved';
  const day = (d) => new Date(d).toISOString().slice(0, 10);
  notifyLater('leave_decided', {
    tenantId: req.tenant_id,
    employees: [data.employee_id],
    actor: req.user,
    title: approved ? 'Your leave was approved' : 'Your leave was not approved',
    message: `${day(data.start_date)} to ${day(data.end_date)}, decided by ${req.user.name}.`,
    link: '/ess',
  });
};

const runPayroll = async (req, res) => {
  const { employee_id, month, year, allowance_lines, deduction_lines } = req.body;
  if (!employee_id || !month || !year) {
    return res.status(400).json({ success: false, message: 'employee_id, month, and year are required.' });
  }
  const data = await hr.runPayroll(req.tenant_id, { employee_id, month, year, allowance_lines, deduction_lines });
  await audit(req, 'RUN_PAYROLL', 'hr', `${req.user.name} ran payroll for employee`, { payroll_id: data._id });
  notifyLater('payroll_submitted', {
    tenantId: req.tenant_id,
    branchId: data.branch_id,
    actor: req.user,
    title: `Payroll for ${month}/${year} needs approval`,
    message: `${req.user.name} ran pay for one employee, net GHS ${Number(data.net_salary || 0).toFixed(2)}.`,
    link: '/hr/payroll',
  });
  res.status(201).json({ success: true, data });
};

const runBulkPayroll = async (req, res) => {
  const { month, year, allowance_lines, deduction_lines } = req.body;
  if (!month || !year) {
    return res.status(400).json({ success: false, message: 'month and year are required.' });
  }
  const data = await hr.runBulkPayroll(req.tenant_id, { month, year, allowance_lines, deduction_lines });
  await audit(req, 'RUN_BULK_PAYROLL', 'hr', `${req.user.name} ran bulk payroll for ${month}/${year}`, { created: data.created.length });
  if (data.created.length) {
    notifyLater('payroll_submitted', {
      tenantId: req.tenant_id,
      actor: req.user,
      title: `Payroll for ${month}/${year} needs approval`,
      message: `${req.user.name} ran pay for ${data.created.length} employee(s).`,
      link: '/hr/payroll',
    });
  }
  res.status(201).json({ success: true, data });
};

const uploadDocument = async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'No file provided.' });
  const uploaded = await hr.uploadEmployeeDocument(req.tenant_id, req.params.id, req.file);
  const docs = await hr.addEmployeeDocument(req.tenant_id, req.params.id, {
    name: req.body.name || req.file.originalname,
    type: req.body.type || 'other',
    url: uploaded.url,
    mime_type: req.file.mimetype,
  });
  res.status(201).json({ success: true, data: { url: uploaded.url, documents: docs } });
};

const deleteDocument = async (req, res) => {
  await hr.deleteEmployeeDocument(req.tenant_id, req.params.id, req.params.docId);
  res.json({ success: true, message: 'Document deleted.' });
};

const hrSummary = async (req, res) => {
  const data = await hr.getHrSummary(req.tenant_id, req.query, req.branchFilter);
  res.json({ success: true, data });
};

const hrReport = async (req, res) => {
  const { from, to } = req.query;
  const data = await hr.getHrReportForRange(req.tenant_id, { from, to }, req.branchFilter);
  res.json({ success: true, data });
};

module.exports = {
  deleteEmployee,
  listEmployees,
  getEmployee,
  listLinkableUsers,
  createEmployee,
  updateEmployee,
  terminateEmployee,
  reinstateEmployee,
  approveLeave,
  runPayroll,
  runBulkPayroll,
  uploadDocument,
  deleteDocument,
  hrSummary,
  hrReport,
};
