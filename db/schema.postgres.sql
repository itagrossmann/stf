-- PostgreSQL / Supabase schema för St Peters Församling – Leverantörsfakturasystem (Steg 1)

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('styrelse', 'redovisningsbyra', 'admin')),
  title TEXT NOT NULL DEFAULT '',
  organization TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
  amount DOUBLE PRECISION,
  vat_amount DOUBLE PRECISION,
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
  status TEXT NOT NULL DEFAULT 'inkommen' CHECK (status IN ('inkommen', 'komplettering', 'godkand', 'betald', 'avfardad')),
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

CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
CREATE INDEX IF NOT EXISTS idx_invoices_due_date ON invoices(due_date);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_invoice ON audit_logs(invoice_id);

CREATE TABLE IF NOT EXISTS invoice_attachments (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  file_hash TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invoice_attachments_invoice ON invoice_attachments(invoice_id, sort_order);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
