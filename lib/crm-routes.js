/**
 * CRM routes — projects, clients, contracts (generation + e-sign), invoices (Stripe).
 * Registered from server.js after core models are defined.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const bcrypt = require('bcrypt');
const { v2: cloudinary } = require('cloudinary');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const {
  Client,
  ClientPortal,
  Project,
  ContractTemplate,
  Contract,
  Invoice,
  InquiryForm,
  InquiryLead,
  Notification,
  PROJECT_STATUSES,
  INQUIRY_STATUSES,
  generatePublicToken,
  nextInvoiceNumber,
  getCompanySettings,
  quoteDateRange,
  syncProjectDatesFromQuotes,
  isValidStoredLeadSource,
  markLeadConverted,
  composePlace,
  normalizeInquiryForm,
  normalizeFormSlug,
  isReservedFormSlug,
  serializeInquiryForm,
  applyInquiryFormFields,
  seedInquiryForms,
  getDefaultInquiryForm,
  getInquiryFormBySlug,
  nextAvailableFormSlug,
  normalizeSubmittedExtraFields,
  clipInquiryText,
  appendLeadActivity,
  recordLeadStatusChange
} = require('./crm-models');

const {
  buildProjectAccessQuery,
  mergeAccessIntoQuery,
  canAccessProject,
  requireProjectAccess,
  annotateProjectAccessFields,
  getAccessibleProjectIds
} = require('./crm-access');

const { generatePdfFromHtml } = require('./pdf-generator');
const notify = require('./crm-notify');
const { isValidEmail, sendEmail, wrapEmailHtml } = require('./email');
const gcal = require('./google-calendar');
const lumdash = require('./lumdash-transfer');

function scheduleGcalSync(projectId) {
  gcal.scheduleProjectSync(projectId);
}

const CONTRACT_UPLOAD_DIR = path.join(__dirname, '..', 'uploads', 'contracts');
const CONTRACT_UPLOAD_MAX_BYTES = 15 * 1024 * 1024;
const CLOUDINARY_CONTRACT_FOLDER = process.env.CLOUDINARY_CONTRACT_FOLDER || 'lumquote/contracts';

if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true
  });
}

function isCloudinaryConfigured() {
  return Boolean(
    process.env.CLOUDINARY_URL ||
    (process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET)
  );
}

function contractHasStoredFile(contract) {
  const file = contract?.uploadedFile;
  return !!(file?.publicId || file?.localPath);
}

function parseContractPdfData(fileData) {
  const match = /^data:application\/pdf;base64,([A-Za-z0-9+/=]+)$/.exec(fileData || '');
  if (!match) return { error: 'A PDF file is required' };
  const buffer = Buffer.from(match[1], 'base64');
  if (buffer.length > CONTRACT_UPLOAD_MAX_BYTES) {
    return { error: 'Contract PDF must be 15 MB or smaller' };
  }
  return { buffer };
}

function contractDisplayFilename(filename, fallback) {
  const cleaned = String(filename || fallback || 'contract.pdf').replace(/[^\w.\- ()]+/g, '_').trim();
  return cleaned || 'contract.pdf';
}

function uploadContractPdf(projectId, buffer) {
  const publicId = `contract-${projectId}-${Date.now()}.pdf`;
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'raw',
        type: 'authenticated',
        folder: CLOUDINARY_CONTRACT_FOLDER,
        public_id: publicId,
        overwrite: false,
        unique_filename: false,
        use_filename: false
      },
      (error, result) => {
        if (error || !result?.public_id) {
          reject(error || new Error('Cloudinary upload failed'));
          return;
        }
        resolve(result);
      }
    );
    stream.end(buffer);
  });
}

async function writeContractPdfFile(projectId, buffer, filename) {
  const displayName = contractDisplayFilename(filename, `contract-${projectId}.pdf`);
  if (isCloudinaryConfigured()) {
    try {
      const result = await uploadContractPdf(projectId, buffer);
      return {
        url: null,
        publicId: result.public_id,
        filename: displayName,
        localPath: null,
        mimeType: 'application/pdf'
      };
    } catch (error) {
      console.error('Error storing contract PDF:', error.message);
      const wrapped = new Error('Failed to store the contract PDF');
      wrapped.statusCode = 502;
      throw wrapped;
    }
  }
  if (process.env.NODE_ENV === 'production') {
    const error = new Error('Cloudinary is not configured on the server, so the contract PDF cannot be stored. Add CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET, then try the upload again.');
    error.statusCode = 500;
    throw error;
  }

  fs.mkdirSync(CONTRACT_UPLOAD_DIR, { recursive: true });
  const safeName = `contract-${projectId}-${Date.now()}.pdf`;
  const localPath = path.join(CONTRACT_UPLOAD_DIR, safeName);
  await fs.promises.writeFile(localPath, buffer);
  return {
    url: null,
    publicId: null,
    filename: displayName,
    localPath: path.relative(path.join(__dirname, '..'), localPath).split(path.sep).join('/'),
    mimeType: 'application/pdf'
  };
}

function contractUploadAbsolutePath(localPath) {
  const stored = String(localPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!stored || stored.split('/').includes('..')) return null;
  const root = path.resolve(CONTRACT_UPLOAD_DIR);
  const abs = path.resolve(path.join(__dirname, '..'), stored);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (abs !== root && !abs.startsWith(rootPrefix)) return null;
  return abs;
}

async function readStoredContractPdf(contract) {
  const file = contract?.uploadedFile || {};
  if (file.publicId) {
    if (!isCloudinaryConfigured()) return null;
    const signedUrl = cloudinary.url(file.publicId, {
      resource_type: 'raw',
      type: 'authenticated',
      sign_url: true,
      secure: true,
      expires_at: Math.floor(Date.now() / 1000) + 120
    });
    const response = await fetch(signedUrl);
    if (!response.ok) return null;
    return Buffer.from(await response.arrayBuffer());
  }

  const abs = contractUploadAbsolutePath(file.localPath);
  if (!abs) return null;
  try {
    return await fs.promises.readFile(abs);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function sendUploadedContract(res, contract) {
  const filename = contractDisplayFilename(contract?.uploadedFile?.filename);
  try {
    const bytes = await readStoredContractPdf(contract);
    if (!bytes) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename.replace(/["\r\n]/g, '')}"`);
    res.send(bytes);
  } catch (error) {
    console.error('Error sending contract file:', error.message);
    if (!res.headersSent) res.status(404).json({ error: 'File not found' });
  }
}

async function removeContractFile(contract) {
  const publicId = contract?.uploadedFile?.publicId;
  if (publicId && isCloudinaryConfigured()) {
    try {
      await cloudinary.uploader.destroy(publicId, {
        resource_type: 'raw',
        type: 'authenticated',
        invalidate: true
      });
    } catch (error) {
      console.warn('Could not delete contract file from Cloudinary:', error.message);
    }
  }
  const abs = contractUploadAbsolutePath(contract?.uploadedFile?.localPath);
  if (!abs) return;
  await fs.promises.unlink(abs).catch(() => {});
}

const STATUS_ORDER = PROJECT_STATUSES.reduce((map, status, i) => {
  map[status] = i;
  return map;
}, {});

// ---------- Stripe ----------

let stripeClient = null;

function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  if (!stripeClient) {
    try {
      const Stripe = require('stripe');
      stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY);
    } catch (err) {
      console.error('Stripe package not available:', err.message);
      return null;
    }
  }
  return stripeClient;
}

// ---------- Utilities ----------

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function textToHtml(text) {
  return escapeHtml(text).replace(/\n/g, '<br>');
}

function formatMoney(amount, currency = 'usd') {
  const symbol = currency === 'usd' ? '$' : '';
  return `${symbol}${Number(amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function parseYmd(value) {
  if (!value || typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function formatDateLong(value) {
  const date = parseYmd(value);
  if (!date) return null;
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

function formatDateRange(startDate, endDate) {
  const start = formatDateLong(startDate);
  const end = formatDateLong(endDate);
  if (start && end && start !== end) return `${start} – ${end}`;
  return start || end || 'TBD';
}

const PORTAL_JWT_SECRET = process.env.JWT_SECRET || '84gh29nf89gh2b3v9bgh29g843hfg932hf';
const portalLoginAttempts = new Map();

function portalCompanyKey(name) {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function setPortalCookie(res, portal) {
  const session = jwt.sign(
    { typ: 'portal', pid: String(portal._id), tok: portal.token },
    PORTAL_JWT_SECRET,
    { expiresIn: '14d' }
  );
  const parts = [
    `lq_portal=${session}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${14 * 24 * 60 * 60}`
  ];
  if (process.env.NODE_ENV === 'production') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearPortalCookie(res) {
  const parts = ['lq_portal=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (process.env.NODE_ENV === 'production') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function readPortalSession(req) {
  try {
    const decoded = jwt.verify(req.cookies?.lq_portal, PORTAL_JWT_SECRET);
    if (decoded?.typ !== 'portal') return null;
    return decoded;
  } catch {
    return null;
  }
}

function portalLocked(token) {
  const row = portalLoginAttempts.get(token);
  if (!row) return false;
  if (row.until && row.until > Date.now()) return true;
  if (row.until && row.until <= Date.now()) portalLoginAttempts.delete(token);
  return false;
}

function notePortalFailure(token) {
  const row = portalLoginAttempts.get(token) || { fails: 0, until: 0 };
  row.fails += 1;
  if (row.fails >= 8) {
    row.until = Date.now() + 10 * 60 * 1000;
    row.fails = 0;
  }
  portalLoginAttempts.set(token, row);
}

async function loadPortalProjects(portal) {
  if (portal.scope === 'person') {
    if (!portal.client) return [];
    return Project.find({ client: portal.client, archived: { $ne: true } })
      .populate('client', 'name company')
      .sort({ startDate: -1, updatedAt: -1 });
  }
  const key = portal.companyKey;
  if (!key) return [];
  const clients = await Client.find({}, { name: 1, company: 1 });
  const ids = clients
    .filter((c) => portalCompanyKey(c.company) === key)
    .map((c) => c._id);
  if (!ids.length) return [];
  return Project.find({ client: { $in: ids }, archived: { $ne: true } })
    .populate('client', 'name company')
    .sort({ startDate: -1, updatedAt: -1 });
}

const PORTAL_LOGO_DIR = path.join(__dirname, '..', 'uploads', 'portal-logos');
const PORTAL_LOGO_MAX_BYTES = 2 * 1024 * 1024;

function portalLogoUrl(portal) {
  return portal?.logoPath ? `/api/public/portal/${portal.token}/logo` : null;
}

async function savePortalLogo(portal, fileData) {
  if (!fileData) return;
  const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(fileData);
  if (!match) {
    const error = new Error('Logo must be a PNG, JPG, WEBP, or GIF.');
    error.status = 400;
    throw error;
  }
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > PORTAL_LOGO_MAX_BYTES) {
    const error = new Error('Logo must be 2 MB or smaller.');
    error.status = 400;
    throw error;
  }
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  fs.mkdirSync(PORTAL_LOGO_DIR, { recursive: true });
  if (portal.logoPath) {
    await fs.promises.unlink(path.join(__dirname, '..', portal.logoPath)).catch(() => {});
  }
  const relative = path.join('uploads', 'portal-logos', `${portal._id}.${ext}`).replace(/\\/g, '/');
  await fs.promises.writeFile(path.join(__dirname, '..', relative), buffer);
  portal.logoPath = relative;
}

async function removePortalLogo(portal) {
  if (portal.logoPath) {
    await fs.promises.unlink(path.join(__dirname, '..', portal.logoPath)).catch(() => {});
  }
  portal.logoPath = '';
}

function portalDocumentUrl(kind, publicToken) {
  if (!publicToken) return null;
  return kind === 'contract' ? `/sign/${publicToken}` : `/invoice/${publicToken}`;
}

async function buildPortalPayload(portal) {
  const projects = await loadPortalProjects(portal);
  const ids = projects.map((p) => p._id);
  const [contracts, invoices] = await Promise.all([
    ids.length
      ? Contract.find({ project: { $in: ids }, status: { $in: ['sent', 'signed'] } })
      : [],
    ids.length
      ? Invoice.find({ project: { $in: ids }, status: { $in: ['sent', 'paid'] } })
      : []
  ]);
  const contractsByProject = new Map();
  contracts.forEach((c) => contractsByProject.set(String(c.project), c));
  const invoicesByProject = new Map();
  invoices.forEach((inv) => {
    const key = String(inv.project);
    if (!invoicesByProject.has(key)) invoicesByProject.set(key, []);
    invoicesByProject.get(key).push(inv);
  });

  const clientDoc = portal.scope === 'person' && portal.client
    ? await Client.findById(portal.client)
    : null;
  const title = portal.scope === 'company'
    ? (portal.companyLabel || 'Company')
    : (clientDoc?.name || 'Client');

  return {
    scope: portal.scope,
    title,
    subtitle: portal.scope === 'person' ? (clientDoc?.company || '') : 'Company portal',
    logoUrl: portalLogoUrl(portal),
    projects: projects.map((project) => {
      const contract = contractsByProject.get(String(project._id)) || null;
      const projectInvoices = invoicesByProject.get(String(project._id)) || [];
      return {
        id: project._id,
        name: project.name,
        status: project.status,
        startDate: project.startDate,
        endDate: project.endDate,
        clientName: project.client?.name || '',
        clientCompany: project.client?.company || '',
        contract: contract ? {
          id: contract._id,
          title: contract.title || 'Contract',
          status: contract.status,
          url: portalDocumentUrl('contract', contract.publicToken),
          hasFile: contractHasStoredFile(contract)
        } : null,
        invoices: projectInvoices.map((inv) => ({
          id: inv._id,
          invoiceNumber: inv.invoiceNumber,
          status: inv.status,
          total: inv.total,
          amountPaid: inv.amountPaid || 0,
          dueDate: inv.dueDate,
          url: portalDocumentUrl('invoice', inv.publicToken)
        }))
      };
    })
  };
}

async function findOrDescribePortal({ scope, clientId, company }) {
  if (scope === 'person') {
    const client = await Client.findById(clientId);
    if (!client) return { error: 'Client not found', status: 404 };
    const portal = await ClientPortal.findOne({ scope: 'person', client: client._id });
    return { client, portal, label: client.name };
  }
  const label = String(company || '').trim();
  const key = portalCompanyKey(label);
  if (!key) return { error: 'Add a company name before creating a company portal.', status: 400 };
  const portal = await ClientPortal.findOne({ scope: 'company', companyKey: key });
  return { portal, label, key };
}

function getBaseUrl(req) {
  // Local requests must use localhost so sign/pay hits this server (not production APP_BASE_URL)
  if (req) {
    const host = String(req.get('host') || '');
    if (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) {
      const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
      return `${proto}://${host}`;
    }
  }
  if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL.replace(/\/$/, '');
  if (!req) return '';
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  return `${proto}://${req.get('host')}`;
}

const EMAIL_PDF_TIMEOUT_MS = 20000;

function withPdfTimeout(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${EMAIL_PDF_TIMEOUT_MS}ms`)), EMAIL_PDF_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function buildContractPdfBuffer(contract) {
  try {
    const [settings, project] = await Promise.all([
      getCompanySettings(),
      Project.findById(contract.project).populate('client')
    ]);
    if ((contract.source === 'uploaded' || contract.source === 'external') && contractHasStoredFile(contract)) {
      const stored = await readStoredContractPdf(contract);
      if (stored) return stored;
    }
    const html = renderContractDocumentHtml(contract, settings, {
      client: project?.client,
      project
    });
    return await withPdfTimeout(generatePdfFromHtml(html, { format: 'Letter' }), 'Contract PDF');
  } catch (error) {
    console.warn('[email] Could not build contract PDF:', error.message);
    return null;
  }
}

async function buildInvoicePdfBuffer(invoice) {
  try {
    const settings = await getCompanySettings();
    const schedule = await buildInstallmentSchedule(invoice);
    const html = renderInvoiceDocumentHtml(invoice, settings, schedule);
    return await withPdfTimeout(generatePdfFromHtml(html, { format: 'Letter' }), 'Invoice PDF');
  } catch (error) {
    console.warn('[email] Could not build invoice PDF:', error.message);
    return null;
  }
}

/** Client receipt + staff notify after a payment settles. */
async function notifyAfterInvoicePayment(invoice, { baseUrl, installmentIndex = null } = {}) {
  const url = baseUrl || getBaseUrl(null);
  try {
    let fresh = await Invoice.findById(invoice._id);
    if (!fresh) return;
    // A payment row that is gone has no receipt of its own. Without this the client would
    // get the "paid in full" wording for a payment that was not recorded.
    if (installmentIndex != null && !fresh.paymentPlan?.installments?.[installmentIndex]) {
      installmentIndex = null;
    }
    // Send emails even if PDF generation is slow/fails (link-only fallback)
    const pdfBuffer = await buildInvoicePdfBuffer(fresh);
    const fullyPaid = fresh.status === 'paid';

    // Installment receipt + staff alert (including when this payment completes the invoice)
    if (installmentIndex != null) {
      fresh = await Invoice.findById(invoice._id);
      const paymentCount = paymentCountForInstallment(fresh, installmentIndex);
      if (!notify.hasEmailLog(fresh, 'receipt_installment', { installmentIndex, paymentCount })) {
        const receipt = await notify.emailInvoiceReceipt(fresh, {
          baseUrl: url,
          pdfBuffer,
          installmentIndex,
          paymentCount,
          auto: true
        });
        console.log('[email] Installment receipt:', receipt.ok ? 'sent' : (receipt.error || 'skipped'), receipt.to);
      }
      fresh = await Invoice.findById(invoice._id);
      const staff = await notify.notifyStaffInvoicePaid(fresh, {
        baseUrl: url,
        installmentIndex,
        paymentCount: paymentCountForInstallment(fresh, installmentIndex)
      });
      console.log('[email] Staff installment paid notify:', staff.ok ? 'sent' : (staff.error || 'skipped'), staff.to || []);
    }

    if (fullyPaid) {
      fresh = await Invoice.findById(invoice._id);
      if (!notify.hasEmailLog(fresh, 'receipt', { since: fresh.reopenedAt }) && installmentIndex == null) {
        const receipt = await notify.emailInvoiceReceipt(fresh, { baseUrl: url, pdfBuffer, auto: true });
        console.log('[email] Payment receipt:', receipt.ok ? 'sent' : (receipt.error || 'skipped'), receipt.to);
      }
      // Reload so owner notify never fails on a stale mongoose version after receipt save
      fresh = await Invoice.findById(invoice._id);
      // An installment payment already emailed staff about this, including that it paid the
      // invoice in full. Only the bell entry is added here, so a second email cannot arrive
      // first and look like another payment.
      const staff = await notify.notifyStaffInvoicePaid(fresh, { baseUrl: url, email: installmentIndex == null });
      console.log('[email] Staff paid-in-full notify:', staff.ok ? 'sent' : (staff.error || 'skipped'), staff.to || []);
    }
  } catch (error) {
    console.error('[email] Payment notification failed:', error.message);
  }
}

function addressToLines(address = {}) {
  const lines = [];
  if (address.street) lines.push(address.street);
  const cityLine = [address.city, address.state].filter(Boolean).join(', ');
  const cityZip = [cityLine, address.zip].filter(Boolean).join(' ');
  if (cityZip) lines.push(cityZip);
  if (address.country) lines.push(address.country);
  return lines;
}

function advanceOrder(a, b) {
  return (STATUS_ORDER[b] ?? -1) > (STATUS_ORDER[a] ?? -1) ? b : a;
}

async function advanceProjectStatus(projectId, status) {
  const project = await Project.findById(projectId);
  if (!project) return;
  const next = advanceOrder(project.status, status);
  if (next !== project.status) {
    project.status = next;
    await project.save();
  }
  scheduleGcalSync(projectId);
}

/** When a paid invoice is amended with a new balance, move the project off Paid. */
async function reopenProjectFromPaid(projectId) {
  const project = await Project.findById(projectId);
  if (!project || project.status !== 'paid') return;
  project.status = 'invoiced';
  await project.save();
  scheduleGcalSync(projectId);
}

/**
 * A one-payment invoice keeps its payment date and method on the invoice itself, so raising
 * the total after it was paid would leave nowhere to record the second payment. Split it into
 * two rows: the money already received, and the new balance.
 */
function splitPaidInvoiceIntoPlan(invoice, { previousDueDate } = {}) {
  const paid = roundMoney(invoice.amountPaid);
  const total = roundMoney(invoice.total);
  if (paid <= 0.009 || total - paid <= 0.009) return false;

  const originalDue = invoiceYmd(previousDueDate !== undefined ? previousDueDate : invoice.dueDate);
  // A due date that has not passed carries over to the new balance; a past one would make it overdue on day one.
  const nextDue = invoiceYmd(invoice.dueDate);
  const balanceDue = nextDue && nextDue >= pacificTodayYmd() ? nextDue : null;
  const reminders = () => sanitizeReminderList(invoice.reminders, { missingMeansDefault: true });
  const paidShare = sharePercent(paid, total);
  const payment = {
    amount: paid,
    paidAt: invoice.paidAt || null,
    paymentMethod: invoice.paymentMethod || '',
    paymentNote: invoice.paymentNote || '',
    stripePaymentIntentId: invoice.stripePaymentIntentId || null
  };

  invoice.paymentPlan = {
    enabled: true,
    installments: [
      {
        label: 'Original balance',
        percent: paidShare,
        amount: paid,
        dueType: originalDue ? 'fixed' : 'immediate',
        dueDate: originalDue,
        anchor: 'project_start',
        offsetDays: 0,
        status: 'paid',
        paidAt: payment.paidAt,
        paymentMethod: payment.paymentMethod,
        paymentNote: payment.paymentNote,
        payments: [payment],
        stripeSessionId: invoice.stripeSessionId || null,
        stripePaymentIntentId: payment.stripePaymentIntentId,
        reminders: reminders()
      },
      additionalBalanceInstallment({
        amount: roundMoney(total - paid),
        percent: Math.max(0, roundMoney(100 - paidShare)),
        dueDate: balanceDue,
        reminders: reminders()
      })
    ]
  };
  invoice.markModified('paymentPlan');
  return true;
}

/**
 * After line-item amendments, keep amountPaid/history and reopen only when a balance remains.
 * Draft invoices with no payments are left alone.
 */
async function syncInvoiceBalanceAfterAmend(invoice, { previousStatus, previousDueDate, previousTotal } = {}) {
  if (!invoice || invoice.status === 'void') return { reopened: false, closed: false };
  const wasPaid = previousStatus === 'paid' || invoice.status === 'paid';
  const total = roundMoney(invoice.total);

  // Only a higher total can add a balance to a paid invoice. Any other save (notes, dates,
  // the silent save before emailing) must leave it paid, whatever the stored receipts add up to.
  const totalRaised = previousTotal == null || total - roundMoney(previousTotal) > 0.009;
  if (wasPaid && !totalRaised) {
    invoice.status = 'paid';
    invoice.amountPaid = total;
    return { reopened: false, closed: false };
  }

  if (!hasPaymentPlan(invoice)) {
    splitPaidInvoiceIntoPlan(invoice, { previousDueDate });
  }
  if (hasPaymentPlan(invoice)) {
    recomputeInvoiceAmountPaid(invoice);
    invoice.markModified('paymentPlan');
  }
  const paid = roundMoney(invoice.amountPaid);
  const hasMoney = paid > 0.009 || wasPaid;
  if (!hasMoney) return { reopened: false, closed: false };

  // The plan builder adds no new payment for a difference of a cent or two, so a plan with
  // every payment settled is closed here too. Otherwise it would sit unpaid with nothing to pay.
  const gap = roundMoney(total - paid);
  if (gap <= 0.009 || (invoiceCoveredByPlan(invoice) && gap <= 0.02)) {
    invoice.amountPaid = total;
    invoice.status = 'paid';
    if (!invoice.paidAt) invoice.paidAt = latestPaymentDate(invoice) || new Date();
    return { reopened: false, closed: !wasPaid };
  }

  invoice.status = 'sent';
  invoice.paidAt = null;
  if (wasPaid) {
    invoice.reopenedAt = new Date();
    // The old due date belongs to the balance that was already paid.
    const due = invoiceYmd(invoice.dueDate);
    if (due && due < pacificTodayYmd()) invoice.dueDate = null;
  }
  return { reopened: wasPaid, closed: false };
}

/** An edit that lowers the total to what was already received settles the invoice. */
async function afterInvoiceAmend(invoice, sync) {
  if (sync.reopened) await reopenProjectFromPaid(invoice.project);
  if (sync.closed) {
    await advanceProjectStatus(invoice.project, 'paid');
    lumdash.scheduleProjectTransfer(invoice.project);
  }
}

// ---------- Quote → invoice conversion ----------

function formatDayShort(ymd) {
  const date = parseYmd(ymd);
  if (!date) return null;
  return date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function buildInvoiceLineItemsFromQuote(quoteData, serviceCatalog = new Map()) {
  const lineItems = [];
  let subtotal = 0;

  (quoteData?.days || []).forEach((day, dayIndex) => {
    const dayDate = day.date || null;
    const dayLabel = formatDayShort(dayDate) || ((quoteData.days.length > 1) ? `Day ${dayIndex + 1}` : '');
    (day.services || []).forEach((service) => {
      if (service.tentative) return;
      const quantity = service.quantity || 1;
      const unitPrice = service.price || 0;
      const gross = unitPrice * quantity;
      const discountMeta = service.discount && typeof service.discount === 'object'
        ? {
            type: service.discount.type === 'fixed' ? 'fixed' : 'percentage',
            value: Number(service.discount.value) || 0,
            applied: !!service.discount.applied
          }
        : { type: 'percentage', value: 0, applied: false };
      let discount = 0;
      if (discountMeta.applied && discountMeta.value > 0) {
        discount = discountMeta.type === 'percentage'
          ? gross * (discountMeta.value / 100)
          : Math.min(discountMeta.value, gross);
      }
      const amount = gross - discount;
      subtotal += amount;
      const detailDescription = service.description !== undefined
        ? (service.description || '')
        : (serviceCatalog.get(String(service.id)) || '');
      lineItems.push({
        day: dayLabel,
        description: service.name || 'Service',
        detail: [detailDescription, discount > 0 ? 'Discount applied' : ''].filter(Boolean).join(' • '),
        quantity,
        unitPrice,
        amount: Math.round(amount * 100) / 100,
        kind: 'service',
        dayDate,
        serviceId: (service.id != null && /^[a-fA-F0-9]{24}$/.test(String(service.id)))
          ? String(service.id)
          : null,
        category: service.category || '',
        tentative: false,
        detailDescription,
        discount: discountMeta
      });
    });
  });

  (quoteData?.markups || []).forEach((markup) => {
    const amount = typeof markup.markupAmount === 'number' ? markup.markupAmount : 0;
    if (amount <= 0) return;
    const rounded = Math.round(amount * 100) / 100;
    subtotal += rounded;
    lineItems.push({
      day: '',
      description: markup.name || 'Markup',
      detail: markup.description || '',
      quantity: 1,
      unitPrice: rounded,
      amount: rounded,
      kind: 'markup',
      dayDate: null,
      serviceId: null,
      category: '',
      tentative: false,
      detailDescription: markup.description || '',
      discount: null
    });
  });

  const discountPercentage = Number(quoteData?.discountPercentage) || 0;
  const discountAmount = Math.round(subtotal * (discountPercentage / 100) * 100) / 100;
  const total = Math.round((subtotal - discountAmount) * 100) / 100;

  return {
    lineItems,
    subtotal: Math.round(subtotal * 100) / 100,
    discountAmount,
    discountPercentage,
    total
  };
}

/** Rebuild quote editor state from invoice line items (lossless when origin fields present). */
function buildQuoteDataFromInvoice(invoice) {
  const items = invoice?.lineItems || [];
  const dayMap = new Map(); // key -> { date, services: [] }
  const markups = [];

  const ensureDay = (key, date) => {
    if (!dayMap.has(key)) {
      dayMap.set(key, { date: date || null, services: [] });
    }
    return dayMap.get(key);
  };

  items.forEach((item, index) => {
    const kind = item.kind || (item.day ? 'service' : 'markup');
    if (kind === 'markup') {
      markups.push({
        name: item.description || 'Markup',
        description: item.detailDescription || item.detail || '',
        markupAmount: Number(item.amount) || Number(item.unitPrice) || 0
      });
      return;
    }

    const dayDate = item.dayDate || null;
    const dayKey = dayDate || (item.day ? `label:${item.day}` : `ungrouped:${index}`);
    const day = ensureDay(dayKey, dayDate);
    const discount = item.discount && typeof item.discount === 'object'
      ? {
          type: item.discount.type === 'fixed' ? 'fixed' : 'percentage',
          value: Number(item.discount.value) || 0,
          applied: !!item.discount.applied
        }
      : { type: 'percentage', value: 0, applied: false };

    const realServiceId = item.serviceId && /^[a-fA-F0-9]{24}$/.test(String(item.serviceId))
      ? String(item.serviceId)
      : null;
    day.services.push({
      id: realServiceId || `invoice-line-${index}`,
      name: item.description || 'Service',
      price: Number(item.unitPrice) || 0,
      quantity: Number(item.quantity) || 1,
      tentative: !!item.tentative,
      category: item.category || '',
      description: item.detailDescription != null
        ? item.detailDescription
        : String(item.detail || '').replace(/\s*•\s*Discount applied\s*$/, ''),
      discount
    });
  });

  // Preserve order of first appearance
  const days = [...dayMap.values()];
  if (days.length === 0) {
    days.push({ date: null, services: [] });
  }

  let discountPercentage = Number(invoice?.discountPercentage) || 0;
  if (!discountPercentage && invoice?.subtotal > 0 && invoice?.discountAmount > 0) {
    discountPercentage = Math.round((invoice.discountAmount / invoice.subtotal) * 10000) / 100;
  }

  return {
    days,
    markups,
    discountPercentage,
    quoteTitle: invoice?.subtitle || invoice?.invoiceNumber || 'Invoice'
  };
}

function normalizeInvoiceLineItem(item) {
  const quantity = Number(item.quantity) || 1;
  const unitPrice = Number(item.unitPrice) || 0;
  const discount = item.discount && typeof item.discount === 'object'
    ? {
        type: item.discount.type === 'fixed' ? 'fixed' : 'percentage',
        value: Number(item.discount.value) || 0,
        applied: !!item.discount.applied
      }
    : null;

  let amount;
  if (discount && discount.applied && discount.value > 0) {
    const gross = unitPrice * quantity;
    const discountValue = discount.type === 'percentage'
      ? gross * (discount.value / 100)
      : Math.min(discount.value, gross);
    amount = Math.round((gross - discountValue) * 100) / 100;
  } else if (item.amount != null && item.amount !== '' && item.kind === 'markup') {
    amount = Math.round((Number(item.amount) || 0) * 100) / 100;
  } else {
    amount = Math.round(quantity * unitPrice * 100) / 100;
  }

  return {
    day: item.day || '',
    description: item.description || '',
    detail: item.detail || '',
    quantity,
    unitPrice,
    amount,
    kind: item.kind === 'markup' ? 'markup' : 'service',
    dayDate: item.dayDate || null,
    serviceId: item.serviceId != null ? String(item.serviceId) : null,
    category: item.category || '',
    tentative: !!item.tentative,
    detailDescription: item.detailDescription != null ? item.detailDescription : '',
    discount
  };
}

function todayYmd(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function clientToParty(client) {
  if (!client) return {};
  return {
    name: client.name || '',
    company: client.company || '',
    email: client.email || '',
    phone: client.phone || '',
    address: addressToLines(client.address).join('\n')
  };
}

function settingsToParty(settings) {
  return {
    name: settings.companyName || '',
    company: '',
    email: settings.email || '',
    phone: settings.phone || '',
    address: addressToLines(settings.address).join('\n')
  };
}

// ---------- Contract assembly ----------

const ROLE_BY_CATEGORY = {
  photography: 'Photographer',
  headshot: 'Photographer',
  'headshot booth': 'Photographer',
  videography: 'Videographer',
  editing: 'Editor'
};

function roleForCategory(category) {
  return ROLE_BY_CATEGORY[String(category || '').toLowerCase().trim()] || 'Service Provider';
}

/** "A" | "A and B" | "A, B, and C" */
function joinList(items) {
  const unique = [...new Set(items.filter(Boolean))];
  if (unique.length === 0) return '';
  if (unique.length === 1) return unique[0];
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  return `${unique.slice(0, -1).join(', ')}, and ${unique[unique.length - 1]}`;
}

function resolveMergeFields(body, ctx) {
  const clientCompanyClause = ctx.clientCompany ? ` of ${ctx.clientCompany}` : '';
  const map = {
    client_name: ctx.clientName || 'Client',
    client_company: ctx.clientCompany || '',
    client_company_clause: clientCompanyClause,
    client_email: ctx.clientEmail || '',
    client_phone: ctx.clientPhone || '',
    client_address: ctx.clientAddress || '',
    company_name: ctx.clientCompany || ctx.clientName || '',
    our_company: ctx.ourCompany || 'Lumetry Media',
    our_email: ctx.ourEmail || '',
    our_phone: ctx.ourPhone || '',
    project_name: ctx.projectName || '',
    project_dates: ctx.projectDates || 'TBD',
    investment: ctx.investment || '$0.00',
    service_name: ctx.serviceNames || 'the contracted services',
    service_names: ctx.serviceNames || 'the contracted services',
    service_role: ctx.serviceRole || 'Service Provider',
    photo_delivery: ctx.photoDelivery || 'within forty-eight (48) hours after the event via online gallery',
    video_delivery: ctx.videoDelivery || 'according to the post-production option selected in the accepted quote'
  };
  return body.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (match, key) => {
    const value = map[key.toLowerCase()];
    return value !== undefined ? escapeHtml(value) : match;
  });
}

/** Known production catalog ids (name heuristics are the fallback). */
const DELIVERY_SERVICE_IDS = {
  liveGallery: new Set(['6855fbf035d971d27b176144']),
  highlightSameDay: new Set(['6855f9e235d971d27b17610c']),
  highlightOneWeek: new Set(['6855f9b635d971d27b176107'])
};

function classifyDeliveryService(service, catalogById = new Map()) {
  const id = service?.id != null ? String(service.id) : '';
  const catalog = id ? catalogById.get(id) : null;
  const name = String(service?.name || catalog?.name || '').trim();
  const category = String(service?.category || catalog?.category || '').toLowerCase().trim();

  const isLiveGallery = DELIVERY_SERVICE_IDS.liveGallery.has(id)
    || /live\s*gallery/i.test(name);
  const isHighlightSameDay = DELIVERY_SERVICE_IDS.highlightSameDay.has(id)
    || (/same\s*day/i.test(name) && /(highlight|edit|video)/i.test(name));
  const isHighlightOneWeek = DELIVERY_SERVICE_IDS.highlightOneWeek.has(id)
    || (/(1\s*week|one\s*week)/i.test(name) && /(highlight|edit|video)/i.test(name));

  const isPhotography = category === 'photography'
    || (!category && /photographer|photography|live\s*gallery/i.test(name) && !/video/i.test(name));

  return {
    id,
    name,
    category,
    isLiveGallery,
    isHighlightSameDay,
    isHighlightOneWeek,
    isPhotography
  };
}

/**
 * Inspect quote days for Live Gallery coverage and highlight-edit SKUs.
 * catalogById: Map(serviceId -> { name, category })
 */
function findQuoteDeliveryFlags(quoteData, catalogById = new Map()) {
  let photoDays = 0;
  let photoDaysWithLiveGallery = 0;
  let hasLiveGallery = false;
  let hasHighlightSameDay = false;
  let hasHighlightOneWeek = false;
  let hasVideography = false;

  (quoteData?.days || []).forEach((day) => {
    const services = day.services || [];
    let dayHasPhoto = false;
    let dayHasLiveGallery = false;

    services.forEach((service) => {
      const info = classifyDeliveryService(service, catalogById);
      if (info.isLiveGallery) {
        hasLiveGallery = true;
        dayHasLiveGallery = true;
        dayHasPhoto = true;
      }
      if (info.isPhotography && !info.isLiveGallery) {
        dayHasPhoto = true;
      }
      if (info.isHighlightSameDay) hasHighlightSameDay = true;
      if (info.isHighlightOneWeek) hasHighlightOneWeek = true;
      if (info.category === 'videography' || info.isHighlightSameDay || info.isHighlightOneWeek
        || /videograph/i.test(info.name)) {
        hasVideography = true;
      }
    });

    if (dayHasPhoto) {
      photoDays += 1;
      if (dayHasLiveGallery) photoDaysWithLiveGallery += 1;
    }
  });

  return {
    photoDays,
    photoDaysWithLiveGallery,
    hasLiveGallery,
    hasHighlightSameDay,
    hasHighlightOneWeek,
    hasVideography,
    liveGalleryAllPhotoDays: photoDays > 0 && photoDaysWithLiveGallery === photoDays,
    liveGallerySomePhotoDays: photoDaysWithLiveGallery > 0 && photoDaysWithLiveGallery < photoDays
  };
}

function buildPhotoDeliveryText(flags) {
  if (!flags?.hasLiveGallery || flags.photoDaysWithLiveGallery === 0) {
    return 'within forty-eight (48) hours after the event via online gallery';
  }
  if (flags.liveGalleryAllPhotoDays) {
    return 'in realtime via the Live Gallery during coverage on each event day';
  }
  // Mixed: Live Gallery on some photography days only
  return 'in realtime via the Live Gallery on days where Live Gallery is included, and within forty-eight (48) hours after the event via online gallery on days without Live Gallery';
}

function buildVideoDeliveryText(flags) {
  const sameDay = !!flags?.hasHighlightSameDay;
  const oneWeek = !!flags?.hasHighlightOneWeek;
  if (sameDay && oneWeek) {
    return 'on the same day as the event for Same Day edit, and within one (1) week for One Week edit, as listed in the accepted quote';
  }
  if (sameDay) {
    return 'on the same day as the event (60–90 second highlight)';
  }
  if (oneWeek) {
    return 'within one (1) week of the final project date (60–90 second highlight)';
  }
  // No concrete timeline until a post-production SKU is on the quote
  return 'according to the post-production option selected in the accepted quote';
}

function collectQuoteServiceInfo(quoteData) {
  // id -> { name, category } for every service used in the quote
  const services = new Map();
  const categories = new Set();
  (quoteData?.days || []).forEach((day) => {
    (day.services || []).forEach((service) => {
      const category = service.category ? String(service.category).toLowerCase() : '';
      if (category) categories.add(category);
      if (!service.id) return;
      const id = String(service.id);
      const existing = services.get(id) || {};
      services.set(id, {
        name: service.name || existing.name || '',
        category: category || existing.category || ''
      });
    });
  });
  return { services, categories };
}

async function assembleContractHtml({ quote, project, client, settings, ServiceModel }) {
  const quoteData = quote?.quoteData || {};
  const { services: quoteServices, categories } = collectQuoteServiceInfo(quoteData);
  const catalogById = new Map();

  // Quote line items only snapshot id/name/price — resolve categories from the catalog
  if (quoteServices.size > 0 && ServiceModel) {
    const catalogServices = await ServiceModel.find({ _id: { $in: [...quoteServices.keys()] } }, { name: 1, category: 1 });
    catalogServices.forEach((s) => {
      const id = String(s._id);
      const category = s.category ? String(s.category).toLowerCase() : '';
      catalogById.set(id, { name: s.name || '', category });
      const entry = quoteServices.get(id);
      if (entry) {
        if (!entry.name && s.name) entry.name = s.name;
        if (!entry.category && category) entry.category = category;
      }
      if (category) categories.add(category);
    });
  }

  const deliveryFlags = findQuoteDeliveryFlags(quoteData, catalogById);
  const photoDelivery = buildPhotoDeliveryText(deliveryFlags);
  const videoDelivery = buildVideoDeliveryText(deliveryFlags);

  const allQuoteServices = [...quoteServices.values()];
  const templates = await ContractTemplate.find().sort({ sortOrder: 1, createdAt: 1 });
  const included = [];
  const seen = new Set();

  templates.forEach((template) => {
    const templateCategories = (template.categories || []).map((c) => String(c).toLowerCase());
    const templateServiceIds = new Set((template.services || []).map((s) => String(s)));
    const matches = template.alwaysInclude
      || templateCategories.some((c) => categories.has(c))
      || [...templateServiceIds].some((id) => quoteServices.has(id));
    if (matches && !seen.has(String(template._id))) {
      seen.add(String(template._id));
      // Which quote services triggered this clause — drives {{service_name}} / {{service_role}}
      let matchedServices = [...quoteServices.entries()]
        .filter(([id, s]) => templateServiceIds.has(id) || templateCategories.includes(s.category))
        .map(([, s]) => s);
      if (matchedServices.length === 0) matchedServices = allQuoteServices;
      included.push({ template, matchedServices });
    }
  });

  const investment = formatMoney(quoteData.total || 0);
  const dates = quoteDateRange(quoteData);
  const ctx = {
    clientName: client?.name || quote?.clientName || 'Client',
    clientCompany: client?.company || quote?.clientCompany || '',
    clientEmail: client?.email || '',
    clientPhone: client?.phone || '',
    clientAddress: client ? addressToLines(client.address).join(', ') : '',
    ourCompany: settings.companyName,
    ourEmail: settings.email,
    ourPhone: settings.phone,
    projectName: project?.name || '',
    projectDates: formatDateRange(dates.startDate || project?.startDate, dates.endDate || project?.endDate),
    investment,
    photoDelivery,
    videoDelivery
  };

  const sections = included.map(({ template, matchedServices }) => resolveMergeFields(template.body, {
    ...ctx,
    serviceNames: joinList(matchedServices.map((s) => s.name)),
    serviceRole: joinList([...new Set(matchedServices.map((s) => roleForCategory(s.category)))])
  }));
  return {
    contentHtml: sections.join('\n<hr class="contract-section-divider">\n'),
    investment: quoteData.total || 0
  };
}

// ---------- PDF / document rendering ----------

function signatureFontFaceCss() {
  try {
    const fontPath = path.join(__dirname, 'fonts', 'GreatVibes-Regular.ttf');
    const b64 = fs.readFileSync(fontPath).toString('base64');
    return `@font-face { font-family: 'LumQuote Script'; src: url(data:font/ttf;base64,${b64}) format('truetype'); font-weight: normal; font-style: normal; }`;
  } catch (error) {
    console.warn('Cursive signature font unavailable:', error.message);
    return '';
  }
}

const DOC_BASE_CSS = `
  ${signatureFontFaceCss()}
  body { font-family: 'Helvetica Neue', Arial, sans-serif; color: #1f2430; font-size: 12px; line-height: 1.6; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 24px 0 8px; }
  h3 { font-size: 13px; margin: 18px 0 6px; text-transform: uppercase; letter-spacing: 0.04em; }
  p { margin: 0 0 10px; }
  .doc-header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #1f2430; padding-bottom: 14px; margin-bottom: 20px; }
  .doc-meta { text-align: right; font-size: 11px; color: #555; }
  .muted { color: #666; }
  hr.contract-section-divider, hr.contract-divider { border: none; border-top: 1px solid #ddd; margin: 18px 0; }
  table.items { width: 100%; border-collapse: collapse; margin: 14px 0; }
  table.items th { text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #666; border-bottom: 1.5px solid #1f2430; padding: 6px 8px; }
  table.items td { padding: 7px 8px; border-bottom: 1px solid #eee; vertical-align: top; }
  table.items .num { text-align: right; white-space: nowrap; }
  table.contract-table { width: 100%; border-collapse: collapse; margin: 14px 0; }
  table.contract-table th, table.contract-table td { border: 1px solid #ccc; padding: 7px 8px; vertical-align: top; text-align: left; }
  table.contract-table th { background: #f6f7f9; font-weight: 600; }
  .contract-field { display: flex; align-items: center; gap: 10px; margin: 14px 0; padding: 8px 0; break-inside: avoid; page-break-inside: avoid; }
  .contract-field-label { flex: 1; }
  .contract-initials .contract-field-label { flex: 0 0 auto; min-width: 70px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; color: #666; font-weight: 600; }
  .contract-initials .contract-field-box { min-width: 80px; min-height: 28px; border-bottom: 1px solid #333; display: inline-flex; align-items: flex-end; justify-content: center; font-family: 'LumQuote Script', 'Brush Script MT', 'Segoe Script', cursive; font-size: 22px; padding: 0 6px; }
  .contract-checkbox .contract-field-box { width: 14px; height: 14px; border: 1.5px solid #333; border-radius: 2px; flex: 0 0 auto; position: relative; display: inline-block; }
  .contract-checkbox .contract-field-box.is-checked::after { content: ''; position: absolute; left: 4px; top: 0; width: 4px; height: 8px; border: solid #1f2430; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); }
  .totals { width: 260px; margin-left: auto; margin-top: 8px; }
  .totals .row { display: flex; justify-content: space-between; padding: 3px 8px; }
  .totals .grand { font-weight: bold; font-size: 14px; border-top: 2px solid #1f2430; margin-top: 4px; padding-top: 7px; }
  .sig-block {
    margin-top: 44px;
    display: table;
    width: 100%;
    border-collapse: collapse;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .sig-slot {
    display: table-cell;
    width: 50%;
    vertical-align: bottom;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .sig-slot + .sig-slot { padding-left: 48px; }
  .sig-pad {
    min-height: 72px;
    display: flex;
    align-items: flex-end;
    justify-content: flex-start;
    padding: 22px 2px 6px;
    box-sizing: border-box;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .sig-pad img {
    display: block;
    max-height: 48px;
    max-width: 100%;
    height: auto;
    object-fit: contain;
  }
  .sig-name {
    display: block;
    font-family: 'LumQuote Script', 'Brush Script MT', 'Segoe Script', cursive;
    font-size: 28px;
    line-height: 1.5;
    color: #1f2430;
    padding-top: 10px;
    padding-bottom: 2px;
  }
  .sig-rule { border-bottom: 1px solid #333; height: 0; }
  .sig-caption { font-size: 10px; color: #666; margin-top: 6px; line-height: 1.35; }
  .audit { margin-top: 28px; padding: 10px 12px; background: #f6f7f9; border: 1px solid #e2e4e9; font-size: 10px; color: #555; }
`;

/** Parse interactive field definitions from contract HTML. */
function extractContractFields(contentHtml) {
  if (!contentHtml) return [];
  const fields = [];
  const re = /<div\b[^>]*\bclass="[^"]*\bcontract-field\b[^"]*"[^>]*>/gi;
  let match;
  while ((match = re.exec(contentHtml)) !== null) {
    const tag = match[0];
    const idMatch = tag.match(/\bdata-field-id="([^"]+)"/i);
    const typeMatch = tag.match(/\bdata-field-type="([^"]+)"/i);
    const required = !/\bdata-required="false"/i.test(tag);
    if (!idMatch || !typeMatch) continue;
    const type = typeMatch[1];
    if (type !== 'initials' && type !== 'checkbox') continue;

    const openEnd = match.index + tag.length;
    const closeIdx = contentHtml.indexOf('</div>', openEnd);
    const inner = closeIdx === -1 ? '' : contentHtml.slice(openEnd, closeIdx);
    const labelMatch = inner.match(/class="contract-field-label"[^>]*>([\s\S]*?)<\/span>/i);
    const label = labelMatch
      ? labelMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
      : (type === 'initials' ? 'Initials' : 'Acknowledgment');

    fields.push({
      fieldId: idMatch[1],
      type,
      required,
      label
    });
  }
  return fields;
}

function normalizeFieldResponses(rawResponses, definedFields) {
  const byId = new Map();
  (Array.isArray(rawResponses) ? rawResponses : []).forEach((item) => {
    if (!item || !item.fieldId) return;
    byId.set(String(item.fieldId), item);
  });

  const required = definedFields.filter((f) => f.required !== false);
  const completedAt = new Date();
  const normalized = [];

  for (const field of required) {
    const incoming = byId.get(String(field.fieldId));
    if (!incoming) {
      throw new Error(`Please complete all required fields (${field.label || field.type})`);
    }
    if (field.type === 'initials') {
      const value = String(incoming.value || '').trim();
      if (!value) {
        throw new Error(`Please provide initials for "${field.label || 'Initials'}"`);
      }
      if (value.length > 40) {
        throw new Error('Initials are too long');
      }
      normalized.push({
        fieldId: field.fieldId,
        type: 'initials',
        value,
        label: field.label || '',
        completedAt
      });
    } else if (field.type === 'checkbox') {
      const checked = incoming.value === true
        || incoming.value === 'true'
        || incoming.value === 'on'
        || incoming.value === 1
        || incoming.value === '1';
      if (!checked) {
        throw new Error(`Please check: "${field.label || 'Acknowledgment'}"`);
      }
      normalized.push({
        fieldId: field.fieldId,
        type: 'checkbox',
        value: 'true',
        label: field.label || '',
        completedAt
      });
    }
  }

  return normalized;
}

function applyFieldResponsesToHtml(contentHtml, fieldResponses) {
  if (!contentHtml) return '';
  const map = new Map((fieldResponses || []).map((r) => [String(r.fieldId), r]));
  if (!map.size) return contentHtml;

  return contentHtml.replace(
    /<div\b([^>]*\bclass="[^"]*\bcontract-field\b[^"]*"[^>]*)>([\s\S]*?)<\/div>/gi,
    (full, attrs, inner) => {
      const idMatch = attrs.match(/\bdata-field-id="([^"]+)"/i);
      const typeMatch = attrs.match(/\bdata-field-type="([^"]+)"/i);
      if (!idMatch || !typeMatch) return full;
      const response = map.get(String(idMatch[1]));
      if (!response) return full;
      const type = typeMatch[1];

      if (type === 'initials') {
        const value = escapeHtml(response.value || '');
        let nextInner = inner.replace(
          /(<span\b[^>]*\bclass="[^"]*\bcontract-field-box\b[^"]*"[^>]*>)([\s\S]*?)(<\/span>)/i,
          `$1${value}$3`
        );
        if (nextInner === inner) {
          nextInner = `${inner}<span class="contract-field-box is-filled">${value}</span>`;
        }
        const attrsWithClass = attrs.replace(/\bclass="([^"]*)"/i, (m, cls) => (
          cls.includes('is-complete') ? m : `class="${cls} is-complete"`
        ));
        return `<div${attrsWithClass}>${nextInner}</div>`;
      }

      if (type === 'checkbox') {
        let nextInner = inner.replace(
          /(<span\b[^>]*\bclass="[^"]*\bcontract-field-box\b[^"]*")([^>]*>)/i,
          (m, start, end) => {
            if (/\bis-checked\b/.test(start)) return m;
            return `${start.replace(/\bclass="/i, 'class="is-checked ')}${end}`;
          }
        );
        const attrsWithClass = attrs.replace(/\bclass="([^"]*)"/i, (m, cls) => {
          let next = cls;
          if (!next.includes('is-complete')) next += ' is-complete';
          if (!next.includes('is-checked')) next += ' is-checked';
          return `class="${next}"`;
        });
        return `<div${attrsWithClass}>${nextInner}</div>`;
      }

      return full;
    }
  );
}

function renderSignatureSlot(label, { signatureHtml = '', caption = '' } = {}) {
  return `
    <div class="sig-slot">
      <div class="sig-pad">${signatureHtml || '&nbsp;'}</div>
      <div class="sig-rule"></div>
      <div class="sig-caption">${escapeHtml(label)}${caption ? ` — ${escapeHtml(caption)}` : ''}</div>
    </div>`;
}

function renderContractDocumentHtml(contract, settings, { client, project } = {}) {
  const signature = contract.signature || {};
  const signed = contract.status === 'signed' && signature.signedAt;
  const counter = contract.countersignature || {};
  const countersigned = !!counter.signedAt;

  let clientSignatureHtml = '';
  let clientCaption = 'Client signature';
  if (signed) {
    clientSignatureHtml = signature.method === 'drawn' && signature.imageData
      ? `<img src="${signature.imageData}" alt="Signature">`
      : `<span class="sig-name">${escapeHtml(signature.name)}</span>`;
    clientCaption = `Signed by ${signature.name} on ${new Date(signature.signedAt).toLocaleString('en-US')}`;
  }

  // Company slot: the person who countersigns, or a blank line with no assumed signer
  let companySignatureHtml = '';
  let companyCaption = settings.companyName
    ? `Company signature — ${settings.companyName}`
    : 'Company signature';
  if (countersigned) {
    const signerName = counter.name;
    const signerTitle = counter.title || '';
    companySignatureHtml = counter.method === 'drawn' && counter.imageData
      ? `<img src="${counter.imageData}" alt="Countersignature">`
      : `<span class="sig-name">${escapeHtml(counter.name)}</span>`;
    companyCaption = `Signed by ${signerName}${signerTitle ? `, ${signerTitle}` : ''} — ${settings.companyName} on ${new Date(counter.signedAt).toLocaleString('en-US')}`;
  }

  const fieldResponses = contract.fieldResponses || [];
  const auditEntries = [];
  if (signed) {
    auditEntries.push(`
      Signed by: ${escapeHtml(signature.name)} (${signature.method === 'drawn' ? 'drawn signature' : 'typed signature'})<br>
      Date &amp; time: ${new Date(signature.signedAt).toISOString()}<br>
      IP address: ${escapeHtml(signature.ip || 'n/a')}<br>
      Document SHA-256: ${escapeHtml(signature.documentHash || 'n/a')}`);
  }
  if (countersigned) {
    auditEntries.push(`
      Countersigned by: ${escapeHtml(counter.name)}${counter.title ? `, ${escapeHtml(counter.title)}` : ''} (${counter.method === 'drawn' ? 'drawn signature' : 'typed signature'})<br>
      Date &amp; time: ${new Date(counter.signedAt).toISOString()}<br>
      IP address: ${escapeHtml(counter.ip || 'n/a')}<br>
      Document SHA-256: ${escapeHtml(counter.documentHash || 'n/a')}`);
  }
  if (fieldResponses.length) {
    const fieldLines = fieldResponses.map((field) => {
      if (field.type === 'initials') {
        return `Initialed "${escapeHtml(field.label || 'Initials')}": ${escapeHtml(field.value || '')}`;
      }
      return `Acknowledged: ${escapeHtml(field.label || 'Checkbox')}`;
    });
    auditEntries.push(`In-document fields<br>${fieldLines.join('<br>')}`);
  }
  const auditBlock = auditEntries.length > 0 ? `
    <div class="audit">
      <strong>Signature audit trail</strong><br>
      ${auditEntries.join('<br><br>')}
    </div>` : '';

  const uploadedNote = contract.source === 'uploaded'
    ? `<p class="muted">This signature certificate accompanies the uploaded contract document "${escapeHtml(contract.uploadedFile?.filename || 'contract.pdf')}".</p>`
    : '';

  const bodyHtml = contract.source === 'generated'
    ? applyFieldResponsesToHtml(contract.contentHtml || '', fieldResponses)
    : '';

  const title = contract.title || 'Service Agreement';
  const titleHasProject = !!(project?.name && title.includes(project.name));

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>${DOC_BASE_CSS}</style></head>
<body>
  <div class="doc-header">
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="muted">${escapeHtml(settings.companyName)}${project && !titleHasProject ? ` • ${escapeHtml(project.name)}` : ''}</div>
    </div>
    <div class="doc-meta">
      ${client ? `Prepared for ${escapeHtml(client.name)}${client.company ? ` (${escapeHtml(client.company)})` : ''}<br>` : ''}
      ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}
    </div>
  </div>
  ${uploadedNote}
  ${bodyHtml}
  <div class="sig-block">
    ${renderSignatureSlot(clientCaption, { signatureHtml: clientSignatureHtml })}
    ${renderSignatureSlot(companyCaption, { signatureHtml: companySignatureHtml })}
  </div>
  ${auditBlock}
</body></html>`;
}

function scheduleStatusLabel(inst, currency) {
  if (inst.status === 'paid') return '<span style="color:#16794c;font-weight:bold">Paid</span>';
  const received = roundMoney(inst.amountReceived);
  if (inst.status === 'partial' || received > 0) {
    return `<span style="color:#c2410c;font-weight:bold">${formatMoney(received, currency)} received</span><br><span class="muted">${formatMoney(inst.amountRemaining, currency)} due</span>`;
  }
  return 'Pending';
}

function renderInvoiceDocumentHtml(invoice, settings, schedule = null) {
  const partyBlock = (label, party) => `
    <div>
      <h3>${escapeHtml(label)}</h3>
      ${party.name ? `<p style="margin:0"><strong>${escapeHtml(party.name)}</strong></p>` : ''}
      ${party.company ? `<p style="margin:0">${escapeHtml(party.company)}</p>` : ''}
      ${party.address ? `<p style="margin:0">${textToHtml(party.address)}</p>` : ''}
      ${party.email ? `<p style="margin:0">${escapeHtml(party.email)}</p>` : ''}
      ${party.phone ? `<p style="margin:0">${escapeHtml(party.phone)}</p>` : ''}
    </div>`;

  const hasDays = (invoice.lineItems || []).some((item) => item.day);
  let previousDay = null;
  const rows = (invoice.lineItems || []).map((item) => {
    const showDay = hasDays && item.day !== previousDay;
    previousDay = item.day;
    return `
    <tr>
      ${hasDays ? `<td style="white-space:nowrap">${showDay && item.day ? `<strong>${escapeHtml(item.day)}</strong>` : ''}</td>` : ''}
      <td>
        <strong>${escapeHtml(item.description)}</strong>
        ${item.detail ? `<br><span class="muted">${escapeHtml(item.detail)}</span>` : ''}
      </td>
      <td class="num">${item.quantity}</td>
      <td class="num">${formatMoney(item.unitPrice, invoice.currency)}</td>
      <td class="num">${formatMoney(item.amount, invoice.currency)}</td>
    </tr>`;
  }).join('');
  const itemsHead = `<tr>${hasDays ? '<th>Day</th>' : ''}<th>Description</th><th class="num">Qty</th><th class="num">Unit Price</th><th class="num">Amount</th></tr>`;

  const statusLabel = invoice.status === 'paid' ? 'PAID' : (invoice.status === 'void' ? 'VOID' : '');

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>${DOC_BASE_CSS}
  .invoice-status { display: inline-block; padding: 3px 10px; border: 2px solid; font-weight: bold; font-size: 12px; letter-spacing: 0.1em; }
  .invoice-status.paid { color: #16794c; border-color: #16794c; }
  .invoice-status.void { color: #b3261e; border-color: #b3261e; }
  .parties { display: flex; gap: 60px; margin: 18px 0; }
</style></head>
<body>
  <div class="doc-header">
    <div>
      <h1>Invoice ${escapeHtml(invoice.invoiceNumber)}</h1>
      ${invoice.subtitle ? `<div class="muted">${textToHtml(invoice.subtitle)}</div>` : ''}
    </div>
    <div class="doc-meta">
      ${statusLabel ? `<div class="invoice-status ${invoice.status}">${statusLabel}</div><br>` : ''}
      Issue date: ${formatDateLong(invoice.issueDate) || '—'}<br>
      Due date: ${formatDateLong(invoice.dueDate) || 'Upon receipt'}
    </div>
  </div>
  ${invoice.headerNote ? `<p>${textToHtml(invoice.headerNote)}</p>` : ''}
  <div class="parties">
    ${partyBlock('Bill To', invoice.to || {})}
    ${partyBlock('From', invoice.from || {})}
  </div>
  <table class="items">
    <thead>${itemsHead}</thead>
    <tbody>${rows}</tbody>
  </table>
  <div class="totals">
    <div class="row"><span>Subtotal</span><span>${formatMoney(invoice.subtotal, invoice.currency)}</span></div>
    ${invoice.discountAmount > 0 ? `<div class="row"><span>Discount</span><span>-${formatMoney(invoice.discountAmount, invoice.currency)}</span></div>` : ''}
    ${invoice.amountPaid > 0 && invoice.status !== 'paid' ? `<div class="row"><span>Paid</span><span>-${formatMoney(invoice.amountPaid, invoice.currency)}</span></div>` : ''}
    <div class="row grand"><span>${invoice.status === 'paid' ? 'Total (Paid)' : 'Amount Due'}</span><span>${formatMoney(invoice.status === 'paid' ? invoice.total : invoice.total - invoice.amountPaid, invoice.currency)}</span></div>
  </div>
  ${schedule && schedule.length ? `
  <h3 style="margin-top:28px">Payment Schedule</h3>
  <table class="items">
    <thead><tr><th>Payment</th><th>Due</th><th class="num">Amount</th><th>Status</th></tr></thead>
    <tbody>
      ${schedule.map((inst) => `
      <tr>
        <td><strong>${escapeHtml(inst.label)}</strong>${inst.percent != null ? ` <span class="muted">(${inst.percent}%)</span>` : ''}</td>
        <td>${escapeHtml(inst.dueLabel)}</td>
        <td class="num">${formatMoney(inst.amount, invoice.currency)}</td>
        <td>${scheduleStatusLabel(inst, invoice.currency)}</td>
      </tr>`).join('')}
    </tbody>
  </table>` : ''}
  ${invoice.footerNote ? `<p style="margin-top:30px" class="muted">${textToHtml(invoice.footerNote)}</p>` : ''}
</body></html>`;
}

// ---------- Payment ----------

/** Parse YYYY-MM-DD to a local noon Date, or null if invalid. */
function parsePaidDateInput(value) {
  if (value instanceof Date && !isNaN(value)) return value;
  if (!value || typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
  return isNaN(d.getTime()) ? null : d;
}

const MANUAL_PAYMENT_METHODS = ['cash', 'check', 'etransfer', 'other'];

function parseManualPayment(body) {
  const paymentMethod = String(body?.paymentMethod || '').trim();
  if (!MANUAL_PAYMENT_METHODS.includes(paymentMethod)) {
    return { error: 'Choose how this payment was received' };
  }
  const paymentNote = String(body?.paymentNote || '').trim().slice(0, 500);
  return { paymentMethod, paymentNote };
}

function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function paymentError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

/** Payments actually stored, or one synthesized receipt for a legacy paid installment. */
function installmentPayments(inst) {
  const stored = Array.isArray(inst?.payments)
    ? inst.payments.filter((p) => roundMoney(p?.amount) > 0)
    : [];
  if (stored.length) return stored;
  if (inst?.status === 'paid') {
    const amount = roundMoney(inst.amount);
    if (amount > 0) {
      return [{
        amount,
        paidAt: inst.paidAt || null,
        paymentMethod: inst.paymentMethod || '',
        paymentNote: inst.paymentNote || '',
        stripePaymentIntentId: inst.stripePaymentIntentId || null
      }];
    }
  }
  return [];
}

function installmentReceived(inst) {
  return roundMoney(installmentPayments(inst).reduce((sum, p) => sum + roundMoney(p.amount), 0));
}

function installmentRemaining(inst) {
  return Math.max(0, roundMoney(roundMoney(inst?.amount) - installmentReceived(inst)));
}

function installmentIsLocked(inst) {
  return inst?.status === 'paid' || inst?.status === 'partial' || installmentReceived(inst) > 0.009;
}

function clonePayments(inst) {
  return installmentPayments(inst).map((p) => ({
    amount: roundMoney(p.amount),
    paidAt: p.paidAt || null,
    paymentMethod: p.paymentMethod || '',
    paymentNote: p.paymentNote || '',
    stripePaymentIntentId: p.stripePaymentIntentId || null
  }));
}

function syncInstallmentFromPayments(inst) {
  const stored = Array.isArray(inst.payments)
    ? inst.payments.filter((p) => roundMoney(p?.amount) > 0)
    : [];
  if (!stored.length) {
    if (inst.status !== 'paid') {
      inst.status = 'pending';
      inst.paidAt = null;
    }
    return;
  }
  const received = roundMoney(stored.reduce((sum, p) => sum + roundMoney(p.amount), 0));
  const due = roundMoney(inst.amount);
  const last = stored[stored.length - 1];
  inst.paidAt = last.paidAt || new Date();
  inst.paymentMethod = last.paymentMethod || '';
  inst.paymentNote = last.paymentNote || '';
  const stripePayment = [...stored].reverse().find((p) => p.stripePaymentIntentId);
  if (stripePayment) inst.stripePaymentIntentId = stripePayment.stripePaymentIntentId;
  if (received + 0.009 >= due) inst.status = 'paid';
  else if (received > 0.009) inst.status = 'partial';
  else {
    inst.status = 'pending';
    inst.paidAt = null;
  }
}

function recomputeInvoiceAmountPaid(invoice) {
  if (!hasPaymentPlan(invoice)) return;
  const sum = roundMoney((invoice.paymentPlan.installments || [])
    .reduce((total, inst) => total + installmentReceived(inst), 0));
  invoice.amountPaid = Math.min(roundMoney(invoice.total), sum);
}

function paymentCountForInstallment(invoice, index) {
  const inst = invoice?.paymentPlan?.installments?.[index];
  if (!inst) return 0;
  return installmentPayments(inst).length;
}

/**
 * Append one receipt to an installment. Amount defaults to the remaining balance.
 * Staff amounts above the remainder throw; a Stripe charge is capped at the remainder.
 */
function applyInstallmentPayment(inst, { amount = null, paidAt = null, paymentMethod = '', paymentNote = '', paymentIntentId = null } = {}) {
  if (!inst) return { applied: 0 };
  if (paymentIntentId && installmentPayments(inst).some((p) => p.stripePaymentIntentId === paymentIntentId)) {
    return { applied: 0, duplicate: true };
  }
  if (inst.status === 'paid') return { applied: 0 };
  const remaining = installmentRemaining(inst);
  let apply = amount == null ? remaining : roundMoney(amount);
  if (apply <= 0.009) return { applied: 0 };
  if (apply - remaining > 0.009) {
    if (paymentIntentId) apply = remaining;
    else throw paymentError('Amount cannot be more than the balance on this payment');
  }
  if (apply <= 0.009) return { applied: 0 };
  if (remaining - apply <= 0.009) apply = remaining;
  if (!Array.isArray(inst.payments)) inst.payments = [];
  inst.payments.push({
    amount: apply,
    paidAt: paidAt instanceof Date && !isNaN(paidAt) ? paidAt : new Date(),
    paymentMethod: paymentMethod || '',
    paymentNote: paymentNote || '',
    stripePaymentIntentId: paymentIntentId || null
  });
  syncInstallmentFromPayments(inst);
  return { applied: apply };
}

function invoiceCoveredByPlan(invoice) {
  const installments = invoice?.paymentPlan?.installments || [];
  return hasPaymentPlan(invoice) && installments.length > 0 && installments.every((inst) => inst.status === 'paid');
}

function latestPaymentDate(invoice) {
  return (invoice?.paymentPlan?.installments || []).reduce((latestAt, inst) => {
    const at = inst.paidAt ? new Date(inst.paidAt) : null;
    if (!at || Number.isNaN(at.getTime())) return latestAt;
    return !latestAt || at > latestAt ? at : latestAt;
  }, null);
}

/** Last installment can be stored as paid while the invoice status is still sent. Close it. */
async function closeInvoiceIfCovered(invoice, extras = {}) {
  if (!invoice || invoice.status === 'paid' || invoice.status === 'void') return invoice;
  if (!invoiceCoveredByPlan(invoice)) return invoice;
  const latest = latestPaymentDate(invoice);
  return markInvoicePaid(invoice, {
    paidAt: extras.paidAt || latest || new Date(),
    paymentIntentId: extras.paymentIntentId || null,
    paymentMethod: extras.paymentMethod || '',
    paymentNote: extras.paymentNote || ''
  });
}

async function markInvoicePaid(invoice, { paymentIntentId = null, paidAt = null, paymentMethod = '', paymentNote = '' } = {}) {
  if (invoice.status === 'paid') return invoice;
  const when = paidAt instanceof Date && !isNaN(paidAt) ? paidAt : new Date();
  (invoice.paymentPlan?.installments || []).forEach((inst) => {
    if (inst.status === 'paid') return;
    applyInstallmentPayment(inst, {
      paidAt: when,
      paymentMethod,
      paymentNote,
      paymentIntentId
    });
    if (inst.status !== 'paid') {
      inst.status = 'paid';
      inst.paidAt = inst.paidAt || when;
    }
  });
  invoice.status = 'paid';
  invoice.amountPaid = invoice.total;
  invoice.paidAt = when;
  if (paymentIntentId) invoice.stripePaymentIntentId = paymentIntentId;
  if (paymentMethod) {
    invoice.paymentMethod = paymentMethod;
    invoice.paymentNote = paymentNote || '';
  }
  invoice.markModified('paymentPlan');
  await invoice.save();
  await advanceProjectStatus(invoice.project, 'paid');
  lumdash.scheduleProjectTransfer(invoice.project);
  return invoice;
}

// ---------- Payment plans ----------

const INSTALLMENT_ANCHOR_LABELS = {
  project_start: 'project start',
  project_end: 'project end',
  contract_signed: 'contract signing',
  issue_date: 'invoice issue date'
};

function hasPaymentPlan(invoice) {
  return !!(invoice.paymentPlan?.enabled && (invoice.paymentPlan.installments || []).length > 0);
}

function invoiceYmd(value) {
  if (typeof value !== 'string') return null;
  const ymd = value.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? ymd : null;
}

/** Next unpaid installment date when a plan exists; otherwise the invoice due date. */
function effectiveInvoiceDueDate(invoice, installments) {
  if (installments && installments.length) {
    const next = installments.find((inst) => inst.status !== 'paid');
    if (!next) return null;
    return invoiceYmd(next.dueDate);
  }
  return invoiceYmd(invoice.dueDate);
}

/** Client paid this installment through the invoice link (Stripe), not a staff "mark paid". */
function installmentPaidViaStripe(inst, invoice) {
  if (inst?.stripePaymentIntentId) return true;
  if (!invoice?.stripePaymentIntentId || !inst?.paidAt || !invoice.paidAt) return false;
  const paidAt = new Date(inst.paidAt).getTime();
  const invoicePaidAt = new Date(invoice.paidAt).getTime();
  return Number.isFinite(paidAt) && Number.isFinite(invoicePaidAt) && Math.abs(paidAt - invoicePaidAt) < 5000;
}

function buildInstallmentScheduleFromContext(invoice, { project, contract } = {}) {
  if (!hasPaymentPlan(invoice)) return null;
  return invoice.paymentPlan.installments.map((inst, i) => {
    const due = resolveInstallmentDue(inst, { project, contract, invoice });
    const payments = installmentPayments(inst).map((payment) => {
      const paidViaStripe = !!payment.stripePaymentIntentId
        || (!payment.paymentMethod && installmentPaidViaStripe(inst, invoice));
      return {
        amount: roundMoney(payment.amount),
        paidAt: payment.paidAt || null,
        paymentMethod: payment.paymentMethod || '',
        paymentNote: payment.paymentNote || '',
        paidViaStripe
      };
    });
    const amountReceived = installmentReceived(inst);
    const amountRemaining = installmentRemaining(inst);
    const paidViaStripe = inst.status === 'paid'
      && payments.length > 0
      && payments.every((payment) => payment.paidViaStripe);
    return {
      index: i,
      label: inst.label || `Payment ${i + 1}`,
      percent: inst.percent,
      amount: inst.amount,
      amountReceived,
      amountRemaining,
      status: inst.status,
      paidAt: inst.paidAt,
      paidViaStripe,
      paymentMethod: inst.paymentMethod || '',
      paymentNote: inst.paymentNote || '',
      payments,
      dueDate: due.date,
      dueLabel: due.label
    };
  });
}

function paymentPlanPercents(rawInstallments) {
  const percents = rawInstallments.map((inst) => Math.max(0, Number(inst.percent) || 0));
  const percentSum = percents.reduce((sum, p) => sum + p, 0);
  if (Math.abs(percentSum - 100) > 0.01) {
    throw new Error(`Installment percentages must add up to 100% (currently ${Math.round(percentSum * 100) / 100}%)`);
  }
  return percents;
}

function sanitizeReminderList(raw, { missingMeansDefault = false } = {}) {
  if (!Array.isArray(raw)) return missingMeansDefault ? [{ kind: 'due', daysBefore: 0 }] : null;
  const seen = new Set();
  const list = [];
  raw.slice(0, 12).forEach((item) => {
    const kind = item?.kind === 'overdue' ? 'overdue' : 'due';
    const days = kind === 'overdue'
      ? Math.round(Number(item?.daysAfter ?? item?.daysBefore))
      : Math.round(Number(item?.daysBefore));
    const min = kind === 'overdue' ? 1 : 0;
    if (!Number.isFinite(days) || days < min || days > 365) return;
    const key = `${kind}:${days}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(kind === 'overdue'
      ? { kind, daysBefore: 0, daysAfter: days }
      : { kind: 'due', daysBefore: days, daysAfter: 0 });
  });
  return list;
}

function sanitizeInstallmentSchedule(inst, index, percent, amount) {
  const dueType = ['immediate', 'fixed', 'relative'].includes(inst.dueType) ? inst.dueType : 'immediate';
  return {
    label: String(inst.label || `Payment ${index + 1}`).slice(0, 120),
    percent,
    amount,
    dueType,
    dueDate: dueType === 'fixed' ? (inst.dueDate || null) : null,
    anchor: Object.keys(INSTALLMENT_ANCHOR_LABELS).includes(inst.anchor) ? inst.anchor : 'project_start',
    offsetDays: dueType === 'relative' ? (Number(inst.offsetDays) || 0) : 0,
    reminders: sanitizeReminderList(inst.reminders, { missingMeansDefault: true })
  };
}

function snapshotPaidInstallment(inst, rawReminders) {
  return {
    label: String(inst.label || 'Payment').slice(0, 120),
    percent: Number(inst.percent) || 0,
    amount: Number(inst.amount) || 0,
    dueType: inst.dueType || 'immediate',
    dueDate: inst.dueDate || null,
    anchor: inst.anchor || 'project_start',
    offsetDays: Number(inst.offsetDays) || 0,
    status: inst.status === 'partial' ? 'partial' : 'paid',
    paidAt: inst.paidAt || null,
    paymentMethod: inst.paymentMethod || '',
    paymentNote: inst.paymentNote || '',
    payments: clonePayments(inst),
    stripeSessionId: inst.stripeSessionId || null,
    stripePaymentIntentId: inst.stripePaymentIntentId || null,
    reminders: sanitizeReminderList(
      rawReminders !== undefined ? rawReminders : inst.reminders,
      { missingMeansDefault: true }
    )
  };
}

/**
 * Sanitizes a plan from the editor and snapshots dollar amounts from percents.
 * The last installment absorbs rounding so amounts always sum to the total.
 * Paid installments keep their recorded amount, date, and Stripe ids.
 */
function normalizePaymentPlan(rawPlan, total, existingInstallments) {
  const existing = Array.isArray(existingInstallments) ? existingInstallments : [];
  const paidIndexes = existing
    .map((inst, index) => (installmentIsLocked(inst) ? index : -1))
    .filter((index) => index >= 0);
  if (paidIndexes.length === 0) return buildFreshPaymentPlan(rawPlan, total);
  return buildPaymentPlanPreservingPaid(rawPlan, total, existing, paidIndexes);
}

/** A payment with money on it keeps its dollar amount, so its share is that amount over the current total. */
function sharePercent(amount, total) {
  const whole = roundMoney(total);
  if (whole <= 0) return 0;
  return roundMoney((roundMoney(amount) / whole) * 100);
}

/**
 * When the total moves, locked payments take a different share of it. Scale the unpaid
 * payments to fill what is left, keeping their proportions to each other.
 * The invoice editor does the same thing as the total is typed (rebalancePlanPercents in project.js).
 */
function rebalancePendingPercents(rows, total) {
  const locked = rows.filter(installmentIsLocked);
  const pending = rows.filter((row) => !installmentIsLocked(row));
  if (!locked.length || !pending.length) return;
  const lockedSum = roundMoney(locked.reduce((sum, row) => sum + sharePercent(row.amount, total), 0));
  const target = Math.max(0, roundMoney(100 - lockedSum));
  const pendingSum = pending.reduce((sum, row) => sum + Math.max(0, Number(row.percent) || 0), 0);
  if (Math.abs(pendingSum - target) <= 0.01) return;
  let allocated = 0;
  pending.forEach((row, i) => {
    const isLast = i === pending.length - 1;
    const share = isLast
      ? roundMoney(target - allocated)
      : roundMoney(pendingSum > 0 ? target * (Math.max(0, Number(row.percent) || 0) / pendingSum) : 0);
    row.percent = Math.max(0, share);
    allocated = roundMoney(allocated + row.percent);
  });
}

/** Re-derive a plan after a total change when the client did not send sourceIndex values. */
function normalizeExistingPaymentPlan(plan, total) {
  const installments = (plan?.installments || []).map((inst, index) => {
    const row = typeof inst.toObject === 'function' ? inst.toObject() : { ...inst };
    row.sourceIndex = index;
    return row;
  });
  rebalancePendingPercents(installments, total);
  return normalizePaymentPlan({ enabled: !!plan?.enabled, installments }, total, plan?.installments || []);
}

function additionalBalanceInstallment({ amount, percent, dueDate = null, reminders = null }) {
  return {
    label: 'Additional balance',
    percent,
    amount,
    dueType: dueDate ? 'fixed' : 'immediate',
    dueDate: dueDate || null,
    anchor: 'project_start',
    offsetDays: 0,
    status: 'pending',
    paidAt: null,
    paymentMethod: '',
    paymentNote: '',
    payments: [],
    stripeSessionId: null,
    stripePaymentIntentId: null,
    reminders: reminders || [{ kind: 'due', daysBefore: 0, daysAfter: 0 }]
  };
}

function assertInvoiceTotalAbovePayments(invoice, nextTotal) {
  const paid = roundMoney(invoice.amountPaid);
  if (hasPaymentPlan(invoice)) {
    const lockedSum = roundMoney((invoice.paymentPlan?.installments || [])
      .filter(installmentIsLocked)
      .reduce((sum, inst) => sum + roundMoney(inst.amount), 0));
    if (roundMoney(nextTotal) + 0.009 < lockedSum) {
      throw paymentError('Invoice total cannot be less than payments already received');
    }
    return;
  }
  if (roundMoney(nextTotal) + 0.009 < paid) {
    throw paymentError('Invoice total cannot be less than payments already received');
  }
}

function buildFreshPaymentPlan(rawPlan, total) {
  const enabled = !!rawPlan?.enabled;
  const rawInstallments = Array.isArray(rawPlan?.installments) ? rawPlan.installments : [];
  if (!enabled || rawInstallments.length === 0) return { enabled: false, installments: [] };

  const percents = paymentPlanPercents(rawInstallments);
  let allocated = 0;
  const installments = rawInstallments.map((inst, i) => {
    const isLast = i === rawInstallments.length - 1;
    const amount = isLast
      ? Math.round((total - allocated) * 100) / 100
      : Math.round(total * (percents[i] / 100) * 100) / 100;
    allocated = Math.round((allocated + amount) * 100) / 100;
    return {
      ...sanitizeInstallmentSchedule(inst, i, percents[i], amount),
      status: 'pending',
      paidAt: null,
      paymentMethod: '',
      paymentNote: '',
      payments: [],
      stripeSessionId: null,
      stripePaymentIntentId: null
    };
  });

  return { enabled: true, installments };
}

function sourceIndexOf(inst, existingLength) {
  if (inst?.sourceIndex == null || inst.sourceIndex === '') return null;
  const sourceIndex = Number(inst.sourceIndex);
  if (!Number.isInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= existingLength) return null;
  return sourceIndex;
}

function buildPaymentPlanPreservingPaid(rawPlan, total, existing, paidIndexes) {
  const enabled = !!rawPlan?.enabled;
  const rawInstallments = Array.isArray(rawPlan?.installments) ? rawPlan.installments : [];
  if (!enabled || rawInstallments.length === 0) {
    throw new Error('The payment plan cannot be removed after a payment has been received');
  }

  const usedPaid = new Set();
  let lastPaidIndex = -1;
  const drafted = rawInstallments.map((inst) => {
    const sourceIndex = sourceIndexOf(inst, existing.length);
    const existingInst = sourceIndex == null ? null : existing[sourceIndex];
    if (!installmentIsLocked(existingInst)) {
      return { locked: null, raw: inst, percent: Math.max(0, Number(inst.percent) || 0) };
    }
    if (usedPaid.has(sourceIndex)) {
      throw new Error('Payments with money received cannot be changed');
    }
    if (sourceIndex < lastPaidIndex) {
      throw new Error('Payments with money received cannot be reordered');
    }
    usedPaid.add(sourceIndex);
    lastPaidIndex = sourceIndex;
    // The stored amount is what stays fixed. The percent sent by the editor is ignored
    // and re-derived, so it always describes a share of the current total.
    return { locked: existingInst, percent: sharePercent(existingInst.amount, total) };
  });

  if (paidIndexes.some((index) => !usedPaid.has(index))) {
    throw new Error('Payments with money received cannot be removed');
  }

  const lockedRows = drafted.filter((row) => row.locked);
  const paidAmountSum = roundMoney(lockedRows.reduce((sum, row) => sum + roundMoney(row.locked.amount), 0));
  const paidPercentSum = roundMoney(lockedRows.reduce((sum, row) => sum + row.percent, 0));
  const pendingIndexes = drafted.map((row, i) => (row.locked ? -1 : i)).filter((i) => i >= 0);
  const snapshotLocked = (row, i) => ({
    ...snapshotPaidInstallment(row.locked, rawInstallments[i]?.reminders),
    percent: row.percent
  });

  const remaining = roundMoney(total - paidAmountSum);
  if (remaining < -0.02) {
    throw new Error('Invoice total cannot be less than payments already received');
  }
  if (remaining <= 0.02) {
    // Nothing is left to schedule, so unpaid rows would be $0.00 payments. Drop them.
    return {
      enabled: true,
      installments: drafted.map((row, i) => (row.locked ? snapshotLocked(row, i) : null)).filter(Boolean)
    };
  }
  if (pendingIndexes.length === 0) {
    const installments = drafted.map(snapshotLocked);
    installments.push(additionalBalanceInstallment({
      amount: remaining,
      percent: Math.max(0, roundMoney(100 - paidPercentSum))
    }));
    return { enabled: true, installments };
  }

  const percentSum = roundMoney(drafted.reduce((sum, row) => sum + row.percent, 0));
  // Slightly looser than a fresh plan: locked shares are rounded from dollar amounts.
  if (Math.abs(percentSum - 100) > 0.05) {
    throw new Error(`Installment percentages must add up to 100% (currently ${percentSum}%)`);
  }

  let pendingAllocated = 0;
  const lastPending = pendingIndexes[pendingIndexes.length - 1];
  const installments = drafted.map((row, i) => {
    if (row.locked) return snapshotLocked(row, i);
    const isLastPending = i === lastPending;
    const amount = isLastPending
      ? Math.round((total - paidAmountSum - pendingAllocated) * 100) / 100
      : Math.round(total * (row.percent / 100) * 100) / 100;
    if (!isLastPending) pendingAllocated = Math.round((pendingAllocated + amount) * 100) / 100;
    if (amount < -0.001) {
      throw new Error('Pending payments exceed the remaining balance');
    }
    return {
      ...sanitizeInstallmentSchedule(row.raw, i, row.percent, Math.max(0, amount)),
      status: 'pending',
      paidAt: null,
      paymentMethod: '',
      paymentNote: '',
      payments: [],
      stripeSessionId: null,
      stripePaymentIntentId: null
    };
  });

  return { enabled: true, installments };
}

function addDaysYmd(ymd, days) {
  const date = parseYmd(ymd);
  if (!date) return null;
  date.setDate(date.getDate() + days);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Resolves when an installment is due, given project/contract context. Returns { date, label }. */
function resolveInstallmentDue(installment, { project, contract, invoice }) {
  if (installment.dueType === 'immediate') {
    return { date: null, label: 'Due immediately' };
  }
  if (installment.dueType === 'fixed') {
    const label = formatDateLong(installment.dueDate);
    return { date: installment.dueDate, label: label ? `Due ${label}` : 'Due date TBD' };
  }

  // relative
  let anchorDate = null;
  if (installment.anchor === 'project_start') anchorDate = project?.startDate || null;
  if (installment.anchor === 'project_end') anchorDate = project?.endDate || null;
  if (installment.anchor === 'issue_date') anchorDate = invoice?.issueDate || null;
  if (installment.anchor === 'contract_signed' && contract?.signature?.signedAt) {
    const signed = new Date(contract.signature.signedAt);
    const pad = (n) => String(n).padStart(2, '0');
    anchorDate = `${signed.getFullYear()}-${pad(signed.getMonth() + 1)}-${pad(signed.getDate())}`;
  }

  const offset = installment.offsetDays || 0;
  const anchorLabel = INSTALLMENT_ANCHOR_LABELS[installment.anchor] || installment.anchor;
  let when;
  if (offset === 0) when = `on ${anchorLabel}`;
  else if (offset < 0) when = `${Math.abs(offset)} day${Math.abs(offset) === 1 ? '' : 's'} before ${anchorLabel}`;
  else when = `${offset} day${offset === 1 ? '' : 's'} after ${anchorLabel}`;

  const resolved = anchorDate ? addDaysYmd(anchorDate, offset) : null;
  const dateLabel = resolved ? ` (${formatDateLong(resolved)})` : '';
  return { date: resolved, label: `Due ${when}${dateLabel}` };
}

/** Installment schedule with resolved due labels, for the public page, editor, and PDF. */
async function buildInstallmentSchedule(invoice) {
  if (!hasPaymentPlan(invoice)) return null;
  const projectId = invoice.project?._id || invoice.project;
  const projectAlreadyLoaded = invoice.project && typeof invoice.project === 'object' && 'startDate' in invoice.project;
  const [project, contract] = await Promise.all([
    projectAlreadyLoaded ? invoice.project : Project.findById(projectId),
    Contract.findOne({ project: projectId }).sort({ createdAt: -1 })
  ]);
  return buildInstallmentScheduleFromContext(invoice, { project, contract });
}

async function attachInvoiceSchedules(invoices) {
  const planInvoices = invoices.filter(hasPaymentPlan);
  const projectIds = [...new Set(planInvoices.map((inv) => {
    const id = inv.project?._id || inv.project;
    return id ? String(id) : '';
  }).filter(Boolean))];

  const contracts = projectIds.length
    ? await Contract.find({ project: { $in: projectIds } }).sort({ createdAt: -1 })
    : [];
  const contractByProject = new Map();
  contracts.forEach((contract) => {
    const key = String(contract.project);
    if (!contractByProject.has(key)) contractByProject.set(key, contract);
  });

  return invoices.map((invoice) => {
    const project = invoice.project && typeof invoice.project === 'object' ? invoice.project : null;
    const projectId = String(project?._id || invoice.project || '');
    const installments = buildInstallmentScheduleFromContext(invoice, {
      project,
      contract: contractByProject.get(projectId)
    });
    return {
      invoice,
      installments,
      effectiveDueDate: effectiveInvoiceDueDate(invoice, installments)
    };
  });
}

function paymentIntentAlreadyApplied(invoice, paymentIntentId) {
  if (!paymentIntentId) return false;
  if (invoice.stripePaymentIntentId === paymentIntentId) return true;
  // A charge staff took off the invoice stays off, even if Stripe reports it again.
  if ((invoice.removedPayments || []).some((payment) => payment.stripePaymentIntentId === paymentIntentId)) return true;
  return (invoice.paymentPlan?.installments || []).some((inst) => (
    installmentPayments(inst).some((payment) => payment.stripePaymentIntentId === paymentIntentId)
  ));
}

/** Dollars charged toward the invoice (card fee excluded). Null for sessions created before this was stored. */
function stripeChargedAmount(session) {
  const cents = Number(session?.metadata?.chargeAmountCents);
  return Number.isFinite(cents) && cents > 0 ? roundMoney(cents / 100) : null;
}

function stripeSessionIntentId(session) {
  return (typeof session?.payment_intent === 'string' ? session.payment_intent : session?.payment_intent?.id) || null;
}

function stripeSessionInstallmentIndex(session) {
  const idx = session?.metadata?.installmentIndex;
  return idx === undefined || idx === null || idx === '' ? null : Number(idx);
}

// ---------- Removing a recorded payment ----------

/** Receipt and staff emails about a payment that is gone must not stop the emails for its replacement. */
function voidInstallmentEmailLog(invoice, installmentIndex, remainingCount) {
  (invoice.emailLog || []).forEach((entry) => {
    if (entry.type !== 'receipt_installment' && entry.type !== 'owner_paid_installment') return;
    const meta = entry.meta || {};
    if (Number(meta.installmentIndex) !== Number(installmentIndex)) return;
    const count = meta.paymentCount == null ? 1 : Number(meta.paymentCount);
    if (count > remainingCount) entry.meta = { ...meta, voided: true };
  });
}

/**
 * Takes one recorded payment off an invoice and puts that money back on the balance.
 * `paymentIndex` is the position of the payment within its installment. A one-payment invoice
 * has a single payment, stored on the invoice itself. The payment is kept in removedPayments.
 * Does not save. Returns { removed, reopened }, or null when there was nothing to remove.
 */
function removeRecordedPayment(invoice, { installmentIndex = null, paymentIndex = 0, reason = '', removedBy = '' } = {}) {
  const wasPaid = invoice.status === 'paid';
  let removed = null;
  let label = '';

  if (hasPaymentPlan(invoice)) {
    const inst = invoice.paymentPlan.installments[installmentIndex];
    if (!inst) return null;
    const payments = clonePayments(inst);
    removed = payments[paymentIndex] || null;
    if (!removed) return null;
    payments.splice(paymentIndex, 1);
    label = inst.label || `Payment ${Number(installmentIndex) + 1}`;
    inst.payments = payments;
    // Reset first: an older paid row with no stored receipts would otherwise be read as paid again.
    inst.status = 'pending';
    inst.paidAt = null;
    inst.paymentMethod = '';
    inst.paymentNote = '';
    inst.stripePaymentIntentId = null;
    syncInstallmentFromPayments(inst);
    voidInstallmentEmailLog(invoice, installmentIndex, payments.length);
    recomputeInvoiceAmountPaid(invoice);
    invoice.markModified('paymentPlan');
  } else {
    const amount = roundMoney(invoice.amountPaid);
    if (amount <= 0.009) return null;
    removed = {
      amount,
      paidAt: invoice.paidAt || null,
      paymentMethod: invoice.paymentMethod || '',
      paymentNote: invoice.paymentNote || '',
      stripePaymentIntentId: invoice.stripePaymentIntentId || null
    };
    invoice.amountPaid = 0;
    invoice.paidAt = null;
    invoice.paymentMethod = '';
    invoice.paymentNote = '';
  }

  invoice.removedPayments.push({
    amount: roundMoney(removed.amount),
    paidAt: removed.paidAt || null,
    paymentMethod: removed.paymentMethod || '',
    paymentNote: removed.paymentNote || '',
    stripePaymentIntentId: removed.stripePaymentIntentId || null,
    installmentLabel: label,
    removedAt: new Date(),
    removedBy: String(removedBy || '').slice(0, 120),
    reason: String(reason || '').trim().slice(0, 500)
  });
  // Safe to clear: the id now lives in removedPayments, which still blocks a repeat of the charge.
  if (removed.stripePaymentIntentId && invoice.stripePaymentIntentId === removed.stripePaymentIntentId) {
    invoice.stripePaymentIntentId = null;
  }

  const balance = roundMoney(roundMoney(invoice.total) - roundMoney(invoice.amountPaid));
  const reopened = wasPaid && balance > 0.009;
  if (reopened) {
    // An invoice that was marked paid without ever being sent goes back to a draft.
    invoice.status = invoice.sentAt || invoice.publicToken ? 'sent' : 'draft';
    invoice.paidAt = null;
    invoice.paymentMethod = '';
    invoice.paymentNote = '';
    invoice.reopenedAt = new Date();
  }
  return { removed, reopened };
}

// ---------- Bank transfers that have not cleared ----------

const PENDING_PAYMENT_ACTIVE_DAYS = 21;
const PENDING_PAYMENT_KEEP_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Bank transfers the client has started that Stripe has not confirmed yet. After three weeks
 * an entry stops counting, so a transfer whose outcome was never reported cannot block payment for good.
 */
function activePendingPayments(invoice) {
  const cutoff = Date.now() - PENDING_PAYMENT_ACTIVE_DAYS * DAY_MS;
  const seen = new Set();
  return (invoice?.pendingPayments || []).filter((pending) => {
    if (!pending.stripeSessionId || seen.has(pending.stripeSessionId)) return false;
    seen.add(pending.stripeSessionId);
    const started = new Date(pending.startedAt).getTime();
    return !Number.isFinite(started) || started >= cutoff;
  });
}

/** Is a bank transfer already on its way for this payment? Pass no index to ask about the whole invoice. */
function hasPendingPaymentFor(invoice, installmentIndex = null) {
  return activePendingPayments(invoice).some((pending) => (
    pending.installmentIndex == null
    || installmentIndex == null
    || Number(pending.installmentIndex) === Number(installmentIndex)
  ));
}

function pendingPaymentsJson(invoice) {
  if (!invoice || invoice.status === 'paid' || invoice.status === 'void') return [];
  return activePendingPayments(invoice).map((pending) => ({
    amount: roundMoney(pending.amount),
    installmentIndex: pending.installmentIndex == null ? null : Number(pending.installmentIndex),
    label: pending.label || '',
    startedAt: pending.startedAt || null
  }));
}

/** Checkout finished but the money has not arrived: a bank transfer that takes days to clear. */
function stripeSessionAwaitingFunds(session) {
  return session?.status === 'complete' && session.payment_status === 'unpaid';
}

async function recordPendingBankPayment(invoice, session) {
  if (!invoice || !session?.id) return false;
  if ((invoice.pendingPayments || []).some((pending) => pending.stripeSessionId === session.id)) return false;
  const paymentIntentId = stripeSessionIntentId(session);
  if (paymentIntentAlreadyApplied(invoice, paymentIntentId)) return false;
  const index = stripeSessionInstallmentIndex(session);
  const inst = index == null ? null : invoice.paymentPlan?.installments?.[index];
  // Written straight to the database, and only if this session is not there yet: the webhook
  // and the client's return to the invoice page both report it, often at the same moment.
  const result = await Invoice.updateOne(
    { _id: invoice._id, 'pendingPayments.stripeSessionId': { $ne: session.id } },
    {
      $push: {
        pendingPayments: {
          stripeSessionId: session.id,
          stripePaymentIntentId: paymentIntentId,
          amount: stripeChargedAmount(session) || 0,
          installmentIndex: index,
          label: inst ? (inst.label || `Payment ${index + 1}`) : '',
          startedAt: new Date()
        }
      }
    }
  );
  return (result?.modifiedCount || 0) > 0;
}

/**
 * Written straight to the database so it cannot collide with the save that records the payment.
 * The invoice object passed in is not updated; reload it if the list is needed afterwards.
 */
async function clearPendingPayment(invoice, sessionId) {
  if (!sessionId || !(invoice?.pendingPayments || []).some((pending) => pending.stripeSessionId === sessionId)) return false;
  await Invoice.updateOne({ _id: invoice._id }, { $pull: { pendingPayments: { stripeSessionId: sessionId } } });
  return true;
}

/** The bank transfer bounced. Nothing was recorded as paid, so only the "processing" state is undone. */
async function failPendingBankPayment(invoice, session, { baseUrl = null } = {}) {
  const pending = (invoice.pendingPayments || []).find((entry) => entry.stripeSessionId === session.id);
  await clearPendingPayment(invoice, session.id);
  const amount = stripeChargedAmount(session) ?? (roundMoney(pending?.amount) || null);
  const what = amount != null ? `A bank transfer of ${notify.formatMoney(amount)}` : 'A bank transfer';
  try {
    await notify.notifyStaffPaymentReview(invoice, {
      baseUrl: baseUrl || getBaseUrl(null),
      message: `${what} did not go through, so nothing was recorded. The client has not been told by LumQuote. They can pay again from the invoice link.`,
      reviewKey: `bank_failed:${session.id}`
    });
  } catch (error) {
    console.error('[stripe] Could not alert staff about a failed bank transfer:', error.message);
  }
}

/**
 * Asks Stripe how each in-flight bank transfer on this invoice turned out, in case the webhook
 * for it never arrived. Returns the invoice as it stands afterwards.
 */
async function refreshPendingBankPayments(invoice, { baseUrl = null } = {}) {
  const stripe = getStripe();
  if (!stripe || !invoice) return invoice;
  const sessionIds = [...new Set((invoice.pendingPayments || []).map((pending) => pending.stripeSessionId).filter(Boolean))];
  let current = invoice;
  for (const sessionId of sessionIds) {
    try {
      const pending = (current.pendingPayments || []).find((entry) => entry.stripeSessionId === sessionId);
      if (!pending) continue;
      const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] });
      const intentStatus = typeof session.payment_intent === 'object' ? session.payment_intent?.status : null;
      if (session.payment_status === 'paid') {
        await settleStripeSession(current, session, { baseUrl });
      } else if (intentStatus === 'requires_payment_method' || intentStatus === 'canceled') {
        await failPendingBankPayment(current, session, { baseUrl });
      } else if (Date.now() - new Date(pending.startedAt).getTime() > PENDING_PAYMENT_KEEP_DAYS * DAY_MS) {
        await clearPendingPayment(current, sessionId);
      } else {
        continue;
      }
      current = (await Invoice.findById(invoice._id)) || current;
    } catch (error) {
      console.warn(`[stripe] Could not check bank transfer on ${invoice.invoiceNumber}:`, error.message);
    }
  }
  return current;
}

async function reconcilePendingBankPayments() {
  if (!getStripe()) return;
  const invoices = await Invoice.find({ 'pendingPayments.0': { $exists: true } });
  for (const invoice of invoices) {
    await refreshPendingBankPayments(invoice, { baseUrl: reminderBaseUrl() });
  }
}

// ---------- Refunds and disputes ----------

async function findInvoiceByPaymentIntent(paymentIntentId) {
  if (!paymentIntentId) return null;
  return Invoice.findOne({
    $or: [
      { stripePaymentIntentId: paymentIntentId },
      { 'paymentPlan.installments.stripePaymentIntentId': paymentIntentId },
      { 'paymentPlan.installments.payments.stripePaymentIntentId': paymentIntentId }
    ]
  });
}

/** Wording for the staff alert, or null when the event needs none. Amounts are what Stripe charged, card fee included. */
function stripeMoneyReturnedAlert(event) {
  const object = event?.data?.object || {};
  const money = notify.formatMoney;
  if (event.type === 'charge.refunded') {
    const refunded = (Number(object.amount_refunded) || 0) / 100;
    const charged = (Number(object.amount) || 0) / 100;
    if (refunded <= 0) return null;
    const full = object.refunded === true || refunded >= charged;
    return {
      reviewKey: `refund:${object.id}:${object.amount_refunded}`,
      message: full
        ? `A ${money(charged)} Stripe charge for this invoice was refunded in full. The invoice still counts that payment as received. Remove the payment on the invoice so the records match.`
        : `${money(refunded)} of a ${money(charged)} Stripe charge for this invoice was refunded. The invoice has not been changed, so check that the amount recorded is still right.`
    };
  }
  const amount = money((Number(object.amount) || 0) / 100);
  if (event.type === 'charge.dispute.created') {
    return {
      reviewKey: `dispute:${object.id}:opened`,
      message: `The client's bank disputed a ${amount} Stripe charge for this invoice. Stripe is holding that money until it is decided, so respond to the dispute in Stripe. The invoice has not been changed.`
    };
  }
  if (event.type === 'charge.dispute.closed' && object.status === 'lost') {
    return {
      reviewKey: `dispute:${object.id}:lost`,
      message: `The dispute over a ${amount} Stripe charge for this invoice was lost and the money went back to the client. The invoice still counts that payment as received. Remove the payment on the invoice so the records match.`
    };
  }
  if (event.type === 'charge.dispute.closed' && object.status === 'won') {
    return {
      reviewKey: `dispute:${object.id}:won`,
      message: `The dispute over a ${amount} Stripe charge for this invoice was decided in your favor. Nothing on the invoice needs to change.`
    };
  }
  return null;
}

/**
 * Refunds and disputes happen in Stripe, outside this app. Staff are told and the invoice is
 * left for them to correct, because whether the client still owes the money is their call.
 */
async function alertStripeMoneyReturned(event, { baseUrl = null } = {}) {
  const alert = stripeMoneyReturnedAlert(event);
  if (!alert) return false;
  const object = event.data.object;
  const paymentIntentId = typeof object.payment_intent === 'string' ? object.payment_intent : object.payment_intent?.id;
  const invoice = await findInvoiceByPaymentIntent(paymentIntentId);
  if (!invoice) return false;   // a charge that was never recorded here, or was already removed
  await notify.notifyStaffPaymentReview(invoice, { baseUrl: baseUrl || getBaseUrl(null), ...alert });
  return true;
}

/**
 * Credits a payment that is smaller than the whole balance: oldest unpaid payment first, or,
 * on a one-payment invoice, by splitting it into the part received and the part still due.
 */
async function applyPartialBalancePayment(invoice, amount, { paymentIntentId = null } = {}) {
  const when = new Date();
  if (hasPaymentPlan(invoice)) {
    let left = roundMoney(amount);
    invoice.paymentPlan.installments.forEach((inst) => {
      if (left <= 0.009 || inst.status === 'paid') return;
      const { applied } = applyInstallmentPayment(inst, {
        amount: Math.min(left, installmentRemaining(inst)),
        paidAt: when,
        paymentIntentId
      });
      left = roundMoney(left - applied);
    });
    recomputeInvoiceAmountPaid(invoice);
  } else {
    invoice.amountPaid = roundMoney(roundMoney(invoice.amountPaid) + roundMoney(amount));
    invoice.paidAt = when;
    if (paymentIntentId) invoice.stripePaymentIntentId = paymentIntentId;
    splitPaidInvoiceIntoPlan(invoice);
    invoice.paidAt = null;   // the date now lives on the paid row; the invoice itself is still open
  }
  invoice.markModified('paymentPlan');
  await invoice.save();
  lumdash.scheduleProjectTransfer(invoice.project);
  return invoice;
}

/**
 * Applies a completed Stripe Checkout session to the right target (installment or full invoice).
 * Only the amount that was actually charged is credited. Anything Stripe collected that could
 * not be put on the invoice is reported to staff instead of being dropped.
 */
async function settleStripeSession(invoice, session, { baseUrl = null } = {}) {
  const paymentIntentId = stripeSessionIntentId(session);
  const idx = session.metadata?.installmentIndex;
  const hasIndex = idx !== undefined && idx !== null && idx !== '';
  const url = baseUrl || getBaseUrl(null);
  // The money has arrived, so this is no longer a bank transfer in progress.
  await clearPendingPayment(invoice, session.id);
  const charged = stripeChargedAmount(session);
  const money = notify.formatMoney;
  const cameIn = `${charged != null ? money(charged) : 'A payment'} came in through Stripe`;
  const wasVoid = invoice.status === 'void';
  let result = invoice;
  let installmentIndex = hasIndex ? Number(idx) : null;
  let alreadySettled = false;
  let review = '';

  if (paymentIntentAlreadyApplied(invoice, paymentIntentId)) {
    // The same session seen again (webhook retry, or the client reloading the return page).
    // This charge is already counted, so it must not pay anything else, including a balance
    // added to the invoice later.
    alreadySettled = true;
    result = await closeInvoiceIfCovered(invoice, { paymentIntentId });
  } else if (hasIndex) {
    const inst = invoice.paymentPlan?.installments?.[installmentIndex];
    if (!inst) {
      review = `${cameIn} for a payment that is no longer on this invoice, so it was not recorded.`;
      installmentIndex = null;
    } else if (inst.status === 'paid') {
      alreadySettled = true;
      result = await closeInvoiceIfCovered(invoice, { paymentIntentId });
      if (paymentIntentId) {
        review = `${cameIn} for "${inst.label || `Payment ${installmentIndex + 1}`}", which was already paid, so it was not recorded. It may be a duplicate payment.`;
      }
    } else {
      const due = installmentRemaining(inst);
      result = await markInstallmentPaid(invoice, installmentIndex, { paymentIntentId, amount: charged });
      if (charged != null && charged - due > 0.009) {
        review = `${cameIn} for "${inst.label || `Payment ${installmentIndex + 1}`}", but only ${money(due)} was due. The other ${money(charged - due)} was not recorded.`;
      }
    }
  } else if (invoice.status === 'paid') {
    alreadySettled = true;
    if (paymentIntentId) {
      review = `${cameIn} after this invoice was already paid in full, so it was not recorded. It may be a duplicate payment.`;
    }
  } else {
    const balance = roundMoney(roundMoney(invoice.total) - roundMoney(invoice.amountPaid));
    if (charged != null && balance - charged > 0.009) {
      // The total went up after the client opened checkout. Marking the invoice paid here
      // would hide the difference, so only what was collected is credited.
      const hadPlan = hasPaymentPlan(invoice);
      result = await applyPartialBalancePayment(invoice, charged, { paymentIntentId });
      if (!hadPlan) installmentIndex = 0;   // receipt for the part that was received
      review = `${cameIn}, but the invoice total changed after the client started paying. ${money(balance - charged)} is still due.`;
    } else {
      result = await markInvoicePaid(invoice, { paymentIntentId });
      if (charged != null && charged - balance > 0.009) {
        review = `${cameIn}, but only ${money(balance)} was due. The other ${money(charged - balance)} was not recorded and may need to be refunded.`;
      }
    }
  }
  if (wasVoid && !alreadySettled && !review) {
    review = `${cameIn} after this invoice was voided. Check the invoice and refund the payment if it was not expected.`;
  }
  // Always attempt notify (idempotent). Important for local dev: Stripe webhooks often
  // hit production first and mark the shared DB paid without running this server's email code.
  if (alreadySettled) {
    console.log(`[email] Payment already settled for ${invoice.invoiceNumber}; ensuring notify emails`);
  }
  await notifyAfterInvoicePayment(result, { baseUrl: url, installmentIndex });
  if (review) {
    console.warn(`[stripe] ${invoice.invoiceNumber} needs review: ${review}`);
    try {
      await notify.notifyStaffPaymentReview(result, {
        baseUrl: url,
        message: review,
        reviewKey: paymentIntentId || session.id
      });
    } catch (error) {
      console.error('[stripe] Could not alert staff about a payment needing review:', error.message);
    }
  }
  return result;
}

/** Records money against one installment. Closes the invoice once every installment is covered. */
async function markInstallmentPaid(invoice, index, { paymentIntentId = null, paidAt = null, paymentMethod = '', paymentNote = '', amount = null } = {}) {
  const installments = invoice.paymentPlan?.installments || [];
  const inst = installments[index];
  if (!inst) return invoice;
  if (inst.status === 'paid') return closeInvoiceIfCovered(invoice);

  const when = paidAt instanceof Date && !isNaN(paidAt) ? paidAt : new Date();
  const result = applyInstallmentPayment(inst, {
    amount,
    paidAt: when,
    paymentMethod,
    paymentNote,
    paymentIntentId
  });
  if (!result.applied && !result.duplicate) return invoice;

  recomputeInvoiceAmountPaid(invoice);
  invoice.markModified('paymentPlan');

  if (invoiceCoveredByPlan(invoice)) {
    return closeInvoiceIfCovered(invoice, { paymentIntentId, paidAt: when, paymentMethod, paymentNote });
  }
  await invoice.save();
  lumdash.scheduleProjectTransfer(invoice.project);
  return invoice;
}

// ---------- Registration ----------

module.exports = function registerCrmRoutes(app, ctx) {
  const { requireAuth, requireApiAuth, SavedQuote, Service, generateQuoteHTML } = ctx;

  // ----- Pages -----

  const publicDir = path.join(__dirname, '..', 'public');

  app.get('/projects', requireAuth, (req, res) => {
    res.sendFile(path.join(publicDir, 'projects.html'));
  });

  app.get('/projects/:id', requireAuth, (req, res) => {
    res.sendFile(path.join(publicDir, 'project.html'));
  });

  app.get('/clients', requireAuth, (req, res) => {
    res.sendFile(path.join(publicDir, 'clients.html'));
  });

  app.get('/invoices', requireAuth, (req, res) => {
    res.sendFile(path.join(publicDir, 'invoices.html'));
  });

  app.get('/leads', requireAuth, (req, res) => {
    res.sendFile(path.join(publicDir, 'leads.html'));
  });

  app.get('/leads/:id', requireAuth, (req, res) => {
    res.sendFile(path.join(publicDir, 'lead.html'));
  });

  app.get('/inquire', (req, res) => {
    res.sendFile(path.join(publicDir, 'inquire.html'));
  });

  app.get('/inquire/:slug', async (req, res) => {
    try {
      const form = await getInquiryFormBySlug(req.params.slug);
      if (!form) return res.status(404).send('Form not found');
      res.sendFile(path.join(publicDir, 'inquire.html'));
    } catch (error) {
      console.error('Error loading inquiry form page:', error);
      res.status(500).send('Could not load this form');
    }
  });

  app.get('/estimate', (req, res) => {
    res.sendFile(path.join(publicDir, 'estimate.html'));
  });

  const leadSubmitHits = new Map();

  function lumQuoteUserModel() {
    return mongoose.model('LumQuoteUser');
  }

  function leadActivityEntries(lead) {
    const stored = (Array.isArray(lead.activity) ? lead.activity : [])
      .map((entry) => ({
        kind: entry.kind || '',
        text: entry.text || '',
        actorName: entry.actorName || '',
        at: entry.at || null
      }))
      .filter((entry) => entry.text && entry.at);
    const kinds = new Set(stored.map((entry) => entry.kind));
    if (!kinds.has('created') && lead.createdAt) {
      stored.push({ kind: 'created', text: 'Lead created', actorName: '', at: lead.createdAt });
    }
    const quote = lead.quote && typeof lead.quote === 'object' ? lead.quote : null;
    if (!kinds.has('quote_created') && quote?.name && quote.createdAt) {
      stored.push({
        kind: 'quote_created',
        text: `Quote "${quote.name}" created`,
        actorName: '',
        at: quote.createdAt
      });
    }
    if (!kinds.has('quote_sent') && lead.quotedAt) {
      stored.push({
        kind: 'quote_sent',
        text: quote?.name ? `Quote "${quote.name}" sent` : 'Quote sent',
        actorName: '',
        at: lead.quotedAt
      });
    }
    stored.sort((a, b) => new Date(b.at) - new Date(a.at));
    return stored;
  }

  async function leadActorName(req) {
    const actor = await currentLumQuoteUser(req);
    return actor?.name || req.user?.fullName || req.user?.name || '';
  }

  async function currentLumQuoteUser(req) {
    const jwtUser = req.user || {};
    const lumDashId = jwtUser.id || jwtUser.userId || jwtUser._id;
    if (lumDashId) {
      const byDash = await lumQuoteUserModel().findOne({ lumDashId: String(lumDashId) });
      if (byDash) return byDash;
    }
    const name = jwtUser.fullName || jwtUser.name;
    if (name) return lumQuoteUserModel().findOne({ name });
    return null;
  }

  function escapeHtmlText(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function serializeLead(lead) {
    const assignee = lead.assignedTo && typeof lead.assignedTo === 'object'
      ? { _id: lead.assignedTo._id, name: lead.assignedTo.name || '' }
      : (lead.assignedTo ? { _id: lead.assignedTo, name: '' } : null);
    const quote = lead.quote && typeof lead.quote === 'object'
      ? {
          _id: lead.quote._id,
          name: lead.quote.name,
          project: lead.quote.project || null
        }
      : (lead.quote ? { _id: lead.quote, name: '', project: null } : null);
    return {
      _id: lead._id,
      name: lead.name,
      email: lead.email,
      phone: lead.phone,
      message: lead.message,
      services: lead.services || [],
      leadSource: lead.leadSource,
      formName: lead.formName || '',
      formSlug: lead.formSlug || '',
      extraFields: Array.isArray(lead.extraFields) ? lead.extraFields : [],
      status: lead.status,
      hot: !!lead.hot,
      createdAt: lead.createdAt,
      assignedAt: lead.assignedAt,
      quotedAt: lead.quotedAt,
      notes: lead.notes || '',
      estimate: lead.estimate?.summary
        ? { total: Number(lead.estimate.total) || 0, summary: lead.estimate.summary }
        : null,
      activity: leadActivityEntries(lead),
      assignedTo: assignee,
      quote,
      project: lead.project || null
    };
  }

  async function canViewLead(req, lead) {
    if (req.user?.role === 'admin') return true;
    const actor = await currentLumQuoteUser(req);
    return canWorkLead(actor, lead, false);
  }

  function canWorkLead(actor, lead, isAdmin) {
    if (isAdmin) return true;
    if (!actor || !lead.assignedTo) return false;
    const assignedId = lead.assignedTo._id || lead.assignedTo;
    return String(assignedId) === String(actor._id);
  }

  function leadRateAllowed(ip) {
    const now = Date.now();
    const windowMs = 10 * 60 * 1000;
    const hits = (leadSubmitHits.get(ip) || []).filter((t) => now - t < windowMs);
    if (hits.length >= 5) {
      leadSubmitHits.set(ip, hits);
      return false;
    }
    hits.push(now);
    leadSubmitHits.set(ip, hits);
    return true;
  }

  function serviceLineDiscount(service) {
    if (!service?.discount?.applied || !service.discount.value) return 0;
    const serviceTotal = Number(service.price) * Number(service.quantity || 1);
    const amount = service.discount.type === 'percentage'
      ? serviceTotal * (Number(service.discount.value) / 100)
      : Number(service.discount.value);
    return Math.min(amount, serviceTotal);
  }

  function buildPdfQuoteData(saved) {
    const stored = saved.quoteData || {};
    const days = Array.isArray(stored.days) ? stored.days : [];
    const markups = Array.isArray(stored.markups) ? stored.markups : [];
    const subtotal = days.reduce((total, day) => {
      return total + (day.services || []).reduce((dayTotal, service) => {
        if (service.tentative) return dayTotal;
        const serviceTotal = Number(service.price) * Number(service.quantity || 1);
        return dayTotal + (serviceTotal - serviceLineDiscount(service));
      }, 0);
    }, 0);
    const markupsTotal = markups.reduce((total, markup) => total + Number(markup.markupAmount || 0), 0);
    const discountPercentage = Number(stored.discountPercentage) || 0;
    const discountAmount = (subtotal + markupsTotal) * (discountPercentage / 100);
    return {
      days,
      subtotal,
      markups,
      markupsTotal,
      total: (subtotal + markupsTotal) - discountAmount,
      discountPercentage,
      discountAmount,
      clientName: saved.clientName,
      clientCompany: saved.clientCompany,
      quoteTitle: stored.quoteTitle || saved.name
    };
  }

  function requireAdminUser(req, res) {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Admin access required' });
      return false;
    }
    return true;
  }

  app.get('/api/public/lead-form', async (req, res) => {
    try {
      const slug = String(req.query.slug || '').trim();
      const form = slug
        ? await getInquiryFormBySlug(slug)
        : await getDefaultInquiryForm();
      if (!form) return res.status(404).json({ error: 'Form not found' });
      res.json(serializeInquiryForm(form));
    } catch (error) {
      console.error('Error loading inquiry form:', error);
      res.status(500).json({ error: 'Failed to load the form' });
    }
  });

  app.get('/api/admin/forms', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      await seedInquiryForms();
      const forms = await InquiryForm.find().sort({ isDefault: -1, name: 1 });
      res.json({ forms: forms.map(serializeInquiryForm) });
    } catch (error) {
      console.error('Error listing inquiry forms:', error);
      res.status(500).json({ error: 'Failed to load forms' });
    }
  });

  app.post('/api/admin/forms', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      const name = clipInquiryText(req.body?.name, '', 80, true);
      if (!name) return res.status(400).json({ error: 'Enter a form name.' });
      const requestedSlug = normalizeFormSlug(req.body?.slug || name);
      if (!requestedSlug) return res.status(400).json({ error: 'Enter a URL slug.' });
      if (isReservedFormSlug(requestedSlug) && requestedSlug !== 'contact') {
        return res.status(400).json({ error: 'That URL slug is reserved.' });
      }
      const slug = await nextAvailableFormSlug(requestedSlug);
      const defaults = serializeInquiryForm(await getDefaultInquiryForm());
      const form = await InquiryForm.create({
        ...normalizeInquiryForm(defaults),
        name,
        slug,
        isDefault: false
      });
      res.status(201).json(serializeInquiryForm(form));
    } catch (error) {
      if (error.code === 11000) {
        return res.status(400).json({ error: 'A form with that URL already exists.' });
      }
      console.error('Error creating inquiry form:', error);
      res.status(500).json({ error: 'Failed to create the form' });
    }
  });

  app.put('/api/admin/forms/:id', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: 'Invalid form' });
      }
      const form = await InquiryForm.findById(req.params.id);
      if (!form) return res.status(404).json({ error: 'Form not found' });

      const name = clipInquiryText(req.body?.name, form.name, 80);
      const nextSlug = normalizeFormSlug(req.body?.slug);
      if (!nextSlug) return res.status(400).json({ error: 'Enter a URL slug.' });
      if (isReservedFormSlug(nextSlug) && nextSlug !== form.slug) {
        return res.status(400).json({ error: 'That URL slug is reserved.' });
      }
      if (nextSlug !== form.slug) {
        const taken = await InquiryForm.exists({ slug: nextSlug, _id: { $ne: form._id } });
        if (taken) return res.status(400).json({ error: 'A form with that URL already exists.' });
      }

      applyInquiryFormFields(form, req.body);
      form.name = name;
      form.slug = nextSlug;
      await form.save();
      res.json(serializeInquiryForm(form));
    } catch (error) {
      if (error.code === 11000) {
        return res.status(400).json({ error: 'A form with that URL already exists.' });
      }
      console.error('Error saving inquiry form:', error);
      res.status(500).json({ error: 'Failed to save the form' });
    }
  });

  app.delete('/api/admin/forms/:id', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: 'Invalid form' });
      }
      const form = await InquiryForm.findById(req.params.id);
      if (!form) return res.status(404).json({ error: 'Form not found' });
      if (form.isDefault) {
        return res.status(400).json({ error: 'The default contact form cannot be deleted.' });
      }
      await InquiryForm.deleteOne({ _id: form._id });
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting inquiry form:', error);
      res.status(500).json({ error: 'Failed to delete the form' });
    }
  });

  app.put('/api/admin/lead-form', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      const form = await getDefaultInquiryForm();
      applyInquiryFormFields(form, req.body);
      if (req.body?.name) form.name = clipInquiryText(req.body.name, form.name, 80);
      await form.save();
      res.json(serializeInquiryForm(form));
    } catch (error) {
      console.error('Error saving inquiry form:', error);
      res.status(500).json({ error: 'Failed to save the form' });
    }
  });

  const ESTIMATE_SERVICE_NAMES = {
    leadDay: 'Lead Photographer - Full Day',
    additionalDay: 'Additional Photographer - Full Day',
    leadExtraHours: 'Lead Photographer - Additional Hours',
    additionalExtraHours: 'Additional Photographer - Additional Hours',
    liveGallery: 'Live Gallery',
    leadVideoDay: 'Lead Highlight Videographer - Full Day',
    additionalVideoDay: 'Additional Highlight Videographer - Full Day',
    leadVideoExtraHours: 'Lead Highlight Videographer - Additional Hours',
    additionalVideoExtraHours: 'Additional Highlight Videographer - Hourly',
    videoEditWeek: 'Highlight Video Edit - 60-90 sec (1 Week)',
    videoEditSameDay: 'Highlight Video Edit - 60-90 sec (Same Day)'
  };

  function estimateMoney(amount) {
    return Number(amount || 0).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  }

  function estimateCount(value, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    const rounded = Math.round(number);
    if (rounded < min || rounded > max) return null;
    return rounded;
  }

  function estimateSummaryRows(summary) {
    return String(summary || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const splitAt = line.lastIndexOf(': ');
      if (splitAt === -1) return { label: line, value: '' };
      return { label: line.slice(0, splitAt), value: line.slice(splitAt + 2) };
    });
  }

  function estimateEmailHtml(summary) {
    const rows = estimateSummaryRows(summary);
    if (!rows.length) return '';
    const body = rows.map((row, index) => {
      const total = /^estimate$/i.test(row.label);
      const border = index === 0 ? '' : 'border-top:1px solid #e6ebf1;';
      const weight = total ? 'font-weight:700;' : '';
      const background = total ? 'background:#f8fafc;' : '';
      return `<tr>
        <td style="padding:8px 12px;${border}${weight}${background}">${escapeHtmlText(row.label)}</td>
        <td style="padding:8px 12px;${border}${weight}${background}text-align:right;white-space:nowrap">${escapeHtmlText(row.value)}</td>
      </tr>`;
    }).join('');
    return `<p style="margin:18px 0 8px;font-weight:650">Estimate</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border:1px solid #e6ebf1;border-radius:8px;border-collapse:separate;border-spacing:0;font-size:14px">${body}</table>`;
  }

  async function buildPublicEstimate(raw) {
    if (!raw || typeof raw !== 'object') {
      return { error: 'Choose an estimate before requesting a quote.', status: 400 };
    }
    const days = estimateCount(raw.days, 1, 10);
    const photographers = estimateCount(raw.photographers, 1, 10);
    const videographers = estimateCount(raw.videographers, 0, 10);
    const extraHours = raw.extraHours === true || raw.extraHours === 'true';
    const photoDelivery = raw.photoDelivery === 'live' ? 'live' : (raw.photoDelivery === 'standard' ? 'standard' : null);
    const videoDelivery = raw.videoDelivery === 'sameDay' ? 'sameDay' : 'week';
    if (days == null || photographers == null || videographers == null || !photoDelivery) {
      return { error: 'That estimate could not be read. Adjust the calculator and try again.', status: 400 };
    }

    const Service = mongoose.model('Service');
    const names = Object.values(ESTIMATE_SERVICE_NAMES);
    const priced = await Service.find({ name: { $in: names } }).select('name price').lean();
    const prices = new Map(priced.map((service) => [service.name, Number(service.price) || 0]));
    if (names.some((name) => !prices.has(name))) {
      return { error: 'Estimate pricing is not configured.', status: 500 };
    }
    const rate = (key) => prices.get(ESTIMATE_SERVICE_NAMES[key]);
    const dayLabel = days === 1 ? 'day' : 'days';
    const extras = Math.max(0, photographers - 1);
    const extraVideo = Math.max(0, videographers - 1);
    const lines = [];
    const leadTotal = days * rate('leadDay');
    lines.push(`Lead photographer, ${days} ${dayLabel}: ${estimateMoney(leadTotal)}`);
    let additional = 0;
    if (extras) {
      additional = days * extras * rate('additionalDay');
      lines.push(`${extras} additional ${extras === 1 ? 'photographer' : 'photographers'}, ${days} ${dayLabel}: ${estimateMoney(additional)}`);
    }
    let leadVideo = 0;
    let additionalVideo = 0;
    if (videographers > 0) {
      leadVideo = days * rate('leadVideoDay');
      lines.push(`Lead videographer, ${days} ${dayLabel}: ${estimateMoney(leadVideo)}`);
      if (extraVideo) {
        additionalVideo = days * extraVideo * rate('additionalVideoDay');
        lines.push(`${extraVideo} additional ${extraVideo === 1 ? 'videographer' : 'videographers'}, ${days} ${dayLabel}: ${estimateMoney(additionalVideo)}`);
      }
    }
    let extraHoursTotal = 0;
    if (extraHours) {
      const hoursPastEight = 2;
      extraHoursTotal = days * hoursPastEight * rate('leadExtraHours')
        + days * extras * hoursPastEight * rate('additionalExtraHours');
      if (videographers > 0) {
        extraHoursTotal += days * hoursPastEight * rate('leadVideoExtraHours')
          + days * extraVideo * hoursPastEight * rate('additionalVideoExtraHours');
      }
      lines.push(`10-hour days: ${estimateMoney(extraHoursTotal)}`);
    }
    let liveGallery = 0;
    if (photoDelivery === 'live') {
      liveGallery = days * rate('liveGallery');
      lines.push(`Live Gallery, ${days} ${dayLabel}: ${estimateMoney(liveGallery)}`);
    } else {
      lines.push('Photo delivery: 48 hours');
    }
    let videoEdit = 0;
    if (videographers > 0) {
      const sameDay = videoDelivery === 'sameDay';
      videoEdit = sameDay ? rate('videoEditSameDay') : rate('videoEditWeek');
      lines.push(`${sameDay ? 'Highlight video, on-site edit' : 'Highlight video, 1 week'}: ${estimateMoney(videoEdit)}`);
    }
    const total = leadTotal + additional + leadVideo + additionalVideo + extraHoursTotal + liveGallery + videoEdit;
    lines.push(`Estimate: ${estimateMoney(total)}`);
    const services = ['Photography'];
    if (videographers > 0) services.push('Videography');
    return { total, summary: lines.join('\n'), services };
  }

  app.post('/api/public/leads', async (req, res) => {
    try {
      const honeypot = String(req.body?.companyWebsite || '').trim();
      if (honeypot) {
        return res.status(400).json({ error: 'Unable to submit this form.' });
      }

      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      if (!leadRateAllowed(ip)) {
        return res.status(429).json({ error: 'Too many submissions. Please try again later.' });
      }

      const name = String(req.body?.name || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const phone = String(req.body?.phone || '').trim();
      const message = String(req.body?.message || '').trim();
      const leadSource = String(req.body?.leadSource || '').trim();
      const formDoc = String(req.body?.formSlug || '').trim()
        ? await getInquiryFormBySlug(req.body.formSlug)
        : await getDefaultInquiryForm();
      if (!formDoc) {
        return res.status(400).json({ error: 'This form is no longer available.' });
      }
      const formConfig = serializeInquiryForm(formDoc);
      const allowedServices = new Set(formConfig.services);
      const services = [...new Set(
        (Array.isArray(req.body?.services) ? req.body.services : [])
          .map((item) => String(item || '').trim())
          .filter((item) => allowedServices.has(item))
      )];

      if (!name || name.length > 120) {
        return res.status(400).json({ error: 'Please enter your name.' });
      }
      if (!isValidEmail(email) || email.length > 200) {
        return res.status(400).json({ error: 'Please enter a valid email.' });
      }
      if (!phone || phone.length > 40) {
        return res.status(400).json({ error: 'Please enter a phone number.' });
      }
      const estimate = req.body?.estimate ? await buildPublicEstimate(req.body.estimate) : null;
      if (estimate?.error) {
        return res.status(estimate.status || 400).json({ error: estimate.error });
      }
      if (estimate) {
        services.length = 0;
        services.push(...estimate.services.filter((service) => allowedServices.has(service)));
      }
      const leadMessage = message || (estimate ? 'Requested a quote from the estimate calculator.' : '');

      if (!leadMessage) {
        return res.status(400).json({ error: 'Please enter a message.' });
      }
      if (leadMessage.length > 4000) {
        return res.status(400).json({ error: 'Message must be 4,000 characters or fewer.' });
      }
      if (!services.length) {
        return res.status(400).json({ error: 'Select at least one service.' });
      }
      if (!isValidStoredLeadSource(leadSource)) {
        return res.status(400).json({ error: 'Please tell us how you heard about us.' });
      }

      const extras = estimate
        ? []
        : normalizeSubmittedExtraFields(formConfig, req.body?.extraFields);

      const lead = await InquiryLead.create({
        name,
        email,
        phone,
        message: leadMessage,
        services,
        leadSource,
        form: formDoc._id,
        formName: formConfig.name,
        formSlug: formConfig.slug,
        extraFields: extras,
        status: 'lead',
        estimate: estimate ? { total: estimate.total, summary: estimate.summary } : undefined,
        activity: [{
          kind: 'created',
          text: estimate ? 'Estimate requested' : 'Inquiry submitted',
          actorName: '',
          at: new Date()
        }]
      });

      if (formConfig.confirmationEmailEnabled && isValidEmail(email)) {
        const body = formConfig.confirmationEmailBody.replace(/\{\{\s*name\s*\}\}/gi, name);
        sendEmail({
          to: email,
          subject: formConfig.confirmationEmailSubject.replace(/\{\{\s*name\s*\}\}/gi, name),
          html: wrapEmailHtml({
            title: formConfig.successTitle,
            bodyHtml: `<p>${escapeHtmlText(body).replace(/\n/g, '<br>')}</p>`
          })
        }).catch((error) => {
          console.warn('[leads] Confirmation email failed:', error.message);
        });
      }

      notify.notifyAdminsNewLead(lead, {
        extraHtml: estimate ? estimateEmailHtml(estimate.summary) : ''
      }).catch((error) => {
        console.warn('[leads] Admin notification failed:', error.message);
      });

      res.status(201).json({ success: true, id: lead._id });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      console.error('Error saving public lead:', error);
      res.status(500).json({ error: 'Could not submit the form. Please try again.' });
    }
  });

  app.post('/api/leads', requireApiAuth, async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const phone = String(req.body?.phone || '').trim();
      const message = String(req.body?.message || '').trim();
      const leadSource = String(req.body?.leadSource || '').trim();
      const formDoc = await getDefaultInquiryForm();
      const formConfig = serializeInquiryForm(formDoc);
      const allowedServices = new Set(formConfig.services);
      const services = [...new Set(
        (Array.isArray(req.body?.services) ? req.body.services : [])
          .map((item) => String(item || '').trim())
          .filter((item) => allowedServices.has(item))
      )];

      if (!name || name.length > 120) {
        return res.status(400).json({ error: 'Please enter a name.' });
      }
      if (!isValidEmail(email) || email.length > 200) {
        return res.status(400).json({ error: 'Please enter a valid email.' });
      }
      if (!phone || phone.length > 40) {
        return res.status(400).json({ error: 'Please enter a phone number.' });
      }
      if (!message) {
        return res.status(400).json({ error: 'Please enter a message.' });
      }
      if (message.length > 4000) {
        return res.status(400).json({ error: 'Message must be 4,000 characters or fewer.' });
      }
      if (!services.length) {
        return res.status(400).json({ error: 'Select at least one service.' });
      }
      if (!isValidStoredLeadSource(leadSource)) {
        return res.status(400).json({ error: 'Please choose how they heard about you.' });
      }

      const isAdmin = req.user?.role === 'admin';
      const actor = await currentLumQuoteUser(req);
      const leadData = {
        name,
        email,
        phone,
        message,
        services,
        leadSource,
        status: 'lead',
        activity: [{
          kind: 'created',
          text: 'Lead created',
          actorName: actor?.name || req.user?.fullName || req.user?.name || '',
          at: new Date()
        }]
      };
      if (!isAdmin) {
        if (!actor) return res.status(400).json({ error: 'Your user profile could not be found.' });
        leadData.assignedTo = actor._id;
        leadData.assignedAt = new Date();
        leadData.status = 'assigned';
      }
      const lead = await InquiryLead.create(leadData);
      notify.notifyAdminsNewLead(lead).catch((error) => {
        console.warn('[leads] Admin notification failed:', error.message);
      });
      res.status(201).json({ success: true, id: lead._id });
    } catch (error) {
      console.error('Error creating lead:', error);
      res.status(500).json({ error: 'Failed to create lead' });
    }
  });

  app.get('/api/leads', requireApiAuth, async (req, res) => {
    try {
      const search = String(req.query.search || '').trim();
      const status = String(req.query.status || '').trim();
      const sortBy = String(req.query.sortBy || 'created');
      const sortDir = req.query.sortDir === 'asc' ? 1 : -1;
      const sortMap = {
        name: 'name',
        email: 'email',
        phone: 'phone',
        source: 'leadSource',
        status: 'status',
        created: 'createdAt'
      };
      const sortField = sortMap[sortBy] || 'createdAt';
      const isAdmin = req.user?.role === 'admin';
      const assignee = String(req.query.assignee || '').trim();
      const query = {};
      if (status === 'hot') {
        query.hot = true;
      } else if (status === 'pending') {
        query.status = { $in: ['lead', 'assigned', 'quoted'] };
      } else if (status === 'unassigned' && isAdmin && !assignee) {
        query.$or = [{ assignedTo: null }, { assignedTo: { $exists: false } }];
      } else if (INQUIRY_STATUSES.includes(status)) {
        query.status = status;
      }
      if (!isAdmin) {
        const actor = await currentLumQuoteUser(req);
        query.assignedTo = actor?._id || new mongoose.Types.ObjectId();
      } else if (assignee && mongoose.isValidObjectId(assignee)) {
        query.assignedTo = assignee;
      }
      if (search) {
        const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const rx = new RegExp(escaped, 'i');
        const searchClause = {
          $or: [
            { name: rx },
            { email: rx },
            { phone: rx },
            { message: rx },
            { leadSource: rx },
            { services: rx }
          ]
        };
        if (query.$or) {
          query.$and = [searchClause, { $or: query.$or }];
          delete query.$or;
        } else {
          Object.assign(query, searchClause);
        }
      }
      const leads = await InquiryLead.find(query)
        .sort({ hot: -1, [sortField]: sortDir, createdAt: -1 })
        .limit(300)
        .populate('assignedTo', 'name')
        .populate('quote', 'name project createdAt')
        .lean();
      res.json({ leads: leads.map(serializeLead) });
    } catch (error) {
      console.error('Error listing leads:', error);
      res.status(500).json({ error: 'Failed to load leads' });
    }
  });

  app.put('/api/me/lead-assign-filter', requireApiAuth, async (req, res) => {
    try {
      const actor = await currentLumQuoteUser(req);
      if (!actor) return res.status(400).json({ error: 'Your user profile could not be found.' });
      const hiddenUserIds = Array.isArray(req.body?.hiddenUserIds)
        ? [...new Set(req.body.hiddenUserIds.map((id) => String(id)).filter(Boolean))].slice(0, 200)
        : [];
      actor.leadAssignHiddenUserIds = hiddenUserIds;
      await actor.save();
      res.json({ success: true, hiddenUserIds });
    } catch (error) {
      console.error('Error saving lead assign filter:', error);
      res.status(500).json({ error: 'Failed to save the name filter' });
    }
  });

  async function unseenLeadCount(req) {
    const actor = await currentLumQuoteUser(req);
    if (!actor) return 0;
    const isAdmin = req.user?.role === 'admin';
    const query = {};
    if (actor.leadsLastSeenAt) query.createdAt = { $gt: actor.leadsLastSeenAt };
    if (!isAdmin) query.assignedTo = actor._id;
    return InquiryLead.countDocuments(query);
  }

  app.get('/api/leads/unseen-count', requireApiAuth, async (req, res) => {
    try {
      const count = await unseenLeadCount(req);
      res.json({ count });
    } catch (error) {
      console.error('Error counting unseen leads:', error);
      res.status(500).json({ error: 'Failed to count unseen leads' });
    }
  });

  function serializeNotification(item, userId) {
    const unread = !userId || !(item.readBy || []).some((id) => String(id) === String(userId));
    return {
      _id: item._id,
      type: item.type,
      title: item.title,
      body: item.body || '',
      href: item.href || '',
      createdAt: item.createdAt,
      unread
    };
  }

  app.get('/api/notifications', requireApiAuth, async (req, res) => {
    try {
      const user = await currentLumQuoteUser(req);
      const userId = user?._id || null;
      const items = await Notification.find({})
        .sort({ createdAt: -1 })
        .limit(100)
        .lean();
      const notifications = items.slice(0, 50).map((item) => serializeNotification(item, userId));
      const unreadCount = items.filter((item) => serializeNotification(item, userId).unread).length;
      res.json({ unreadCount, notifications });
    } catch (error) {
      console.error('Error listing notifications:', error);
      res.status(500).json({ error: 'Failed to list notifications' });
    }
  });

  app.post('/api/notifications/read-all', requireApiAuth, async (req, res) => {
    try {
      const user = await currentLumQuoteUser(req);
      if (!user) return res.status(400).json({ error: 'Your user profile could not be found.' });
      const latest = await Notification.find({}).sort({ createdAt: -1 }).limit(100).select('_id').lean();
      const ids = latest.map((item) => item._id);
      if (ids.length) {
        await Notification.updateMany({ _id: { $in: ids } }, { $addToSet: { readBy: user._id } });
      }
      res.json({ ok: true });
    } catch (error) {
      console.error('Error marking notifications read:', error);
      res.status(500).json({ error: 'Failed to update notifications' });
    }
  });

  app.post('/api/notifications/:id/read', requireApiAuth, async (req, res) => {
    try {
      const user = await currentLumQuoteUser(req);
      if (!user) return res.status(400).json({ error: 'Your user profile could not be found.' });
      if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        return res.status(404).json({ error: 'Notification not found' });
      }
      const updated = await Notification.updateOne(
        { _id: req.params.id },
        { $addToSet: { readBy: user._id } }
      );
      if (!updated.matchedCount) return res.status(404).json({ error: 'Notification not found' });
      res.json({ ok: true });
    } catch (error) {
      console.error('Error marking notification read:', error);
      res.status(500).json({ error: 'Failed to update notification' });
    }
  });

  app.post('/api/leads/seen', requireApiAuth, async (req, res) => {
    try {
      const actor = await currentLumQuoteUser(req);
      if (!actor) return res.status(400).json({ error: 'Your user profile could not be found.' });
      actor.leadsLastSeenAt = new Date();
      await actor.save();
      res.json({ success: true });
    } catch (error) {
      console.error('Error marking leads seen:', error);
      res.status(500).json({ error: 'Failed to update seen leads' });
    }
  });

  app.get('/api/leads/assignee-counts', requireApiAuth, async (req, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Only admins can view assignment counts.' });
      }
      const status = String(req.query.status || 'pending').trim();
      const match = { assignedTo: { $ne: null } };
      if (status === 'hot') {
        match.hot = true;
      } else if (status === 'pending') {
        match.status = { $in: ['lead', 'assigned', 'quoted'] };
      } else if (status !== 'all' && INQUIRY_STATUSES.includes(status)) {
        match.status = status;
      }
      const rows = await InquiryLead.aggregate([
        { $match: match },
        { $group: { _id: '$assignedTo', count: { $sum: 1 } } }
      ]);
      res.json({
        counts: rows.map((row) => ({ userId: String(row._id), count: row.count }))
      });
    } catch (error) {
      console.error('Error counting assigned leads:', error);
      res.status(500).json({ error: 'Failed to count assigned leads' });
    }
  });

  app.get('/api/leads/:id', requireApiAuth, async (req, res) => {
    try {
      const lead = await InquiryLead.findById(req.params.id)
        .populate('assignedTo', 'name')
        .populate('quote', 'name project createdAt');
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      if (!(await canViewLead(req, lead))) {
        return res.status(403).json({ error: 'You can only open leads assigned to you.' });
      }
      res.json({ lead: serializeLead(lead) });
    } catch (error) {
      console.error('Error loading lead:', error);
      res.status(500).json({ error: 'Failed to load lead' });
    }
  });

  app.post('/api/leads/:id/hot', requireApiAuth, async (req, res) => {
    try {
      const lead = await InquiryLead.findById(req.params.id);
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      if (!(await canViewLead(req, lead))) {
        return res.status(403).json({ error: 'You can only update leads assigned to you.' });
      }
      const hot = req.body?.hot === true || req.body?.hot === 'true';
      if (!!lead.hot === hot) {
        await lead.populate('assignedTo', 'name');
        await lead.populate('quote', 'name project createdAt');
        return res.json({ success: true, lead: serializeLead(lead) });
      }
      lead.hot = hot;
      appendLeadActivity(lead, {
        kind: 'hot',
        text: hot ? 'Flagged as hot' : 'Removed hot flag',
        actorName: await leadActorName(req)
      });
      await lead.save();
      await lead.populate('assignedTo', 'name');
      await lead.populate('quote', 'name project createdAt');
      res.json({ success: true, lead: serializeLead(lead) });
    } catch (error) {
      console.error('Error updating lead hot flag:', error);
      res.status(500).json({ error: 'Failed to update hot flag' });
    }
  });

  app.post('/api/leads/:id/status', requireApiAuth, async (req, res) => {
    try {
      const status = String(req.body?.status || '');
      if (!INQUIRY_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'Choose a valid lead status.' });
      }
      const lead = await InquiryLead.findById(req.params.id);
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      if (!(await canViewLead(req, lead))) {
        return res.status(403).json({ error: 'You can only update leads assigned to you.' });
      }
      const previousStatus = lead.status;
      const actorName = await leadActorName(req);
      lead.status = status;
      if (status === 'quoted' && !lead.quotedAt) lead.quotedAt = new Date();
      recordLeadStatusChange(lead, previousStatus, actorName);
      await lead.save();
      await lead.populate('assignedTo', 'name');
      await lead.populate('quote', 'name project createdAt');
      res.json({ success: true, lead: serializeLead(lead) });
    } catch (error) {
      console.error('Error updating lead status:', error);
      res.status(500).json({ error: 'Failed to update lead status' });
    }
  });

  app.put('/api/leads/:id/notes', requireApiAuth, async (req, res) => {
    try {
      const lead = await InquiryLead.findById(req.params.id);
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      if (!(await canViewLead(req, lead))) {
        return res.status(403).json({ error: 'You can only update leads assigned to you.' });
      }
      lead.notes = String(req.body?.notes ?? '').slice(0, 8000);
      await lead.save();
      await lead.populate('assignedTo', 'name');
      await lead.populate('quote', 'name project createdAt');
      res.json({ success: true, lead: serializeLead(lead) });
    } catch (error) {
      console.error('Error saving lead notes:', error);
      res.status(500).json({ error: 'Failed to save notes' });
    }
  });

  app.post('/api/leads/:id/claim', requireApiAuth, async (req, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Only admins can claim leads.' });
      }
      const actor = await currentLumQuoteUser(req);
      if (!actor) return res.status(400).json({ error: 'Your user profile could not be found.' });
      const lead = await InquiryLead.findOneAndUpdate(
        {
          _id: req.params.id,
          status: 'lead',
          $or: [{ assignedTo: null }, { assignedTo: { $exists: false } }]
        },
        { $set: { assignedTo: actor._id, assignedAt: new Date(), status: 'assigned' } },
        { new: true }
      ).populate('assignedTo', 'name').populate('quote', 'name project createdAt');
      if (!lead) {
        return res.status(409).json({ error: 'This lead has already been claimed.' });
      }
      appendLeadActivity(lead, {
        kind: 'status',
        text: 'Status changed from Lead to Assigned',
        actorName: actor.name || ''
      });
      await lead.save();
      res.json({ success: true, lead: serializeLead(lead) });
    } catch (error) {
      console.error('Error claiming lead:', error);
      res.status(500).json({ error: 'Failed to claim lead' });
    }
  });

  app.post('/api/leads/bulk-assign', requireApiAuth, async (req, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Only admins can assign leads.' });
      }
      const assignee = await lumQuoteUserModel().findById(req.body?.userId);
      if (!assignee) return res.status(404).json({ error: 'User not found' });
      const ids = Array.isArray(req.body?.leadIds) ? req.body.leadIds.slice(0, 100) : [];
      if (!ids.length) return res.status(400).json({ error: 'Choose at least one lead.' });
      const actorName = await leadActorName(req);
      const actor = await currentLumQuoteUser(req);
      const leads = await InquiryLead.find({ _id: { $in: ids } });
      const newlyAssigned = [];
      for (const lead of leads) {
        const previousAssignee = lead.assignedTo ? String(lead.assignedTo) : '';
        const previousStatus = lead.status;
        lead.assignedTo = assignee._id;
        lead.assignedAt = new Date();
        if (lead.status === 'lead') lead.status = 'assigned';
        recordLeadStatusChange(lead, previousStatus, actorName);
        await lead.save();
        if (previousAssignee !== String(assignee._id)) newlyAssigned.push(lead);
      }
      if (newlyAssigned.length && String(assignee._id) !== String(actor?._id || '')) {
        notify.notifyUserLeadAssigned(assignee, newlyAssigned).catch((error) => {
          console.warn('[leads] Assignment email failed:', error.message);
        });
      }
      res.json({ success: true, count: leads.length });
    } catch (error) {
      console.error('Error assigning leads:', error);
      res.status(500).json({ error: 'Failed to assign leads' });
    }
  });

  app.post('/api/leads/:id/unassign', requireApiAuth, async (req, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Only admins can unassign leads.' });
      }
      const lead = await InquiryLead.findById(req.params.id);
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      const previousStatus = lead.status;
      if (lead.status === 'assigned') lead.status = 'lead';
      lead.assignedTo = null;
      lead.assignedAt = null;
      recordLeadStatusChange(lead, previousStatus, await leadActorName(req));
      await lead.save();
      await lead.populate('assignedTo', 'name');
      await lead.populate('quote', 'name project createdAt');
      res.json({ success: true, lead: serializeLead(lead) });
    } catch (error) {
      console.error('Error unassigning lead:', error);
      res.status(500).json({ error: 'Failed to unassign lead' });
    }
  });

  app.delete('/api/leads/:id', requireApiAuth, async (req, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Only admins can delete leads.' });
      }
      const lead = await InquiryLead.findById(req.params.id);
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      if (lead.quote) {
        await SavedQuote.updateOne({ _id: lead.quote }, { $unset: { lead: '' } });
      }
      await lead.deleteOne();
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting lead:', error);
      res.status(500).json({ error: 'Failed to delete lead' });
    }
  });

  app.post('/api/leads/:id/assign', requireApiAuth, async (req, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Only admins can assign leads.' });
      }
      const assignee = await lumQuoteUserModel().findById(req.body?.userId);
      if (!assignee) return res.status(404).json({ error: 'User not found' });
      const lead = await InquiryLead.findById(req.params.id);
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      const previousAssignee = lead.assignedTo ? String(lead.assignedTo) : '';
      const previousStatus = lead.status;
      lead.assignedTo = assignee._id;
      lead.assignedAt = new Date();
      if (lead.status === 'lead') lead.status = 'assigned';
      recordLeadStatusChange(lead, previousStatus, await leadActorName(req));
      await lead.save();
      const actor = await currentLumQuoteUser(req);
      if (previousAssignee !== String(assignee._id) && String(assignee._id) !== String(actor?._id || '')) {
        notify.notifyUserLeadAssigned(assignee, lead).catch((error) => {
          console.warn('[leads] Assignment email failed:', error.message);
        });
      }
      await lead.populate('assignedTo', 'name');
      await lead.populate('quote', 'name project createdAt');
      res.json({ success: true, lead: serializeLead(lead) });
    } catch (error) {
      console.error('Error assigning lead:', error);
      res.status(500).json({ error: 'Failed to assign lead' });
    }
  });

  app.post('/api/leads/:id/send-quote', requireApiAuth, async (req, res) => {
    try {
      const actor = await currentLumQuoteUser(req);
      const isAdmin = req.user?.role === 'admin';
      const lead = await InquiryLead.findById(req.params.id).populate('quote');
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      if (!canWorkLead(actor, lead, isAdmin)) {
        return res.status(403).json({ error: 'You can only send a quote for a lead assigned to you.' });
      }
      if (!lead.quote) {
        return res.status(400).json({ error: 'Create a quote for this lead before sending it.' });
      }
      if (!isValidEmail(lead.email)) {
        return res.status(400).json({ error: 'This lead does not have a valid email address.' });
      }
      if (typeof generateQuoteHTML !== 'function') {
        return res.status(500).json({ error: 'Quote PDF is not available.' });
      }

      const pdfData = buildPdfQuoteData(lead.quote);
      const html = await generateQuoteHTML(pdfData);
      const pdf = await generatePdfFromHtml(html, {
        format: 'A4',
        margin: { top: '20mm', right: '20mm', bottom: '20mm', left: '20mm' }
      });
      const date = new Date().toISOString().split('T')[0];
      const safeTitle = String(pdfData.quoteTitle || 'quote')
        .replace(/[^a-zA-Z0-9\s-]/g, '')
        .trim()
        .replace(/\s+/g, '-')
        .toLowerCase() || 'quote';
      const quoteName = String(pdfData.quoteTitle || lead.quote.name || 'your project').trim();
      const quoteSubject = `Quote for "${quoteName}" from Lumetry Media`;
      const sent = await sendEmail({
        to: lead.email,
        subject: quoteSubject,
        html: wrapEmailHtml({
          title: escapeHtmlText(quoteSubject),
          bodyHtml: `<p>Hi ${escapeHtmlText(lead.name)},</p><p>Thank you for reaching out. Your quote is attached as a PDF.</p>`,
          footer: 'Lumetry Media'
        }),
        attachments: [{
          content: pdf,
          filename: `${safeTitle}-${date}.pdf`,
          type: 'application/pdf'
        }]
      });
      if (!sent.ok || sent.skipped) {
        return res.status(503).json({
          error: sent.skipped
            ? 'Email is not configured, so this quote was not sent.'
            : (sent.error || 'Could not send the quote email.')
        });
      }
      const previousStatus = lead.status;
      const actorName = actor?.name || '';
      if (lead.status !== 'converted') {
        lead.status = 'quoted';
      }
      lead.quotedAt = new Date();
      appendLeadActivity(lead, {
        kind: 'quote_sent',
        text: `Quote "${quoteName}" sent`,
        actorName
      });
      recordLeadStatusChange(lead, previousStatus, actorName);
      await lead.save();
      await lead.populate('assignedTo', 'name');
      res.json({ success: true, lead: serializeLead(lead) });
    } catch (error) {
      console.error('Error sending lead quote:', error);
      res.status(500).json({ error: 'Failed to send the quote.' });
    }
  });

  // Public (token-protected data; pages themselves are static shells)
  app.get('/sign/:token', (req, res) => {
    res.sendFile(path.join(publicDir, 'sign.html'));
  });

  app.get('/invoice/:token', (req, res) => {
    res.sendFile(path.join(publicDir, 'invoice-view.html'));
  });

  app.get('/portal/:token', (req, res) => {
    res.sendFile(path.join(publicDir, 'portal.html'));
  });

  const PORTAL_PASSWORD_MIN = 6;

  function portalPublicView(portal, req) {
    return {
      exists: !!portal,
      enabled: portal ? portal.enabled !== false : false,
      hasPassword: !!(portal && portal.passwordHash),
      link: portal ? `${getBaseUrl(req)}/portal/${portal.token}` : null,
      logoUrl: portalLogoUrl(portal),
      scope: portal?.scope || null
    };
  }

  function portalStaffView(portal, req) {
    const view = portalPublicView(portal, req);
    view.canViewPassword = true;
    view.password = portal?.password || '';
    return view;
  }

  app.get('/api/portals', requireApiAuth, async (req, res) => {
    try {
      const found = await findOrDescribePortal({
        scope: req.query.scope,
        clientId: req.query.clientId,
        company: req.query.company
      });
      if (found.error) return res.status(found.status).json({ error: found.error });
      res.json({
        ...portalStaffView(found.portal, req),
        scope: req.query.scope,
        label: found.label
      });
    } catch (error) {
      console.error('Error loading portal:', error);
      res.status(500).json({ error: 'Failed to load portal' });
    }
  });

  app.post('/api/portals', requireApiAuth, async (req, res) => {
    try {
      const scope = req.body.scope === 'company' ? 'company' : 'person';
      const found = await findOrDescribePortal({
        scope,
        clientId: req.body.clientId,
        company: req.body.company
      });
      if (found.error) return res.status(found.status).json({ error: found.error });

      const password = String(req.body.password || '');
      let portal = found.portal;
      if (!portal) {
        if (password.length < PORTAL_PASSWORD_MIN) {
          return res.status(400).json({ error: 'Set a password of at least 6 characters.' });
        }
        portal = await ClientPortal.create({
          scope,
          client: scope === 'person' ? found.client._id : null,
          companyKey: scope === 'company' ? found.key : '',
          companyLabel: scope === 'company' ? found.label : '',
          token: generatePublicToken(),
          passwordHash: await bcrypt.hash(password, 10),
          password,
          enabled: req.body.enabled !== false
        });
        if (req.body.logoData) {
          await savePortalLogo(portal, req.body.logoData);
          await portal.save();
        }
      } else {
        if (password) {
          if (password.length < PORTAL_PASSWORD_MIN) {
            return res.status(400).json({ error: 'Password must be at least 6 characters.' });
          }
          portal.passwordHash = await bcrypt.hash(password, 10);
          portal.password = password;
        }
        if (!portal.passwordHash) {
          return res.status(400).json({ error: 'Set a password of at least 6 characters.' });
        }
        if (req.body.enabled !== undefined) portal.enabled = !!req.body.enabled;
        if (scope === 'company') portal.companyLabel = found.label;
        if (req.body.removeLogo) await removePortalLogo(portal);
        if (req.body.logoData) await savePortalLogo(portal, req.body.logoData);
        await portal.save();
      }

      res.json({
        ...portalStaffView(portal, req),
        scope,
        label: found.label
      });
    } catch (error) {
      console.error('Error saving portal:', error);
      res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to save portal' });
    }
  });

  app.get('/api/public/portal/:token', async (req, res) => {
    try {
      const portal = await ClientPortal.findOne({ token: req.params.token });
      if (!portal || portal.enabled === false) {
        return res.status(404).json({ error: 'This portal link is not available.' });
      }
      const session = readPortalSession(req);
      const authed = session && session.tok === portal.token && String(session.pid) === String(portal._id);
      if (!authed) {
        const label = portal.scope === 'company'
          ? portal.companyLabel
          : ((await Client.findById(portal.client))?.name || 'Client');
        return res.json({
          authenticated: false,
          scope: portal.scope,
          title: label,
          logoUrl: portalLogoUrl(portal)
        });
      }
      const payload = await buildPortalPayload(portal);
      res.json({ authenticated: true, ...payload });
    } catch (error) {
      console.error('Error loading public portal:', error);
      res.status(500).json({ error: 'Failed to load portal' });
    }
  });

  app.post('/api/public/portal/:token/login', async (req, res) => {
    try {
      const portal = await ClientPortal.findOne({ token: req.params.token });
      if (!portal || portal.enabled === false || !portal.passwordHash) {
        return res.status(404).json({ error: 'This portal link is not available.' });
      }
      if (portalLocked(portal.token)) {
        return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
      }
      const password = String(req.body.password || '');
      const ok = password && await bcrypt.compare(password, portal.passwordHash);
      if (!ok) {
        notePortalFailure(portal.token);
        return res.status(401).json({ error: 'Incorrect password.' });
      }
      portalLoginAttempts.delete(portal.token);
      setPortalCookie(res, portal);
      res.json({ success: true });
    } catch (error) {
      console.error('Error logging into portal:', error);
      res.status(500).json({ error: 'Failed to sign in' });
    }
  });

  app.get('/api/public/portal/:token/logo', async (req, res) => {
    try {
      const portal = await ClientPortal.findOne({ token: req.params.token, enabled: { $ne: false } });
      if (!portal?.logoPath) return res.status(404).json({ error: 'Logo not found' });
      res.sendFile(path.resolve(path.join(__dirname, '..', portal.logoPath)));
    } catch (error) {
      res.status(500).json({ error: 'Failed to load logo' });
    }
  });

  app.post('/api/public/portal/:token/logout', (req, res) => {
    clearPortalCookie(res);
    res.json({ success: true });
  });

  app.get('/api/public/portal/:token/contracts/:id/file', async (req, res) => {
    try {
      const portal = await ClientPortal.findOne({ token: req.params.token, enabled: { $ne: false } });
      const session = readPortalSession(req);
      if (!portal || !session || session.tok !== portal.token) {
        return res.status(401).json({ error: 'Sign in to view this file.' });
      }
      const contract = await Contract.findById(req.params.id);
      if (!contractHasStoredFile(contract)) {
        return res.status(404).json({ error: 'File not found' });
      }
      const projects = await loadPortalProjects(portal);
      const allowed = projects.some((p) => String(p._id) === String(contract.project));
      if (!allowed || !['sent', 'signed'].includes(contract.status)) {
        return res.status(404).json({ error: 'File not found' });
      }
      await sendUploadedContract(res, contract);
      return;
    } catch (error) {
      res.status(500).json({ error: 'Failed to load file' });
    }
  });

  // ----- Clients -----

  app.get('/api/crm/clients', requireApiAuth, async (req, res) => {
    try {
      const { search } = req.query;
      const query = search ? { name: new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') } : {};
      const clients = await Client.find(query).sort({ name: 1 }).limit(200);
      res.json(clients);
    } catch (error) {
      console.error('Error fetching clients:', error);
      res.status(500).json({ error: 'Failed to fetch clients' });
    }
  });

  app.post('/api/crm/clients', requireApiAuth, async (req, res) => {
    try {
      const { name, email, phone, company, address, notes } = req.body;
      if (!name || !name.trim()) {
        return res.status(400).json({ error: 'Client name is required' });
      }
      const client = await Client.create({
        name: name.trim(),
        email: email || '',
        phone: phone || '',
        company: company || '',
        address: address || {},
        notes: notes || ''
      });
      res.status(201).json(client);
    } catch (error) {
      console.error('Error creating client:', error);
      res.status(500).json({ error: 'Failed to create client' });
    }
  });

  app.put('/api/crm/clients/:id', requireApiAuth, async (req, res) => {
    try {
      const { name, email, phone, company, address, notes } = req.body;
      const update = {};
      if (name !== undefined) update.name = name.trim();
      if (email !== undefined) update.email = email;
      if (phone !== undefined) update.phone = phone;
      if (company !== undefined) update.company = company;
      if (address !== undefined) update.address = address;
      if (notes !== undefined) update.notes = notes;

      const client = await Client.findByIdAndUpdate(req.params.id, update, { new: true });
      if (!client) return res.status(404).json({ error: 'Client not found' });
      res.json(client);
    } catch (error) {
      console.error('Error updating client:', error);
      res.status(500).json({ error: 'Failed to update client' });
    }
  });

  // ----- Projects -----

  async function attachGroupRoles(projects) {
    const ids = projects.map((project) => project._id).filter(Boolean);
    if (!ids.length) return projects;
    const primaries = await Project.find({
      lumdashProject: { $in: ids },
      archived: { $ne: true }
    }).distinct('lumdashProject');
    const primarySet = new Set(primaries.map(String));
    projects.forEach((project) => {
      const linked = project.lumdashProject && (project.lumdashProject._id || project.lumdashProject);
      if (linked) project.groupRole = 'member';
      else if (primarySet.has(String(project._id))) project.groupRole = 'primary';
      else project.groupRole = null;
    });
    return projects;
  }

  function emailActivityLabel(type, docKind) {
    const labels = {
      sent_link: docKind === 'invoice' ? 'Invoice emailed' : 'Contract emailed',
      sent_bundle: 'Contract and invoice emailed',
      signed_copy: 'Signed copy emailed',
      copy_request: docKind === 'invoice' ? 'Invoice copy emailed' : 'Contract copy emailed',
      receipt: 'Payment receipt emailed',
      receipt_installment: 'Installment receipt emailed',
      owner_signed: 'Staff notified — contract signed',
      owner_paid: 'Staff notified — invoice paid',
      owner_paid_installment: 'Staff notified — installment paid',
      owner_payment_review: 'Staff alerted — payment needs review'
    };
    return labels[type] || (docKind === 'invoice' ? 'Invoice emailed' : 'Contract emailed');
  }

  function considerActivity(best, at, title, specific = true) {
    if (!at || !title) return best;
    const time = new Date(at).getTime();
    if (!Number.isFinite(time)) return best;
    if (!best || time > best.at || (time === best.at && specific && !best.specific)) {
      return { at: time, title, specific };
    }
    return best;
  }

  function appendEmailLogActivity(best, emailLog, docKind) {
    (emailLog || []).forEach((entry) => {
      best = considerActivity(best, entry.sentAt, emailActivityLabel(entry.type, docKind));
      if (entry.openedAt) best = considerActivity(best, entry.openedAt, 'Email opened');
    });
    return best;
  }

  function contractSignedActivityTitle(contract) {
  const external = contract.source === 'external' || contract.signature?.method === 'external';
  if (!external) return 'Contract signed';
  if (contract.uploadedFile?.filename || contract.uploadedFile?.localPath) return 'External contract uploaded';
  return 'Contract marked signed';
}

function projectLastActivity(project, quotes, contracts, invoices) {
    let best = considerActivity(null, project.createdAt, 'Project created');
    quotes.forEach((quote) => {
      best = considerActivity(best, quote.createdAt, 'Quote created');
      const created = quote.createdAt ? new Date(quote.createdAt).getTime() : 0;
      const updated = quote.updatedAt ? new Date(quote.updatedAt).getTime() : 0;
      if (updated && updated !== created) best = considerActivity(best, quote.updatedAt, 'Quote updated');
    });
    contracts.forEach((contract) => {
      best = considerActivity(best, contract.sentAt, 'Contract sent');
      if (contract.firstViewedAt) best = considerActivity(best, contract.firstViewedAt, 'Contract page viewed');
      if (contract.signature?.signedAt) {
        best = considerActivity(
          best,
          contract.signature.signedAt,
          contractSignedActivityTitle(contract)
        );
      }
      if (contract.countersignature?.signedAt) {
        best = considerActivity(best, contract.countersignature.signedAt, 'Contract countersigned');
      }
      best = appendEmailLogActivity(best, contract.emailLog, 'contract');
    });
    invoices.forEach((invoice) => {
      if (!invoice || invoice.status === 'void') return;
      best = considerActivity(best, invoice.sentAt, 'Invoice sent');
      if (invoice.firstViewedAt) best = considerActivity(best, invoice.firstViewedAt, 'Invoice page viewed');
      (invoice.paymentPlan?.installments || []).forEach((inst) => {
        if (inst?.paidAt) best = considerActivity(best, inst.paidAt, 'Installment paid');
      });
      if (invoice.paidAt) best = considerActivity(best, invoice.paidAt, 'Invoice paid');
      best = appendEmailLogActivity(best, invoice.emailLog, 'invoice');
    });
    const created = project.createdAt ? new Date(project.createdAt).getTime() : 0;
    const updated = project.updatedAt ? new Date(project.updatedAt).getTime() : 0;
    if (updated && updated !== created) {
      best = considerActivity(best, project.updatedAt, 'Updated', false);
    }
    return best;
  }

  async function attachProjectSummaries(projects) {
    const ids = projects.map((p) => p._id);
    const [quotes, contracts, invoices] = await Promise.all([
      SavedQuote.find({ project: { $in: ids } }, { name: 1, project: 1, booked: 1, 'quoteData.total': 1, createdAt: 1, updatedAt: 1 }),
      Contract.find({ project: { $in: ids } }, {
        project: 1, status: 1, source: 1, createdAt: 1, updatedAt: 1, sentAt: 1,
        firstViewedAt: 1, 'uploadedFile.filename': 1, 'uploadedFile.localPath': 1,
        'signature.signedAt': 1, 'signature.method': 1,
        'countersignature.signedAt': 1, 'emailLog.sentAt': 1, 'emailLog.openedAt': 1, 'emailLog.type': 1
      }),
      Invoice.find({ project: { $in: ids } }, {
        project: 1, status: 1, total: 1, amountPaid: 1, createdAt: 1, updatedAt: 1,
        sentAt: 1, firstViewedAt: 1, paidAt: 1,
        'paymentPlan.installments.paidAt': 1, 'emailLog.sentAt': 1, 'emailLog.openedAt': 1, 'emailLog.type': 1
      })
    ]);

    const byProject = (docs) => {
      const map = new Map();
      docs.forEach((doc) => {
        const key = String(doc.project);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(doc);
      });
      return map;
    };

    const quoteMap = byProject(quotes);
    const contractMap = byProject(contracts);
    const invoiceMap = byProject(invoices);

    return projects.map((project) => {
      const obj = project.toObject();
      const key = String(project._id);
      const projectQuotes = quoteMap.get(key) || [];
      const projectContracts = contractMap.get(key) || [];
      const projectInvoices = invoiceMap.get(key) || [];

      obj.quoteCount = projectQuotes.length;
      obj.quoteTotal = projectQuotes.reduce((sum, q) => sum + (q.quoteData?.total || 0), 0);
      obj.contractStatus = projectContracts.length > 0
        ? projectContracts.reduce((best, c) => advanceContractStatus(best, c.status), 'none')
        : 'none';
      const billableInvoices = projectInvoices.filter((i) => i.status !== 'void');
      obj.invoiceSummary = {
        count: projectInvoices.length,
        paid: projectInvoices.filter((i) => i.status === 'paid').length,
        outstanding: projectInvoices.filter((i) => i.status === 'sent').length,
        totalInvoiced: billableInvoices.reduce((sum, i) => sum + (i.total || 0), 0),
        totalPaid: billableInvoices.reduce((sum, i) => sum + (i.amountPaid || 0), 0)
      };
      const lastActivity = projectLastActivity(project, projectQuotes, projectContracts, projectInvoices);
      obj.lastActivityAt = lastActivity ? new Date(lastActivity.at) : null;
      obj.lastActivity = lastActivity?.title || '';
      return obj;
    });
  }

  // Counts follow the All / Upcoming / Past toggle so the cards describe the list being shown.
  async function projectStatusSummary(accessQuery, when) {
    const empty = { quoted: 0, contract_signed: 0, invoiced: 0, partial: 0, paid: 0 };
    const base = { archived: { $ne: true } };
    const whenClause = projectWhenClause(when);
    if (whenClause) base.$and = [whenClause];
    const query = mergeAccessIntoQuery(base, accessQuery);
    if (query._id === null) return empty;
    const projects = await Project.find(query).select('_id status').lean();
    const invoicedIds = projects.filter((project) => project.status === 'invoiced').map((project) => project._id);
    const invoices = invoicedIds.length
      ? await Invoice.find({ project: { $in: invoicedIds }, status: { $ne: 'void' } })
        .select('project total amountPaid')
        .lean()
      : [];
    const sums = new Map();
    invoices.forEach((invoice) => {
      const key = String(invoice.project);
      const current = sums.get(key) || { paid: 0, total: 0 };
      current.paid += Number(invoice.amountPaid) || 0;
      current.total += Number(invoice.total) || 0;
      sums.set(key, current);
    });
    const counts = { ...empty };
    projects.forEach((project) => {
      const status = project.status || 'lead';
      if (status === 'quoted') counts.quoted += 1;
      else if (status === 'contract_signed') counts.contract_signed += 1;
      else if (status === 'paid') counts.paid += 1;
      else if (status === 'invoiced') {
        const money = sums.get(String(project._id)) || { paid: 0, total: 0 };
        const paidCents = Math.round(money.paid * 100);
        const totalCents = Math.round(money.total * 100);
        if (totalCents > 0 && paidCents > 0 && paidCents < totalCents) counts.partial += 1;
        else counts.invoiced += 1;
      }
    });
    return counts;
  }

  async function invoicedIdsByPayment(query, kind) {
    const projects = await Project.find({ ...query, status: 'invoiced' }).select('_id').lean();
    const ids = projects.map((project) => project._id);
    if (!ids.length) return [];
    const invoices = await Invoice.find({ project: { $in: ids }, status: { $ne: 'void' } })
      .select('project total amountPaid')
      .lean();
    const sums = new Map();
    invoices.forEach((invoice) => {
      const key = String(invoice.project);
      const current = sums.get(key) || { paid: 0, total: 0 };
      current.paid += Number(invoice.amountPaid) || 0;
      current.total += Number(invoice.total) || 0;
      sums.set(key, current);
    });
    return ids.filter((id) => {
      const money = sums.get(String(id)) || { paid: 0, total: 0 };
      const paidCents = Math.round(money.paid * 100);
      const totalCents = Math.round(money.total * 100);
      const isPartial = totalCents > 0 && paidCents > 0 && paidCents < totalCents;
      return kind === 'partial' ? isPartial : !isPartial;
    });
  }

  function advanceContractStatus(a, b) {
    const order = { none: 0, draft: 1, sent: 2, signed: 3 };
    return (order[b] ?? 0) > (order[a] ?? 0) ? b : a;
  }

  function todayYmd() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  // Past = last project day before today. Upcoming = last day today/future, or undated.
  function projectWhenClause(when) {
    if (when !== 'past' && when !== 'upcoming') return null;
    const today = todayYmd();
    // Prefer endDate, else startDate; treat '' like missing
    const lastDay = {
      $cond: [
        { $and: [{ $ne: ['$endDate', null] }, { $ne: ['$endDate', ''] }] },
        '$endDate',
        {
          $cond: [
            { $and: [{ $ne: ['$startDate', null] }, { $ne: ['$startDate', ''] }] },
            '$startDate',
            null
          ]
        }
      ]
    };
    if (when === 'past') {
      return {
        $expr: {
          $and: [
            { $ne: [lastDay, null] },
            { $lt: [lastDay, today] }
          ]
        }
      };
    }
    return {
      $expr: {
        $or: [
          { $eq: [lastDay, null] },
          { $gte: [lastDay, today] }
        ]
      }
    };
  }

  function projectMatchesWhen(project, when) {
    if (when !== 'past' && when !== 'upcoming') return true;
    const today = todayYmd();
    const lastDay = project.endDate || project.startDate || null;
    if (when === 'past') return !!(lastDay && lastDay < today);
    return !lastDay || lastDay >= today;
  }

  /** Project span overlaps the filter. A single `date` is treated as that one day. */
  function projectDateRangeClause(dateFrom, dateTo, date) {
    const isYmd = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
    let from = isYmd(dateFrom) ? dateFrom : '';
    let to = isYmd(dateTo) ? dateTo : '';
    if (!from && !to && isYmd(date)) {
      from = date;
      to = date;
    }
    if (!from && !to) return null;
    if (from && to && from > to) {
      const swap = from;
      from = to;
      to = swap;
    }
    const lower = from || '0000-01-01';
    const upper = to || '9999-12-31';
    const filled = (field) => ({ $and: [{ $ne: [field, null] }, { $ne: [field, ''] }] });
    return {
      $expr: {
        $let: {
          vars: {
            startDay: { $cond: [filled('$startDate'), '$startDate', '$endDate'] },
            endDay: { $cond: [filled('$endDate'), '$endDate', '$startDate'] }
          },
          in: {
            $and: [
              { $ne: ['$$startDay', null] },
              { $ne: ['$$startDay', ''] },
              { $lte: ['$$startDay', upper] },
              { $gte: ['$$endDay', lower] }
            ]
          }
        }
      }
    };
  }

  app.get('/api/projects', requireApiAuth, async (req, res) => {
    try {
      const { search, status, archived, date, when } = req.query;
      const page = parseInt(req.query.page) || 1;
      const limit = parseInt(req.query.limit) || 50;

      let query = {};
      if (archived === 'true') {
        query.archived = true;
      } else {
        query.archived = { $ne: true };
      }
      // "Booked" filter = booked through complete (signed / invoiced / paid / complete)
      if (status === 'booked' || status === 'booked_plus') {
        query.status = { $in: ['booked', 'contract_signed', 'invoiced', 'paid', 'complete'] };
      } else if (status === 'not_complete') {
        query.status = { $ne: 'complete' };
      } else if (status === 'partial') {
        query.status = 'invoiced';
      } else if (status) {
        query.status = status;
      }

      const accessQuery = await buildProjectAccessQuery(req.user);
      const statusSummaryPromise = projectStatusSummary(accessQuery, when);
      query = mergeAccessIntoQuery(query, accessQuery);
      if (query._id === null) {
        return res.json({
          projects: [],
          total: 0,
          page,
          limit,
          totalPages: 0,
          statusSummary: await statusSummaryPromise
        });
      }

      const whenClause = projectWhenClause(when);
      if (whenClause) {
        query.$and = (query.$and || []).concat([whenClause]);
      }
      const dateClause = projectDateRangeClause(req.query.dateFrom, req.query.dateTo, date);
      if (dateClause) {
        query.$and = (query.$and || []).concat([dateClause]);
      }
      if (search) {
        const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const matchingClients = await Client.find({ $or: [{ name: regex }, { company: regex }] }, { _id: 1 });
        const searchClause = {
          $or: [
            { name: regex },
            { client: { $in: matchingClients.map((c) => c._id) } }
          ]
        };
        query.$and = (query.$and || []).concat([searchClause]);
      }

      if (status === 'partial' || status === 'invoiced') {
        const ids = await invoicedIdsByPayment(query, status === 'partial' ? 'partial' : 'open');
        query._id = { $in: ids };
      }

      const total = await Project.countDocuments(query);
      const SORTABLE = ['name', 'client', 'dates', 'status', 'contract', 'invoices', 'owner', 'activity', 'created'];
      const sortBy = SORTABLE.includes(req.query.sortBy) ? req.query.sortBy : null;
      const sortDir = req.query.sortDir === 'asc' ? 1 : -1;
      const statusRank = {
        lead: 0, quoted: 1, booked: 2, contract_signed: 3, invoiced: 4, paid: 5, complete: 6
      };
      const contractRank = { none: 0, draft: 1, sent: 2, signed: 3 };

      async function hydrateProjectsInOrder(ids) {
        const found = await Project.find({ _id: { $in: ids } })
          .populate('client')
          .populate('createdBy', 'name');
        const byId = new Map(found.map((p) => [String(p._id), p]));
        return ids.map((id) => byId.get(String(id))).filter(Boolean);
      }

      let withSummaries;
      if (sortBy === 'contract' || sortBy === 'invoices' || sortBy === 'status' || sortBy === 'activity') {
        // Computed / pipeline fields — summarize all matches, then sort + paginate
        const all = await Project.find(query)
          .populate('client')
          .populate('createdBy', 'name');
        withSummaries = await attachProjectSummaries(all);
        withSummaries.sort((a, b) => {
          let cmp = 0;
          if (sortBy === 'status') {
            cmp = (statusRank[a.status] ?? 99) - (statusRank[b.status] ?? 99);
          } else if (sortBy === 'contract') {
            cmp = (contractRank[a.contractStatus] ?? 0) - (contractRank[b.contractStatus] ?? 0);
          } else if (sortBy === 'activity') {
            cmp = new Date(a.lastActivityAt || 0) - new Date(b.lastActivityAt || 0);
          } else {
            const aInv = a.invoiceSummary?.totalInvoiced || 0;
            const bInv = b.invoiceSummary?.totalInvoiced || 0;
            const aPct = aInv > 0 ? (a.invoiceSummary.totalPaid || 0) / aInv : -1;
            const bPct = bInv > 0 ? (b.invoiceSummary.totalPaid || 0) / bInv : -1;
            cmp = aPct - bPct || aInv - bInv;
          }
          if (cmp !== 0) return cmp * sortDir;
          return new Date(b.updatedAt) - new Date(a.updatedAt);
        });
        withSummaries = withSummaries.slice((page - 1) * limit, page * limit);
      } else if (sortBy === 'client' || sortBy === 'owner') {
        const lookup = sortBy === 'client'
          ? {
              from: 'crmClients',
              localField: 'client',
              foreignField: '_id',
              as: 'sortDoc',
              namePath: 'name'
            }
          : {
              from: 'users',
              localField: 'createdBy',
              foreignField: '_id',
              as: 'sortDoc',
              namePath: 'name'
            };
        const sortedIds = await Project.aggregate([
          { $match: query },
          {
            $lookup: {
              from: lookup.from,
              localField: lookup.localField,
              foreignField: lookup.foreignField,
              as: 'sortDoc'
            }
          },
          {
            $addFields: {
              _sortName: {
                $toLower: { $ifNull: [{ $arrayElemAt: [`$sortDoc.${lookup.namePath}`, 0] }, ''] }
              }
            }
          },
          { $sort: { _sortName: sortDir, updatedAt: -1 } },
          { $skip: (page - 1) * limit },
          { $limit: limit },
          { $project: { _id: 1 } }
        ]);
        const projects = await hydrateProjectsInOrder(sortedIds.map((d) => d._id));
        withSummaries = await attachProjectSummaries(projects);
      } else {
        const sort = sortBy === 'name'
          ? { name: sortDir, updatedAt: -1 }
          : sortBy === 'dates'
            ? { startDate: sortDir, endDate: sortDir, updatedAt: -1 }
            : sortBy === 'created'
              ? { createdAt: sortDir }
              : { updatedAt: -1 };
        let findQuery = Project.find(query)
          .populate('client')
          .populate('createdBy', 'name')
          .sort(sort)
          .skip((page - 1) * limit)
          .limit(limit);
        if (sortBy === 'name') {
          findQuery = findQuery.collation({ locale: 'en', strength: 2 });
        }
        withSummaries = await attachProjectSummaries(await findQuery);
      }

      const projectsWithAccess = await Promise.all(withSummaries.map(async (project) => {
        const accessLevel = await canAccessProject(req.user, project, true);
        return annotateProjectAccessFields(req.user, project, accessLevel);
      }));
      await attachGroupRoles(projectsWithAccess);

      const statusSummary = await statusSummaryPromise;
      res.json({
        projects: projectsWithAccess,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        statusSummary
      });
    } catch (error) {
      console.error('Error fetching projects:', error);
      res.status(500).json({ error: 'Failed to fetch projects' });
    }
  });

  // ----- Clients -----

  app.get('/api/clients', requireApiAuth, async (req, res) => {
    try {
      const { search } = req.query;

      // Only clients linked to projects the user can access (owner / shared / admin).
      const accessQuery = await buildProjectAccessQuery(req.user);
      const projectQuery = mergeAccessIntoQuery(
        { archived: { $ne: true }, client: { $ne: null } },
        accessQuery
      );
      const projects = projectQuery._id === null
        ? []
        : await Project.find(projectQuery)
          .populate('createdBy', 'name')
          .sort({ startDate: -1, updatedAt: -1 });

      const clientIds = [...new Set(
        projects.map((p) => p.client?.toString?.() || String(p.client)).filter(Boolean)
      )];
      if (!clientIds.length) {
        return res.json({ clients: [] });
      }

      const query = { _id: { $in: clientIds } };
      if (search) {
        const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        query.$or = [{ name: regex }, { company: regex }, { email: regex }];
      }

      const clients = await Client.find(query).sort({ name: 1 });
      const personPortals = clients.length
        ? await ClientPortal.find({
            scope: 'person',
            client: { $in: clients.map((c) => c._id) }
          }).select('client enabled')
        : [];
      const companyKeys = [...new Set(clients.map((c) => portalCompanyKey(c.company)).filter(Boolean))];
      const companyPortals = companyKeys.length
        ? await ClientPortal.find({
            scope: 'company',
            companyKey: { $in: companyKeys }
          }).select('companyKey enabled')
        : [];
      const personPortalByClient = new Map(
        personPortals.map((portal) => [String(portal.client), { exists: true, enabled: portal.enabled !== false }])
      );
      const companyPortalByKey = new Map(
        companyPortals.map((portal) => [portal.companyKey, { exists: true, enabled: portal.enabled !== false }])
      );
      const withSummaries = await attachProjectSummaries(projects);
      await attachGroupRoles(withSummaries);
      const projectsByClient = new Map();
      withSummaries.forEach((p) => {
        const key = String(p.client);
        if (!projectsByClient.has(key)) projectsByClient.set(key, []);
        projectsByClient.get(key).push({
          _id: p._id,
          name: p.name,
          status: p.status,
          startDate: p.startDate,
          endDate: p.endDate,
          quoteCount: p.quoteCount,
          quoteTotal: p.quoteTotal,
          invoiceSummary: p.invoiceSummary,
          groupRole: p.groupRole || null
        });
      });

      res.json({
        clients: clients.map((c) => {
          const clientProjects = projectsByClient.get(String(c._id)) || [];
          return {
            ...c.toObject(),
            projects: clientProjects,
            projectCount: clientProjects.length,
            totalValue: clientProjects.reduce((sum, p) => sum + (p.quoteTotal || 0), 0),
            personPortal: personPortalByClient.get(String(c._id)) || { exists: false, enabled: false },
            companyPortal: companyPortalByKey.get(portalCompanyKey(c.company)) || { exists: false, enabled: false }
          };
        }).filter((c) => c.projectCount > 0)
      });
    } catch (error) {
      console.error('Error fetching clients:', error);
      res.status(500).json({ error: 'Failed to fetch clients' });
    }
  });

  async function resolveClientFromPayload(payload) {
    if (!payload) return null;
    if (payload.clientId) {
      return Client.findById(payload.clientId);
    }
    if (payload.client && payload.client.name && payload.client.name.trim()) {
      const c = payload.client;
      const trimmedName = c.name.trim();
      const escaped = trimmedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const existing = await Client.findOne({ name: new RegExp(`^${escaped}$`, 'i') });
      if (existing) {
        // Fill in any newly provided details without overwriting existing ones
        let changed = false;
        ['email', 'phone', 'company'].forEach((field) => {
          if (c[field] && !existing[field]) {
            existing[field] = c[field];
            changed = true;
          }
        });
        if (changed) await existing.save();
        return existing;
      }
      return Client.create({
        name: trimmedName,
        email: c.email || '',
        phone: c.phone || '',
        company: c.company || '',
        address: c.address || {}
      });
    }
    return null;
  }

  async function resolveLumdashLink(req, projectId, rawValue) {
    const linkedId = rawValue ? String(rawValue) : '';
    if (!linkedId) return { id: null };
    if (!mongoose.Types.ObjectId.isValid(linkedId) || (projectId && linkedId === String(projectId))) {
      return { error: 'Choose a different project for this group.', status: 400 };
    }
    const target = await Project.findById(linkedId).select('name lumdashProject archived sharedWith createdBy');
    if (!target || target.archived) {
      return { error: 'That project is not available as a group.', status: 400 };
    }
    if (!(await canAccessProject(req.user, target))) {
      return { error: 'That project is not available as a group.', status: 400 };
    }
    if (target.lumdashProject) {
      return { error: 'That project already belongs to another group. Pick the group’s main project.', status: 400 };
    }
    if (projectId) {
      const sharingCount = await Project.countDocuments({
        lumdashProject: projectId,
        archived: { $ne: true }
      });
      if (sharingCount) {
        return { error: 'Other projects are already in this group.', status: 400 };
      }
    }
    return { id: target._id };
  }

  function projectPlace(body) {
    const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
    if (body.city !== undefined || body.state !== undefined) {
      const city = text(body.city);
      const state = text(body.state);
      return { city, state, location: [city, state].filter(Boolean).join(', ') || null };
    }
    return { city: null, state: null, location: text(body.location) };
  }

  app.post('/api/projects', requireApiAuth, async (req, res) => {
    try {
      const { name, status, startDate, endDate, notes, leadSource, lumdashProject } = req.body;
      const place = projectPlace(req.body);
      if (!name || !name.trim()) {
        return res.status(400).json({ error: 'Project name is required' });
      }
      const client = await resolveClientFromPayload(req.body);
      const userRecord = await ctx.getOrCreateUserRecord(req.user.name || req.user.fullName);

      const linked = await resolveLumdashLink(req, null, lumdashProject);
      if (linked.error) return res.status(linked.status).json({ error: linked.error });

      const project = await Project.create({
        name: name.trim(),
        client: client ? client._id : null,
        status: PROJECT_STATUSES.includes(status) ? status : 'lead',
        startDate: startDate || null,
        endDate: endDate || null,
        notes: notes || '',
        location: place.location,
        city: place.city,
        state: place.state,
        leadSource: typeof leadSource === 'string' && leadSource.trim() ? leadSource.trim() : null,
        lumdashProject: linked.id,
        createdBy: userRecord?._id || null
      });

      const populated = await Project.findById(project._id).populate('client');
      scheduleGcalSync(project._id);
      res.status(201).json(populated);
    } catch (error) {
      console.error('Error creating project:', error);
      res.status(500).json({ error: 'Failed to create project' });
    }
  });

  app.get('/api/projects/groups', requireApiAuth, async (req, res) => {
    try {
      const accessQuery = await buildProjectAccessQuery(req.user);
      const query = mergeAccessIntoQuery({ archived: { $ne: true } }, accessQuery);
      if (query._id === null) return res.json({ groups: [] });
      const projects = await Project.find(query)
        .select('name status startDate endDate client lumdashProject')
        .populate('client', 'name company')
        .lean();
      const byId = new Map(projects.map((project) => [String(project._id), project]));
      const membersByPrimary = new Map();
      projects.forEach((project) => {
        if (!project.lumdashProject) return;
        const key = String(project.lumdashProject);
        if (!membersByPrimary.has(key)) membersByPrimary.set(key, []);
        membersByPrimary.get(key).push(project);
      });
      const missingIds = [...membersByPrimary.keys()].filter((id) => !byId.has(id));
      if (missingIds.length) {
        const extra = await Project.find({ _id: { $in: missingIds } })
          .select('name status startDate endDate client lumdashProject')
          .populate('client', 'name company')
          .lean();
        extra.forEach((project) => byId.set(String(project._id), project));
      }
      const groupedIds = new Set();
      membersByPrimary.forEach((members, primaryId) => {
        if (!byId.has(primaryId)) return;
        groupedIds.add(primaryId);
        members.forEach((project) => groupedIds.add(String(project._id)));
      });
      const invoices = groupedIds.size
        ? await Invoice.find({ project: { $in: [...groupedIds] }, status: { $ne: 'void' } })
          .select('project total amountPaid')
          .lean()
        : [];
      const invoiceSums = new Map();
      invoices.forEach((invoice) => {
        const key = String(invoice.project);
        const current = invoiceSums.get(key) || { totalPaid: 0, totalInvoiced: 0 };
        current.totalPaid += Number(invoice.amountPaid) || 0;
        current.totalInvoiced += Number(invoice.total) || 0;
        invoiceSums.set(key, current);
      });
      const groups = [...membersByPrimary.entries()].map(([primaryId, members]) => {
        const primary = byId.get(primaryId);
        if (!primary) return null;
        const all = [primary, ...members];
        const starts = all.map((project) => project.startDate).filter(Boolean).sort();
        const ends = all.map((project) => project.endDate || project.startDate).filter(Boolean).sort();
        return {
          _id: primary._id,
          name: primary.name,
          clientName: primary.client?.name || '',
          clientCompany: primary.client?.company || '',
          startDate: starts[0] || null,
          endDate: ends[ends.length - 1] || starts[starts.length - 1] || null,
          projects: all.map((project) => ({
            _id: project._id,
            name: project.name,
            status: project.status,
            startDate: project.startDate,
            endDate: project.endDate,
            clientName: project.client?.name || '',
            isPrimary: String(project._id) === primaryId,
            invoiceSummary: invoiceSums.get(String(project._id)) || { totalPaid: 0, totalInvoiced: 0 }
          })).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || String(a.name).localeCompare(String(b.name)))
        };
      }).filter(Boolean).sort((a, b) => String(a.name).localeCompare(String(b.name)));
      res.json({ groups });
    } catch (error) {
      console.error('Error listing project groups:', error);
      res.status(500).json({ error: 'Failed to list project groups' });
    }
  });

  app.get('/api/projects/group-options', requireApiAuth, async (req, res) => {
    try {
      const accessQuery = await buildProjectAccessQuery(req.user);
      const query = mergeAccessIntoQuery({ archived: { $ne: true } }, accessQuery);
      if (query._id === null) return res.json({ projects: [] });
      const projects = await Project.find(query).select('name lumdashProject').sort({ name: 1 }).limit(300).lean();
      res.json({ projects });
    } catch (error) {
      console.error('Error listing project groups:', error);
      res.status(500).json({ error: 'Failed to list projects' });
    }
  });

  app.post('/api/projects/group', requireApiAuth, async (req, res) => {
    try {
      const primaryId = String(req.body?.primaryId || '');
      if (!mongoose.Types.ObjectId.isValid(primaryId)) {
        return res.status(400).json({ error: 'Choose the main project for this group.' });
      }
      const primary = await Project.findById(primaryId).select('name lumdashProject archived sharedWith createdBy');
      if (!primary || primary.archived) {
        return res.status(400).json({ error: 'That project is not available as a group.' });
      }
      if (!(await canAccessProject(req.user, primary))) {
        return res.status(400).json({ error: 'That project is not available as a group.' });
      }
      if (primary.lumdashProject) {
        return res.status(400).json({ error: 'That project already belongs to another group. Pick the group’s main project.' });
      }

      const memberIds = [...new Set((Array.isArray(req.body?.projectIds) ? req.body.projectIds : []).map(String))]
        .filter((id) => mongoose.Types.ObjectId.isValid(id) && id !== primaryId);

      for (const memberId of memberIds) {
        const member = await Project.findById(memberId).select('name lumdashProject archived sharedWith createdBy');
        if (!member || member.archived) {
          return res.status(400).json({ error: 'One of the selected projects is not available.' });
        }
        if (!(await canAccessProject(req.user, member))) {
          return res.status(400).json({ error: 'One of the selected projects is not available.' });
        }
        const childCount = await Project.countDocuments({ lumdashProject: memberId, archived: { $ne: true } });
        if (childCount) {
          return res.status(400).json({ error: `${member.name} is already a group. Pick it as the main project instead.` });
        }
      }

      const currentMembers = await Project.find({ lumdashProject: primaryId, archived: { $ne: true } }).select('_id');
      const desired = new Set(memberIds);
      const removeIds = currentMembers.map((item) => item._id).filter((id) => !desired.has(String(id)));
      if (removeIds.length) {
        await Project.updateMany({ _id: { $in: removeIds } }, { $set: { lumdashProject: null } });
      }
      if (memberIds.length) {
        await Project.updateMany({ _id: { $in: memberIds } }, { $set: { lumdashProject: primary._id } });
      }
      res.json({ success: true, primaryId: primary._id, projectIds: memberIds });
    } catch (error) {
      console.error('Error saving project group:', error);
      res.status(500).json({ error: 'Failed to save the project group' });
    }
  });

  app.get('/api/projects/:id', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'read' });
      if (!access) return;

      const project = await Project.findById(req.params.id)
        .populate('client')
        .populate('createdBy', 'name')
        .populate('sharedWith.user', 'name email')
        .populate('lumdashProject', 'name');
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const accessQuery = await buildProjectAccessQuery(req.user);
      const peerQuery = mergeAccessIntoQuery(
        { lumdashProject: project._id, archived: { $ne: true } },
        accessQuery
      );
      const optionQuery = mergeAccessIntoQuery({
        _id: { $ne: project._id },
        archived: { $ne: true },
        lumdashProject: null
      }, accessQuery);

      const primaryId = project.lumdashProject?._id || project.lumdashProject || project._id;
      const groupQuery = mergeAccessIntoQuery({
        archived: { $ne: true },
        $or: [{ _id: primaryId }, { lumdashProject: primaryId }]
      }, accessQuery);

      const [quotes, contract, invoices, lumdashPeers, lumdashOptions, lumdashGroup] = await Promise.all([
        SavedQuote.find({ project: project._id }, {
          name: 1, clientName: 1, clientCompany: 1, location: 1, city: 1, state: 1, leadSource: 1, booked: 1, archived: 1,
          createdAt: 1, updatedAt: 1, 'quoteData.total': 1, 'quoteData.days': 1, 'quoteData.quoteTitle': 1
        }).sort({ updatedAt: -1 }),
        Contract.findOne({ project: project._id }).sort({ createdAt: -1 }),
        Invoice.find({ project: project._id }).sort({ createdAt: -1 }),
        peerQuery._id === null
          ? []
          : Project.find(peerQuery).select('name startDate endDate').sort({ name: 1 }).lean(),
        optionQuery._id === null
          ? []
          : Project.find(optionQuery).select('name').sort({ name: 1 }).limit(300).lean(),
        groupQuery._id === null
          ? []
          : Project.find(groupQuery).select('name status startDate endDate').sort({ name: 1 }).lean()
      ]);

      const linked = project.lumdashProject;
      if (linked && !lumdashOptions.some((item) => String(item._id) === String(linked._id || linked))) {
        lumdashOptions.push({ _id: linked._id || linked, name: linked.name || 'Untitled project' });
      }

      res.json({
        project: annotateProjectAccessFields(req.user, project, access.accessLevel),
        quotes,
        contract,
        lumdashPeers,
        lumdashOptions,
        lumdashGroup: lumdashGroup.map((item) => ({
          _id: item._id,
          name: item.name,
          status: item.status,
          startDate: item.startDate,
          endDate: item.endDate,
          isPrimary: String(item._id) === String(primaryId)
        })).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || String(a.name).localeCompare(String(b.name))),
        invoices: invoices.map((invoice) => {
          const installments = buildInstallmentScheduleFromContext(invoice, { project, contract });
          const obj = invoice.toObject();
          obj.effectiveDueDate = effectiveInvoiceDueDate(invoice, installments);
          if (installments) obj.plan = { installments };
          return obj;
        }),
        accessLevel: access.accessLevel,
        isOwner: access.isOwner
      });
    } catch (error) {
      console.error('Error fetching project:', error);
      res.status(500).json({ error: 'Failed to fetch project' });
    }
  });

  app.put('/api/projects/:id', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
      if (!access) return;

      const { name, status, startDate, endDate, notes, clientId, leadSource, location, city, state, lumdashProject } = req.body;
      const update = {};
      if (name !== undefined) update.name = name.trim();
      if (status !== undefined && PROJECT_STATUSES.includes(status)) update.status = status;
      if (startDate !== undefined) update.startDate = startDate || null;
      if (endDate !== undefined) update.endDate = endDate || null;
      if (notes !== undefined) update.notes = notes;
      if (city !== undefined || state !== undefined) {
        const place = projectPlace({ city, state });
        update.city = place.city;
        update.state = place.state;
        update.location = place.location;
      } else if (location !== undefined) {
        update.location = typeof location === 'string' && location.trim() ? location.trim() : null;
      }
      if (clientId !== undefined) update.client = clientId || null;
      if (leadSource !== undefined) {
        update.leadSource = typeof leadSource === 'string' && leadSource.trim() ? leadSource.trim() : null;
      }
      if (lumdashProject !== undefined) {
        const linked = await resolveLumdashLink(req, req.params.id, lumdashProject);
        if (linked.error) return res.status(linked.status).json({ error: linked.error });
        update.lumdashProject = linked.id;
      }

      const previous = await Project.findById(req.params.id).select('status');
      const project = await Project.findByIdAndUpdate(req.params.id, update, { new: true }).populate('client');
      if (!project) return res.status(404).json({ error: 'Project not found' });
      scheduleGcalSync(project._id);
      const nextStatus = update.status;
      if (
        previous &&
        (nextStatus === 'contract_signed' || nextStatus === 'paid') &&
        previous.status !== nextStatus
      ) {
        lumdash.scheduleProjectTransfer(project._id);
      }
      res.json(project);
    } catch (error) {
      console.error('Error updating project:', error);
      res.status(500).json({ error: 'Failed to update project' });
    }
  });

  app.post('/api/projects/:id/archive', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
      if (!access) return;

      const { archived } = req.body;
      const project = await Project.findByIdAndUpdate(req.params.id, { archived: !!archived }, { new: true });
      if (!project) return res.status(404).json({ error: 'Project not found' });
      scheduleGcalSync(project._id);
      res.json({ success: true, archived: project.archived });
    } catch (error) {
      console.error('Error archiving project:', error);
      res.status(500).json({ error: 'Failed to archive project' });
    }
  });

  app.delete('/api/projects/:id', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { ownerOrAdmin: true });
      if (!access) return;

      const project = access.project;
      const force = req.query.force === '1' || req.query.force === 'true' || req.body?.force === true;
      const isAdmin = req.user?.role === 'admin';

      // Draft + void never block deletion
      await Promise.all([
        SavedQuote.updateMany({ project: project._id }, { $set: { project: null } }),
        Contract.deleteMany({ project: project._id }),
        Invoice.deleteMany({ project: project._id, status: { $in: ['draft', 'void'] } })
      ]);

      const remainingInvoices = await Invoice.countDocuments({ project: project._id });
      if (remainingInvoices > 0) {
        if (!force) {
          return res.status(400).json({
            error: `Project has ${remainingInvoices} sent or paid invoice(s). Void unpaid ones first, or use force delete (admin).`,
            code: 'HAS_INVOICES',
            invoiceCount: remainingInvoices
          });
        }
        if (!isAdmin) {
          return res.status(403).json({ error: 'Only admins can force-delete projects with sent or paid invoices.' });
        }
        await Invoice.deleteMany({ project: project._id });
      }

      await gcal.removeProjectEvent(project._id).catch((error) => {
        console.warn('[gcal] Could not remove calendar event:', error.message);
      });
      await Project.findByIdAndDelete(project._id);
      res.json({ success: true, force: !!force && remainingInvoices > 0 });
    } catch (error) {
      console.error('Error deleting project:', error);
      res.status(500).json({ error: 'Failed to delete project' });
    }
  });

  app.post('/api/projects/:id/link-quote', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
      if (!access) return;
      const project = access.project;

      const { quoteName } = req.body;
      const quote = await SavedQuote.findOne({ name: quoteName });
      if (!quote) return res.status(404).json({ error: 'Quote not found' });

      quote.project = project._id;
      await quote.save();
      await markLeadConverted(quote);
      await advanceProjectStatus(project._id, 'quoted');

      if (!project.leadSource && quote.leadSource) {
        project.leadSource = quote.leadSource;
        await project.save();
      }

      // Project start/end follow the day dates on linked quotes
      const linkedQuotes = await SavedQuote.find({ project: project._id }, { quoteData: 1 });
      await syncProjectDatesFromQuotes(project, linkedQuotes);

      res.json({ success: true });
    } catch (error) {
      console.error('Error linking quote:', error);
      res.status(500).json({ error: 'Failed to link quote' });
    }
  });

  app.post('/api/projects/:id/unlink-quote', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
      if (!access) return;
      const project = access.project;

      const { quoteName } = req.body;
      const quote = await SavedQuote.findOne({ name: quoteName, project: req.params.id });
      if (!quote) return res.status(404).json({ error: 'Quote not found in this project' });
      quote.project = null;
      await quote.save();

      const remainingQuotes = await SavedQuote.find({ project: project._id }, { quoteData: 1 });
      await syncProjectDatesFromQuotes(project, remainingQuotes);
      scheduleGcalSync(project._id);

      res.json({ success: true });
    } catch (error) {
      console.error('Error unlinking quote:', error);
      res.status(500).json({ error: 'Failed to unlink quote' });
    }
  });

  // ----- Project sharing -----

  app.get('/api/projects/:id/shared-with', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { ownerOrAdmin: true });
      if (!access) return;
      res.json(access.project.sharedWith || []);
    } catch (error) {
      console.error('Error fetching project shares:', error);
      res.status(500).json({ error: 'Failed to fetch shared users' });
    }
  });

  app.post('/api/projects/:id/share', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { ownerOrAdmin: true });
      if (!access) return;

      const { userId, accessLevel } = req.body;
      if (!userId) {
        return res.status(400).json({ error: 'User ID is required' });
      }
      if (accessLevel && !['read', 'full'].includes(accessLevel)) {
        return res.status(400).json({ error: 'Invalid access level' });
      }

      const mongoose = require('mongoose');
      const LumQuoteUser = mongoose.model('LumQuoteUser');
      const targetUser = await LumQuoteUser.findById(userId);
      if (!targetUser) {
        return res.status(404).json({ error: 'User not found' });
      }

      const project = access.project;
      const existingShare = project.sharedWith?.find((s) => s.user?._id?.toString() === userId || s.user?.toString() === userId);
      if (existingShare) {
        existingShare.accessLevel = accessLevel || 'read';
        await project.save();
        return res.json({ success: true, message: 'Access level updated' });
      }

      project.sharedWith = project.sharedWith || [];
      project.sharedWith.push({
        user: userId,
        accessLevel: accessLevel || 'read',
        sharedAt: new Date()
      });
      await project.save();
      res.json({ success: true, message: `Project shared with ${targetUser.name}` });
    } catch (error) {
      console.error('Error sharing project:', error);
      res.status(500).json({ error: 'Failed to share project' });
    }
  });

  app.delete('/api/projects/:id/share/:userId', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { ownerOrAdmin: true });
      if (!access) return;

      const { userId } = req.params;
      const project = access.project;
      project.sharedWith = (project.sharedWith || []).filter((s) => {
        const id = s.user?._id?.toString() || s.user?.toString();
        return id !== userId;
      });
      await project.save();
      res.json({ success: true, message: 'Share access removed' });
    } catch (error) {
      console.error('Error removing project share:', error);
      res.status(500).json({ error: 'Failed to remove share access' });
    }
  });

  // ----- Contract templates (admin manages, all users can read) -----

  app.get('/api/contract-templates', requireApiAuth, async (req, res) => {
    try {
      const templates = await ContractTemplate.find()
        .populate('services', 'name')
        .sort({ sortOrder: 1, createdAt: 1 });
      res.json(templates);
    } catch (error) {
      console.error('Error fetching contract templates:', error);
      res.status(500).json({ error: 'Failed to fetch contract templates' });
    }
  });

  app.post('/api/contract-templates', requireApiAuth, async (req, res) => {
    try {
      const { name, body, services, categories, alwaysInclude, sortOrder } = req.body;
      if (!name || !name.trim()) {
        return res.status(400).json({ error: 'Template name is required' });
      }
      const template = await ContractTemplate.create({
        name: name.trim(),
        body: body || '',
        services: services || [],
        categories: categories || [],
        alwaysInclude: !!alwaysInclude,
        sortOrder: sortOrder || 0
      });
      res.status(201).json(template);
    } catch (error) {
      console.error('Error creating contract template:', error);
      res.status(500).json({ error: 'Failed to create contract template' });
    }
  });

  app.put('/api/contract-templates/:id', requireApiAuth, async (req, res) => {
    try {
      const { name, body, services, categories, alwaysInclude, sortOrder } = req.body;
      const update = {};
      if (name !== undefined) update.name = name.trim();
      if (body !== undefined) update.body = body;
      if (services !== undefined) update.services = services;
      if (categories !== undefined) update.categories = categories;
      if (alwaysInclude !== undefined) update.alwaysInclude = !!alwaysInclude;
      if (sortOrder !== undefined) update.sortOrder = sortOrder;

      const template = await ContractTemplate.findByIdAndUpdate(req.params.id, update, { new: true });
      if (!template) return res.status(404).json({ error: 'Template not found' });
      res.json(template);
    } catch (error) {
      console.error('Error updating contract template:', error);
      res.status(500).json({ error: 'Failed to update contract template' });
    }
  });

  app.delete('/api/contract-templates/:id', requireApiAuth, async (req, res) => {
    try {
      const template = await ContractTemplate.findByIdAndDelete(req.params.id);
      if (!template) return res.status(404).json({ error: 'Template not found' });
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting contract template:', error);
      res.status(500).json({ error: 'Failed to delete contract template' });
    }
  });

  // ----- Company settings -----

  app.get('/api/company-settings', requireApiAuth, async (req, res) => {
    try {
      const settings = await getCompanySettings();
      const obj = settings.toObject();
      delete obj.googleCalendar;
      res.json(obj);
    } catch (error) {
      console.error('Error fetching company settings:', error);
      res.status(500).json({ error: 'Failed to fetch company settings' });
    }
  });

  function requireAdminUser(req, res) {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Admin access required' });
      return false;
    }
    return true;
  }

  app.get('/api/admin/google-calendar', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      res.json(await gcal.getStatus());
    } catch (error) {
      console.error('Error reading Google Calendar status:', error);
      res.status(500).json({ error: 'Failed to read Google Calendar status' });
    }
  });

  app.get('/api/admin/google-calendar/connect', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      const popup = req.query.popup === '1' || req.query.popup === 'true';
      res.json({ url: gcal.getAuthUrl(req, req.user, { popup }) });
    } catch (error) {
      console.error('Error starting Google Calendar connect:', error);
      res.status(500).json({ error: error.message || 'Failed to start Google Calendar connect' });
    }
  });

  function sendGcalPopupResult(res, { ok, message }) {
    const safeMessage = String(message || '');
    const payload = JSON.stringify({
      type: 'lumquote-gcal',
      ok: !!ok,
      message: safeMessage
    });
    const fallback = ok
      ? '/admin?gcal=authorized#company'
      : `/admin?gcal=error&message=${encodeURIComponent(safeMessage)}#company`;
    res.status(ok ? 200 : 400).type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Google Calendar</title>
<style>body{font-family:system-ui,sans-serif;padding:32px;color:#1e293b;text-align:center}</style>
</head><body>
<p>${ok ? 'Google account connected. You can close this window.' : escapeHtml(safeMessage)}</p>
<script>
(function () {
  var payload = ${payload};
  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(payload, window.location.origin);
    }
  } catch (e) {}
  window.close();
  setTimeout(function () {
    if (!window.closed) window.location = ${JSON.stringify(fallback)};
  }, 500);
})();
</script>
</body></html>`);
  }

  app.get('/api/admin/google-calendar/callback', async (req, res) => {
    const stateInfo = gcal.peekConnectState(req.query.state);
    const wantsPopup = !!stateInfo?.popup;
    try {
      if (req.query.error) {
        const message = String(req.query.error);
        if (wantsPopup) return sendGcalPopupResult(res, { ok: false, message });
        return res.redirect(`/admin?gcal=error&message=${encodeURIComponent(message)}#company`);
      }
      const result = await gcal.handleCallback(req);
      if (result.popup) {
        return sendGcalPopupResult(res, { ok: true, message: '' });
      }
      res.redirect('/admin?gcal=authorized#company');
    } catch (error) {
      console.error('Google Calendar callback failed:', error);
      const message = error.message || 'Failed to connect Google Calendar';
      if (wantsPopup) return sendGcalPopupResult(res, { ok: false, message });
      res.redirect(`/admin?gcal=error&message=${encodeURIComponent(message)}#company`);
    }
  });

  app.get('/api/admin/google-calendar/calendars', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      res.json({ calendars: await gcal.listCalendars() });
    } catch (error) {
      console.error('Error listing Google calendars:', error);
      res.status(500).json({ error: error.message || 'Failed to list Google calendars' });
    }
  });

  app.post('/api/admin/google-calendar/calendar', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      const status = await gcal.selectCalendar({
        calendarId: req.body?.calendarId || '',
        createNew: !!req.body?.createNew
      });
      res.json(status);
    } catch (error) {
      console.error('Error selecting Google calendar:', error);
      res.status(500).json({ error: error.message || 'Failed to select Google calendar' });
    }
  });

  app.post('/api/admin/google-calendar/sync', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      res.json(await gcal.syncAllProjects());
    } catch (error) {
      console.error('Error syncing Google Calendar:', error);
      res.status(500).json({ error: error.message || 'Failed to sync Google Calendar' });
    }
  });

  app.post('/api/admin/google-calendar/disconnect', requireApiAuth, async (req, res) => {
    try {
      if (!requireAdminUser(req, res)) return;
      res.json(await gcal.disconnect());
    } catch (error) {
      console.error('Error disconnecting Google Calendar:', error);
      res.status(500).json({ error: 'Failed to disconnect Google Calendar' });
    }
  });

  app.put('/api/company-settings', requireApiAuth, async (req, res) => {
    try {
      if (req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Admin access required' });
      }
      const settings = await getCompanySettings();
      const fields = ['companyName', 'email', 'phone', 'website', 'address', 'logoUrl',
        'contractSignerName', 'contractSignerTitle', 'invoiceFooterDefault',
        'cardFeeEnabled', 'cardFeePercent', 'achEnabled'];
      fields.forEach((field) => {
        if (req.body[field] !== undefined) settings[field] = req.body[field];
      });
      settings.cardFeePercent = Math.min(10, Math.max(0, Number(settings.cardFeePercent) || 0));
      await settings.save();
      const obj = settings.toObject();
      delete obj.googleCalendar;
      res.json(obj);
    } catch (error) {
      console.error('Error updating company settings:', error);
      res.status(500).json({ error: 'Failed to update company settings' });
    }
  });

  // ----- Contracts -----

  app.post('/api/projects/:id/contract/generate', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
      if (!access) return;

      const { quoteName } = req.body;
      const project = await Project.findById(req.params.id).populate('client');
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const quote = await SavedQuote.findOne({ name: quoteName });
      if (!quote) return res.status(404).json({ error: 'Quote not found' });

      const settings = await getCompanySettings();
      const { contentHtml, investment } = await assembleContractHtml({
        quote,
        project,
        client: project.client,
        settings,
        ServiceModel: Service
      });

      const userRecord = await ctx.getOrCreateUserRecord(req.user.name || req.user.fullName);

      let contract = await Contract.findOne({ project: project._id });
      if (contract && contract.status === 'signed') {
        return res.status(400).json({ error: 'This project already has a signed contract' });
      }
      if (contract) {
        contract.source = 'generated';
        contract.sourceQuote = quote._id;
        contract.contentHtml = contentHtml;
        contract.investment = investment;
        contract.status = 'draft';
        contract.publicToken = null;
        contract.sentAt = null;
        contract.uploadedFile = {};
        await contract.save();
      } else {
        contract = await Contract.create({
          project: project._id,
          sourceQuote: quote._id,
          source: 'generated',
          title: `${project.name} — Service Agreement`,
          contentHtml,
          investment,
          createdBy: userRecord?._id || null
        });
      }

      res.json(contract);
    } catch (error) {
      console.error('Error generating contract:', error);
      res.status(500).json({ error: 'Failed to generate contract' });
    }
  });

  app.put('/api/contracts/:id', requireApiAuth, async (req, res) => {
    try {
      const contract = await Contract.findById(req.params.id);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      const access = await requireProjectAccess(req, res, contract.project, { minLevel: 'full' });
      if (!access) return;
      if (contract.status === 'signed') {
        return res.status(400).json({ error: 'Signed contracts cannot be edited' });
      }
      const { title, contentHtml, investment } = req.body;
      if (title !== undefined) contract.title = title;
      if (contentHtml !== undefined) contract.contentHtml = contentHtml;
      if (investment !== undefined) contract.investment = Number(investment) || 0;
      await contract.save();
      res.json(contract);
    } catch (error) {
      console.error('Error updating contract:', error);
      res.status(500).json({ error: 'Failed to update contract' });
    }
  });

  async function fileExternalSignedContract(project, { buffer, filename, userRecord }) {
    let existing = await Contract.findOne({ project: project._id });
    const signedInApp = existing
      && existing.status === 'signed'
      && existing.source !== 'external'
      && existing.signature?.method !== 'external';
    if (signedInApp) {
      const error = new Error('This project already has a signed contract');
      error.statusCode = 400;
      throw error;
    }

    const uploadedFile = await writeContractPdfFile(project._id, buffer, filename);
    const documentHash = crypto.createHash('sha256').update(buffer).digest('hex');
    const signedAt = existing?.source === 'external' && existing.signature?.signedAt
      ? existing.signature.signedAt
      : new Date();

    const externalFields = {
      source: 'external',
      sourceQuote: null,
      uploadedFile,
      contentHtml: '',
      publicToken: null,
      sentAt: null,
      status: 'signed',
      fieldResponses: [],
      countersignature: {},
      signature: {
        name: '',
        title: '',
        method: 'external',
        imageData: null,
        ip: '',
        userAgent: '',
        signedAt,
        documentHash
      }
    };

    let contract = existing;
    if (existing) {
      await removeContractFile(existing);
      Object.assign(existing, externalFields);
      existing.title = existing.title || `${project.name} — Contract`;
      existing.markModified('uploadedFile');
      existing.markModified('signature');
      existing.markModified('countersignature');
      existing.markModified('fieldResponses');
      await existing.save();
    } else {
      contract = await Contract.create({
        project: project._id,
        title: `${project.name} — Contract`,
        createdBy: userRecord?._id || null,
        ...externalFields
      });
    }

    await advanceProjectStatus(project._id, 'contract_signed');
    lumdash.scheduleProjectTransfer(project._id);
    return contract;
  }

  async function handleExternalContractUpload(req, res) {
    const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
    if (!access) return;
    const project = await Project.findById(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const parsed = parseContractPdfData(req.body.fileData);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const userRecord = await ctx.getOrCreateUserRecord(req.user.name || req.user.fullName);
    const contract = await fileExternalSignedContract(project, {
      buffer: parsed.buffer,
      filename: req.body.filename,
      userRecord
    });
    res.json(contract);
  }

  // Uploading a PDF means the agreement was signed outside LumQuote.
  app.post('/api/projects/:id/contract/upload', requireApiAuth, async (req, res) => {
    try {
      await handleExternalContractUpload(req, res);
    } catch (error) {
      console.error('Error uploading contract:', error);
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Failed to upload contract' });
    }
  });

  app.post('/api/projects/:id/contract/upload-external', requireApiAuth, async (req, res) => {
    try {
      await handleExternalContractUpload(req, res);
    } catch (error) {
      console.error('Error uploading external contract:', error);
      res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Failed to upload external contract' });
    }
  });

  app.post('/api/projects/:id/contract/mark-signed', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
      if (!access) return;
      const project = await Project.findById(req.params.id);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const userRecord = await ctx.getOrCreateUserRecord(req.user.name || req.user.fullName);
      let contract = await Contract.findOne({ project: project._id });
      if (contract?.status === 'signed') {
        return res.status(400).json({ error: 'This contract is already signed' });
      }

      const signedAt = new Date();
      if (!contract) {
        contract = await Contract.create({
          project: project._id,
          source: 'external',
          title: `${project.name} — Contract`,
          status: 'signed',
          createdBy: userRecord?._id || null,
          signature: {
            name: '',
            title: '',
            method: 'external',
            imageData: null,
            ip: '',
            userAgent: '',
            signedAt,
            documentHash: ''
          }
        });
      } else {
        contract.status = 'signed';
        contract.signature = {
          name: '',
          title: '',
          method: 'external',
          imageData: null,
          ip: '',
          userAgent: '',
          signedAt,
          documentHash: await contractDocumentHash(contract)
        };
        contract.markModified('signature');
        await contract.save();
      }

      await advanceProjectStatus(project._id, 'contract_signed');
      lumdash.scheduleProjectTransfer(project._id);
      res.json(contract);
    } catch (error) {
      console.error('Error marking contract signed:', error);
      res.status(500).json({ error: 'Failed to mark contract as signed' });
    }
  });

  app.post('/api/contracts/:id/send', requireApiAuth, async (req, res) => {
    try {
      const contract = await Contract.findById(req.params.id);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      const access = await requireProjectAccess(req, res, contract.project, { minLevel: 'full' });
      if (!access) return;
      if (contract.status === 'signed') {
        return res.status(400).json({ error: 'Contract is already signed' });
      }
      if (!contract.publicToken) {
        contract.publicToken = generatePublicToken();
      }
      contract.status = 'sent';
      contract.sentAt = new Date();
      await contract.save();

      const link = `${getBaseUrl(req)}/sign/${contract.publicToken}`;
      scheduleGcalSync(contract.project);
      res.json({ success: true, link, contract });
    } catch (error) {
      console.error('Error sending contract:', error);
      res.status(500).json({ error: 'Failed to send contract' });
    }
  });

  app.post('/api/contracts/:id/email', requireApiAuth, async (req, res) => {
    try {
      const contract = await Contract.findById(req.params.id);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      const access = await requireProjectAccess(req, res, contract.project, { minLevel: 'full' });
      if (!access) return;
      if (contract.status === 'signed') {
        return res.status(400).json({ error: 'Contract is already signed' });
      }

      const project = await notify.loadProjectForNotify(contract.project);
      const email = (req.body?.email || project?.client?.email || '').trim();
      if (!isValidEmail(email)) {
        return res.status(400).json({ error: 'A valid recipient email is required' });
      }

      if (!contract.publicToken) contract.publicToken = generatePublicToken();
      contract.status = 'sent';
      contract.sentAt = contract.sentAt || new Date();
      await contract.save();

      const baseUrl = getBaseUrl(req);
      const result = await notify.emailContractLink(contract, { email, baseUrl, project });
      if (!result.ok && !result.skipped) {
        return res.status(502).json({ error: result.error || 'Failed to send email' });
      }

      const fresh = await Contract.findById(contract._id);
      scheduleGcalSync(fresh.project);
      res.json({
        success: true,
        link: `${baseUrl}/sign/${fresh.publicToken}`,
        contract: fresh,
        emailedTo: result.to,
        tracking: notify.trackingSummary(fresh)
      });
    } catch (error) {
      console.error('Error emailing contract:', error);
      res.status(500).json({ error: 'Failed to email contract' });
    }
  });

  // Countersign on behalf of the company — allowed at any stage, before or after the client signs
  app.post('/api/contracts/:id/countersign', requireApiAuth, async (req, res) => {
    try {
      const contract = await Contract.findById(req.params.id);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      const access = await requireProjectAccess(req, res, contract.project, { minLevel: 'full' });
      if (!access) return;
      if (contract.countersignature?.signedAt) {
        return res.status(400).json({ error: 'This contract has already been countersigned' });
      }

      let payload;
      try {
        payload = buildSignaturePayload(req);
      } catch (validationError) {
        return res.status(400).json({ error: validationError.message });
      }

      contract.countersignature = {
        ...payload,
        documentHash: await contractDocumentHash(contract)
      };
      await contract.save();

      res.json({ success: true, countersignature: contract.countersignature });
    } catch (error) {
      console.error('Error countersigning contract:', error);
      res.status(500).json({ error: 'Failed to record countersignature' });
    }
  });

  app.delete('/api/contracts/:id', requireApiAuth, async (req, res) => {
    try {
      const contract = await Contract.findById(req.params.id);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      const access = await requireProjectAccess(req, res, contract.project, { minLevel: 'full' });
      if (!access) return;
      const signedInApp = contract.status === 'signed'
        && contract.source !== 'external'
        && contract.signature?.method !== 'external';
      if (signedInApp) {
        return res.status(400).json({ error: 'Signed contracts cannot be deleted' });
      }
      await removeContractFile(contract);
      await Contract.findByIdAndDelete(contract._id);
      res.json({ success: true });
    } catch (error) {
      console.error('Error deleting contract:', error);
      res.status(500).json({ error: 'Failed to delete contract' });
    }
  });

  app.get('/api/contracts/:id/file', requireApiAuth, async (req, res) => {
    try {
      const contract = await Contract.findById(req.params.id);
      if (!contract || !contractHasStoredFile(contract)) {
        return res.status(404).json({ error: 'File not found' });
      }
      await sendUploadedContract(res, contract);
    } catch (error) {
      res.status(500).json({ error: 'Failed to load file' });
    }
  });

  async function contractPdfResponse(contract, res) {
    const [settings, project] = await Promise.all([
      getCompanySettings(),
      Project.findById(contract.project).populate('client')
    ]);
    const html = renderContractDocumentHtml(contract, settings, {
      client: project?.client,
      project
    });
    const pdf = await generatePdfFromHtml(html, { format: 'Letter' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${(contract.title || 'contract').replace(/[^a-z0-9 \-_]/gi, '')}.pdf"`);
    res.send(pdf);
  }

  app.get('/api/contracts/:id/pdf', requireApiAuth, async (req, res) => {
    try {
      const contract = await Contract.findById(req.params.id);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      await contractPdfResponse(contract, res);
    } catch (error) {
      console.error('Error generating contract PDF:', error);
      res.status(500).json({ error: 'Failed to generate contract PDF' });
    }
  });

  // ----- Public contract signing -----

  async function findPublicContract(token) {
    if (!token || token.length < 24) return null;
    return Contract.findOne({ publicToken: token, status: { $in: ['sent', 'signed'] } });
  }

  async function contractDocumentHash(contract) {
    if ((contract.source === 'uploaded' || contract.source === 'external') && contractHasStoredFile(contract)) {
      try {
        const fileBytes = await readStoredContractPdf(contract);
        if (!fileBytes) throw new Error('missing contract file');
        return crypto.createHash('sha256').update(fileBytes).digest('hex');
      } catch {
        // fall through
      }
    }

    const responses = (contract.fieldResponses || [])
      .map((r) => ({
        fieldId: String(r.fieldId || ''),
        type: r.type || '',
        value: String(r.value || ''),
        label: String(r.label || '')
      }))
      .sort((a, b) => a.fieldId.localeCompare(b.fieldId));

    const hashSource = `${contract.contentHtml || ''}\n---FIELD_RESPONSES---\n${JSON.stringify(responses)}`;
    return crypto.createHash('sha256').update(hashSource).digest('hex');
  }

  function buildSignaturePayload(req) {
    const { name, title, method, imageData } = req.body;
    if (!name || !name.trim()) {
      throw new Error('Please enter your full legal name');
    }
    if (method === 'drawn' && !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(imageData || '')) {
      throw new Error('Signature image is invalid');
    }
    return {
      name: name.trim(),
      title: (title || '').trim(),
      method: method === 'drawn' ? 'drawn' : 'typed',
      imageData: method === 'drawn' ? imageData : null,
      ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '',
      userAgent: req.headers['user-agent'] || '',
      signedAt: new Date()
    };
  }

  app.get('/api/public/contracts/:token', async (req, res) => {
    try {
      const contract = await findPublicContract(req.params.token);
      if (!contract) return res.status(404).json({ error: 'Contract not found or no longer available' });

      await notify.recordPageView(contract);

      const [settings, project] = await Promise.all([
        getCompanySettings(),
        Project.findById(contract.project).populate('client')
      ]);

      res.json({
        title: contract.title,
        source: contract.source,
        contentHtml: contract.source === 'generated' ? contract.contentHtml : null,
        hasFile: contractHasStoredFile(contract),
        filename: contract.uploadedFile?.filename || null,
        status: contract.status,
        investment: contract.investment,
        companyName: settings.companyName,
        clientName: project?.client?.name || '',
        clientEmail: project?.client?.email || '',
        projectName: project?.name || '',
        projectDates: formatDateRange(project?.startDate, project?.endDate),
        fieldResponses: contract.fieldResponses || [],
        signedAt: contract.signature?.signedAt || null,
        signedBy: contract.signature?.name || null,
        clientSignature: contract.signature?.signedAt ? {
          name: contract.signature.name,
          method: contract.signature.method,
          imageData: contract.signature.method === 'drawn' ? contract.signature.imageData : null,
          signedAt: contract.signature.signedAt
        } : null,
        countersignature: contract.countersignature?.signedAt ? {
          name: contract.countersignature.name,
          title: contract.countersignature.title || '',
          method: contract.countersignature.method,
          imageData: contract.countersignature.method === 'drawn' ? contract.countersignature.imageData : null,
          signedAt: contract.countersignature.signedAt
        } : null
      });
    } catch (error) {
      console.error('Error loading public contract:', error);
      res.status(500).json({ error: 'Failed to load contract' });
    }
  });

  app.get('/api/public/contracts/:token/file', async (req, res) => {
    try {
      const contract = await findPublicContract(req.params.token);
      if (!contract || !contractHasStoredFile(contract)) {
        return res.status(404).json({ error: 'File not found' });
      }
      await sendUploadedContract(res, contract);
    } catch (error) {
      res.status(500).json({ error: 'Failed to load file' });
    }
  });

  app.post('/api/public/contracts/:token/sign', async (req, res) => {
    try {
      const contract = await findPublicContract(req.params.token);
      if (!contract) return res.status(404).json({ error: 'Contract not found or no longer available' });
      if (contract.status === 'signed') {
        return res.status(400).json({ error: 'This contract has already been signed' });
      }

      let payload;
      let fieldResponses = [];
      try {
        payload = buildSignaturePayload(req);
        if (contract.source === 'generated') {
          const definedFields = extractContractFields(contract.contentHtml || '');
          fieldResponses = normalizeFieldResponses(req.body.fieldResponses, definedFields);
        }
      } catch (validationError) {
        return res.status(400).json({ error: validationError.message });
      }

      contract.fieldResponses = fieldResponses;
      contract.signature = {
        ...payload,
        documentHash: await contractDocumentHash(contract)
      };
      contract.status = 'signed';
      await contract.save();
      await advanceProjectStatus(contract.project, 'contract_signed');
      lumdash.scheduleProjectTransfer(contract.project);

      const baseUrl = getBaseUrl(req);
      const project = await notify.loadProjectForNotify(contract.project);
      let autoEmailedTo = null;
      try {
        const pdfBuffer = await buildContractPdfBuffer(contract);
        if (project?.client?.email && isValidEmail(project.client.email)) {
          const copyResult = await notify.emailSignedCopy(contract, {
            email: project.client.email,
            baseUrl,
            pdfBuffer,
            auto: true
          });
          console.log('[email] Signed copy:', copyResult.ok ? 'sent' : (copyResult.error || 'skipped'), copyResult.to);
          if (copyResult.ok || copyResult.skipped) {
            autoEmailedTo = project.client.email;
          }
        } else {
          console.warn('[email] No client email for signed copy on project', String(contract.project));
        }
        const staffResult = await notify.notifyStaffContractSigned(contract, { baseUrl });
        console.log('[email] Staff signed notify:', staffResult.ok ? 'sent' : (staffResult.error || 'skipped'), staffResult.to || []);
      } catch (mailError) {
        console.error('[email] Post-sign notifications failed:', mailError.message);
      }

      res.json({
        success: true,
        signedAt: contract.signature.signedAt,
        fieldResponses: contract.fieldResponses,
        autoEmailedTo,
        clientEmail: project?.client?.email || ''
      });
    } catch (error) {
      console.error('Error signing contract:', error);
      res.status(500).json({ error: 'Failed to record signature' });
    }
  });

  app.post('/api/public/contracts/:token/email-copy', async (req, res) => {
    try {
      const contract = await findPublicContract(req.params.token);
      if (!contract) return res.status(404).json({ error: 'Contract not found or no longer available' });
      if (contract.status !== 'signed') {
        return res.status(400).json({ error: 'Contract must be signed before emailing a copy' });
      }
      const email = String(req.body?.email || '').trim();
      if (!isValidEmail(email)) {
        return res.status(400).json({ error: 'A valid email is required' });
      }
      const pdfBuffer = await buildContractPdfBuffer(contract);
      const result = await notify.emailSignedCopy(contract, {
        email,
        baseUrl: getBaseUrl(req),
        pdfBuffer,
        auto: false
      });
      if (!result.ok && !result.skipped) {
        return res.status(502).json({ error: result.error || 'Failed to send email' });
      }
      res.json({ success: true, emailedTo: result.to });
    } catch (error) {
      console.error('Error emailing signed contract copy:', error);
      res.status(500).json({ error: 'Failed to email signed copy' });
    }
  });

  app.get('/api/public/contracts/:token/pdf', async (req, res) => {
    try {
      const contract = await findPublicContract(req.params.token);
      if (!contract) return res.status(404).json({ error: 'Contract not found' });
      await contractPdfResponse(contract, res);
    } catch (error) {
      console.error('Error generating public contract PDF:', error);
      res.status(500).json({ error: 'Failed to generate PDF' });
    }
  });

  // ----- Invoices -----

  async function createInvoiceFromQuote({ project, quote, user }) {
    const settings = await getCompanySettings();
    const client = project.client ? await Client.findById(project.client) : null;
    const userRecord = await ctx.getOrCreateUserRecord(user.name || user.fullName);

    let conversion = { lineItems: [], subtotal: 0, discountAmount: 0, discountPercentage: 0, total: 0 };
    if (quote) {
      const serviceCatalog = await loadServiceCatalogForQuoteData(quote.quoteData);
      conversion = buildInvoiceLineItemsFromQuote(quote.quoteData, serviceCatalog);
    }

    const invoiceNumber = await nextInvoiceNumber();
    return Invoice.create({
      project: project._id,
      sourceQuote: quote ? quote._id : null,
      invoiceNumber,
      from: settingsToParty(settings),
      to: clientToParty(client),
      subtitle: project.name || '',
      headerNote: '',
      footerNote: settings.invoiceFooterDefault || '',
      lineItems: conversion.lineItems,
      subtotal: conversion.subtotal,
      discountAmount: conversion.discountAmount,
      discountPercentage: conversion.discountPercentage || 0,
      total: conversion.total,
      issueDate: todayYmd(),
      dueDate: todayYmd(14),
      createdBy: userRecord?._id || null
    });
  }

  async function createContractFromQuote({ project, quote, user }) {
    const settings = await getCompanySettings();
    const { contentHtml, investment } = await assembleContractHtml({
      quote,
      project,
      client: project.client,
      settings,
      ServiceModel: Service
    });
    const userRecord = await ctx.getOrCreateUserRecord(user.name || user.fullName);
    return Contract.create({
      project: project._id,
      sourceQuote: quote._id,
      source: 'generated',
      title: `${project.name} — Service Agreement`,
      contentHtml,
      investment,
      createdBy: userRecord?._id || null
    });
  }

  async function loadServiceCatalogForQuoteData(quoteData) {
    const serviceIds = new Set();
    (quoteData?.days || []).forEach((day) => (day.services || []).forEach((s) => {
      const id = s.id != null ? String(s.id) : '';
      // Only real Mongo ids — synthetic rebuild ids like "invoice-line-0" are skipped
      if (/^[a-fA-F0-9]{24}$/.test(id)) serviceIds.add(id);
    }));
    const serviceCatalog = new Map();
    if (serviceIds.size > 0) {
      const catalogServices = await Service.find({ _id: { $in: [...serviceIds] } }, { description: 1 });
      catalogServices.forEach((s) => serviceCatalog.set(String(s._id), s.description || ''));
    }
    return serviceCatalog;
  }

  app.post('/api/projects/:id/invoices', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
      if (!access) return;
      const project = await Project.findById(req.params.id);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      let quote = null;
      if (req.body.quoteName) {
        quote = await SavedQuote.findOne({ name: req.body.quoteName });
        if (!quote) return res.status(404).json({ error: 'Quote not found' });
      }

      const invoice = await createInvoiceFromQuote({ project, quote, user: req.user });
      res.status(201).json(invoice);
    } catch (error) {
      console.error('Error creating invoice:', error);
      res.status(500).json({ error: 'Failed to create invoice' });
    }
  });

  app.post('/api/projects/:id/send-now', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
      if (!access) return;

      const project = await Project.findById(req.params.id).populate('client');
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const notifyProject = await notify.loadProjectForNotify(project._id);
      const email = String(notifyProject?.client?.email || project.client?.email || '').trim();
      if (!isValidEmail(email)) {
        return res.status(400).json({ error: 'Add a valid client email on this project first.' });
      }

      const [quotes, existingContract, invoices] = await Promise.all([
        SavedQuote.find({ project: project._id }).sort({ updatedAt: -1 }),
        Contract.findOne({ project: project._id }).sort({ createdAt: -1 }),
        Invoice.find({ project: project._id, status: { $ne: 'void' } }).sort({ createdAt: -1 })
      ]);

      const needsContract = !existingContract;
      const needsInvoice = invoices.length === 0;
      if (invoices.length > 1) {
        return res.status(400).json({
          error: 'This project has more than one invoice. Send the one you want from the Invoices tab.'
        });
      }
      if ((needsContract || needsInvoice) && quotes.length !== 1) {
        return res.status(400).json({
          error: quotes.length === 0
            ? 'Link exactly one quote to this project before Send It! can generate a contract or invoice.'
            : 'This project has more than one quote. Generate the contract and invoice from the right quote first, then use Send It!'
        });
      }

      const quote = quotes[0] || null;
      const baseUrl = getBaseUrl(req);
      const summary = { emailedTo: [email], contract: 'skipped', invoice: 'skipped' };

      let contract = existingContract;
      if (!contract) {
        contract = await createContractFromQuote({ project, quote, user: req.user });
        summary.contract = 'generated';
      }

      if (contract.status !== 'signed') {
        if (!contract.publicToken) contract.publicToken = generatePublicToken();
        contract.status = 'sent';
        contract.sentAt = contract.sentAt || new Date();
        await contract.save();
        if (summary.contract !== 'generated') summary.contract = 'sent';
      }

      let invoice = invoices[0] || null;
      if (!invoice) {
        invoice = await createInvoiceFromQuote({ project, quote, user: req.user });
        summary.invoice = 'created';
      }

      if (invoice.status !== 'paid') {
        if (!invoice.publicToken) invoice.publicToken = generatePublicToken();
        if (invoice.status === 'draft') invoice.status = 'sent';
        invoice.sentAt = invoice.sentAt || new Date();
        await invoice.save();
        await advanceProjectStatus(invoice.project, 'invoiced');
        if (summary.invoice !== 'created') summary.invoice = 'sent';
      }

      const sent = await notify.emailContractAndInvoice({
        contract: summary.contract === 'skipped' ? null : contract,
        invoice: summary.invoice === 'skipped' ? null : invoice,
        email,
        baseUrl,
        project: notifyProject
      });
      if (!sent.ok && !sent.skipped) {
        return res.status(502).json({ error: sent.error || 'Failed to email the client' });
      }

      scheduleGcalSync(project._id);
      res.json({ success: true, ...summary });
    } catch (error) {
      console.error('Error in send-now:', error);
      res.status(500).json({ error: error.message || 'Failed to send contract and invoice' });
    }
  });

  app.post('/api/projects/:id/email-copy', requireApiAuth, async (req, res) => {
    try {
      const access = await requireProjectAccess(req, res, req.params.id, { minLevel: 'full' });
      if (!access) return;

      const project = await Project.findById(req.params.id).populate('client');
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const notifyProject = await notify.loadProjectForNotify(project._id);
      const email = String(notifyProject?.client?.email || project.client?.email || '').trim();

      const [contract, invoices] = await Promise.all([
        Contract.findOne({ project: project._id }).sort({ createdAt: -1 }),
        Invoice.find({ project: project._id, status: { $ne: 'void' } }).sort({ createdAt: -1 })
      ]);

      if (!contract || invoices.length === 0) {
        return res.status(400).json({
          error: 'Generate the contract and invoice first, then copy the email.'
        });
      }
      if (invoices.length > 1) {
        return res.status(400).json({
          error: 'This project has more than one invoice. Copy the one you want from the Invoices tab.'
        });
      }

      let invoice = invoices[0];
      if (contract.status !== 'signed') {
        if (!contract.publicToken) contract.publicToken = generatePublicToken();
        contract.status = 'sent';
        contract.sentAt = contract.sentAt || new Date();
        await contract.save();
      }
      if (invoice.status !== 'paid') {
        if (!invoice.publicToken) invoice.publicToken = generatePublicToken();
        if (invoice.status === 'draft') invoice.status = 'sent';
        invoice.sentAt = invoice.sentAt || new Date();
        await invoice.save();
        await advanceProjectStatus(invoice.project, 'invoiced');
      }

      const settings = await getCompanySettings();
      const built = notify.buildContractAndInvoiceEmail({
        contract,
        invoice,
        project: notifyProject,
        baseUrl: getBaseUrl(req),
        company: settings.companyName || 'Lumetry Media'
      });
      if (built.skipped) {
        return res.status(400).json({
          error: 'Nothing to copy. The contract is already signed and the invoice is already paid.'
        });
      }

      scheduleGcalSync(project._id);
      res.json({
        success: true,
        to: email || null,
        subject: built.subject,
        html: built.html,
        text: built.text,
        signLink: built.signLink,
        payLink: built.payLink
      });
    } catch (error) {
      console.error('Error building email copy:', error);
      res.status(500).json({ error: error.message || 'Failed to copy email' });
    }
  });

  // Convert an unlinked quote into a new project (status quoted)
  app.post('/api/quotes/:name/convert-to-project', requireApiAuth, async (req, res) => {
    try {
      const quote = await SavedQuote.findOne({ name: req.params.name });
      if (!quote) return res.status(404).json({ error: 'Quote not found' });
      if (quote.project) {
        return res.status(400).json({
          error: 'This quote is already linked to a project.',
          projectId: quote.project
        });
      }

      let client = null;
      if (quote.clientName && quote.clientName.trim()) {
        const escaped = quote.clientName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        client = await Client.findOne({ name: new RegExp(`^${escaped}$`, 'i') });
        const company = (quote.clientCompany || '').trim();
        if (!client) {
          client = await Client.create({
            name: quote.clientName.trim(),
            company
          });
        } else if (company && !client.company) {
          client.company = company;
          await client.save();
        }
      }

      const { startDate, endDate } = quoteDateRange(quote.quoteData);
      const place = (quote.city || quote.state)
        ? composePlace({ city: quote.city, state: quote.state })
        : composePlace({ location: quote.location });
      const project = await Project.create({
        name: quote.quoteData?.quoteTitle || quote.name,
        client: client ? client._id : null,
        status: 'quoted',
        startDate,
        endDate,
        location: place.location,
        city: place.city,
        state: place.state,
        leadSource: quote.leadSource || null,
        archived: !!quote.archived,
        createdBy: quote.createdBy || null,
        sharedWith: (quote.sharedWith || []).map((share) => ({
          user: share.user,
          accessLevel: share.accessLevel || 'read',
          sharedAt: share.sharedAt || new Date()
        }))
      });

      quote.project = project._id;
      await quote.save();
      await markLeadConverted(quote);

      res.status(201).json({ success: true, projectId: project._id });
    } catch (error) {
      console.error('Error converting quote to project:', error);
      res.status(500).json({ error: 'Failed to convert quote to project' });
    }
  });

  // Convert a quote to an invoice — quote must already belong to a project
  app.post('/api/quotes/:name/convert-to-invoice', requireApiAuth, async (req, res) => {
    try {
      const quote = await SavedQuote.findOne({ name: req.params.name });
      if (!quote) return res.status(404).json({ error: 'Quote not found' });

      const project = quote.project ? await Project.findById(quote.project) : null;
      if (!project) {
        return res.status(400).json({
          error: 'Link this quote to a project first, then convert it to an invoice.'
        });
      }

      const access = await requireProjectAccess(req, res, project._id, { minLevel: 'full' });
      if (!access) return;

      const invoice = await createInvoiceFromQuote({ project, quote, user: req.user });
      res.status(201).json({ success: true, projectId: project._id, invoiceId: invoice._id });
    } catch (error) {
      console.error('Error converting quote to invoice:', error);
      res.status(500).json({ error: 'Failed to convert quote to invoice' });
    }
  });

  app.get('/api/invoices', requireApiAuth, async (req, res) => {
    try {
      const { search, status, when, sortBy, sortDir } = req.query;
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
      const skip = (page - 1) * limit;
      const today = todayYmd();

      const query = {};
      const and = [];
      let summaryPromise = Promise.resolve(emptyInvoiceCashSummary());

      if (req.user.role !== 'admin') {
        const projectIds = await getAccessibleProjectIds(req.user);
        if (!projectIds.length) {
          return res.json({ invoices: [], total: 0, page, limit, totalPages: 1, summary: emptyInvoiceCashSummary() });
        }
        and.push({ project: { $in: projectIds } });
        summaryPromise = invoiceCashSummary({ project: { $in: projectIds } });
      } else {
        summaryPromise = invoiceCashSummary({});
      }

      if (status === 'unpaid' || status === 'overdue') {
        and.push({ status: { $nin: ['paid', 'void'] } });
        and.push({
          $expr: {
            $lt: [
              { $ifNull: ['$amountPaid', 0] },
              { $ifNull: ['$total', 0] }
            ]
          }
        });
      } else if (status === 'partial') {
        // Same rule as the Partial chip: sent, some money in, a balance left.
        and.push({ status: 'sent' });
        and.push({
          $expr: {
            $and: [
              { $gt: [{ $ifNull: ['$amountPaid', 0] }, 0] },
              { $lt: [{ $ifNull: ['$amountPaid', 0] }, { $ifNull: ['$total', 0] }] }
            ]
          }
        });
      } else if (status === 'collected') {
        const monthKey = pacificTodayYmd().slice(0, 7);
        const accessMatch = and.length ? { $and: and } : {};
        const candidates = await Invoice.find({
          ...accessMatch,
          status: { $nin: ['void', 'draft'] }
        }).select('_id status amountPaid paidAt paymentPlan').lean();
        const collectedIds = candidates
          .filter((invoice) => invoicePaymentEvents(invoice).some((event) => {
            const ymd = pacificYmd(event.at);
            return ymd && ymd.slice(0, 7) === monthKey;
          }))
          .map((invoice) => invoice._id);
        and.push({ _id: { $in: collectedIds } });
      } else if (status && ['draft', 'sent', 'paid', 'void'].includes(status)) {
        query.status = status;
      }

      // Past / upcoming follow the project event, same as the projects list:
      // last day is endDate, otherwise startDate. Undated events stay upcoming.
      if (status !== 'unpaid' && status !== 'overdue' && status !== 'collected' && status !== 'partial'
        && (when === 'past' || when !== 'all')) {
        const pastProjects = await Project.find(projectWhenClause('past'), { _id: 1 }).lean();
        const pastIds = pastProjects.map((project) => project._id);
        and.push(when === 'past'
          ? { project: { $in: pastIds } }
          : { project: { $nin: pastIds } });
      }

      if (search && String(search).trim()) {
        const raw = String(search).trim();
        const regex = new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const matchingClients = await Client.find(
          { $or: [{ name: regex }, { company: regex }] },
          { _id: 1 }
        );
        const clientIds = matchingClients.map((c) => c._id);
        const matchingProjects = await Project.find(
          {
            $or: [
              { name: regex },
              ...(clientIds.length ? [{ client: { $in: clientIds } }] : [])
            ]
          },
          { _id: 1 }
        );
        const projectIds = matchingProjects.map((p) => p._id);
        and.push({
          $or: [
            { invoiceNumber: regex },
            { subtitle: regex },
            { 'to.name': regex },
            { 'to.company': regex },
            ...(projectIds.length ? [{ project: { $in: projectIds } }] : [])
          ]
        });
      }

      if (and.length) query.$and = and;

      const populateInvoiceList = (findQuery) => findQuery
        .populate('project', 'name client startDate endDate')
        .populate('createdBy', 'name');

      const sortAnnotated = (rows) => {
        const direction = sortDir === 'asc' ? 1 : -1;
        const field = sortBy || 'createdAt';
        return rows.sort((a, b) => {
          let av;
          let bv;
          if (field === 'owner') {
            av = (a.invoice.createdBy?.name || '').toLowerCase();
            bv = (b.invoice.createdBy?.name || '').toLowerCase();
          } else if (field === 'dueDate') {
            av = a.effectiveDueDate || '';
            bv = b.effectiveDueDate || '';
          } else if (field === 'eventDate') {
            const eventDay = (project) => project?.startDate || project?.endDate || '';
            av = eventDay(a.invoice.project);
            bv = eventDay(b.invoice.project);
          } else if (field === 'total' || field === 'amountPaid') {
            av = Number(a.invoice[field]) || 0;
            bv = Number(b.invoice[field]) || 0;
          } else {
            av = a.invoice[field] ?? a.invoice.createdAt ?? '';
            bv = b.invoice[field] ?? b.invoice.createdAt ?? '';
            if (av instanceof Date) av = av.getTime();
            if (bv instanceof Date) bv = bv.getTime();
          }
          if (av < bv) return -1 * direction;
          if (av > bv) return 1 * direction;
          const createdA = a.invoice.createdAt ? new Date(a.invoice.createdAt).getTime() : 0;
          const createdB = b.invoice.createdAt ? new Date(b.invoice.createdAt).getTime() : 0;
          return createdB - createdA;
        });
      };

      let annotated;
      let total;

      if (status === 'overdue') {
        const unpaid = await populateInvoiceList(Invoice.find(query));
        annotated = (await attachInvoiceSchedules(unpaid))
          .filter((row) => row.effectiveDueDate && row.effectiveDueDate < today);
        sortAnnotated(annotated);
        total = annotated.length;
        annotated = annotated.slice(skip, skip + limit);
      } else {
        const sortFieldMap = {
          invoiceNumber: 'invoiceNumber',
          status: 'status',
          dueDate: 'dueDate',
          issueDate: 'issueDate',
          total: 'total',
          amountPaid: 'amountPaid',
          createdAt: 'createdAt'
        };
        total = await Invoice.countDocuments(query);
        let invoices;
        if (sortBy === 'owner' || sortBy === 'eventDate') {
          const direction = sortDir === 'asc' ? 1 : -1;
          const sortedIds = await Invoice.aggregate([
            { $match: query },
            ...(sortBy === 'eventDate' ? [
              {
                $lookup: {
                  from: 'crmProjects',
                  localField: 'project',
                  foreignField: '_id',
                  as: 'projectDoc'
                }
              },
              {
                $addFields: {
                  _eventStart: { $ifNull: [{ $arrayElemAt: ['$projectDoc.startDate', 0] }, ''] },
                  _eventEnd: { $ifNull: [{ $arrayElemAt: ['$projectDoc.endDate', 0] }, ''] }
                }
              },
              { $sort: { _eventStart: direction, _eventEnd: direction, createdAt: -1 } }
            ] : [
              {
                $lookup: {
                  from: 'users',
                  localField: 'createdBy',
                  foreignField: '_id',
                  as: 'ownerDoc'
                }
              },
              {
                $addFields: {
                  _ownerName: {
                    $toLower: { $ifNull: [{ $arrayElemAt: ['$ownerDoc.name', 0] }, ''] }
                  }
                }
              },
              { $sort: { _ownerName: direction, createdAt: -1 } }
            ]),
            { $skip: skip },
            { $limit: limit },
            { $project: { _id: 1 } }
          ]);
          const found = await populateInvoiceList(
            Invoice.find({ _id: { $in: sortedIds.map((d) => d._id) } })
          );
          const byId = new Map(found.map((inv) => [String(inv._id), inv]));
          invoices = sortedIds.map((d) => byId.get(String(d._id))).filter(Boolean);
        } else {
          const dbSort = sortFieldMap[sortBy] || 'createdAt';
          const direction = sortDir === 'asc' ? 1 : -1;
          const sortObj = { [dbSort]: direction };
          if (dbSort !== 'createdAt') sortObj.createdAt = -1;
          invoices = await populateInvoiceList(Invoice.find(query).sort(sortObj).skip(skip).limit(limit));
        }
        annotated = await attachInvoiceSchedules(invoices);
      }

      const clientIds = [...new Set(
        annotated
          .map((row) => row.invoice.project?.client)
          .filter(Boolean)
          .map((id) => String(id))
      )];
      const clients = clientIds.length
        ? await Client.find({ _id: { $in: clientIds } }, { name: 1, company: 1 })
        : [];
      const clientById = new Map(clients.map((c) => [String(c._id), c]));

      const items = annotated.map((row) => {
        const inv = row.invoice;
        const installments = row.installments;
        const projectDoc = inv.project;
        const projectId = projectDoc?._id || inv.project;
        const clientDoc = projectDoc?.client
          ? clientById.get(String(projectDoc.client))
          : null;

        let client = null;
        if (clientDoc) {
          client = { _id: clientDoc._id, name: clientDoc.name, company: clientDoc.company || '' };
        } else if (inv.to?.name || inv.to?.company) {
          client = {
            _id: null,
            name: inv.to.name || inv.to.company || '',
            company: inv.to.company || ''
          };
        }

        const amountPaid = Number(inv.amountPaid) || 0;
        const totalAmt = Number(inv.total) || 0;
        let plan = null;
        if (installments && installments.length) {
          const paidCount = installments.filter((i) => i.status === 'paid').length;
          plan = {
            paidCount,
            totalCount: installments.length,
            amountPaid,
            total: totalAmt,
            installments
          };
        }

        return {
          _id: inv._id,
          invoiceNumber: inv.invoiceNumber,
          subtitle: inv.subtitle || '',
          status: inv.status,
          issueDate: inv.issueDate || null,
          dueDate: inv.dueDate || null,
          effectiveDueDate: row.effectiveDueDate,
          createdAt: inv.createdAt || null,
          createdBy: inv.createdBy
            ? { _id: inv.createdBy._id, name: inv.createdBy.name || '' }
            : null,
          total: totalAmt,
          amountPaid,
          balance: Math.max(0, Math.round((totalAmt - amountPaid) * 100) / 100),
          pendingPayments: pendingPaymentsJson(inv),
          client,
          project: projectId
            ? {
              _id: projectId,
              name: projectDoc?.name || 'Project',
              startDate: projectDoc?.startDate || null,
              endDate: projectDoc?.endDate || null
            }
            : null,
          plan
        };
      });

      const summary = await summaryPromise;
      res.json({
        invoices: items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        summary
      });
    } catch (error) {
      console.error('Error listing invoices:', error);
      res.status(500).json({ error: 'Failed to fetch invoices' });
    }
  });

  app.get('/api/invoices/:id', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id).populate('sourceQuote', 'name');
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'read' });
      if (!access) return;
      res.json(invoice);
    } catch (error) {
      res.status(500).json({ error: 'Failed to fetch invoice' });
    }
  });

  app.put('/api/invoices/:id', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status === 'void') {
        return res.status(400).json({ error: 'Void invoices cannot be edited' });
      }

      const previousStatus = invoice.status;
      const previousDueDate = invoice.dueDate;
      const editable = ['from', 'to', 'subtitle', 'headerNote', 'footerNote', 'issueDate', 'dueDate'];
      editable.forEach((field) => {
        if (req.body[field] !== undefined) invoice[field] = req.body[field];
      });
      if (Array.isArray(req.body.reminders)) {
        invoice.reminders = sanitizeReminderList(req.body.reminders);
        invoice.markModified('reminders');
      }

      if (Array.isArray(req.body.lineItems)) {
        invoice.lineItems = req.body.lineItems.map((item) => normalizeInvoiceLineItem(item));
      }
      if (req.body.discountAmount !== undefined) {
        invoice.discountAmount = Math.max(0, Number(req.body.discountAmount) || 0);
      }
      if (req.body.discountPercentage !== undefined) {
        invoice.discountPercentage = Math.max(0, Number(req.body.discountPercentage) || 0);
      }

      const previousTotal = roundMoney(invoice.total);
      invoice.subtotal = Math.round(invoice.lineItems.reduce((sum, item) => sum + item.amount, 0) * 100) / 100;
      invoice.total = Math.round((invoice.subtotal - invoice.discountAmount) * 100) / 100;

      try {
        assertInvoiceTotalAbovePayments(invoice, invoice.total);
      } catch (floorError) {
        return res.status(400).json({ error: floorError.message });
      }

      const hasPaidInstallment = (invoice.paymentPlan?.installments || []).some(installmentIsLocked);
      const totalChanged = Math.abs(invoice.total - previousTotal) > 0.009;
      // Money recorded on a one-payment invoice lives on the invoice, not on a plan row.
      // A fresh plan from the editor would replace it with unpaid rows, so it is not accepted;
      // syncInvoiceBalanceAfterAmend builds the plan itself when a balance is added.
      const paidWithoutPlan = !hasPaymentPlan(invoice) && roundMoney(invoice.amountPaid) > 0.009;
      if (paidWithoutPlan) {
        if (req.body.paymentPlan?.enabled) {
          return res.status(400).json({
            error: 'This invoice already has a payment recorded, so it cannot be switched to split payments. Raise the total instead and the new balance is added as its own payment.'
          });
        }
      } else if (req.body.paymentPlan !== undefined) {
        try {
          invoice.paymentPlan = normalizePaymentPlan(
            req.body.paymentPlan,
            invoice.total,
            invoice.paymentPlan?.installments
          );
        } catch (planError) {
          return res.status(400).json({ error: planError.message });
        }
      } else if (hasPaymentPlan(invoice) && (totalChanged || !hasPaidInstallment)) {
        try {
          invoice.paymentPlan = hasPaidInstallment
            ? normalizeExistingPaymentPlan(invoice.paymentPlan, invoice.total)
            : normalizePaymentPlan(invoice.paymentPlan, invoice.total);
        } catch (planError) {
          return res.status(400).json({ error: planError.message });
        }
      }

      const sync = await syncInvoiceBalanceAfterAmend(invoice, { previousStatus, previousDueDate, previousTotal });
      await invoice.save();
      await afterInvoiceAmend(invoice, sync);
      res.json(invoice);
    } catch (error) {
      console.error('Error updating invoice:', error);
      if (error.statusCode === 400) return res.status(400).json({ error: error.message });
      res.status(500).json({ error: 'Failed to update invoice' });
    }
  });

  app.get('/api/invoices/:id/quote-editor-data', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status === 'void') {
        return res.status(400).json({ error: 'Void invoices cannot be opened in the quote editor' });
      }
      const quoteData = buildQuoteDataFromInvoice(invoice);
      res.json({
        invoiceId: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        projectId: invoice.project,
        status: invoice.status,
        quoteData
      });
    } catch (error) {
      console.error('Error building quote editor data:', error);
      res.status(500).json({ error: 'Failed to prepare quote editor data' });
    }
  });

  app.post('/api/invoices/:id/commit-from-quote', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status === 'void') {
        return res.status(400).json({ error: 'Void invoices cannot be edited' });
      }

      const quoteData = req.body?.quoteData;
      if (!quoteData || typeof quoteData !== 'object') {
        return res.status(400).json({ error: 'quoteData is required' });
      }

      const previousStatus = invoice.status;
      const serviceCatalog = await loadServiceCatalogForQuoteData(quoteData);
      const conversion = buildInvoiceLineItemsFromQuote(quoteData, serviceCatalog);
      const previousTotal = roundMoney(invoice.total);
      const hasPaidInstallment = (invoice.paymentPlan?.installments || []).some(installmentIsLocked);

      try {
        assertInvoiceTotalAbovePayments(invoice, conversion.total || 0);
      } catch (floorError) {
        return res.status(400).json({ error: floorError.message });
      }

      invoice.lineItems = conversion.lineItems;
      invoice.subtotal = conversion.subtotal;
      invoice.discountAmount = conversion.discountAmount;
      invoice.discountPercentage = conversion.discountPercentage || 0;
      invoice.total = conversion.total;

      const totalChanged = Math.abs((conversion.total || 0) - previousTotal) > 0.009;
      if (hasPaymentPlan(invoice) && (totalChanged || !hasPaidInstallment)) {
        try {
          invoice.paymentPlan = hasPaidInstallment
            ? normalizeExistingPaymentPlan(invoice.paymentPlan, invoice.total)
            : normalizePaymentPlan(invoice.paymentPlan, invoice.total);
        } catch (planError) {
          return res.status(400).json({ error: planError.message });
        }
      }

      const sync = await syncInvoiceBalanceAfterAmend(invoice, { previousStatus, previousTotal });
      await invoice.save();
      await afterInvoiceAmend(invoice, sync);
      res.json({ success: true, invoice });
    } catch (error) {
      console.error('Error committing invoice from quote:', error);
      if (error.statusCode === 400) return res.status(400).json({ error: error.message });
      res.status(500).json({ error: 'Failed to commit invoice from quote editor' });
    }
  });

  app.post('/api/invoices/:id/send', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status === 'void') return res.status(400).json({ error: 'Void invoices cannot be sent' });

      if (!invoice.publicToken) invoice.publicToken = generatePublicToken();
      if (invoice.status === 'draft') invoice.status = 'sent';
      invoice.sentAt = invoice.sentAt || new Date();
      await invoice.save();
      await advanceProjectStatus(invoice.project, 'invoiced');

      const link = `${getBaseUrl(req)}/invoice/${invoice.publicToken}`;
      res.json({ success: true, link, invoice });
    } catch (error) {
      console.error('Error sending invoice:', error);
      res.status(500).json({ error: 'Failed to send invoice' });
    }
  });

  app.post('/api/invoices/:id/email', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status === 'void') return res.status(400).json({ error: 'Void invoices cannot be emailed' });

      const project = await notify.loadProjectForNotify(invoice.project);
      const email = (req.body?.email || invoice.to?.email || project?.client?.email || '').trim();
      if (!isValidEmail(email)) {
        return res.status(400).json({ error: 'A valid recipient email is required' });
      }

      if (!invoice.publicToken) invoice.publicToken = generatePublicToken();
      if (invoice.status === 'draft') invoice.status = 'sent';
      invoice.sentAt = invoice.sentAt || new Date();
      await invoice.save();
      await advanceProjectStatus(invoice.project, 'invoiced');

      const baseUrl = getBaseUrl(req);
      const result = await notify.emailInvoiceLink(invoice, { email, baseUrl, project });
      if (!result.ok && !result.skipped) {
        return res.status(502).json({ error: result.error || 'Failed to send email' });
      }

      const fresh = await Invoice.findById(invoice._id);
      res.json({
        success: true,
        link: `${baseUrl}/invoice/${fresh.publicToken}`,
        invoice: fresh,
        emailedTo: result.to,
        tracking: notify.trackingSummary(fresh)
      });
    } catch (error) {
      console.error('Error emailing invoice:', error);
      res.status(500).json({ error: 'Failed to email invoice' });
    }
  });

  app.post('/api/invoices/:id/mark-paid', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status === 'void') return res.status(400).json({ error: 'Void invoices cannot be marked paid' });
      const wasPaid = invoice.status === 'paid';
      const paidAt = req.body?.paidDate != null
        ? parsePaidDateInput(req.body.paidDate)
        : new Date();
      if (req.body?.paidDate != null && !paidAt) {
        return res.status(400).json({ error: 'paidDate must be YYYY-MM-DD' });
      }
      const manual = parseManualPayment(req.body);
      if (manual.error) return res.status(400).json({ error: manual.error });
      await markInvoicePaid(invoice, { paidAt, paymentMethod: manual.paymentMethod, paymentNote: manual.paymentNote });
      if (!wasPaid) {
        await notifyAfterInvoicePayment(invoice, { baseUrl: getBaseUrl(req) });
      }
      res.json({ success: true, invoice });
    } catch (error) {
      console.error('Error marking invoice paid:', error);
      res.status(500).json({ error: 'Failed to mark invoice paid' });
    }
  });

  app.post('/api/invoices/:id/mark-installment-paid', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status === 'void') return res.status(400).json({ error: 'Void invoices cannot record payments' });
      if (invoice.status === 'paid') return res.status(400).json({ error: 'Invoice is already paid' });
      if (!invoice.paymentPlan?.enabled) {
        return res.status(400).json({ error: 'This invoice does not have a payment plan' });
      }
      const index = Number(req.body?.index);
      if (!Number.isInteger(index) || index < 0) {
        return res.status(400).json({ error: 'Valid installment index is required' });
      }
      const inst = invoice.paymentPlan.installments?.[index];
      if (!inst) return res.status(404).json({ error: 'Installment not found' });
      if (inst.status === 'paid') return res.status(400).json({ error: 'This installment is already paid' });
      const remaining = installmentRemaining(inst);
      const amount = roundMoney(req.body?.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Enter the amount received' });
      }
      if (amount - remaining > 0.009) {
        return res.status(400).json({ error: 'Amount cannot be more than the balance on this payment' });
      }

      // Sent invoices only for staff offline payments (drafts should be sent first)
      if (invoice.status === 'draft') {
        return res.status(400).json({ error: 'Send the invoice before recording payments' });
      }

      const paidAt = req.body?.paidDate != null
        ? parsePaidDateInput(req.body.paidDate)
        : new Date();
      if (req.body?.paidDate != null && !paidAt) {
        return res.status(400).json({ error: 'paidDate must be YYYY-MM-DD' });
      }
      const manual = parseManualPayment(req.body);
      if (manual.error) return res.status(400).json({ error: manual.error });

      await markInstallmentPaid(invoice, index, {
        paidAt,
        amount,
        paymentMethod: manual.paymentMethod,
        paymentNote: manual.paymentNote
      });
      const fresh = await Invoice.findById(invoice._id);
      await notifyAfterInvoicePayment(fresh, { baseUrl: getBaseUrl(req), installmentIndex: index });
      res.json({ success: true, invoice: fresh });
    } catch (error) {
      console.error('Error marking installment paid:', error);
      if (error.statusCode === 400) return res.status(400).json({ error: error.message });
      res.status(500).json({ error: 'Failed to mark installment paid' });
    }
  });

  // Undo a payment that was recorded by mistake, or that was refunded or lost to a dispute.
  // The money goes back on the balance; nothing is refunded and the client is not emailed.
  app.post('/api/invoices/:id/remove-payment', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status === 'void') return res.status(400).json({ error: 'Void invoices cannot be changed' });

      let installmentIndex = null;
      let paymentIndex = 0;
      if (hasPaymentPlan(invoice)) {
        installmentIndex = Number(req.body?.installmentIndex);
        paymentIndex = Number(req.body?.paymentIndex);
        if (!Number.isInteger(installmentIndex) || installmentIndex < 0
          || !Number.isInteger(paymentIndex) || paymentIndex < 0) {
          return res.status(400).json({ error: 'Choose the payment to remove' });
        }
      }
      // The page may be out of date. Only remove the payment the person was looking at.
      const expected = roundMoney(req.body?.amount);
      const current = hasPaymentPlan(invoice)
        ? installmentPayments(invoice.paymentPlan.installments[installmentIndex])[paymentIndex]
        : (roundMoney(invoice.amountPaid) > 0.009 ? { amount: invoice.amountPaid } : null);
      if (!current) return res.status(404).json({ error: 'That payment is no longer on this invoice. Reload and try again.' });
      if (expected > 0 && Math.abs(expected - roundMoney(current.amount)) > 0.009) {
        return res.status(409).json({ error: 'This invoice changed since the page was loaded. Reload and try again.' });
      }

      const actor = await currentLumQuoteUser(req);
      const outcome = removeRecordedPayment(invoice, {
        installmentIndex,
        paymentIndex,
        reason: req.body?.reason,
        removedBy: actor?.name || req.user?.fullName || req.user?.name || ''
      });
      if (!outcome) return res.status(404).json({ error: 'That payment is no longer on this invoice. Reload and try again.' });
      await invoice.save();
      if (outcome.reopened) await reopenProjectFromPaid(invoice.project);
      lumdash.scheduleProjectTransfer(invoice.project);
      res.json({ success: true, invoice, removed: outcome.removed });
    } catch (error) {
      console.error('Error removing payment:', error);
      res.status(500).json({ error: 'Failed to remove payment' });
    }
  });

  app.post('/api/invoices/:id/void', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status === 'paid') return res.status(400).json({ error: 'Paid invoices cannot be voided' });
      if ((invoice.paymentPlan?.installments || []).some(installmentIsLocked) || roundMoney(invoice.amountPaid) > 0) {
        return res.status(400).json({ error: 'Invoices with payments recorded cannot be voided' });
      }
      invoice.status = 'void';
      await invoice.save();
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: 'Failed to void invoice' });
    }
  });

  app.delete('/api/invoices/:id', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'full' });
      if (!access) return;
      if (invoice.status !== 'draft' && invoice.status !== 'void') {
        return res.status(400).json({ error: 'Only draft or void invoices can be deleted' });
      }
      await Invoice.findByIdAndDelete(invoice._id);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: 'Failed to delete invoice' });
    }
  });

  function safeDownloadName(name, fallback = '') {
    const cleaned = String(name || '')
      .replace(/[\r\n"]/g, '')
      .replace(/[<>:"/\\|?*]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    return cleaned || fallback;
  }

  function invoicePdfFilename(invoice, projectName) {
    const number = safeDownloadName(invoice.invoiceNumber, 'invoice');
    const project = safeDownloadName(projectName, '');
    return project ? `${number} - ${project}.pdf` : `${number}.pdf`;
  }

  async function invoicePdfResponse(invoice, res) {
    const settings = await getCompanySettings();
    const schedule = await buildInstallmentSchedule(invoice);
    const html = renderInvoiceDocumentHtml(invoice, settings, schedule);
    const pdf = await generatePdfFromHtml(html, { format: 'Letter' });
    let projectName = '';
    if (invoice.project) {
      const project = await Project.findById(invoice.project).select('name').lean();
      projectName = project?.name || '';
    }
    const filename = invoicePdfFilename(invoice, projectName);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pdf);
  }

  app.get('/api/invoices/:id/pdf', requireApiAuth, async (req, res) => {
    try {
      const invoice = await Invoice.findById(req.params.id);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      const access = await requireProjectAccess(req, res, invoice.project, { minLevel: 'read' });
      if (!access) return;
      await invoicePdfResponse(invoice, res);
    } catch (error) {
      console.error('Error generating invoice PDF:', error);
      res.status(500).json({ error: 'Failed to generate invoice PDF' });
    }
  });

  // ----- Public invoice + Stripe -----

  async function findPublicInvoice(token) {
    if (!token || token.length < 24) return null;
    return Invoice.findOne({ publicToken: token, status: { $in: ['sent', 'paid'] } });
  }

  async function publicInvoiceJson(invoice) {
    return {
      invoiceNumber: invoice.invoiceNumber,
      status: invoice.status,
      from: invoice.from,
      to: invoice.to,
      subtitle: invoice.subtitle,
      headerNote: invoice.headerNote,
      footerNote: invoice.footerNote,
      lineItems: invoice.lineItems,
      subtotal: invoice.subtotal,
      discountAmount: invoice.discountAmount,
      total: invoice.total,
      amountPaid: invoice.amountPaid,
      currency: invoice.currency,
      issueDate: invoice.issueDate,
      dueDate: invoice.dueDate,
      paidAt: invoice.paidAt,
      installments: await buildInstallmentSchedule(invoice),
      pendingPayments: pendingPaymentsJson(invoice),
      stripeEnabled: !!process.env.STRIPE_SECRET_KEY,
      paymentOptions: await (async () => {
        const settings = await getCompanySettings();
        return {
          cardFeeEnabled: !!settings.cardFeeEnabled && settings.cardFeePercent > 0,
          cardFeePercent: settings.cardFeePercent || 0,
          achEnabled: !!settings.achEnabled
        };
      })()
    };
  }

  app.get('/api/public/invoices/:token', async (req, res) => {
    try {
      const invoice = await findPublicInvoice(req.params.token);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found or no longer available' });
      await notify.recordPageView(invoice);
      res.json(await publicInvoiceJson(invoice));
    } catch (error) {
      console.error('Error loading public invoice:', error);
      res.status(500).json({ error: 'Failed to load invoice' });
    }
  });

  app.post('/api/public/invoices/:token/email-copy', async (req, res) => {
    try {
      const invoice = await findPublicInvoice(req.params.token);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found or no longer available' });
      const email = String(req.body?.email || '').trim();
      if (!isValidEmail(email)) {
        return res.status(400).json({ error: 'A valid email is required' });
      }
      const baseUrl = getBaseUrl(req);
      const pdfBuffer = await buildInvoicePdfBuffer(invoice);
      let result;
      if (invoice.status === 'paid') {
        result = await notify.emailInvoiceReceipt(invoice, {
          email,
          baseUrl,
          pdfBuffer,
          auto: false
        });
      } else {
        result = await notify.emailInvoiceLink(invoice, { email, baseUrl });
      }
      if (!result.ok && !result.skipped) {
        return res.status(502).json({ error: result.error || 'Failed to send email' });
      }
      res.json({ success: true, emailedTo: result.to });
    } catch (error) {
      console.error('Error emailing invoice copy:', error);
      res.status(500).json({ error: 'Failed to email invoice' });
    }
  });

  app.get('/api/public/invoices/:token/pdf', async (req, res) => {
    try {
      const invoice = await findPublicInvoice(req.params.token);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      await invoicePdfResponse(invoice, res);
    } catch (error) {
      console.error('Error generating public invoice PDF:', error);
      res.status(500).json({ error: 'Failed to generate PDF' });
    }
  });

  app.post('/api/public/invoices/:token/checkout', async (req, res) => {
    try {
      const stripe = getStripe();
      if (!stripe) {
        return res.status(503).json({ error: 'Online payment is not configured. Please contact us to pay this invoice.' });
      }

      let invoice = await findPublicInvoice(req.params.token);
      if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
      // A bank transfer may have cleared or bounced without the webhook reaching us. Ask Stripe
      // before deciding whether this client is about to pay for the same thing twice.
      if (activePendingPayments(invoice).length) {
        invoice = await refreshPendingBankPayments(invoice, { baseUrl: getBaseUrl(req) });
      }
      if (invoice.status === 'paid') return res.status(400).json({ error: 'This invoice is already paid' });
      const transferInProgress = 'A bank transfer for this is already processing. It can take a few business days to clear, and this page updates when it does.';

      // With a payment plan, each checkout pays one installment — unless the client
      // opts to pay the full remaining balance (payFull), which settles everything.
      let amountDue;
      let productName = `Invoice ${invoice.invoiceNumber}`;
      let installmentIndex = null;
      if (hasPaymentPlan(invoice) && !req.body?.payFull) {
        const installments = invoice.paymentPlan.installments;
        const requested = req.body?.installmentIndex;
        installmentIndex = requested !== undefined && requested !== null
          ? Number(requested)
          : installments.findIndex((i, index) => i.status !== 'paid' && !hasPendingPaymentFor(invoice, index));
        const inst = installments[installmentIndex];
        if (!inst) return res.status(400).json({ error: 'Installment not found' });
        if (inst.status === 'paid') return res.status(400).json({ error: 'This installment is already paid' });
        if (hasPendingPaymentFor(invoice, installmentIndex)) return res.status(409).json({ error: transferInProgress });
        amountDue = Math.round(installmentRemaining(inst) * 100);
        productName = `Invoice ${invoice.invoiceNumber} — ${inst.label || `Payment ${installmentIndex + 1}`} (${installmentIndex + 1} of ${installments.length})`;
      } else {
        // The full balance includes whatever a bank transfer in progress is already paying.
        if (hasPendingPaymentFor(invoice)) return res.status(409).json({ error: transferInProgress });
        amountDue = Math.round((invoice.total - invoice.amountPaid) * 100);
        if (hasPaymentPlan(invoice)) {
          productName = `Invoice ${invoice.invoiceNumber} — Remaining balance`;
        }
      }
      if (amountDue <= 0) return res.status(400).json({ error: 'No balance due on this invoice' });

      const settings = await getCompanySettings();
      const method = req.body?.method === 'ach' && settings.achEnabled ? 'ach' : 'card';

      const lineItems = [{
        price_data: {
          currency: invoice.currency || 'usd',
          product_data: {
            name: productName,
            description: invoice.subtitle || undefined
          },
          unit_amount: amountDue
        },
        quantity: 1
      }];

      // Card surcharge (offset processing fees) — never applied to bank payments
      if (method === 'card' && settings.cardFeeEnabled && settings.cardFeePercent > 0) {
        const fee = Math.round(amountDue * (settings.cardFeePercent / 100));
        if (fee > 0) {
          lineItems.push({
            price_data: {
              currency: invoice.currency || 'usd',
              product_data: { name: `Card processing fee (${settings.cardFeePercent}%)` },
              unit_amount: fee
            },
            quantity: 1
          });
        }
      }

      const baseUrl = getBaseUrl(req);
      // customer_email only prefills an editable address. Do not pass a Stripe Customer:
      // that would lock the email and restore a saved card. Link is off so a previous
      // payer's phone and saved card are not offered when someone else pays.
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: method === 'ach' ? ['us_bank_account'] : ['card'],
        line_items: lineItems,
        customer_email: invoice.to?.email || undefined,
        wallet_options: {
          link: { display: 'never' }
        },
        metadata: {
          invoiceId: String(invoice._id),
          invoiceNumber: invoice.invoiceNumber,
          chargeAmountCents: String(amountDue),
          ...(installmentIndex !== null ? { installmentIndex: String(installmentIndex) } : {})
        },
        success_url: `${baseUrl}/invoice/${invoice.publicToken}?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/invoice/${invoice.publicToken}`
      });

      if (installmentIndex !== null) {
        invoice.paymentPlan.installments[installmentIndex].stripeSessionId = session.id;
      } else {
        invoice.stripeSessionId = session.id;
      }
      await invoice.save();

      res.json({ url: session.url });
    } catch (error) {
      console.error('Error creating Stripe checkout session:', error);
      res.status(500).json({ error: 'Failed to start payment. Please try again.' });
    }
  });

  // Fallback confirmation for environments without webhooks (e.g. local dev):
  // verifies the Checkout Session directly with Stripe before marking paid.
  // Also re-runs notify when already paid — production webhooks share this MongoDB
  // and can mark paid before local confirm runs (skipping emails on this server).
  app.get('/api/public/invoices/:token/confirm', async (req, res) => {
    try {
      const stripe = getStripe();
      const sessionId = req.query.session_id;
      const invoice = await findPublicInvoice(req.params.token);
      if (!invoice || !stripe || !sessionId) {
        return res.json({ paid: invoice ? invoice.status === 'paid' : false });
      }

      const session = await stripe.checkout.sessions.retrieve(String(sessionId));
      const belongsToInvoice = session?.metadata?.invoiceId === String(invoice._id);
      if (!belongsToInvoice) {
        return res.json({ paid: invoice.status === 'paid' });
      }
      if (session.payment_status === 'paid') {
        await settleStripeSession(invoice, session, { baseUrl: getBaseUrl(req) });
        const fresh = await Invoice.findById(invoice._id);
        return res.json({ paid: fresh?.status === 'paid', updated: true });
      }
      if (stripeSessionAwaitingFunds(session)) {
        await recordPendingBankPayment(invoice, session);
        return res.json({ paid: false, processing: true });
      }
      res.json({ paid: invoice.status === 'paid' });
    } catch (error) {
      console.error('Error confirming payment:', error);
      res.json({ paid: false });
    }
  });

  // Stripe webhook (raw body captured in server.js via express.json verify hook)
  app.post('/api/stripe/webhook', async (req, res) => {
    const stripe = getStripe();
    if (!stripe) return res.status(503).send('Stripe not configured');

    let event = null;
    try {
      if (process.env.STRIPE_WEBHOOK_SECRET) {
        event = stripe.webhooks.constructEvent(
          req.rawBody,
          req.headers['stripe-signature'],
          process.env.STRIPE_WEBHOOK_SECRET
        );
      } else {
        console.warn('⚠️ STRIPE_WEBHOOK_SECRET not set — rejecting unverified webhook');
        return res.status(400).send('Webhook secret not configured');
      }
    } catch (err) {
      console.error('Stripe webhook signature verification failed:', err.message);
      return res.status(400).send('Invalid signature');
    }

    try {
      // ACH debits settle days later — async_payment_succeeded fires when the funds clear
      if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
        const session = event.data.object;
        const invoiceId = session.metadata?.invoiceId;
        if (invoiceId && session.payment_status === 'paid') {
          const invoice = await Invoice.findById(invoiceId);
          if (invoice) {
            await settleStripeSession(invoice, session, { baseUrl: getBaseUrl(req) });
            const which = session.metadata?.installmentIndex !== undefined
              ? ` (installment ${Number(session.metadata.installmentIndex) + 1})` : '';
            console.log(`✅ Invoice ${invoice.invoiceNumber}${which} paid via Stripe`);
          } else {
            // The invoice was deleted while checkout was open. The money is real, so say so.
            console.error(`[stripe] Payment received for deleted invoice ${session.metadata?.invoiceNumber || invoiceId}`);
            await notify.recordOrphanPaymentNotification({
              invoiceNumber: session.metadata?.invoiceNumber,
              amount: stripeChargedAmount(session),
              reviewKey: stripeSessionIntentId(session) || session.id
            });
          }
        } else if (invoiceId && event.type === 'checkout.session.completed' && stripeSessionAwaitingFunds(session)) {
          // Bank transfer started. Nothing is paid yet, but the invoice should show it is on its way.
          const invoice = await Invoice.findById(invoiceId);
          if (invoice) await recordPendingBankPayment(invoice, session);
        }
      } else if (event.type === 'checkout.session.async_payment_failed') {
        const session = event.data.object;
        const invoice = session.metadata?.invoiceId ? await Invoice.findById(session.metadata.invoiceId) : null;
        if (invoice) await failPendingBankPayment(invoice, session, { baseUrl: getBaseUrl(req) });
      } else if (event.type === 'charge.refunded' || event.type === 'charge.dispute.created' || event.type === 'charge.dispute.closed') {
        await alertStripeMoneyReturned(event, { baseUrl: getBaseUrl(req) });
      }
      res.json({ received: true });
    } catch (error) {
      console.error('Error handling Stripe webhook:', error);
      res.status(500).send('Webhook handler error');
    }
  });

  // SendGrid Event Webhook — enable "Open" events at:
  // {APP_BASE_URL}/api/sendgrid/webhook  (custom args: docType, docId, logId)
  app.post('/api/sendgrid/webhook', async (req, res) => {
    try {
      const events = Array.isArray(req.body) ? req.body : [req.body];
      const updated = await notify.applySendGridOpenEvents(events.filter(Boolean));
      res.status(200).json({ received: true, updated });
    } catch (error) {
      console.error('SendGrid webhook error:', error);
      res.status(200).json({ received: true });
    }
  });
};

function pacificYmd(date) {
  if (!date) return null;
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(parsed);
}

function invoicePaymentEvents(invoice) {
  if (!invoice || invoice.status === 'void' || invoice.status === 'draft') return [];
  const plan = invoice.paymentPlan;
  if (plan?.enabled && Array.isArray(plan.installments) && plan.installments.length) {
    const events = [];
    plan.installments.forEach((inst) => {
      const payments = Array.isArray(inst.payments)
        ? inst.payments.filter((payment) => Number(payment.amount) > 0)
        : [];
      if (payments.length) {
        payments.forEach((payment) => {
          events.push({ amount: Number(payment.amount) || 0, at: payment.paidAt });
        });
        return;
      }
      if (inst.paidAt && Number(inst.amount) > 0 && inst.status === 'paid') {
        events.push({ amount: Number(inst.amount) || 0, at: inst.paidAt });
      }
    });
    return events;
  }
  if (Number(invoice.amountPaid) > 0 && invoice.paidAt) {
    return [{ amount: Number(invoice.amountPaid) || 0, at: invoice.paidAt }];
  }
  return [];
}

function emptyInvoiceCashSummary() {
  const monthLabel = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    month: 'long'
  }).format(new Date());
  return {
    collectedMonth: 0,
    monthLabel,
    openBalance: 0,
    rollingChangePercent: 0
  };
}

async function invoiceCashSummary(match) {
  const today = pacificTodayYmd();
  const monthKey = today.slice(0, 7);
  const currentStart = shiftYmd(today, -29);
  const previousEnd = shiftYmd(today, -30);
  const previousStart = shiftYmd(today, -59);
  const base = emptyInvoiceCashSummary();
  const invoices = await Invoice.find(match).select('status total amountPaid paidAt paymentPlan').lean();
  let collectedMonth = 0;
  let currentWindow = 0;
  let previousWindow = 0;
  let openBalance = 0;
  invoices.forEach((invoice) => {
    if (invoice.status === 'sent') {
      const balance = roundMoney((Number(invoice.total) || 0) - (Number(invoice.amountPaid) || 0));
      if (balance > 0.009) openBalance += balance;
    }
    invoicePaymentEvents(invoice).forEach((event) => {
      const ymd = pacificYmd(event.at);
      if (!ymd) return;
      if (ymd.slice(0, 7) === monthKey) collectedMonth += event.amount;
      if (ymd >= currentStart && ymd <= today) currentWindow += event.amount;
      else if (ymd >= previousStart && ymd <= previousEnd) previousWindow += event.amount;
    });
  });
  let rollingChangePercent = null;
  if (previousWindow > 0.009) {
    rollingChangePercent = Math.round(((currentWindow - previousWindow) / previousWindow) * 100);
  } else if (currentWindow <= 0.009) {
    rollingChangePercent = 0;
  }
  return {
    ...base,
    collectedMonth: roundMoney(collectedMonth),
    openBalance: roundMoney(openBalance),
    rollingChangePercent
  };
}

function pacificTodayYmd() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function shiftYmd(ymd, deltaDays) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
  if (!match) return null;
  const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  utc.setUTCDate(utc.getUTCDate() + deltaDays);
  const pad = (n) => String(n).padStart(2, '0');
  return `${utc.getUTCFullYear()}-${pad(utc.getUTCMonth() + 1)}-${pad(utc.getUTCDate())}`;
}

function reminderRules(raw) {
  if (!Array.isArray(raw)) return [{ kind: 'due', days: 0 }];
  const seen = new Set();
  const list = [];
  raw.forEach((item) => {
    const kind = item?.kind === 'overdue' ? 'overdue' : 'due';
    const days = kind === 'overdue'
      ? Math.round(Number(item?.daysAfter ?? item?.daysBefore))
      : Math.round(Number(item?.daysBefore));
    const min = kind === 'overdue' ? 1 : 0;
    if (!Number.isFinite(days) || days < min || days > 365) return;
    const key = `${kind}:${days}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ kind, days });
  });
  return list;
}

function reminderAlreadySent(invoice, { installmentIndex, kind, days, dueDate }) {
  const types = kind === 'overdue'
    ? ['client_payment_overdue']
    : ['client_payment_due', 'client_payment_reminder'];
  return (invoice.emailLog || []).some((entry) => {
    if (!types.includes(entry.type)) return false;
    const meta = entry.meta || {};
    const loggedKind = meta.kind === 'overdue' ? 'overdue' : 'due';
    if (loggedKind !== kind) return false;
    const loggedIndex = meta.installmentIndex == null || meta.installmentIndex === ''
      ? null
      : Number(meta.installmentIndex);
    const wantIndex = installmentIndex == null ? null : Number(installmentIndex);
    const loggedDays = kind === 'overdue'
      ? Number(meta.daysAfter ?? meta.daysBefore)
      : Number(meta.daysBefore);
    return loggedIndex === wantIndex
      && loggedDays === Number(days)
      && String(meta.dueDate || '') === String(dueDate || '');
  });
}

function reminderBaseUrl() {
  const fromEnv = getBaseUrl(null);
  if (fromEnv && !/localhost|127\.0\.0\.1/i.test(fromEnv)) return fromEnv.replace(/\/$/, '');
  return 'https://lumquote.com';
}

async function sendDuePaymentReminders() {
  const today = pacificTodayYmd();
  const earliest = shiftYmd(today, -14);
  const invoices = await Invoice.find({ status: 'sent' });
  let sent = 0;
  for (const invoice of invoices) {
    if (!invoice.publicToken || !isValidEmail(invoice.to?.email)) continue;
    const targets = [];
    if (hasPaymentPlan(invoice)) {
      const project = await Project.findById(invoice.project);
      const contract = await Contract.findOne({ project: invoice.project }).sort({ createdAt: -1 });
      (invoice.paymentPlan.installments || []).forEach((inst, index) => {
        if (installmentRemaining(inst) <= 0.009) return;
        // The client already started a bank transfer for this; asking again invites a second payment.
        if (hasPendingPaymentFor(invoice, index)) return;
        const due = resolveInstallmentDue(inst, { project, contract, invoice });
        if (!due?.date) return;
        reminderRules(inst.reminders).forEach((rule) => {
          targets.push({
            installmentIndex: index,
            kind: rule.kind,
            days: rule.days,
            dueDate: due.date,
            amountDue: installmentRemaining(inst),
            paymentLabel: inst.label || `Payment ${index + 1}`
          });
        });
      });
    } else {
      const balance = roundMoney(roundMoney(invoice.total) - roundMoney(invoice.amountPaid));
      const dueDate = String(invoice.dueDate || '').slice(0, 10);
      if (balance <= 0.009 || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) continue;
      if (hasPendingPaymentFor(invoice)) continue;
      reminderRules(invoice.reminders).forEach((rule) => {
        targets.push({
          installmentIndex: null,
          kind: rule.kind,
          days: rule.days,
          dueDate,
          amountDue: balance,
          paymentLabel: 'This invoice'
        });
      });
    }
    for (const target of targets) {
      const reminderOn = target.kind === 'overdue'
        ? shiftYmd(target.dueDate, target.days)
        : shiftYmd(target.dueDate, -target.days);
      if (!reminderOn || reminderOn > today || reminderOn < earliest) continue;
      if (reminderAlreadySent(invoice, target)) continue;
      const dueLabel = formatDateLong(target.dueDate) || target.dueDate;
      let duePhrase = `is due on ${dueLabel}`;
      if (target.kind === 'overdue' || target.dueDate < today) duePhrase = `was due on ${dueLabel}`;
      else if (target.dueDate === today) duePhrase = 'is due today';
      const result = await notify.emailClientPaymentReminder(invoice, {
        baseUrl: reminderBaseUrl(),
        paymentLabel: target.paymentLabel,
        amountDue: target.amountDue,
        duePhrase,
        installmentIndex: target.installmentIndex,
        daysBefore: target.kind === 'due' ? target.days : 0,
        daysAfter: target.kind === 'overdue' ? target.days : 0,
        dueDate: target.dueDate,
        kind: target.kind
      });
      if (result?.ok && !result.skipped) {
        sent += 1;
        if (!invoice.emailLog) invoice.emailLog = [];
        invoice.emailLog.push({
          type: target.kind === 'overdue' ? 'client_payment_overdue' : 'client_payment_due',
          meta: {
            installmentIndex: target.installmentIndex,
            kind: target.kind,
            daysBefore: target.kind === 'due' ? target.days : 0,
            daysAfter: target.kind === 'overdue' ? target.days : 0,
            dueDate: target.dueDate
          }
        });
      } else if (result && !result.ok && !result.skipped) {
        console.warn('[reminders] Could not send', invoice.invoiceNumber, result.error || '');
      }
    }
  }
  if (sent) console.log(`[reminders] Sent ${sent} payment reminder${sent === 1 ? '' : 's'}`);
  return sent;
}

let paymentReminderRun = null;

function runPaymentReminders() {
  if (paymentReminderRun) return paymentReminderRun;
  // Bank transfers first, so a payment that has cleared is not chased with a reminder.
  paymentReminderRun = reconcilePendingBankPayments()
    .catch((error) => {
      console.error('[stripe] Bank transfer check failed:', error.message);
    })
    .then(() => sendDuePaymentReminders())
    .catch((error) => {
      console.error('[reminders] Payment reminder check failed:', error.message);
    })
    .finally(() => {
      paymentReminderRun = null;
    });
  return paymentReminderRun;
}

module.exports.runPaymentReminders = runPaymentReminders;
module.exports.normalizePaymentPlan = normalizePaymentPlan;
module.exports.installmentPaidViaStripe = installmentPaidViaStripe;
module.exports.applyInstallmentPayment = applyInstallmentPayment;
module.exports.installmentRemaining = installmentRemaining;
module.exports.installmentReceived = installmentReceived;
module.exports.recomputeInvoiceAmountPaid = recomputeInvoiceAmountPaid;
