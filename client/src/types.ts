export type UserRole = 'styrelse' | 'redovisningsbyra' | 'admin';

export interface User {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  title: string;
  organization: string;
  has_password?: boolean;
}

export type InvoiceStatus = 'inkommen' | 'komplettering' | 'godkand' | 'betald' | 'avfardad';

export interface AuditLog {
  id: string;
  invoice_id: string;
  action: string;
  actor_id: string;
  actor_name: string;
  actor_role: string;
  note: string;
  created_at: string;
}

export interface BatchInvoiceItem {
  id: string;
  supplier_name: string;
  email_subject: string;
  description: string;
  account_code: string;
  approved_by_name: string | null;
  approved_at: string | null;
  approval_comment: string | null;
}

export interface InvoiceAttachment {
  id: string;
  invoice_id: string;
  filename: string;
  storage_path: string;
  mime_type: string;
  file_hash?: string | null;
  sort_order: number;
  created_at: string;
}

export interface Invoice {
  id: string;
  gmail_message_id: string | null;
  source: 'gmail' | 'manual';
  sender_email: string;
  email_subject: string;
  email_received_at: string | null;
  email_snippet: string;
  supplier_name: string;
  invoice_number: string;
  invoice_date: string | null;
  due_date: string | null;
  amount: number | null;
  vat_amount: number | null;
  currency: string;
  ocr_number: string;
  payment_account: string;
  account_code: string;
  description: string;
  attachment_filename: string | null;
  attachment_path: string | null;
  attachment_mime: string | null;
  attachment_count?: number;
  attachments?: InvoiceAttachment[];
  file_hash?: string | null;
  duplicate_of_id?: string | null;
  duplicate_reason?: string | null;
  status: InvoiceStatus;
  approved_by_id: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  approval_comment: string | null;
  paid_by_id: string | null;
  paid_by_name: string | null;
  paid_at: string | null;
  paid_date: string | null;
  payment_voucher: string | null;
  payment_comment: string | null;
  is_demo: number;
  created_at: string;
  updated_at: string;
  audit_logs?: AuditLog[];
  batch_invoices?: BatchInvoiceItem[];
}

export interface SyncDuplicateItem {
  gmailMessageId: string;
  subject: string;
  sender: string;
  receivedAt: string;
  attachmentFilename: string | null;
  reason: string;
  existingId: string;
  existingSubject: string;
  existingSupplier: string;
  existingStatus: InvoiceStatus;
  existingCreatedAt: string;
}

export interface SyncSummary {
  mode: string;
  inboxEmail: string;
  processedLabel?: string;
  excludedLabel?: string;
  checkedCount: number;
  importedCount: number;
  movedCount?: number;
  movedExcludedCount?: number;
  duplicateCount?: number;
  skippedExisting: number;
  skippedNonInvoice: number;
  syncedAt: string;
  duplicates?: SyncDuplicateItem[];
}

export interface Stats {
  byStatus: Record<InvoiceStatus, { count: number; total: number }>;
  overdueCount: number;
  demoCount: number;
  lastSyncAt: string | null;
  lastSyncSummary: SyncSummary | null;
  inboxEmail: string;
  organization: string;
  storageDriver: string;
  gmailSyncMode: string;
}
