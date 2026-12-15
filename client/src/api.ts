import type { Invoice, Stats, SyncSummary, User, UserRole } from './types';

let onUnauthorizedCallback: (() => void) | null = null;

export function setOnUnauthorized(cb: (() => void) | null) {
  onUnauthorizedCallback = cb;
}

export class DuplicateInvoiceError extends Error {
  reason: string;
  existing: {
    id: string;
    supplier_name: string;
    email_subject: string;
    status: Invoice['status'];
    created_at: string;
    invoice_number?: string;
    ocr_number?: string;
  };
  constructor(data: {
    error?: string;
    reason: string;
    existing: DuplicateInvoiceError['existing'];
  }) {
    super(data.error || data.reason);
    this.reason = data.reason;
    this.existing = data.existing;
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (!(init.body instanceof FormData) && init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { ...init, headers, credentials: 'include' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      onUnauthorizedCallback?.();
    }
    if (res.status === 409 && data.duplicate && data.existing) {
      throw new DuplicateInvoiceError(data);
    }
    throw new Error(data.error || `Fel vid anrop (${res.status})`);
  }
  return data as T;
}

export const api = {
  getMe: () => request<{ user: User | null }>('/api/auth/me'),
  listLoginUsers: () => request<User[]>('/api/auth/users'),
  listUsers: () => request<User[]>('/api/users'),
  loginUser: (user_id: string, password = '') =>
    request<{ ok: boolean; user: User }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ user_id, password }),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  createUser: (payload: {
    name: string;
    email: string;
    role: UserRole;
    title: string;
    organization: string;
    password?: string;
  }) => request<User>('/api/users', { method: 'POST', body: JSON.stringify(payload) }),
  updateUser: (
    id: string,
    payload: {
      name?: string;
      email?: string;
      role?: UserRole;
      title?: string;
      organization?: string;
      password?: string;
      clear_password?: boolean;
    }
  ) => request<User>(`/api/users/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteUser: (id: string) => request<{ ok: boolean }>(`/api/users/${id}`, { method: 'DELETE' }),

  getStats: () => request<Stats>('/api/stats'),

  listInvoices: (params: { status?: string; search?: string; includeDismissed?: boolean } = {}) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.search) qs.set('search', params.search);
    if (params.includeDismissed) qs.set('includeDismissed', 'true');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<Invoice[]>(`/api/invoices${suffix}`);
  },

  getInvoice: (id: string) => request<Invoice>(`/api/invoices/${id}`),

  updateInvoice: (id: string, patch: Partial<Invoice>) =>
    request<Invoice>(`/api/invoices/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  uploadInvoice: (formData: FormData) =>
    request<Invoice>('/api/invoices/upload', { method: 'POST', body: formData }),

  addAttachments: (invoiceId: string, formData: FormData) =>
    request<Invoice>(`/api/invoices/${invoiceId}/attachments`, { method: 'POST', body: formData }),

  reorderAttachments: (invoiceId: string, attachment_ids: string[]) =>
    request<Invoice>(`/api/invoices/${invoiceId}/attachments/reorder`, {
      method: 'PUT',
      body: JSON.stringify({ attachment_ids }),
    }),

  deleteAttachment: (invoiceId: string, attachmentId: string) =>
    request<Invoice>(`/api/invoices/${invoiceId}/attachments/${attachmentId}`, {
      method: 'DELETE',
    }),

  approveInvoice: (id: string, payload: { comment?: string; account_code?: string }) =>
    request<Invoice>(`/api/invoices/${id}/approve`, { method: 'POST', body: JSON.stringify(payload) }),

  updateApprover: (id: string, approver_id: string) =>
    request<Invoice>(`/api/invoices/${id}/approver`, {
      method: 'PATCH',
      body: JSON.stringify({ approver_id }),
    }),

  requestRevision: (id: string, payload: { comment?: string }) =>
    request<Invoice>(`/api/invoices/${id}/revision`, { method: 'POST', body: JSON.stringify(payload) }),

  reopenInvoice: (id: string, payload: { comment?: string } = {}) =>
    request<Invoice>(`/api/invoices/${id}/reopen`, { method: 'POST', body: JSON.stringify(payload) }),

  dismissInvoice: (id: string, payload: { comment?: string } = {}) =>
    request<Invoice>(`/api/invoices/${id}/dismiss`, { method: 'POST', body: JSON.stringify(payload) }),

  deleteInvoice: (id: string) =>
    request<{ ok: boolean; id: string }>(`/api/invoices/${id}`, { method: 'DELETE' }),

  batchDeleteInvoices: (invoice_ids: string[]) =>
    request<{ ok: boolean; deletedCount: number }>('/api/invoices/batch/delete', {
      method: 'POST',
      body: JSON.stringify({ invoice_ids }),
    }),

  markPaid: (
    id: string,
    payload: { paid_date?: string; payment_voucher?: string; comment?: string; account_code?: string }
  ) =>
    request<Invoice>(`/api/invoices/${id}/mark-paid`, { method: 'POST', body: JSON.stringify(payload) }),

  unmarkPaid: (id: string, payload: { comment?: string } = {}) =>
    request<Invoice>(`/api/invoices/${id}/unmark-paid`, { method: 'POST', body: JSON.stringify(payload) }),

  syncGmail: (options: { includeAllInbox?: boolean; forceMessageIds?: string[] } = {}) =>
    request<SyncSummary & { imported: Invoice[] }>('/api/sync/gmail', {
      method: 'POST',
      body: JSON.stringify(options),
    }),

  markGmailExcluded: (gmail_message_id: string) =>
    request<{ ok: boolean }>('/api/sync/gmail/mark-excluded', {
      method: 'POST',
      body: JSON.stringify({ gmail_message_id }),
    }),

  getPaymentConfig: () => request<{ recipientEmail: string }>('/api/payment-config'),

  sendPaymentBatch: (payload: {
    invoice_ids: string[];
    recipient_email: string;
    note?: string;
  }) =>
    request<{
      ok: boolean;
      sentTo: string;
      count: number;
      pageCount: number;
      pdfFilename: string;
      pdfUrl: string;
      invoices: Invoice[];
    }>('/api/invoices/batch/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  previewPaymentBatchPdf: async (payload: {
    invoice_ids: string[];
    recipient_email: string;
    note?: string;
  }): Promise<Blob> => {
    const res = await fetch('/api/invoices/batch/preview-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Kunde inte skapa förhandsgranskning (${res.status})`);
    }
    return res.blob();
  },
};

export function formatCurrency(amount: number | null | undefined, currency = 'SEK'): string {
  if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return '–';
  return (
    new Intl.NumberFormat('sv-SE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Number(amount)) +
    ' ' +
    (currency === 'SEK' ? 'kr' : currency)
  );
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '–';
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function isOverdue(inv: Invoice): boolean {
  if (!inv.due_date) return false;
  if (inv.status === 'betald' || inv.status === 'avfardad') return false;
  return inv.due_date < new Date().toISOString().slice(0, 10);
}

export const ROLE_LABELS: Record<UserRole, string> = {
  styrelse: 'Styrelsen',
  redovisningsbyra: 'Redovisningsbyrå',
  admin: 'Administratör',
};

export const STATUS_META: Record<
  Invoice['status'],
  { label: string; shortLabel: string; tone: 'blue' | 'amber' | 'rose' | 'emerald' | 'slate' | 'muted' }
> = {
  inkommen: { label: 'Nyinkommen', shortLabel: 'Nyinkommen', tone: 'blue' },
  komplettering: { label: 'Avvakta', shortLabel: 'Avvakta', tone: 'amber' },
  godkand: { label: 'Attesterad', shortLabel: 'Attesterad', tone: 'emerald' },
  betald: { label: 'Skickad', shortLabel: 'Skickad', tone: 'slate' },
  avfardad: { label: 'Avfärdad faktura', shortLabel: 'Avfärdad', tone: 'rose' },
};

export const SUGGESTED_ACCOUNTS = [
  '5010 – Lokalhyra',
  '5020 – El för lokaler',
  '5030 – Värme och vatten',
  '5060 – Städning och renhållning',
  '5410 – Förbrukningsinventarier',
  '5460 – Underhåll inventarier & instrument',
  '5480 – Kyrklig utsmyckning & blommor',
  '6110 – Kontorsmaterial',
  '6212 – Mobiltelefon & bredband',
  '6530 – Redovisningstjänster',
  '6990 – Övriga externa församlingskostnader',
];
