import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { computeFileHash } from '../services/fileHash.js';
import { hashPassword, sanitizeUser } from '../services/password.js';
import { DEFAULT_USERS } from './seedData.js';

export class SqliteStore {
  constructor() {
    this.driver = 'sqlite';
    this.db = null;
  }

  async init() {
    fs.mkdirSync(path.dirname(config.sqlitePath), { recursive: true });
    fs.mkdirSync(config.uploadDir, { recursive: true });
    this.db = new DatabaseSync(config.sqlitePath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        organization TEXT NOT NULL DEFAULT '',
        password_hash TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invoices (
        id TEXT PRIMARY KEY,
        gmail_message_id TEXT UNIQUE,
        source TEXT NOT NULL DEFAULT 'gmail',
        sender_email TEXT NOT NULL DEFAULT '',
        email_subject TEXT NOT NULL DEFAULT '',
        email_received_at TEXT,
        email_snippet TEXT NOT NULL DEFAULT '',
        supplier_name TEXT NOT NULL DEFAULT 'Okänd leverantör',
        invoice_number TEXT NOT NULL DEFAULT '',
        invoice_date TEXT,
        due_date TEXT,
        amount REAL,
        vat_amount REAL,
        currency TEXT NOT NULL DEFAULT 'SEK',
        ocr_number TEXT NOT NULL DEFAULT '',
        payment_account TEXT NOT NULL DEFAULT '',
        account_code TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        attachment_filename TEXT,
        attachment_path TEXT,
        attachment_mime TEXT,
        file_hash TEXT,
        duplicate_of_id TEXT,
        duplicate_reason TEXT,
        status TEXT NOT NULL DEFAULT 'inkommen',
        approved_by_id TEXT,
        approved_by_name TEXT,
        approved_at TEXT,
        approval_comment TEXT,
        paid_by_id TEXT,
        paid_by_name TEXT,
        paid_at TEXT,
        paid_date TEXT,
        payment_voucher TEXT,
        payment_comment TEXT,
        is_demo INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS invoice_attachments (
        id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        file_hash TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_invoice_attachments_invoice ON invoice_attachments(invoice_id, sort_order);

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // Migrate existing databases to include password_hash column
    const userCols = this.db.prepare('PRAGMA table_info(users)').all();
    if (!userCols.some((c) => c.name === 'password_hash')) {
      this.db.exec('ALTER TABLE users ADD COLUMN password_hash TEXT;');
    }

    // Migrate existing invoices table to include duplicate-detection columns
    const invCols = this.db.prepare('PRAGMA table_info(invoices)').all();
    if (!invCols.some((c) => c.name === 'file_hash')) {
      this.db.exec('ALTER TABLE invoices ADD COLUMN file_hash TEXT;');
    }
    if (!invCols.some((c) => c.name === 'duplicate_of_id')) {
      this.db.exec('ALTER TABLE invoices ADD COLUMN duplicate_of_id TEXT;');
    }
    if (!invCols.some((c) => c.name === 'duplicate_reason')) {
      this.db.exec('ALTER TABLE invoices ADD COLUMN duplicate_reason TEXT;');
    }

    // Backfill file_hash for any existing attachments so duplicates are caught immediately
    const missingHashes = this.db
      .prepare('SELECT id, attachment_path FROM invoices WHERE attachment_path IS NOT NULL AND file_hash IS NULL')
      .all();
    for (const row of missingHashes) {
      const fullPath = path.join(config.uploadDir, path.basename(row.attachment_path));
      const hash = await computeFileHash(fullPath);
      if (hash) {
        this.db.prepare('UPDATE invoices SET file_hash = ? WHERE id = ?').run(hash, row.id);
      }
    }

    // Backfill legacy single attachment into invoice_attachments table
    const legacyAtts = this.db
      .prepare(
        `SELECT i.id, i.attachment_filename, i.attachment_path, i.attachment_mime, i.file_hash, i.created_at
         FROM invoices i
         WHERE i.attachment_path IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM invoice_attachments a WHERE a.invoice_id = i.id)`
      )
      .all();
    const insertLegacyAtt = this.db.prepare(
      `INSERT INTO invoice_attachments (id, invoice_id, filename, storage_path, mime_type, file_hash, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
    );
    for (const row of legacyAtts) {
      insertLegacyAtt.run(
        `att-${crypto.randomBytes(6).toString('hex')}`,
        row.id,
        row.attachment_filename || path.basename(row.attachment_path),
        row.attachment_path,
        row.attachment_mime || 'application/octet-stream',
        row.file_hash || null,
        row.created_at || new Date().toISOString()
      );
    }

    const userCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;
    if (userCount === 0) {
      const now = new Date().toISOString();
      const insertUser = this.db.prepare(
        'INSERT INTO users (id, name, email, role, title, organization, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      for (const u of DEFAULT_USERS) {
        insertUser.run(u.id, u.name, u.email, u.role, u.title, u.organization, now);
      }
    }
  }

  async listUsers() {
    const rows = this.db
      .prepare("SELECT * FROM users ORDER BY CASE role WHEN 'styrelse' THEN 1 WHEN 'redovisningsbyra' THEN 2 ELSE 3 END, name")
      .all();
    return rows.map(sanitizeUser);
  }

  async getUserById(id) {
    return sanitizeUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null);
  }

  async getUserWithSecret(id) {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
  }

  async createUser({ name, email, role, title = '', organization = '', password = '' }) {
    const id = `usr-${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const passwordHash = password ? hashPassword(password) : null;
    this.db
      .prepare(
        'INSERT INTO users (id, name, email, role, title, organization, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, name, email, role, title, organization, passwordHash, now);
    return this.getUserById(id);
  }

  async updateUser(id, { name, email, role, title, organization, password, clear_password }) {
    const existing = await this.getUserWithSecret(id);
    if (!existing) return null;
    let nextHash = existing.password_hash || null;
    if (clear_password) {
      nextHash = null;
    } else if (password && String(password).length > 0) {
      nextHash = hashPassword(password);
    }
    this.db
      .prepare(
        'UPDATE users SET name = ?, email = ?, role = ?, title = ?, organization = ?, password_hash = ? WHERE id = ?'
      )
      .run(
        name !== undefined ? name : existing.name,
        email !== undefined ? email : existing.email,
        role !== undefined ? role : existing.role,
        title !== undefined ? title : existing.title,
        organization !== undefined ? organization : existing.organization,
        nextHash,
        id
      );
    return this.getUserById(id);
  }

  async deleteUser(id) {
    this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
  }

  async listInvoices({ status = '', search = '', includeDismissed = false } = {}) {
    const clauses = [];
    const params = [];

    if (status && status !== 'alla') {
      if (includeDismissed) {
        clauses.push("(status = ? OR status = 'avfardad')");
      } else {
        clauses.push('status = ?');
      }
      params.push(status);
    } else if (!includeDismissed) {
      clauses.push("status != 'avfardad'");
    }

    if (search) {
      clauses.push(
        '(LOWER(supplier_name) LIKE ? OR LOWER(invoice_number) LIKE ? OR LOWER(ocr_number) LIKE ? OR LOWER(description) LIKE ? OR LOWER(email_subject) LIKE ? OR LOWER(sender_email) LIKE ?)'
      );
      const q = `%${search.toLowerCase()}%`;
      params.push(q, q, q, q, q, q);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT invoices.*,
                (SELECT COUNT(*) FROM invoice_attachments WHERE invoice_id = invoices.id) AS attachment_count
         FROM invoices ${where}
         ORDER BY
           CASE status
             WHEN 'inkommen' THEN 1
             WHEN 'komplettering' THEN 2
             WHEN 'godkand' THEN 3
             WHEN 'betald' THEN 4
             ELSE 5
           END,
           COALESCE(due_date, '9999-12-31') ASC,
           created_at DESC`
      )
      .all(...params);
  }

  async getInvoiceById(id) {
    const inv = this.db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
    if (!inv) return null;
    const logs = this.db
      .prepare('SELECT * FROM audit_logs WHERE invoice_id = ? ORDER BY created_at DESC')
      .all(id);
    const attachments = this.db
      .prepare('SELECT * FROM invoice_attachments WHERE invoice_id = ? ORDER BY sort_order ASC, created_at ASC')
      .all(id);
    let batch_invoices = [];
    if (inv.payment_voucher && String(inv.payment_voucher).startsWith('betalningsunderlag-')) {
      batch_invoices = this.db
        .prepare(
          `SELECT id, supplier_name, email_subject, description, account_code, approved_by_name, approved_at, approval_comment
           FROM invoices
           WHERE payment_voucher = ?
           ORDER BY created_at ASC`
        )
        .all(inv.payment_voucher);
    }
    return {
      ...inv,
      attachments,
      attachment_count: attachments.length,
      audit_logs: logs,
      batch_invoices,
    };
  }

  async findInvoiceByGmailId(gmailMessageId) {
    if (!gmailMessageId) return null;
    return this.db.prepare('SELECT * FROM invoices WHERE gmail_message_id = ?').get(gmailMessageId) || null;
  }

  async findPotentialDuplicate({
    file_hash,
    file_hashes,
    ocr_number,
    invoice_number,
    payment_account,
    supplier_name,
    attachment_filename,
    amount,
  } = {}) {
    // 1. Identical PDF/image content hash (strongest signal)
    const allHashes = Array.from(
      new Set([file_hash, ...(Array.isArray(file_hashes) ? file_hashes : [])].filter(Boolean))
    );
    for (const h of allHashes) {
      const match = this.db
        .prepare("SELECT * FROM invoices WHERE file_hash = ? AND status != 'avfardad' ORDER BY created_at DESC LIMIT 1")
        .get(h);
      if (match) {
        return { match, reason: 'Identisk fakturafil (PDF/bild) är redan inläst.' };
      }
      const attMatch = this.db
        .prepare(
          `SELECT i.*
           FROM invoice_attachments a
           JOIN invoices i ON i.id = a.invoice_id
           WHERE a.file_hash = ? AND i.status != 'avfardad'
           ORDER BY i.created_at DESC
           LIMIT 1`
        )
        .get(h);
      if (attMatch) {
        return { match: attMatch, reason: 'Identisk fakturafil (PDF/bild) är redan inläst.' };
      }
    }

    // 2. Same OCR number (at least 5 digits)
    const cleanOcr = String(ocr_number || '').replace(/\s+/g, '');
    if (cleanOcr.length >= 5) {
      const match = this.db
        .prepare(
          "SELECT * FROM invoices WHERE REPLACE(ocr_number, ' ', '') = ? AND status != 'avfardad' ORDER BY created_at DESC LIMIT 1"
        )
        .get(cleanOcr);
      if (match) {
        return { match, reason: `Samma OCR-nummer (${cleanOcr}) finns redan i systemet.` };
      }
    }

    // 3. Same invoice number (with at least 3 chars and a digit) + same payment account or supplier
    const cleanInv = String(invoice_number || '').trim();
    if (cleanInv.length >= 3 && /\d/.test(cleanInv)) {
      const candidates = this.db
        .prepare(
          "SELECT * FROM invoices WHERE LOWER(TRIM(invoice_number)) = LOWER(?) AND status != 'avfardad' ORDER BY created_at DESC"
        )
        .all(cleanInv);
      for (const c of candidates) {
        const sameAccount =
          payment_account &&
          c.payment_account &&
          payment_account.replace(/\s+/g, '').toLowerCase() === c.payment_account.replace(/\s+/g, '').toLowerCase();
        const sameSupplier =
          supplier_name &&
          c.supplier_name &&
          supplier_name.trim().toLowerCase() === c.supplier_name.trim().toLowerCase();
        const sameFile =
          attachment_filename &&
          c.attachment_filename &&
          attachment_filename.trim().toLowerCase() === c.attachment_filename.trim().toLowerCase();
        if (sameAccount || sameSupplier || sameFile) {
          return { match: c, reason: `Samma fakturanummer (${cleanInv}) finns redan i systemet.` };
        }
      }
    }

    // 4. Same attachment filename + same amount (fallback)
    if (attachment_filename && amount != null) {
      const match = this.db
        .prepare(
          "SELECT * FROM invoices WHERE LOWER(attachment_filename) = LOWER(?) AND amount = ? AND status != 'avfardad' ORDER BY created_at DESC LIMIT 1"
        )
        .get(attachment_filename, amount);
      if (match) {
        return {
          match,
          reason: `Faktura med samma bilaga (${attachment_filename}) och belopp finns redan.`,
        };
      }
    }

    return null;
  }

  _addLog(invoiceId, action, actor, note) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO audit_logs (id, invoice_id, action, actor_id, actor_name, actor_role, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        crypto.randomUUID(),
        invoiceId,
        action,
        actor?.id || 'system',
        actor?.name || 'System',
        actor?.role || 'system',
        note || '',
        now
      );
  }

  async createInvoice(data, actor, logNote = '') {
    const id = data.id || `inv-${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const attachmentsInput = Array.isArray(data.attachments) && data.attachments.length > 0
      ? data.attachments
      : data.attachment_path
      ? [
          {
            filename: data.attachment_filename || path.basename(data.attachment_path),
            storage_path: data.attachment_path,
            mime_type: data.attachment_mime || 'application/octet-stream',
            file_hash: data.file_hash || null,
          },
        ]
      : [];
    const primary = attachmentsInput[0] || null;

    this.db
      .prepare(`
        INSERT INTO invoices (
          id, gmail_message_id, source, sender_email, email_subject, email_received_at, email_snippet,
          supplier_name, invoice_number, invoice_date, due_date, amount, vat_amount, currency,
          ocr_number, payment_account, account_code, description,
          attachment_filename, attachment_path, attachment_mime,
          file_hash, duplicate_of_id, duplicate_reason,
          status, is_demo, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?
        )
      `)
      .run(
        id,
        data.gmail_message_id || null,
        data.source || 'manual',
        data.sender_email || '',
        data.email_subject || '',
        data.email_received_at || now,
        data.email_snippet || '',
        data.supplier_name || 'Okänd leverantör',
        data.invoice_number || '',
        data.invoice_date || null,
        data.due_date || null,
        data.amount ?? null,
        data.vat_amount ?? null,
        data.currency || 'SEK',
        data.ocr_number || '',
        data.payment_account || '',
        data.account_code || '',
        data.description || '',
        primary ? primary.filename : null,
        primary ? primary.storage_path : null,
        primary ? primary.mime_type : null,
        primary ? primary.file_hash : data.file_hash || null,
        data.duplicate_of_id || null,
        data.duplicate_reason || null,
        data.status || 'inkommen',
        data.is_demo ? 1 : 0,
        now,
        now
      );

    const insertAtt = this.db.prepare(
      `INSERT INTO invoice_attachments (id, invoice_id, filename, storage_path, mime_type, file_hash, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (let idx = 0; idx < attachmentsInput.length; idx++) {
      const att = attachmentsInput[idx];
      insertAtt.run(
        `att-${crypto.randomBytes(6).toString('hex')}`,
        id,
        att.filename || 'bilaga',
        att.storage_path,
        att.mime_type || 'application/octet-stream',
        att.file_hash || null,
        idx,
        now
      );
    }

    this._addLog(
      id,
      data.source === 'gmail' ? 'imported' : 'uploaded',
      actor,
      logNote || (data.source === 'gmail' ? 'Importerad från Gmail.' : 'Registrerad manuellt i systemet.')
    );
    return this.getInvoiceById(id);
  }

  _syncPrimaryAttachment(invoiceId) {
    const first = this.db
      .prepare('SELECT * FROM invoice_attachments WHERE invoice_id = ? ORDER BY sort_order ASC, created_at ASC LIMIT 1')
      .get(invoiceId);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE invoices
         SET attachment_filename = ?, attachment_path = ?, attachment_mime = ?, file_hash = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        first ? first.filename : null,
        first ? first.storage_path : null,
        first ? first.mime_type : null,
        first ? first.file_hash : null,
        now,
        invoiceId
      );
  }

  async getAttachmentById(invoiceId, attachmentId) {
    return (
      this.db
        .prepare('SELECT * FROM invoice_attachments WHERE invoice_id = ? AND id = ?')
        .get(invoiceId, attachmentId) || null
    );
  }

  async addAttachments(invoiceId, items, actor) {
    const existing = await this.getInvoiceById(invoiceId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const startOrder = (existing.attachments || []).length;
    const insertAtt = this.db.prepare(
      `INSERT INTO invoice_attachments (id, invoice_id, filename, storage_path, mime_type, file_hash, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (let i = 0; i < items.length; i++) {
      const att = items[i];
      insertAtt.run(
        `att-${crypto.randomBytes(6).toString('hex')}`,
        invoiceId,
        att.filename || 'bilaga',
        att.storage_path,
        att.mime_type || 'application/octet-stream',
        att.file_hash || null,
        startOrder + i,
        now
      );
    }
    this._syncPrimaryAttachment(invoiceId);
    const names = items.map((a) => `"${a.filename}"`).join(', ');
    this._addLog(invoiceId, 'attachment_added', actor, `Lade till bilaga: ${names}.`);
    return this.getInvoiceById(invoiceId);
  }

  async reorderAttachments(invoiceId, orderedIds, actor) {
    const existing = await this.getInvoiceById(invoiceId);
    if (!existing) return null;
    const current = existing.attachments || [];
    const currentMap = new Map(current.map((a) => [a.id, a]));
    const finalOrder = [];
    for (const id of orderedIds) {
      if (currentMap.has(id) && !finalOrder.includes(id)) {
        finalOrder.push(id);
      }
    }
    for (const a of current) {
      if (!finalOrder.includes(a.id)) finalOrder.push(a.id);
    }
    const upd = this.db.prepare('UPDATE invoice_attachments SET sort_order = ? WHERE id = ? AND invoice_id = ?');
    for (let i = 0; i < finalOrder.length; i++) {
      upd.run(i, finalOrder[i], invoiceId);
    }
    this._syncPrimaryAttachment(invoiceId);
    this._addLog(invoiceId, 'attachments_reordered', actor, 'Ändrade ordning på bilagorna.');
    return this.getInvoiceById(invoiceId);
  }

  async deleteAttachment(invoiceId, attachmentId, actor) {
    const att = await this.getAttachmentById(invoiceId, attachmentId);
    if (!att) return null;
    this.db.prepare('DELETE FROM invoice_attachments WHERE id = ? AND invoice_id = ?').run(attachmentId, invoiceId);
    const remaining = this.db
      .prepare('SELECT id FROM invoice_attachments WHERE invoice_id = ? ORDER BY sort_order ASC, created_at ASC')
      .all(invoiceId);
    const upd = this.db.prepare('UPDATE invoice_attachments SET sort_order = ? WHERE id = ?');
    for (let i = 0; i < remaining.length; i++) {
      upd.run(i, remaining[i].id);
    }
    this._syncPrimaryAttachment(invoiceId);
    this._addLog(invoiceId, 'attachment_deleted', actor, `Tog bort bilagan "${att.filename}".`);
    const invoice = await this.getInvoiceById(invoiceId);
    return { invoice, deletedAttachment: att };
  }

  async updateInvoice(id, patch, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;

    const editable = [
      'supplier_name', 'invoice_number', 'invoice_date', 'due_date', 'amount', 'vat_amount',
      'currency', 'ocr_number', 'payment_account', 'account_code', 'description',
    ];
    const sets = [];
    const params = [];
    const changed = [];

    for (const key of editable) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        const nextVal = patch[key] === '' && (key === 'invoice_date' || key === 'due_date' || key === 'amount' || key === 'vat_amount')
          ? null
          : patch[key];
        if (existing[key] !== nextVal) {
          sets.push(`${key} = ?`);
          params.push(nextVal);
          changed.push(key);
        }
      }
    }

    if (sets.length === 0) return existing;
    const now = new Date().toISOString();
    sets.push('updated_at = ?');
    params.push(now, id);

    this.db.prepare(`UPDATE invoices SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    this._addLog(id, 'edited', actor, `Uppdaterade fakturauppgifter (${changed.join(', ')}).`);
    return this.getInvoiceById(id);
  }

  async approveInvoice(id, { comment = '', account_code }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextAccount = account_code !== undefined ? account_code : existing.account_code;
    this.db
      .prepare(`
        UPDATE invoices
        SET status = 'godkand',
            account_code = ?,
            approved_by_id = ?,
            approved_by_name = ?,
            approved_at = ?,
            approval_comment = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(nextAccount, actor.id, actor.name, now, comment || null, now, id);
    this._addLog(
      id,
      'approved',
      actor,
      comment ? `Godkänd av styrelsen: "${comment}"` : 'Godkänd av styrelsen för betalning.'
    );
    return this.getInvoiceById(id);
  }

  async requestRevision(id, { comment = '' }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(`
        UPDATE invoices
        SET status = 'komplettering',
            approval_comment = ?,
            approved_by_id = NULL,
            approved_by_name = NULL,
            approved_at = NULL,
            updated_at = ?
        WHERE id = ?
      `)
      .run(comment || 'Komplettering begärd.', now, id);
    this._addLog(
      id,
      'revision_requested',
      actor,
      comment ? `Komplettering begärd: "${comment}"` : 'Komplettering begärd av styrelsen.'
    );
    return this.getInvoiceById(id);
  }

  async reopenInvoice(id, { comment = '' }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(`
        UPDATE invoices
        SET status = 'inkommen',
            updated_at = ?
        WHERE id = ?
      `)
      .run(now, id);
    this._addLog(id, 'reopened', actor, comment || 'Återöppnad för ny styrelsegranskning.');
    return this.getInvoiceById(id);
  }

  async dismissInvoice(id, { comment = '' }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db.prepare("UPDATE invoices SET status = 'avfardad', updated_at = ? WHERE id = ?").run(now, id);
    this._addLog(id, 'dismissed', actor, comment || 'Avfärdad (ej leverantörsfaktura).');
    return this.getInvoiceById(id);
  }

  async updateApprover(id, approverUser, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const prevName = existing.approved_by_name || 'Okänd';
    this.db
      .prepare('UPDATE invoices SET approved_by_id = ?, approved_by_name = ?, updated_at = ? WHERE id = ?')
      .run(approverUser.id, approverUser.name, now, id);
    this._addLog(id, 'approver_changed', actor, `Ändrade attestant från ${prevName} till ${approverUser.name}.`);
    return this.getInvoiceById(id);
  }

  async markPaid(id, { paid_date, payment_voucher = '', comment = '', account_code }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const effectivePaidDate = paid_date || now.slice(0, 10);
    const nextAccount = account_code !== undefined ? account_code : existing.account_code;
    this.db
      .prepare(`
        UPDATE invoices
        SET status = 'betald',
            account_code = ?,
            paid_by_id = ?,
            paid_by_name = ?,
            paid_at = ?,
            paid_date = ?,
            payment_voucher = ?,
            payment_comment = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(nextAccount, actor.id, actor.name, now, effectivePaidDate, payment_voucher || null, comment || null, now, id);

    const details = [`datum ${effectivePaidDate}`];
    if (payment_voucher) details.push(`verifikation ${payment_voucher}`);
    if (comment) details.push(`"${comment}"`);
    this._addLog(id, 'marked_paid', actor, `Markerad som skickad (${details.join(', ')}).`);
    return this.getInvoiceById(id);
  }

  async unmarkPaid(id, { comment = '' }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(`
        UPDATE invoices
        SET status = 'godkand',
            paid_by_id = NULL,
            paid_by_name = NULL,
            paid_at = NULL,
            paid_date = NULL,
            payment_voucher = NULL,
            payment_comment = NULL,
            updated_at = ?
        WHERE id = ?
      `)
      .run(now, id);
    this._addLog(id, 'unmarked_paid', actor, comment || 'Betalningsmarkering ångrad – åter under Klar för betalning.');
    return this.getInvoiceById(id);
  }

  async clearDemoInvoices() {
    const res = this.db.prepare('DELETE FROM invoices WHERE is_demo = 1').run();
    return Number(res.changes || 0);
  }

  async deleteInvoice(id) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    this.db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
    return existing;
  }

  async getSetting(key) {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  async setSetting(key, value) {
    this.db
      .prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  async getStats() {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total FROM invoices GROUP BY status')
      .all();
    const today = new Date().toISOString().slice(0, 10);
    const overdue = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM invoices WHERE status IN ('inkommen', 'komplettering', 'godkand') AND due_date IS NOT NULL AND due_date < ?"
      )
      .get(today).count;
    const demoCount = this.db.prepare('SELECT COUNT(*) AS count FROM invoices WHERE is_demo = 1').get().count;

    const byStatus = {
      inkommen: { count: 0, total: 0 },
      komplettering: { count: 0, total: 0 },
      godkand: { count: 0, total: 0 },
      betald: { count: 0, total: 0 },
      avfardad: { count: 0, total: 0 },
    };
    for (const r of rows) {
      if (byStatus[r.status]) {
        byStatus[r.status] = { count: Number(r.count), total: Number(r.total) };
      }
    }

    const lastSyncAt = await this.getSetting('last_gmail_sync_at');
    const lastSyncSummary = await this.getSetting('last_gmail_sync_summary');

    return {
      byStatus,
      overdueCount: Number(overdue),
      demoCount: Number(demoCount),
      lastSyncAt,
      lastSyncSummary: lastSyncSummary ? JSON.parse(lastSyncSummary) : null,
    };
  }
}
