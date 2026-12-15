import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import multer from 'multer';
import { config } from './config.js';
import { getStore } from './db/index.js';
import { computeFileHash } from './services/fileHash.js';
import {
  markMessageAsExcluded,
  resolveGmailSyncMode,
  syncGmailInvoices,
} from './services/gmailSync.js';
import { extractInvoiceMetadata, extractPdfText } from './services/invoiceParser.js';
import { sanitizeUser, verifyPassword } from './services/password.js';
import {
  buildCombinedPaymentPdf,
  buildPaymentEmailHtml,
  sendPaymentBatchEmail,
} from './services/paymentBatch.js';
import {
  clearSessionCookie,
  createSessionToken,
  parseCookies,
  SESSION_COOKIE_NAME,
  setSessionCookie,
  verifySessionToken,
} from './services/session.js';

const app = express();
app.set('trust proxy', 1);
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '5mb' }));

fs.mkdirSync(config.uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, config.uploadDir),
  filename: (_req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${safe}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
});

// Resolve authenticated user from signed HttpOnly session cookie
async function getSessionUser(req, store) {
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;
  const payload = await verifySessionToken(token, store);
  if (!payload?.uid) return null;
  return store.getUserById(payload.uid);
}

async function requireAuth(req, res, next) {
  try {
    const store = await getStore();
    const user = await getSessionUser(req, store);
    if (!user) {
      return res.status(401).json({ error: 'Ej inloggad. Logga in för att fortsätta.' });
    }
    req.user = user;
    next();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

function csvEscape(val) {
  const s = val == null ? '' : String(val);
  if (/[;"\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

// --- Public System & Auth Endpoints ---
app.get('/api/health', async (_req, res) => {
  try {
    const store = await getStore();
    const syncMode = await resolveGmailSyncMode();
    res.json({
      ok: true,
      organization: config.organizationName,
      storageDriver: store.driver,
      gmailSyncMode: syncMode,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Minimal user list for login screen (no emails or sensitive fields)
app.get('/api/auth/users', async (_req, res) => {
  try {
    const store = await getStore();
    const users = await store.listUsers();
    res.json(
      users.map((u) => ({
        id: u.id,
        name: u.name,
        role: u.role,
        title: u.title,
        organization: u.organization,
        has_password: Boolean(u.has_password),
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', async (req, res) => {
  try {
    const store = await getStore();
    const user = await getSessionUser(req, store);
    res.json({ user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const store = await getStore();
    const { user_id, password = '' } = req.body || {};
    if (!user_id) return res.status(400).json({ error: 'Användare krävs.' });
    const rawUser = await store.getUserWithSecret(user_id);
    if (!rawUser) return res.status(404).json({ error: 'Användaren hittades inte.' });
    if (rawUser.password_hash && !verifyPassword(password, rawUser.password_hash)) {
      return res.status(401).json({ error: 'Fel lösenord.' });
    }
    const token = await createSessionToken(rawUser.id, store);
    setSessionCookie(res, token);
    res.json({ ok: true, user: sanitizeUser(rawUser) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/logout', (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

// --- All routes below require an authenticated session cookie ---
app.use('/api', requireAuth);

// --- Users (authenticated; mutations restricted to admin) ---
app.get('/api/users', async (_req, res) => {
  try {
    const store = await getStore();
    res.json(await store.listUsers());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users', async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Endast administratör kan skapa nya användare.' });
    }
    const store = await getStore();
    const { name, email = '', role, title, organization, password = '' } = req.body || {};
    if (!name || !['styrelse', 'redovisningsbyra', 'admin'].includes(role)) {
      return res.status(400).json({ error: 'Namn och giltig roll krävs.' });
    }
    const created = await store.createUser({ name, email, role, title, organization, password });
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/users/:id', async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Endast administratör kan redigera användare.' });
    }
    const store = await getStore();
    const { name, email, role, title, organization, password, clear_password } = req.body || {};
    if (name !== undefined && !String(name).trim()) {
      return res.status(400).json({ error: 'Namn får inte vara tomt.' });
    }
    if (role !== undefined && !['styrelse', 'redovisningsbyra', 'admin'].includes(role)) {
      return res.status(400).json({ error: 'Ogiltig roll.' });
    }
    const updated = await store.updateUser(req.params.id, {
      name: name !== undefined ? String(name).trim() : undefined,
      email: email !== undefined ? String(email).trim() : undefined,
      role,
      title: title !== undefined ? String(title).trim() : undefined,
      organization: organization !== undefined ? String(organization).trim() : undefined,
      password,
      clear_password: Boolean(clear_password),
    });
    if (!updated) return res.status(404).json({ error: 'Användaren hittades inte.' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Endast administratör kan ta bort användare.' });
    }
    const store = await getStore();
    const users = await store.listUsers();
    if (users.length <= 1) {
      return res.status(400).json({ error: 'Det måste finnas minst en användare kvar.' });
    }
    await store.deleteUser(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Stats ---
app.get('/api/stats', async (_req, res) => {
  try {
    const store = await getStore();
    const stats = await store.getStats();
    const syncMode = await resolveGmailSyncMode();
    res.json({
      ...stats,
      inboxEmail: config.gmailInboxEmail,
      organization: config.organizationName,
      storageDriver: store.driver,
      gmailSyncMode: syncMode,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Invoices ---
app.get('/api/invoices', async (req, res) => {
  try {
    const store = await getStore();
    const { status = '', search = '', includeDismissed = 'false' } = req.query;
    const rows = await store.listInvoices({
      status: String(status),
      search: String(search),
      includeDismissed: includeDismissed === 'true',
    });
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/invoices/export/csv', async (req, res) => {
  try {
    const store = await getStore();
    const status = req.query.status ? String(req.query.status) : '';
    const rows = await store.listInvoices({ status, includeDismissed: false });

    const headers = [
      'Status',
      'Leverantör',
      'Fakturanummer',
      'Fakturadatum',
      'Förfallodatum',
      'Belopp',
      'Moms',
      'Valuta',
      'Bankgiro/Plusgiro',
      'OCR-nummer',
      'Konto/Kostnadsställe',
      'Beskrivning',
      'Godkänd av',
      'Godkänd datum',
      'Markerad betald av',
      'Betaldatum',
      'Verifikationsnr',
    ];

    const lines = [headers.map(csvEscape).join(';')];
    for (const r of rows) {
      lines.push(
        [
          r.status,
          r.supplier_name,
          r.invoice_number,
          r.invoice_date || '',
          r.due_date || '',
          r.amount != null ? String(r.amount).replace('.', ',') : '',
          r.vat_amount != null ? String(r.vat_amount).replace('.', ',') : '',
          r.currency || 'SEK',
          r.payment_account || '',
          r.ocr_number || '',
          r.account_code || '',
          r.description || '',
          r.approved_by_name || '',
          r.approved_at ? r.approved_at.slice(0, 10) : '',
          r.paid_by_name || '',
          r.paid_date || '',
          r.payment_voucher || '',
        ]
          .map(csvEscape)
          .join(';')
      );
    }

    // UTF-8 BOM for Swedish Excel compatibility
    const csv = '\uFEFF' + lines.join('\r\n');
    const fileLabel = status || 'alla';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="st-peters-fakturor-${fileLabel}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/invoices/:id', async (req, res) => {
  try {
    const store = await getStore();
    const inv = await store.getInvoiceById(req.params.id);
    if (!inv) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    res.json(inv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/invoices/:id/attachment', async (req, res) => {
  try {
    const store = await getStore();
    const inv = await store.getInvoiceById(req.params.id);
    const primary = inv?.attachments?.[0];
    const storagePath = primary?.storage_path || inv?.attachment_path;
    const filename = primary?.filename || inv?.attachment_filename;
    const mime = primary?.mime_type || inv?.attachment_mime;
    if (!inv || !storagePath) {
      return res.status(404).json({ error: 'Ingen bilaga finns för denna faktura.' });
    }
    const safeBase = path.basename(storagePath);
    const fullPath = path.join(config.uploadDir, safeBase);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Bilagans fil hittades inte på disk.' });
    }
    res.setHeader('Content-Type', mime || 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${filename || safeBase}"`
    );
    res.sendFile(fullPath);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Serve a specific attachment by attachmentId
app.get('/api/invoices/:id/attachments/:attachmentId', async (req, res) => {
  try {
    const store = await getStore();
    const att = await store.getAttachmentById(req.params.id, req.params.attachmentId);
    if (!att || !att.storage_path) {
      return res.status(404).json({ error: 'Bilagan hittades inte.' });
    }
    const safeBase = path.basename(att.storage_path);
    const fullPath = path.join(config.uploadDir, safeBase);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Bilagans fil hittades inte på disk.' });
    }
    res.setHeader('Content-Type', att.mime_type || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${att.filename || safeBase}"`
    );
    res.sendFile(fullPath);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add one or more extra attachments to an existing invoice
app.post(
  '/api/invoices/:id/attachments',
  upload.fields([
    { name: 'files', maxCount: 20 },
    { name: 'file', maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const store = await getStore();
      const actor = req.user;
      const existing = await store.getInvoiceById(req.params.id);
      if (!existing) return res.status(404).json({ error: 'Fakturan hittades inte.' });

      const uploadedFiles = [
        ...(Array.isArray(req.files?.files) ? req.files.files : []),
        ...(Array.isArray(req.files?.file) ? req.files.file : []),
      ];
      if (!uploadedFiles.length) {
        return res.status(400).json({ error: 'Välj minst en fil att lägga till.' });
      }

      const items = [];
      for (const f of uploadedFiles) {
        const hash = await computeFileHash(f.path);
        items.push({
          filename: f.originalname,
          storage_path: f.filename,
          mime_type: f.mimetype || 'application/octet-stream',
          file_hash: hash,
        });
      }

      const updated = await store.addAttachments(req.params.id, items, actor);
      res.status(201).json(updated);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Reorder attachments on an invoice
app.put('/api/invoices/:id/attachments/reorder', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    const { attachment_ids } = req.body || {};
    if (!Array.isArray(attachment_ids) || attachment_ids.length === 0) {
      return res.status(400).json({ error: 'attachment_ids krävs.' });
    }
    const updated = await store.reorderAttachments(req.params.id, attachment_ids, actor);
    if (!updated) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete a single attachment from an invoice
app.delete('/api/invoices/:id/attachments/:attachmentId', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    const result = await store.deleteAttachment(req.params.id, req.params.attachmentId, actor);
    if (!result) return res.status(404).json({ error: 'Bilagan hittades inte.' });
    if (result.deletedAttachment?.storage_path) {
      const fullPath = path.join(config.uploadDir, path.basename(result.deletedAttachment.storage_path));
      await fs.promises.unlink(fullPath).catch(() => {});
    }
    res.json(result.invoice);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload / create manual invoice (supports multiple PDF/image attachments + duplicate check)
app.post(
  '/api/invoices/upload',
  upload.fields([
    { name: 'files', maxCount: 20 },
    { name: 'file', maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const store = await getStore();
      const actor = req.user;

      const uploadedFiles = [
        ...(Array.isArray(req.files?.files) ? req.files.files : []),
        ...(Array.isArray(req.files?.file) ? req.files.file : []),
      ];

      const attachments = [];
      const pdfTexts = [];
      for (const f of uploadedFiles) {
        const hash = await computeFileHash(f.path);
        if (f.mimetype === 'application/pdf' || f.originalname.toLowerCase().endsWith('.pdf')) {
          const textChunk = await extractPdfText(f.path);
          if (textChunk) pdfTexts.push(textChunk);
        }
        attachments.push({
          filename: f.originalname,
          storage_path: f.filename,
          mime_type: f.mimetype || 'application/octet-stream',
          file_hash: hash,
        });
      }

      const primaryAtt = attachments[0] || null;
      const extracted = uploadedFiles.length
        ? extractInvoiceMetadata({
            text: pdfTexts.join('\n\n'),
            filename: primaryAtt?.filename || '',
          })
        : {};

      const b = req.body || {};
      const force = b.force === 'true' || b.force === true;
      const parseNum = (v) => {
        if (v === undefined || v === null || v === '') return null;
        const n = Number(String(v).replace(/\s+/g, '').replace(',', '.'));
        return Number.isFinite(n) ? n : null;
      };

      const supplier_name = b.supplier_name || extracted.supplier_name || 'Okänd leverantör';
      const invoice_number = b.invoice_number || extracted.invoice_number || '';
      const amount = parseNum(b.amount) ?? extracted.amount ?? null;
      const ocr_number = b.ocr_number || extracted.ocr_number || '';
      const payment_account = b.payment_account || extracted.payment_account || '';

      const dup = await store.findPotentialDuplicate({
        file_hash: primaryAtt?.file_hash || null,
        file_hashes: attachments.map((a) => a.file_hash).filter(Boolean),
        ocr_number,
        invoice_number,
        payment_account,
        supplier_name,
        attachment_filename: primaryAtt?.filename || null,
        amount,
      });

      if (dup && !force) {
        for (const f of uploadedFiles) {
          if (f.path) await fs.promises.unlink(f.path).catch(() => {});
        }
        return res.status(409).json({
          error: `Möjlig dubblett: ${dup.reason}`,
          duplicate: true,
          reason: dup.reason,
          existing: {
            id: dup.match.id,
            supplier_name: dup.match.supplier_name,
            email_subject: dup.match.email_subject || dup.match.description || dup.match.supplier_name,
            status: dup.match.status,
            created_at: dup.match.email_received_at || dup.match.created_at,
            invoice_number: dup.match.invoice_number,
            ocr_number: dup.match.ocr_number,
          },
        });
      }

      const uploadNote =
        attachments.length > 1
          ? `Uppladdad manuellt med ${attachments.length} bilagor: ${attachments.map((a) => `"${a.filename}"`).join(', ')}.`
          : primaryAtt
          ? `Uppladdad manuellt med fil "${primaryAtt.filename}".`
          : 'Registrerad manuellt utan bifogad fil.';

      const created = await store.createInvoice(
        {
          source: 'manual',
          sender_email: b.sender_email || actor.email || '',
          email_subject: b.description || primaryAtt?.filename || 'Manuellt uppladdad faktura',
          supplier_name,
          invoice_number,
          invoice_date: b.invoice_date || extracted.invoice_date || new Date().toISOString().slice(0, 10),
          due_date: b.due_date || extracted.due_date || null,
          amount,
          vat_amount: parseNum(b.vat_amount) ?? extracted.vat_amount ?? null,
          currency: b.currency || 'SEK',
          ocr_number,
          payment_account,
          account_code: b.account_code || '',
          description: b.description || '',
          attachment_filename: primaryAtt?.filename || null,
          attachment_path: primaryAtt?.storage_path || null,
          attachment_mime: primaryAtt?.mime_type || null,
          file_hash: primaryAtt?.file_hash || null,
          attachments,
          duplicate_of_id: dup ? dup.match.id : null,
          duplicate_reason: dup ? dup.reason : null,
          status: 'inkommen',
          is_demo: 0,
        },
        actor,
        dup ? `Uppladdad manuellt trots dubblettvarning: ${dup.reason}` : uploadNote
      );

      res.status(201).json(created);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Parse preview for uploaded PDF before saving (optional helper)
app.patch('/api/invoices/:id', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    const updated = await store.updateInvoice(req.params.id, req.body || {}, actor);
    if (!updated) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Board Approval (Styrelsen)
app.post('/api/invoices/:id/approve', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    if (actor.role !== 'styrelse' && actor.role !== 'admin') {
      return res.status(403).json({
        error: 'Endast en styrelseledamot kan godkänna (attestera) leverantörsfakturor.',
      });
    }
    const existing = await store.getInvoiceById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    if (existing.status === 'betald') {
      return res.status(400).json({ error: 'Fakturan är redan markerad som betald.' });
    }
    const updated = await store.approveInvoice(req.params.id, req.body || {}, actor);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Change approver person on an already-attested invoice
app.patch('/api/invoices/:id/approver', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    if (actor.role !== 'styrelse' && actor.role !== 'admin') {
      return res.status(403).json({ error: 'Endast styrelsen eller administratör kan ändra attestant.' });
    }
    const { approver_id } = req.body || {};
    if (!approver_id) return res.status(400).json({ error: 'Attestant måste väljas.' });
    const approverUser = await store.getUserById(approver_id);
    if (!approverUser) return res.status(404).json({ error: 'Vald användare hittades inte.' });
    const updated = await store.updateApprover(req.params.id, approverUser, actor);
    if (!updated) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Request Revision / Reject (Styrelsen)
app.post('/api/invoices/:id/revision', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    if (actor.role !== 'styrelse' && actor.role !== 'admin') {
      return res.status(403).json({ error: 'Endast styrelsen eller administratör kan begära komplettering.' });
    }
    const updated = await store.requestRevision(req.params.id, req.body || {}, actor);
    if (!updated) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/invoices/:id/reopen', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    const updated = await store.reopenInvoice(req.params.id, req.body || {}, actor);
    if (!updated) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/invoices/:id/dismiss', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    const updated = await store.dismissInvoice(req.params.id, req.body || {}, actor);
    if (!updated) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Hard delete an invoice permanently from database and disk
app.delete('/api/invoices/:id', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    if (actor.role !== 'styrelse' && actor.role !== 'admin') {
      return res.status(403).json({ error: 'Endast styrelsen eller administratör kan ta bort fakturor permanent.' });
    }
    const existing = await store.getInvoiceById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    if (existing.status === 'betald' && actor.role !== 'admin') {
      return res.status(400).json({ error: 'Endast administratör kan radera en skickad faktura permanent.' });
    }
    const deleted = await store.deleteInvoice(req.params.id);
    const pathsToDelete = new Set();
    if (deleted?.attachment_path) pathsToDelete.add(deleted.attachment_path);
    for (const a of deleted?.attachments || []) {
      if (a.storage_path) pathsToDelete.add(a.storage_path);
    }
    for (const p of pathsToDelete) {
      const fullPath = path.join(config.uploadDir, path.basename(p));
      await fs.promises.unlink(fullPath).catch(() => {});
    }
    res.json({ ok: true, id: req.params.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Batch hard delete multiple invoices permanently from database and disk
app.post('/api/invoices/batch/delete', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    if (actor.role !== 'styrelse' && actor.role !== 'admin') {
      return res.status(403).json({ error: 'Endast styrelsen eller administratör kan ta bort fakturor permanent.' });
    }
    const { invoice_ids = [] } = req.body || {};
    if (!Array.isArray(invoice_ids) || invoice_ids.length === 0) {
      return res.status(400).json({ error: 'Välj minst en faktura att ta bort.' });
    }

    let deletedCount = 0;
    const vouchersToCheck = new Set();

    for (const id of invoice_ids) {
      const existing = await store.getInvoiceById(id);
      if (!existing) continue;
      if (existing.status === 'betald' && actor.role !== 'admin') {
        continue;
      }
      const deleted = await store.deleteInvoice(id);
      if (deleted) {
        deletedCount++;
        const pathsToDelete = new Set();
        if (deleted.attachment_path) pathsToDelete.add(deleted.attachment_path);
        for (const a of deleted.attachments || []) {
          if (a.storage_path) pathsToDelete.add(a.storage_path);
        }
        for (const p of pathsToDelete) {
          const fullPath = path.join(config.uploadDir, path.basename(p));
          await fs.promises.unlink(fullPath).catch(() => {});
        }
        if (deleted.payment_voucher?.startsWith('betalningsunderlag-')) {
          vouchersToCheck.add(deleted.payment_voucher);
        }
      }
    }

    // Clean up any merged batch PDFs that are no longer referenced by any remaining invoice
    if (vouchersToCheck.size > 0) {
      const remaining = await store.listInvoices({ includeDismissed: true });
      const stillUsed = new Set(remaining.map((r) => r.payment_voucher).filter(Boolean));
      for (const v of vouchersToCheck) {
        if (!stillUsed.has(v)) {
          const pdfPath = path.join(config.uploadDir, path.basename(v));
          await fs.promises.unlink(pdfPath).catch(() => {});
        }
      }
    }

    res.json({ ok: true, deletedCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Mark as Paid — External Accounting Firm (Steg 1 marking only!)
app.post('/api/invoices/:id/mark-paid', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    if (actor.role !== 'redovisningsbyra' && actor.role !== 'admin') {
      return res.status(403).json({
        error: 'Endast den externa redovisningsbyrån kan markera fakturor som betalda.',
      });
    }
    const existing = await store.getInvoiceById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    if (existing.status !== 'godkand') {
      return res.status(400).json({
        error: 'Fakturan måste först godkännas av styrelsen innan den kan markeras som betald.',
      });
    }
    const updated = await store.markPaid(req.params.id, req.body || {}, actor);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/invoices/:id/unmark-paid', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    if (actor.role !== 'redovisningsbyra' && actor.role !== 'admin') {
      return res.status(403).json({
        error: 'Endast redovisningsbyrån eller administratör kan ångra betalningsmarkering.',
      });
    }
    const updated = await store.unmarkPaid(req.params.id, req.body || {}, actor);
    if (!updated) return res.status(404).json({ error: 'Fakturan hittades inte.' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Payment batch config (default recipient email for sending attested invoices)
app.get('/api/payment-config', async (_req, res) => {
  try {
    const store = await getStore();
    const saved = await store.getSetting('accounting_email');
    res.json({
      recipientEmail: saved || config.accountingEmail,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Serve saved combined payment PDF
app.get('/api/batches/:filename', (req, res) => {
  const safeBase = path.basename(req.params.filename);
  if (!safeBase.startsWith('betalningsunderlag-') || !safeBase.endsWith('.pdf')) {
    return res.status(400).json({ error: 'Ogiltigt filnamn.' });
  }
  const fullPath = path.join(config.uploadDir, safeBase);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'Samlings-PDF hittades inte.' });
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${safeBase}"`);
  res.sendFile(fullPath);
});

// Preview merged PDF (Page 1 summary + all selected invoices) without sending email
app.post('/api/invoices/batch/preview-pdf', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    const { invoice_ids = [], recipient_email, note = '' } = req.body || {};
    if (!Array.isArray(invoice_ids) || invoice_ids.length === 0) {
      return res.status(400).json({ error: 'Välj minst en faktura.' });
    }
    const invoices = [];
    for (const id of invoice_ids) {
      const inv = await store.getInvoiceById(id);
      if (inv) invoices.push(inv);
    }
    if (!invoices.length) return res.status(404).json({ error: 'Inga fakturor hittades.' });

    const savedEmail = await store.getSetting('accounting_email');
    const to = (recipient_email || savedEmail || config.accountingEmail).trim();
    const { pdfBytes, filename } = await buildCombinedPaymentPdf(invoices, {
      recipientEmail: to,
      actor,
      note: String(note || '').trim(),
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.send(Buffer.from(pdfBytes));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Send selected attested invoices as ONE merged PDF + summary email, and mark them as Skickad
app.post('/api/invoices/batch/send', async (req, res) => {
  try {
    const store = await getStore();
    const actor = req.user;
    const { invoice_ids = [], recipient_email, note = '' } = req.body || {};

    if (!Array.isArray(invoice_ids) || invoice_ids.length === 0) {
      return res.status(400).json({ error: 'Markera minst en attesterad faktura att skicka.' });
    }

    const savedEmail = await store.getSetting('accounting_email');
    const to = String(recipient_email || savedEmail || config.accountingEmail).trim();
    if (!to || !to.includes('@')) {
      return res.status(400).json({ error: 'Ange en giltig mottagare-postadress.' });
    }

    const invoices = [];
    for (const id of invoice_ids) {
      const inv = await store.getInvoiceById(id);
      if (!inv) continue;
      if (inv.status !== 'godkand') {
        return res.status(400).json({
          error: `Fakturan "${inv.email_subject || inv.supplier_name}" måste vara attesterad innan den skickas.`,
        });
      }
      invoices.push(inv);
    }
    if (!invoices.length) {
      return res.status(404).json({ error: 'Inga attesterade fakturor hittades.' });
    }

    const cleanNote = String(note || '').trim();
    const built = await buildCombinedPaymentPdf(invoices, {
      recipientEmail: to,
      actor,
      note: cleanNote,
    });

    await fs.promises.mkdir(config.uploadDir, { recursive: true });
    await fs.promises.writeFile(built.filePath, built.pdfBytes);

    const subject = `Betalningsunderlag ${config.organizationName} - ${invoices.length} st attesterade fakturor (${built.sentAtIso.slice(0, 10)})`;
    const htmlBody = buildPaymentEmailHtml({
      itemSummaries: built.itemSummaries,
      recipientEmail: to,
      actor,
      note: cleanNote,
      pdfFilename: built.filename,
      sentAtIso: built.sentAtIso,
    });

    await sendPaymentBatchEmail({
      to,
      subject,
      htmlBody,
      pdfBytes: built.pdfBytes,
      pdfPath: built.filePath,
      pdfFilename: built.filename,
    });

    // Remember recipient email for next send
    await store.setSetting('accounting_email', to);

    // Mark all sent invoices as Skickad (betald)
    const today = built.sentAtIso.slice(0, 10);
    const updatedInvoices = [];
    for (const inv of invoices) {
      const updated = await store.markPaid(
        inv.id,
        {
          paid_date: today,
          payment_voucher: built.filename,
          comment: `Skickad till ${to}${cleanNote ? ` – ${cleanNote}` : ''}`,
        },
        actor
      );
      if (updated) updatedInvoices.push(updated);
    }

    res.json({
      ok: true,
      sentTo: to,
      count: updatedInvoices.length,
      pageCount: built.pageCount,
      pdfFilename: built.filename,
      pdfUrl: `/api/batches/${built.filename}`,
      invoices: updatedInvoices,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Gmail Sync
app.post('/api/sync/gmail', async (req, res) => {
  try {
    const store = await getStore();
    const includeAllInbox = Boolean(req.body?.includeAllInbox);
    const max = Math.min(Number(req.body?.max || 20), 50);
    const forceMessageIds = Array.isArray(req.body?.forceMessageIds) ? req.body.forceMessageIds : [];
    const result = await syncGmailInvoices(store, { includeAllInbox, max, forceMessageIds });
    res.json(result);
  } catch (err) {
    console.error('[api/sync/gmail] Synkfel:', {
      message: err?.message,
      responseText: err?.responseText,
      responseStatus: err?.responseStatus,
      serverResponseCode: err?.serverResponseCode,
      authenticationFailed: err?.authenticationFailed,
      stack: err?.stack,
    });
    res.status(500).json({ error: err.message });
  }
});

// Mark a Gmail message as "Mail Ej Synkad" and move it out of INBOX
app.post('/api/sync/gmail/mark-excluded', async (req, res) => {
  try {
    const { gmail_message_id } = req.body || {};
    if (!gmail_message_id) return res.status(400).json({ error: 'gmail_message_id krävs.' });
    const ok = await markMessageAsExcluded(gmail_message_id);
    if (!ok) return res.status(500).json({ error: 'Kunde inte flytta mejlet till Mail Ej Synkad.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Clear any legacy demo invoices if present
app.post('/api/demo/clear', async (_req, res) => {
  try {
    const store = await getStore();
    const removed = await store.clearDemoInvoices();
    res.json({ ok: true, removed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Serve built frontend in production (or whenever dist/ exists)
if (fs.existsSync(config.distDir)) {
  app.use(express.static(config.distDir));
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(config.distDir, 'index.html'));
  });
}

async function start() {
  const store = await getStore();
  const syncMode = await resolveGmailSyncMode();
  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`\n🏛️  ${config.organizationName} – Leverantörsfakturasystem (Steg 1)`);
    console.log(`   URL:        http://localhost:${config.port}`);
    console.log(`   Inkorg:     ${config.gmailInboxEmail}`);
    console.log(`   Databas:    ${store.driver}`);
    console.log(`   Gmail-synk: ${syncMode}\n`);
  });
  server.on('error', (err) => {
    console.error('Serverfel:', err);
    process.exit(1);
  });
}

start().catch((err) => {
  console.error('Kunde inte starta servern:', err);
  process.exit(1);
});
