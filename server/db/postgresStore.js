import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { config } from '../config.js';
import { hashPassword, sanitizeUser } from '../services/password.js';
import { DEFAULT_USERS } from './seedData.js';

const { Pool } = pg;

export class PostgresStore {
  constructor() {
    this.driver = 'postgres';
    this.pool = null;
  }

  async init() {
    await fs.mkdir(config.uploadDir, { recursive: true });
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      ssl: config.databaseUrl.includes('localhost') || config.databaseUrl.includes('127.0.0.1')
        ? false
        : { rejectUnauthorized: false },
    });

    const schemaPath = path.join(config.rootDir, 'db', 'schema.postgres.sql');
    const schemaSql = await fs.readFile(schemaPath, 'utf8');
    await this.pool.query(schemaSql);
    await this.pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT');
    await this.pool.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS file_hash TEXT');
    await this.pool.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS duplicate_of_id TEXT');
    await this.pool.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS duplicate_reason TEXT');

    // Backfill legacy single attachment into invoice_attachments table
    const legacyRows = await this.pool.query(
      `SELECT i.id, i.attachment_filename, i.attachment_path, i.attachment_mime, i.file_hash, i.created_at
       FROM invoices i
       WHERE i.attachment_path IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM invoice_attachments a WHERE a.invoice_id = i.id)`
    );
    for (const row of legacyRows.rows) {
      await this.pool.query(
        `INSERT INTO invoice_attachments (id, invoice_id, filename, storage_path, mime_type, file_hash, sort_order, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7)`,
        [
          `att-${crypto.randomBytes(6).toString('hex')}`,
          row.id,
          row.attachment_filename || path.basename(row.attachment_path),
          row.attachment_path,
          row.attachment_mime || 'application/octet-stream',
          row.file_hash || null,
          row.created_at || new Date().toISOString(),
        ]
      );
    }

    const { rows } = await this.pool.query('SELECT COUNT(*)::int AS cnt FROM users');
    if (rows[0].cnt === 0) {
      for (const u of DEFAULT_USERS) {
        await this.pool.query(
          'INSERT INTO users (id, name, email, role, title, organization) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING',
          [u.id, u.name, u.email, u.role, u.title, u.organization]
        );
      }
    }
  }

  async listUsers() {
    const { rows } = await this.pool.query(
      "SELECT * FROM users ORDER BY CASE role WHEN 'styrelse' THEN 1 WHEN 'redovisningsbyra' THEN 2 ELSE 3 END, name"
    );
    return rows.map(sanitizeUser);
  }

  async getUserById(id) {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return sanitizeUser(rows[0] || null);
  }

  async getUserWithSecret(id) {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return rows[0] || null;
  }

  async createUser({ name, email, role, title = '', organization = '', password = '' }) {
    const id = `usr-${crypto.randomBytes(6).toString('hex')}`;
    const passwordHash = password ? hashPassword(password) : null;
    await this.pool.query(
      'INSERT INTO users (id, name, email, role, title, organization, password_hash) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, name, email, role, title, organization, passwordHash]
    );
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
    await this.pool.query(
      'UPDATE users SET name = $1, email = $2, role = $3, title = $4, organization = $5, password_hash = $6 WHERE id = $7',
      [
        name !== undefined ? name : existing.name,
        email !== undefined ? email : existing.email,
        role !== undefined ? role : existing.role,
        title !== undefined ? title : existing.title,
        organization !== undefined ? organization : existing.organization,
        nextHash,
        id,
      ]
    );
    return this.getUserById(id);
  }

  async deleteUser(id) {
    await this.pool.query('DELETE FROM users WHERE id = $1', [id]);
  }

  async listInvoices({ status = '', search = '', includeDismissed = false } = {}) {
    const clauses = [];
    const params = [];
    let idx = 1;

    if (status && status !== 'alla') {
      if (includeDismissed) {
        clauses.push(`(status = $${idx++} OR status = 'avfardad')`);
      } else {
        clauses.push(`status = $${idx++}`);
      }
      params.push(status);
    } else if (!includeDismissed) {
      clauses.push("status != 'avfardad'");
    }

    if (search) {
      const p = `$${idx++}`;
      clauses.push(
        `(LOWER(supplier_name) LIKE ${p} OR LOWER(invoice_number) LIKE ${p} OR LOWER(ocr_number) LIKE ${p} OR LOWER(description) LIKE ${p} OR LOWER(email_subject) LIKE ${p} OR LOWER(sender_email) LIKE ${p})`
      );
      params.push(`%${search.toLowerCase()}%`);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const { rows } = await this.pool.query(
      `SELECT invoices.*,
              (SELECT COUNT(*)::int FROM invoice_attachments WHERE invoice_id = invoices.id) AS attachment_count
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
         created_at DESC`,
      params
    );
    return rows;
  }

  async getInvoiceById(id) {
    const { rows } = await this.pool.query('SELECT * FROM invoices WHERE id = $1', [id]);
    if (!rows[0]) return null;
    const inv = rows[0];
    const logs = await this.pool.query('SELECT * FROM audit_logs WHERE invoice_id = $1 ORDER BY created_at DESC', [id]);
    const attRes = await this.pool.query(
      'SELECT * FROM invoice_attachments WHERE invoice_id = $1 ORDER BY sort_order ASC, created_at ASC',
      [id]
    );
    let batch_invoices = [];
    if (inv.payment_voucher && String(inv.payment_voucher).startsWith('betalningsunderlag-')) {
      const batchRes = await this.pool.query(
        `SELECT id, supplier_name, email_subject, description, account_code, approved_by_name, approved_at, approval_comment
         FROM invoices
         WHERE payment_voucher = $1
         ORDER BY created_at ASC`,
        [inv.payment_voucher]
      );
      batch_invoices = batchRes.rows;
    }
    return {
      ...inv,
      attachments: attRes.rows,
      attachment_count: attRes.rows.length,
      audit_logs: logs.rows,
      batch_invoices,
    };
  }

  async findInvoiceByGmailId(gmailMessageId) {
    if (!gmailMessageId) return null;
    const { rows } = await this.pool.query('SELECT * FROM invoices WHERE gmail_message_id = $1', [gmailMessageId]);
    return rows[0] || null;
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
    const allHashes = Array.from(
      new Set([file_hash, ...(Array.isArray(file_hashes) ? file_hashes : [])].filter(Boolean))
    );
    for (const h of allHashes) {
      const { rows } = await this.pool.query(
        "SELECT * FROM invoices WHERE file_hash = $1 AND status != 'avfardad' ORDER BY created_at DESC LIMIT 1",
        [h]
      );
      if (rows[0]) return { match: rows[0], reason: 'Identisk fakturafil (PDF/bild) är redan inläst.' };

      const attMatch = await this.pool.query(
        `SELECT i.*
         FROM invoice_attachments a
         JOIN invoices i ON i.id = a.invoice_id
         WHERE a.file_hash = $1 AND i.status != 'avfardad'
         ORDER BY i.created_at DESC
         LIMIT 1`,
        [h]
      );
      if (attMatch.rows[0]) return { match: attMatch.rows[0], reason: 'Identisk fakturafil (PDF/bild) är redan inläst.' };
    }

    const cleanOcr = String(ocr_number || '').replace(/\s+/g, '');
    if (cleanOcr.length >= 5) {
      const { rows } = await this.pool.query(
        "SELECT * FROM invoices WHERE REPLACE(ocr_number, ' ', '') = $1 AND status != 'avfardad' ORDER BY created_at DESC LIMIT 1",
        [cleanOcr]
      );
      if (rows[0]) return { match: rows[0], reason: `Samma OCR-nummer (${cleanOcr}) finns redan i systemet.` };
    }

    const cleanInv = String(invoice_number || '').trim();
    if (cleanInv.length >= 3 && /\d/.test(cleanInv)) {
      const { rows } = await this.pool.query(
        "SELECT * FROM invoices WHERE LOWER(TRIM(invoice_number)) = LOWER($1) AND status != 'avfardad' ORDER BY created_at DESC",
        [cleanInv]
      );
      for (const c of rows) {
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

    if (attachment_filename && amount != null) {
      const { rows } = await this.pool.query(
        "SELECT * FROM invoices WHERE LOWER(attachment_filename) = LOWER($1) AND amount = $2 AND status != 'avfardad' ORDER BY created_at DESC LIMIT 1",
        [attachment_filename, amount]
      );
      if (rows[0]) {
        return {
          match: rows[0],
          reason: `Faktura med samma bilaga (${attachment_filename}) och belopp finns redan.`,
        };
      }
    }

    return null;
  }

  async _addLog(invoiceId, action, actor, note) {
    const now = new Date().toISOString();
    await this.pool.query(
      'INSERT INTO audit_logs (id, invoice_id, action, actor_id, actor_name, actor_role, note, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        crypto.randomUUID(),
        invoiceId,
        action,
        actor?.id || 'system',
        actor?.name || 'System',
        actor?.role || 'system',
        note || '',
        now,
      ]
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

    await this.pool.query(
      `INSERT INTO invoices (
        id, gmail_message_id, source, sender_email, email_subject, email_received_at, email_snippet,
        supplier_name, invoice_number, invoice_date, due_date, amount, vat_amount, currency,
        ocr_number, payment_account, account_code, description,
        attachment_filename, attachment_path, attachment_mime,
        file_hash, duplicate_of_id, duplicate_reason,
        status, is_demo, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18,
        $19, $20, $21,
        $22, $23, $24,
        $25, $26, $27, $28
      )`,
      [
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
        now,
      ]
    );

    for (let idx = 0; idx < attachmentsInput.length; idx++) {
      const att = attachmentsInput[idx];
      await this.pool.query(
        `INSERT INTO invoice_attachments (id, invoice_id, filename, storage_path, mime_type, file_hash, sort_order, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          `att-${crypto.randomBytes(6).toString('hex')}`,
          id,
          att.filename || 'bilaga',
          att.storage_path,
          att.mime_type || 'application/octet-stream',
          att.file_hash || null,
          idx,
          now,
        ]
      );
    }

    await this._addLog(
      id,
      data.source === 'gmail' ? 'imported' : 'uploaded',
      actor,
      logNote || (data.source === 'gmail' ? 'Importerad från Gmail.' : 'Registrerad manuellt i systemet.')
    );
    return this.getInvoiceById(id);
  }

  async _syncPrimaryAttachment(invoiceId) {
    const { rows } = await this.pool.query(
      'SELECT * FROM invoice_attachments WHERE invoice_id = $1 ORDER BY sort_order ASC, created_at ASC LIMIT 1',
      [invoiceId]
    );
    const first = rows[0] || null;
    const now = new Date().toISOString();
    await this.pool.query(
      `UPDATE invoices
       SET attachment_filename = $1, attachment_path = $2, attachment_mime = $3, file_hash = $4, updated_at = $5
       WHERE id = $6`,
      [
        first ? first.filename : null,
        first ? first.storage_path : null,
        first ? first.mime_type : null,
        first ? first.file_hash : null,
        now,
        invoiceId,
      ]
    );
  }

  async getAttachmentById(invoiceId, attachmentId) {
    const { rows } = await this.pool.query(
      'SELECT * FROM invoice_attachments WHERE invoice_id = $1 AND id = $2',
      [invoiceId, attachmentId]
    );
    return rows[0] || null;
  }

  async addAttachments(invoiceId, items, actor) {
    const existing = await this.getInvoiceById(invoiceId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const startOrder = (existing.attachments || []).length;
    for (let i = 0; i < items.length; i++) {
      const att = items[i];
      await this.pool.query(
        `INSERT INTO invoice_attachments (id, invoice_id, filename, storage_path, mime_type, file_hash, sort_order, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          `att-${crypto.randomBytes(6).toString('hex')}`,
          invoiceId,
          att.filename || 'bilaga',
          att.storage_path,
          att.mime_type || 'application/octet-stream',
          att.file_hash || null,
          startOrder + i,
          now,
        ]
      );
    }
    await this._syncPrimaryAttachment(invoiceId);
    const names = items.map((a) => `"${a.filename}"`).join(', ');
    await this._addLog(invoiceId, 'attachment_added', actor, `Lade till bilaga: ${names}.`);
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
    for (let i = 0; i < finalOrder.length; i++) {
      await this.pool.query(
        'UPDATE invoice_attachments SET sort_order = $1 WHERE id = $2 AND invoice_id = $3',
        [i, finalOrder[i], invoiceId]
      );
    }
    await this._syncPrimaryAttachment(invoiceId);
    await this._addLog(invoiceId, 'attachments_reordered', actor, 'Ändrade ordning på bilagorna.');
    return this.getInvoiceById(invoiceId);
  }

  async deleteAttachment(invoiceId, attachmentId, actor) {
    const att = await this.getAttachmentById(invoiceId, attachmentId);
    if (!att) return null;
    await this.pool.query('DELETE FROM invoice_attachments WHERE id = $1 AND invoice_id = $2', [
      attachmentId,
      invoiceId,
    ]);
    const remaining = await this.pool.query(
      'SELECT id FROM invoice_attachments WHERE invoice_id = $1 ORDER BY sort_order ASC, created_at ASC',
      [invoiceId]
    );
    for (let i = 0; i < remaining.rows.length; i++) {
      await this.pool.query('UPDATE invoice_attachments SET sort_order = $1 WHERE id = $2', [
        i,
        remaining.rows[i].id,
      ]);
    }
    await this._syncPrimaryAttachment(invoiceId);
    await this._addLog(invoiceId, 'attachment_deleted', actor, `Tog bort bilagan "${att.filename}".`);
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
    let idx = 1;

    for (const key of editable) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        const nextVal = patch[key] === '' && (key === 'invoice_date' || key === 'due_date' || key === 'amount' || key === 'vat_amount')
          ? null
          : patch[key];
        if (existing[key] !== nextVal) {
          sets.push(`${key} = $${idx++}`);
          params.push(nextVal);
          changed.push(key);
        }
      }
    }
    if (sets.length === 0) return existing;
    const now = new Date().toISOString();
    sets.push(`updated_at = $${idx++}`);
    params.push(now, id);

    await this.pool.query(`UPDATE invoices SET ${sets.join(', ')} WHERE id = $${idx}`, params);
    await this._addLog(id, 'edited', actor, `Uppdaterade fakturauppgifter (${changed.join(', ')}).`);
    return this.getInvoiceById(id);
  }

  async approveInvoice(id, { comment = '', account_code }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextAccount = account_code !== undefined ? account_code : existing.account_code;
    await this.pool.query(
      `UPDATE invoices
       SET status = 'godkand', account_code = $1, approved_by_id = $2, approved_by_name = $3,
           approved_at = $4, approval_comment = $5, updated_at = $6
       WHERE id = $7`,
      [nextAccount, actor.id, actor.name, now, comment || null, now, id]
    );
    await this._addLog(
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
    await this.pool.query(
      `UPDATE invoices
       SET status = 'komplettering', approval_comment = $1,
           approved_by_id = NULL, approved_by_name = NULL, approved_at = NULL, updated_at = $2
       WHERE id = $3`,
      [comment || 'Komplettering begärd.', now, id]
    );
    await this._addLog(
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
    await this.pool.query("UPDATE invoices SET status = 'inkommen', updated_at = $1 WHERE id = $2", [now, id]);
    await this._addLog(id, 'reopened', actor, comment || 'Återöppnad för ny styrelsegranskning.');
    return this.getInvoiceById(id);
  }

  async dismissInvoice(id, { comment = '' }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    await this.pool.query("UPDATE invoices SET status = 'avfardad', updated_at = $1 WHERE id = $2", [now, id]);
    await this._addLog(id, 'dismissed', actor, comment || 'Avfärdad (ej leverantörsfaktura).');
    return this.getInvoiceById(id);
  }

  async updateApprover(id, approverUser, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const prevName = existing.approved_by_name || 'Okänd';
    await this.pool.query(
      'UPDATE invoices SET approved_by_id = $1, approved_by_name = $2, updated_at = $3 WHERE id = $4',
      [approverUser.id, approverUser.name, now, id]
    );
    await this._addLog(id, 'approver_changed', actor, `Ändrade attestant från ${prevName} till ${approverUser.name}.`);
    return this.getInvoiceById(id);
  }

  async markPaid(id, { paid_date, payment_voucher = '', comment = '', account_code }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const effectivePaidDate = paid_date || now.slice(0, 10);
    const nextAccount = account_code !== undefined ? account_code : existing.account_code;
    await this.pool.query(
      `UPDATE invoices
       SET status = 'betald', account_code = $1, paid_by_id = $2, paid_by_name = $3, paid_at = $4,
           paid_date = $5, payment_voucher = $6, payment_comment = $7, updated_at = $8
       WHERE id = $9`,
      [nextAccount, actor.id, actor.name, now, effectivePaidDate, payment_voucher || null, comment || null, now, id]
    );
    const details = [`datum ${effectivePaidDate}`];
    if (payment_voucher) details.push(`verifikation ${payment_voucher}`);
    if (comment) details.push(`"${comment}"`);
    await this._addLog(id, 'marked_paid', actor, `Markerad som skickad (${details.join(', ')}).`);
    return this.getInvoiceById(id);
  }

  async unmarkPaid(id, { comment = '' }, actor) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    await this.pool.query(
      `UPDATE invoices
       SET status = 'godkand', paid_by_id = NULL, paid_by_name = NULL, paid_at = NULL,
           paid_date = NULL, payment_voucher = NULL, payment_comment = NULL, updated_at = $1
       WHERE id = $2`,
      [now, id]
    );
    await this._addLog(id, 'unmarked_paid', actor, comment || 'Betalningsmarkering ångrad – åter under Klar för betalning.');
    return this.getInvoiceById(id);
  }

  async clearDemoInvoices() {
    const res = await this.pool.query('DELETE FROM invoices WHERE is_demo = 1');
    return res.rowCount || 0;
  }

  async deleteInvoice(id) {
    const existing = await this.getInvoiceById(id);
    if (!existing) return null;
    await this.pool.query('DELETE FROM invoices WHERE id = $1', [id]);
    return existing;
  }

  async getSetting(key) {
    const { rows } = await this.pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
    return rows[0] ? rows[0].value : null;
  }

  async setSetting(key, value) {
    await this.pool.query(
      'INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, String(value)]
    );
  }

  async getStats() {
    const { rows } = await this.pool.query(
      'SELECT status, COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::float AS total FROM invoices GROUP BY status'
    );
    const today = new Date().toISOString().slice(0, 10);
    const overdueRes = await this.pool.query(
      "SELECT COUNT(*)::int AS count FROM invoices WHERE status IN ('inkommen', 'komplettering', 'godkand') AND due_date IS NOT NULL AND due_date < $1",
      [today]
    );
    const demoRes = await this.pool.query('SELECT COUNT(*)::int AS count FROM invoices WHERE is_demo = 1');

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
      overdueCount: Number(overdueRes.rows[0].count),
      demoCount: Number(demoRes.rows[0].count),
      lastSyncAt,
      lastSyncSummary: lastSyncSummary ? JSON.parse(lastSyncSummary) : null,
    };
  }
}
