import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Download,
  ExternalLink,
  FileText,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, formatDateTime, STATUS_META } from '../api';
import type { Invoice, InvoiceStatus, User } from '../types';

interface Props {
  currentUser: User | null;
  onOpenInvoice: (id: string, status: InvoiceStatus) => void;
  onDeletedMany?: (count: number) => void;
}

type StatusFilter = 'alla_aktiva' | 'alla_inkl' | InvoiceStatus;
type SortKey = 'received' | 'supplier' | 'status' | 'account' | 'approver' | 'sent';

export function InvoiceListView({ currentUser, onOpenInvoice, onDeletedMany }: Props) {
  const [allInvoices, setAllInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('alla_aktiva');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('received');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const canDelete = currentUser?.role === 'admin' || currentUser?.role === 'styrelse';

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await api.listInvoices({ includeDismissed: true });
      setAllInvoices(rows);
      setSelectedIds((prev) => prev.filter((id) => rows.some((r) => r.id === id)));
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte hämta listan.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'received' || key === 'sent' ? 'desc' : 'asc');
    }
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allInvoices
      .filter((inv) => {
        if (statusFilter === 'alla_aktiva') {
          if (inv.status === 'avfardad') return false;
        } else if (statusFilter !== 'alla_inkl') {
          if (inv.status !== statusFilter) return false;
        }

        const receivedDay = (inv.email_received_at || inv.created_at || '').slice(0, 10);
        if (dateFrom && receivedDay && receivedDay < dateFrom) return false;
        if (dateTo && receivedDay && receivedDay > dateTo) return false;

        if (q) {
          const hay = [
            inv.supplier_name,
            inv.email_subject,
            inv.description,
            inv.sender_email,
            inv.account_code,
            inv.approved_by_name,
            inv.paid_by_name,
            inv.approval_comment,
            inv.payment_comment,
            inv.invoice_number,
            inv.ocr_number,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        let cmp = 0;
        switch (sortKey) {
          case 'received':
            cmp = (a.email_received_at || a.created_at || '').localeCompare(
              b.email_received_at || b.created_at || ''
            );
            break;
          case 'supplier':
            cmp = (a.email_subject || a.supplier_name || '').localeCompare(
              b.email_subject || b.supplier_name || '',
              'sv'
            );
            break;
          case 'status':
            cmp = a.status.localeCompare(b.status, 'sv');
            break;
          case 'account':
            cmp = (a.account_code || '').localeCompare(b.account_code || '', 'sv');
            break;
          case 'approver':
            cmp = (a.approved_by_name || '').localeCompare(b.approved_by_name || '', 'sv');
            break;
          case 'sent':
            cmp = (a.paid_at || a.paid_date || '').localeCompare(b.paid_at || b.paid_date || '');
            break;
        }
        return sortDir === 'asc' ? cmp : -cmp;
      });
  }, [allInvoices, search, statusFilter, dateFrom, dateTo, sortKey, sortDir]);

  const hasFilters = Boolean(search || dateFrom || dateTo || statusFilter !== 'alla_aktiva');

  const selectableFiltered = useMemo(
    () =>
      filtered.filter((inv) =>
        currentUser?.role === 'admin' ? true : inv.status !== 'betald'
      ),
    [filtered, currentUser]
  );

  const visibleSelectedIds = useMemo(
    () =>
      selectedIds.filter((id) => selectableFiltered.some((inv) => inv.id === id)),
    [selectedIds, selectableFiltered]
  );

  const allVisibleSelected =
    selectableFiltered.length > 0 && visibleSelectedIds.length === selectableFiltered.length;

  function toggleRow(id: string) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  }

  function toggleAllVisible() {
    if (allVisibleSelected) {
      const visibleSet = new Set(selectableFiltered.map((i) => i.id));
      setSelectedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
    } else {
      const next = new Set(selectedIds);
      for (const inv of selectableFiltered) next.add(inv.id);
      setSelectedIds(Array.from(next));
    }
  }

  async function handleBatchDelete() {
    if (visibleSelectedIds.length === 0) return;
    if (
      !window.confirm(
        `Vill du ta bort ${visibleSelectedIds.length} markerad(e) faktura(or) permanent?\n\nDetta raderar fakturorna och deras bilagor helt ur databasen och kan inte ångras.`
      )
    ) {
      return;
    }
    setDeleting(true);
    setError('');
    try {
      const res = await api.batchDeleteInvoices(visibleSelectedIds);
      setSelectedIds([]);
      await loadAll();
      onDeletedMany?.(res.deletedCount);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte ta bort markerade fakturor.');
    } finally {
      setDeleting(false);
    }
  }

  const exportUrl =
    statusFilter === 'alla_aktiva' || statusFilter === 'alla_inkl'
      ? '/api/invoices/export/csv'
      : `/api/invoices/export/csv?status=${encodeURIComponent(statusFilter)}`;

  function renderSortIcon(key: SortKey) {
    if (sortKey !== key) return <ArrowUpDown size={12} className="sort-icon-idle" />;
    return sortDir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />;
  }

  return (
    <section className="overview-shell">
      <div className="overview-header">
        <div>
          <h2>Fakturaöversikt</h2>
          <p className="muted small-text">
            Visar <strong>{filtered.length}</strong> av {allInvoices.length} fakturor · Klicka på en
            rad för att öppna fakturan i arbetsvyn.
          </p>
        </div>

        <a
          href={exportUrl}
          className="btn btn-secondary btn-sm"
          title="Exportera till Excel (CSV)"
        >
          <Download size={14} /> Exportera Excel / CSV
        </a>
      </div>

      {/* Filters */}
      <div className="overview-filters">
        <div className="search-box overview-search">
          <Search size={15} />
          <input
            type="search"
            placeholder="Sök ämne, avsändare, konto, attestant, kommentar..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <select
          className="overview-select"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
          aria-label="Filtrera på status"
        >
          <option value="alla_aktiva">Alla aktiva</option>
          <option value="inkommen">Nyinkomna</option>
          <option value="godkand">Attesterade</option>
          <option value="betald">Skickade</option>
          <option value="komplettering">Avvakta</option>
          <option value="avfardad">Avfärdade</option>
          <option value="alla_inkl">Alla (inkl. avfärdade)</option>
        </select>

        <div className="date-range-group">
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            title="Från datum"
            aria-label="Från datum"
          />
          <span className="muted">–</span>
          <input
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            title="Till datum"
            aria-label="Till datum"
          />
        </div>

        {hasFilters && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setSearch('');
              setStatusFilter('alla_aktiva');
              setDateFrom('');
              setDateTo('');
            }}
          >
            <X size={14} /> Rensa filter
          </button>
        )}
      </div>

      {error && <div className="alert-error">{error}</div>}

      {canDelete && visibleSelectedIds.length > 0 && (
        <div className="bulk-delete-bar">
          <span>
            <strong>{visibleSelectedIds.length}</strong> faktura(or) markerade
          </span>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={deleting}
              onClick={() => setSelectedIds([])}
            >
              Avmarkera
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={deleting}
              onClick={handleBatchDelete}
            >
              <Trash2 size={14} />{' '}
              {deleting ? 'Tar bort...' : `Ta bort markerade (${visibleSelectedIds.length})`}
            </button>
          </div>
        </div>
      )}

      {/* Table */}
      <div className="overview-table-wrap">
        {loading ? (
          <div className="empty-list">Laddar fakturaöversikt...</div>
        ) : filtered.length === 0 ? (
          <div className="empty-list">
            <FileText size={28} />
            <strong>Inga fakturor matchar ditt filter</strong>
            <span className="muted small-text">Prova att ändra sökord, datum eller statusfilter.</span>
          </div>
        ) : (
          <table className="overview-table">
            <thead>
              <tr>
                {canDelete && (
                  <th style={{ width: 38 }}>
                    <input
                      type="checkbox"
                      className="table-checkbox"
                      checked={allVisibleSelected}
                      disabled={selectableFiltered.length === 0}
                      onChange={toggleAllVisible}
                      aria-label="Markera alla fakturor"
                      title="Markera alla"
                    />
                  </th>
                )}
                <th>
                  <button type="button" className="th-sort" onClick={() => toggleSort('received')}>
                    Mottagen {renderSortIcon('received')}
                  </button>
                </th>
                <th>
                  <button type="button" className="th-sort" onClick={() => toggleSort('supplier')}>
                    Faktura / Avsändare {renderSortIcon('supplier')}
                  </button>
                </th>
                <th>
                  <button type="button" className="th-sort" onClick={() => toggleSort('status')}>
                    Status {renderSortIcon('status')}
                  </button>
                </th>
                <th>
                  <button type="button" className="th-sort" onClick={() => toggleSort('account')}>
                    Konto {renderSortIcon('account')}
                  </button>
                </th>
                <th>
                  <button type="button" className="th-sort" onClick={() => toggleSort('approver')}>
                    Attesterad av {renderSortIcon('approver')}
                  </button>
                </th>
                <th>
                  <button type="button" className="th-sort" onClick={() => toggleSort('sent')}>
                    Skickad {renderSortIcon('sent')}
                  </button>
                </th>
                <th>Kommentar</th>
                <th style={{ width: 70 }}>Underlag</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((inv) => {
                const meta = STATUS_META[inv.status];
                const commentText = inv.payment_comment || inv.approval_comment || '';
                const hasBatchPdf = inv.payment_voucher?.startsWith('betalningsunderlag-');
                const rowSelectable =
                  canDelete && (currentUser?.role === 'admin' || inv.status !== 'betald');
                const isChecked = selectedIds.includes(inv.id);
                return (
                  <tr
                    key={inv.id}
                    className={`overview-row status-accent-${inv.status} ${isChecked ? 'overview-row-checked' : ''}`}
                    onClick={() => onOpenInvoice(inv.id, inv.status)}
                  >
                    {canDelete && (
                      <td onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          className="table-checkbox"
                          checked={isChecked}
                          disabled={!rowSelectable}
                          onChange={() => toggleRow(inv.id)}
                          aria-label={`Markera ${inv.email_subject || inv.supplier_name}`}
                        />
                      </td>
                    )}
                    <td className="tabular muted nowrap">
                      {formatDateTime(inv.email_received_at || inv.created_at)}
                    </td>
                    <td>
                      <div className="overview-title">
                        {inv.email_subject || inv.description || inv.supplier_name}
                      </div>
                      {inv.supplier_name &&
                        inv.supplier_name !== (inv.email_subject || inv.description) && (
                          <div className="muted small-text">{inv.supplier_name}</div>
                        )}
                    </td>
                    <td className="nowrap">
                      <span className={`status-pill sm tone-${meta.tone}`}>{meta.shortLabel}</span>
                    </td>
                    <td>{inv.account_code || <span className="muted">–</span>}</td>
                    <td>
                      {inv.approved_by_name ? (
                        <>
                          <div className="batch-cell-approver">{inv.approved_by_name}</div>
                          <div className="muted small-text tabular">
                            {formatDateTime(inv.approved_at)}
                          </div>
                        </>
                      ) : (
                        <span className="muted">–</span>
                      )}
                    </td>
                    <td>
                      {inv.paid_by_name || inv.paid_date ? (
                        <>
                          <div className="tabular" style={{ fontWeight: 600 }}>
                            {inv.paid_date || formatDateTime(inv.paid_at)}
                          </div>
                          {inv.paid_by_name && (
                            <div className="muted small-text">{inv.paid_by_name}</div>
                          )}
                        </>
                      ) : (
                        <span className="muted">–</span>
                      )}
                    </td>
                    <td className="overview-comment" title={commentText}>
                      {commentText || <span className="muted">–</span>}
                    </td>
                    <td onClick={(e) => e.stopPropagation()} className="nowrap">
                      <div className="btn-row" style={{ gap: 4 }}>
                        {inv.attachment_path && (
                          <a
                            href={`/api/invoices/${inv.id}/attachment`}
                            target="_blank"
                            rel="noreferrer"
                            className="icon-btn-table"
                            title="Öppna faktura-PDF"
                          >
                            <ExternalLink size={14} />
                          </a>
                        )}
                        {hasBatchPdf && (
                          <a
                            href={`/api/batches/${inv.payment_voucher}`}
                            target="_blank"
                            rel="noreferrer"
                            className="icon-btn-table"
                            title="Öppna samlings-PDF"
                          >
                            <FileText size={14} />
                          </a>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
