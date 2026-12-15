import {
  AlertTriangle,
  Archive,
  ChevronLeft,
  ChevronRight,
  Check,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  FileText,
  GripVertical,
  History,
  Mail,
  MoreVertical,
  Paperclip,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Undo2,
} from 'lucide-react';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { api, formatDateTime, SUGGESTED_ACCOUNTS } from '../api';
import type { Invoice, InvoiceAttachment, User } from '../types';

interface Props {
  invoice: Invoice;
  currentUser: User;
  users: User[];
  onUpdated: (inv: Invoice) => void;
  onDeleted?: (id: string) => void;
  onSelectInvoice?: (id: string) => void;
  onOpenUserSwitch: () => void;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function InvoiceDetail({
  invoice,
  currentUser,
  users,
  onUpdated,
  onDeleted,
  onSelectInvoice,
  onOpenUserSwitch,
}: Props) {
  const [detailTab, setDetailTab] = useState<'pdf' | 'log'>('pdf');
  const [showAttestedMenu, setShowAttestedMenu] = useState(false);
  const attestedMenuRef = useRef<HTMLDivElement | null>(null);
  const addAttInputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [activeAttachmentId, setActiveAttachmentId] = useState<string | null>(null);
  const [draggedAttId, setDraggedAttId] = useState<string | null>(null);
  const [dragOverAttId, setDragOverAttId] = useState<string | null>(null);

  // Shared Konto & Kommentar inputs
  const [accountCode, setAccountCode] = useState(invoice.account_code || '');
  const [comment, setComment] = useState(invoice.approval_comment || '');

  const attachments: InvoiceAttachment[] =
    invoice.attachments && invoice.attachments.length > 0
      ? invoice.attachments
      : invoice.attachment_path
      ? [
          {
            id: '__legacy__',
            invoice_id: invoice.id,
            filename: invoice.attachment_filename || 'Fakturabilaga',
            storage_path: invoice.attachment_path,
            mime_type: invoice.attachment_mime || 'application/octet-stream',
            sort_order: 0,
            created_at: invoice.created_at,
          },
        ]
      : [];

  useEffect(() => {
    setDetailTab('pdf');
    setShowAttestedMenu(false);
    setError('');
    setAccountCode(invoice.account_code || '');
    setComment(invoice.status === 'godkand' ? invoice.approval_comment || '' : '');
    setActiveAttachmentId((prev) => {
      if (prev && attachments.some((a) => a.id === prev)) return prev;
      return attachments[0]?.id ?? null;
    });
  }, [invoice.id, invoice.updated_at, invoice.status, invoice.account_code, invoice.approval_comment]);

  useEffect(() => {
    setActiveAttachmentId(attachments[0]?.id ?? null);
  }, [invoice.id]);

  useEffect(() => {
    if (!showAttestedMenu) return;
    function handleOutside(e: MouseEvent) {
      if (attestedMenuRef.current && !attestedMenuRef.current.contains(e.target as Node)) {
        setShowAttestedMenu(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [showAttestedMenu]);

  const canApprove = currentUser.role === 'styrelse' || currentUser.role === 'admin';
  const canMarkPaid = currentUser.role === 'redovisningsbyra' || currentUser.role === 'admin';
  const eligibleApprovers = users.filter((u) => u.role === 'styrelse' || u.role === 'admin');

  const activeAttachment =
    attachments.find((a) => a.id === activeAttachmentId) || attachments[0] || null;
  const attachmentUrl = activeAttachment
    ? activeAttachment.id === '__legacy__'
      ? `/api/invoices/${invoice.id}/attachment`
      : `/api/invoices/${invoice.id}/attachments/${activeAttachment.id}`
    : null;
  const isPdf =
    activeAttachment?.mime_type?.includes('pdf') ||
    activeAttachment?.filename?.toLowerCase().endsWith('.pdf');
  const isImage = activeAttachment?.mime_type?.startsWith('image/');

  async function handleMoveAttachment(index: number, delta: -1 | 1) {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= attachments.length) return;
    const next = [...attachments];
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved);
    await runAction(() =>
      api.reorderAttachments(
        invoice.id,
        next.map((a) => a.id)
      )
    );
  }

  async function handleDropAttachment(targetId: string) {
    if (!draggedAttId || draggedAttId === targetId) {
      setDraggedAttId(null);
      setDragOverAttId(null);
      return;
    }
    const fromIdx = attachments.findIndex((a) => a.id === draggedAttId);
    const toIdx = attachments.findIndex((a) => a.id === targetId);
    setDraggedAttId(null);
    setDragOverAttId(null);
    if (fromIdx === -1 || toIdx === -1) return;
    const next = [...attachments];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    await runAction(() =>
      api.reorderAttachments(
        invoice.id,
        next.map((a) => a.id)
      )
    );
  }

  async function handleDeleteAttachment(att: InvoiceAttachment) {
    if (att.id === '__legacy__') return;
    if (
      !window.confirm(
        `Vill du ta bort bilagan "${att.filename}" från denna faktura?\n\nFilen tas bort permanent och inkluderas inte i samlings-PDF:en.`
      )
    ) {
      return;
    }
    const remaining = attachments.filter((a) => a.id !== att.id);
    if (activeAttachment?.id === att.id) {
      setActiveAttachmentId(remaining[0]?.id ?? null);
    }
    await runAction(() => api.deleteAttachment(invoice.id, att.id));
  }

  async function handleAddAttachments(e: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    if (!picked.length) return;
    const fd = new FormData();
    for (const file of picked) {
      fd.append('files', file);
    }
    setBusy(true);
    setError('');
    try {
      const updated = await api.addAttachments(invoice.id, fd);
      onUpdated(updated);
      const newest = updated.attachments?.[updated.attachments.length - 1];
      if (newest) setActiveAttachmentId(newest.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte lägga till bilaga.');
    } finally {
      setBusy(false);
    }
  }

  async function runAction(fn: () => Promise<Invoice>) {
    setBusy(true);
    setError('');
    try {
      const updated = await fn();
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Åtgärden misslyckades.');
    } finally {
      setBusy(false);
    }
  }

  async function handleHardDelete() {
    if (
      !window.confirm(
        `Vill du ta bort fakturan "${invoice.email_subject || invoice.supplier_name}" permanent?\n\nDetta raderar fakturan och bilagan helt ur databasen och kan inte ångras.`
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api.deleteInvoice(invoice.id);
      onDeleted?.(invoice.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte ta bort fakturan.');
    } finally {
      setBusy(false);
    }
  }

  const viewControls = (
    <div className="inline-view-controls">
      {attachmentUrl && (
        <a
          href={attachmentUrl}
          target="_blank"
          rel="noreferrer"
          className="btn btn-ghost btn-sm"
        >
          <ExternalLink size={14} /> Öppna
        </a>
      )}
      <button
        type="button"
        className={`detail-tab-btn ${detailTab === 'pdf' ? 'active' : ''}`}
        onClick={() => setDetailTab('pdf')}
      >
        <FileText size={15} /> Fakturaunderlag
      </button>
      <button
        type="button"
        className={`detail-tab-btn ${detailTab === 'log' ? 'active' : ''}`}
        onClick={() => setDetailTab('log')}
      >
        <History size={15} /> Information
      </button>
    </div>
  );

  return (
    <div className="detail-shell">
      {error && <div className="alert-error">{error}</div>}

      {invoice.duplicate_reason && (
        <div className="duplicate-warning-box">
          <div className="duplicate-warning-head" style={{ justifyContent: 'space-between', width: '100%' }}>
            <div style={{ display: 'flex', gap: 9, alignItems: 'flex-start' }}>
              <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: 1 }} />
              <div>
                <strong>Dubblettvarning</strong>
                <p>{invoice.duplicate_reason}</p>
              </div>
            </div>
            {invoice.duplicate_of_id && onSelectInvoice && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => onSelectInvoice(invoice.duplicate_of_id!)}
              >
                Visa ursprungsfaktura
              </button>
            )}
          </div>
        </div>
      )}

      {/* Nyinkommen / Avvakta */}
      {(invoice.status === 'inkommen' || invoice.status === 'komplettering') && (
        <div
          className={`action-panel ${
            invoice.status === 'komplettering' ? 'action-hold' : 'action-board'
          }`}
        >
          {invoice.status === 'komplettering' && invoice.approval_comment && (
            <div className="action-panel-head">
              <AlertTriangle size={17} />
              <div>
                <strong>Avvakta</strong>
                <span>{invoice.approval_comment}</span>
              </div>
            </div>
          )}

          {canApprove ? (
            <div className="action-form">
              <div className="action-top-row">
                <div className="action-buttons">
                  <button
                    className="btn btn-approve"
                    disabled={busy}
                    onClick={() =>
                      runAction(() =>
                        api.approveInvoice(invoice.id, {
                          comment: comment.trim(),
                          account_code: accountCode.trim(),
                        })
                      )
                    }
                  >
                    <CheckCircle2 size={16} /> Attestera
                  </button>
                  {invoice.status === 'inkommen' && (
                    <button
                      className="btn btn-hold"
                      disabled={busy}
                      onClick={() =>
                        runAction(() =>
                          api.requestRevision(invoice.id, {
                            comment: comment.trim() || 'Satt som Avvakta.',
                          })
                        )
                      }
                    >
                      <AlertTriangle size={15} /> Avvakta
                    </button>
                  )}
                  <button
                    className="btn btn-danger"
                    disabled={busy}
                    onClick={() =>
                      runAction(() =>
                        api.dismissInvoice(invoice.id, {
                          comment: comment.trim() || 'Avfärdad faktura.',
                        })
                      )
                    }
                  >
                    <Archive size={15} /> Avfärda
                  </button>
                  <button
                    className="btn btn-ghost danger-hover"
                    disabled={busy}
                    onClick={handleHardDelete}
                    title="Radera fakturan permanent ur systemet"
                  >
                    <Trash2 size={15} /> Ta bort
                  </button>
                </div>
                {viewControls}
              </div>

              <div className="action-inputs-row">
                <label>
                  <span>Konto / kostnadsställe</span>
                  <input
                    type="text"
                    list="suggested-accounts-approve"
                    placeholder="t.ex. 5020 – El för lokaler"
                    value={accountCode}
                    onChange={(e) => setAccountCode(e.target.value)}
                  />
                  <datalist id="suggested-accounts-approve">
                    {SUGGESTED_ACCOUNTS.map((acc) => (
                      <option key={acc} value={acc} />
                    ))}
                  </datalist>
                </label>
                <label className="grow">
                  <span>Attestkommentar (valfritt)</span>
                  <input
                    type="text"
                    placeholder="t.ex. Stämmer med avtal, godkänd för betalning"
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                  />
                </label>
              </div>
            </div>
          ) : (
            <div className="action-top-row">
              <div className="role-notice" style={{ flex: 1 }}>
                <span>
                  Du är inloggad som <strong>{currentUser.name}</strong>. Denna faktura väntar på
                  attest av styrelsen.
                </span>
                <button className="btn btn-secondary btn-sm" onClick={onOpenUserSwitch}>
                  Byt användare
                </button>
              </div>
              {viewControls}
            </div>
          )}
        </div>
      )}

      {/* Attesterad (kompakt rad med attestant + 3-punktsmeny i övre högra hörnet) */}
      {invoice.status === 'godkand' && (
        <div className="action-panel action-payment">
          <div className="action-form">
            <div className="action-top-row">
              <div className="approver-strip">
                <ShieldCheck size={15} />
                <span>Attesterad av</span>
                {canApprove && eligibleApprovers.length > 0 ? (
                  <select
                    className="approver-select"
                    disabled={busy}
                    value={invoice.approved_by_id || ''}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      if (nextId && nextId !== invoice.approved_by_id) {
                        runAction(() => api.updateApprover(invoice.id, nextId));
                      }
                    }}
                  >
                    {!eligibleApprovers.some((u) => u.id === invoice.approved_by_id) &&
                      invoice.approved_by_name && (
                        <option value={invoice.approved_by_id || ''}>
                          {invoice.approved_by_name}
                        </option>
                      )}
                    {eligibleApprovers.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <strong>{invoice.approved_by_name || '–'}</strong>
                )}
                <span className="muted tabular">· {formatDateTime(invoice.approved_at)}</span>
              </div>

              <div className="kpi-top-right" ref={attestedMenuRef}>
                <button
                  type="button"
                  className={`kpi-menu-btn ${showAttestedMenu ? 'open' : ''}`}
                  aria-label="Fler åtgärder"
                  aria-expanded={showAttestedMenu}
                  onClick={() => setShowAttestedMenu((v) => !v)}
                >
                  <MoreVertical size={17} />
                </button>
                {showAttestedMenu && (
                  <div className="kpi-dropdown detail-dropdown" role="menu">
                    {canMarkPaid && (
                      <button
                        type="button"
                        role="menuitem"
                        className="kpi-dropdown-item"
                        disabled={busy}
                        onClick={() => {
                          setShowAttestedMenu(false);
                          runAction(() =>
                            api.markPaid(invoice.id, {
                              paid_date: new Date().toISOString().slice(0, 10),
                              comment: comment.trim(),
                              account_code: accountCode.trim(),
                            })
                          );
                        }}
                      >
                        <CheckCircle2 size={14} />
                        <span>Markera som skickad</span>
                      </button>
                    )}
                    {canApprove && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          className="kpi-dropdown-item item-hold"
                          disabled={busy}
                          onClick={() => {
                            setShowAttestedMenu(false);
                            runAction(() =>
                              api.requestRevision(invoice.id, {
                                comment: comment.trim() || 'Satt som Avvakta.',
                              })
                            );
                          }}
                        >
                          <AlertTriangle size={14} />
                          <span>Avvakta</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="kpi-dropdown-item item-danger"
                          disabled={busy}
                          onClick={() => {
                            setShowAttestedMenu(false);
                            runAction(() =>
                              api.dismissInvoice(invoice.id, {
                                comment: comment.trim() || 'Avfärdad faktura.',
                              })
                            );
                          }}
                        >
                          <Archive size={14} />
                          <span>Avfärda</span>
                        </button>
                      </>
                    )}

                    <div className="dropdown-divider" />

                    {attachmentUrl && (
                      <a
                        href={attachmentUrl}
                        target="_blank"
                        rel="noreferrer"
                        role="menuitem"
                        className="kpi-dropdown-item"
                        onClick={() => setShowAttestedMenu(false)}
                      >
                        <ExternalLink size={14} />
                        <span>Öppna</span>
                      </a>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className="kpi-dropdown-item"
                      onClick={() => {
                        setDetailTab('pdf');
                        setShowAttestedMenu(false);
                      }}
                    >
                      <FileText size={14} />
                      <span style={{ flex: 1 }}>Fakturaunderlag</span>
                      {detailTab === 'pdf' && <Check size={14} />}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="kpi-dropdown-item"
                      onClick={() => {
                        setDetailTab('log');
                        setShowAttestedMenu(false);
                      }}
                    >
                      <History size={14} />
                      <span style={{ flex: 1 }}>Information</span>
                      {detailTab === 'log' && <Check size={14} />}
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="action-inputs-row">
              <label>
                <span>Konto / kostnadsställe</span>
                <input
                  type="text"
                  list="suggested-accounts-attested"
                  placeholder="t.ex. 5020 – El för lokaler"
                  value={accountCode}
                  onChange={(e) => setAccountCode(e.target.value)}
                  onBlur={() => {
                    if (accountCode.trim() !== (invoice.account_code || '')) {
                      runAction(() => api.updateInvoice(invoice.id, { account_code: accountCode.trim() }));
                    }
                  }}
                />
                <datalist id="suggested-accounts-attested">
                  {SUGGESTED_ACCOUNTS.map((acc) => (
                    <option key={acc} value={acc} />
                  ))}
                </datalist>
              </label>
              <label className="grow">
                <span>Attestkommentar (valfritt)</span>
                <input
                  type="text"
                  placeholder="t.ex. Stämmer med avtal, godkänd för betalning"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                />
              </label>
            </div>
          </div>
        </div>
      )}

      {/* Skickad */}
      {invoice.status === 'betald' && (
        <div className="action-panel action-paid">
          <div className="action-top-row">
            <div className="muted small-text" style={{ flex: 1 }}>
              Skickad av <strong>{invoice.paid_by_name || '–'}</strong> ({formatDateTime(invoice.paid_at)})
              {invoice.payment_comment ? ` · ${invoice.payment_comment}` : ''}
            </div>
            <div className="btn-row">
              {invoice.payment_voucher?.startsWith('betalningsunderlag-') && (
                <a
                  href={`/api/batches/${invoice.payment_voucher}`}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-secondary btn-sm"
                >
                  <FileText size={14} /> Samlings-PDF
                </a>
              )}
              {canMarkPaid && (
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  onClick={() => runAction(() => api.unmarkPaid(invoice.id))}
                  title="Ångra markering"
                >
                  <Undo2 size={14} /> Ångra
                </button>
              )}
            </div>
          </div>

          {invoice.batch_invoices && invoice.batch_invoices.length > 0 ? (
            <div className="batch-summary-box">
              <div className="batch-summary-title">
                Sammanställning – Fakturor i denna batch ({invoice.batch_invoices.length} st)
              </div>
              <table className="batch-summary-table">
                <thead>
                  <tr>
                    <th>Nr</th>
                    <th>Faktura / Avsändare</th>
                    <th>Konto</th>
                    <th>Attesterad av</th>
                  </tr>
                </thead>
                <tbody>
                  {invoice.batch_invoices.map((item, idx) => (
                    <tr
                      key={item.id}
                      className={`${item.id === invoice.id ? 'current' : ''} ${
                        onSelectInvoice && item.id !== invoice.id ? 'clickable' : ''
                      }`}
                      onClick={() => {
                        if (onSelectInvoice && item.id !== invoice.id) {
                          onSelectInvoice(item.id);
                        }
                      }}
                    >
                      <td className="tabular">{idx + 1}</td>
                      <td>
                        <div className="batch-cell-title">
                          {item.email_subject || item.description || item.supplier_name}
                        </div>
                        {item.supplier_name &&
                          item.supplier_name !== (item.email_subject || item.description) && (
                            <div className="muted small-text">{item.supplier_name}</div>
                          )}
                      </td>
                      <td>{item.account_code || '–'}</td>
                      <td>
                        <div className="batch-cell-approver">{item.approved_by_name || '–'}</div>
                        {item.approved_at && (
                          <div className="muted small-text tabular">
                            {formatDateTime(item.approved_at)}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="batch-summary-box">
              <div className="batch-summary-title">Sammanställning</div>
              <table className="batch-summary-table">
                <thead>
                  <tr>
                    <th>Nr</th>
                    <th>Faktura / Avsändare</th>
                    <th>Konto</th>
                    <th>Attesterad av</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="current">
                    <td className="tabular">1</td>
                    <td>
                      <div className="batch-cell-title">
                        {invoice.email_subject || invoice.description || invoice.supplier_name}
                      </div>
                      {invoice.supplier_name && (
                        <div className="muted small-text">{invoice.supplier_name}</div>
                      )}
                    </td>
                    <td>{invoice.account_code || '–'}</td>
                    <td>
                      <div className="batch-cell-approver">{invoice.approved_by_name || '–'}</div>
                      {invoice.approved_at && (
                        <div className="muted small-text tabular">
                          {formatDateTime(invoice.approved_at)}
                        </div>
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Avfärdad */}
      {invoice.status === 'avfardad' && (
        <div className="action-panel action-dismissed">
          <div className="action-top-row">
            <div className="action-panel-head" style={{ flex: 1 }}>
              <Archive size={18} />
              <div>
                <strong>Avfärdad faktura</strong>
                <span>Denna faktura är avfärdad och kommer inte att betalas.</span>
              </div>
            </div>
            <div className="btn-row">
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy}
                onClick={() => runAction(() => api.reopenInvoice(invoice.id))}
              >
                <RotateCcw size={14} /> Återöppna
              </button>
              {canApprove && (
                <button
                  className="btn btn-danger btn-sm"
                  disabled={busy}
                  onClick={handleHardDelete}
                  title="Radera fakturan permanent ur systemet"
                >
                  <Trash2 size={14} /> Ta bort permanent
                </button>
              )}
              {viewControls}
            </div>
          </div>
        </div>
      )}

      {detailTab === 'pdf' ? (
        <section className="card-section preview-card preview-full">
          {/* Attachment switcher, reorder & delete bar */}
          <div className="attachments-bar">
            <div className="attachments-bar-header">
              <div className="attachments-bar-title">
                <Paperclip size={14} />
                <span>
                  Underlag / Bilagor ({attachments.length} st)
                </span>
                {attachments.length > 1 && (
                  <span className="attachments-bar-hint">
                    · Dra eller använd pilar för att ändra ordning i samlings-PDF
                  </span>
                )}
              </div>
              <div>
                <input
                  ref={addAttInputRef}
                  type="file"
                  accept=".pdf,image/*,.doc,.docx,.xls,.xlsx"
                  multiple
                  style={{ display: 'none' }}
                  onChange={handleAddAttachments}
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  disabled={busy}
                  onClick={() => addAttInputRef.current?.click()}
                  title="Lägg till fler bilagor till fakturan"
                >
                  <Plus size={13} /> Lägg till bilaga
                </button>
              </div>
            </div>

            {attachments.length > 0 && (
              <div className="attachments-strip">
                {attachments.map((att, idx) => {
                  const isActive = activeAttachment?.id === att.id;
                  const canManage = att.id !== '__legacy__';
                  return (
                    <div
                      key={att.id}
                      draggable={canManage && attachments.length > 1 && !busy}
                      onDragStart={() => setDraggedAttId(att.id)}
                      onDragOver={(e) => {
                        if (!canManage || attachments.length <= 1) return;
                        e.preventDefault();
                        if (dragOverAttId !== att.id) setDragOverAttId(att.id);
                      }}
                      onDragLeave={() => {
                        if (dragOverAttId === att.id) setDragOverAttId(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        void handleDropAttachment(att.id);
                      }}
                      onDragEnd={() => {
                        setDraggedAttId(null);
                        setDragOverAttId(null);
                      }}
                      className={`attachment-chip ${isActive ? 'active' : ''} ${
                        draggedAttId === att.id ? 'dragging' : ''
                      } ${dragOverAttId === att.id ? 'drag-over' : ''}`}
                    >
                      {canManage && attachments.length > 1 && (
                        <span className="attachment-drag-handle" title="Dra för att sortera om">
                          <GripVertical size={13} />
                        </span>
                      )}
                      <span className="attachment-order-num">{idx + 1}</span>
                      <button
                        type="button"
                        className="attachment-chip-select"
                        onClick={() => setActiveAttachmentId(att.id)}
                        title={att.filename}
                      >
                        {att.filename}
                      </button>

                      {canManage && (
                        <div className="attachment-chip-actions">
                          {attachments.length > 1 && (
                            <>
                              <button
                                type="button"
                                className="att-icon-btn"
                                disabled={busy || idx === 0}
                                onClick={() => void handleMoveAttachment(idx, -1)}
                                title="Flytta vänster / tidigare i ordningen"
                              >
                                <ChevronLeft size={14} />
                              </button>
                              <button
                                type="button"
                                className="att-icon-btn"
                                disabled={busy || idx === attachments.length - 1}
                                onClick={() => void handleMoveAttachment(idx, 1)}
                                title="Flytta höger / senare i ordningen"
                              >
                                <ChevronRight size={14} />
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="att-icon-btn danger"
                            disabled={busy}
                            onClick={() => void handleDeleteAttachment(att)}
                            title={`Ta bort bilagan "${att.filename}"`}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {attachmentUrl && activeAttachment ? (
            isPdf ? (
              <iframe
                key={attachmentUrl}
                src={attachmentUrl}
                title={activeAttachment.filename || 'Faktura PDF'}
                className="pdf-frame pdf-frame-tall"
              />
            ) : isImage ? (
              <div className="img-preview-wrap">
                <img src={attachmentUrl} alt={activeAttachment.filename || 'Fakturabilaga'} />
              </div>
            ) : (
              <div className="empty-preview">
                <FileText size={32} />
                <p>Bilaga: {activeAttachment.filename}</p>
                <a href={`${attachmentUrl}?download=1`} className="btn btn-primary btn-sm">
                  <Download size={14} /> Ladda ner fil
                </a>
              </div>
            )
          ) : (
            <div className="empty-preview">
              <FileText size={32} />
              <p>Ingen PDF eller bild bifogad till denna faktura.</p>
              <span className="muted">Använd "Lägg till bilaga" ovan eller se fliken Information.</span>
            </div>
          )}
        </section>
      ) : (
        <div className="detail-tab-log-stack">
          {invoice.source === 'gmail' && (
            <section className="card-section email-meta-card">
              <div className="section-title-row">
                <h3>
                  <Mail size={15} /> Mejlunderlag
                </h3>
                <span className="muted small-text">{formatDateTime(invoice.email_received_at)}</span>
              </div>
              <div className="email-meta-line">
                <strong>Från:</strong> {invoice.sender_email || '–'}
              </div>
              <div className="email-meta-line">
                <strong>Ämne:</strong> {invoice.email_subject || '–'}
              </div>
              {invoice.email_snippet && (
                <p className="email-snippet">{decodeHtmlEntities(invoice.email_snippet)}</p>
              )}
            </section>
          )}

          <section className="card-section">
            <div className="section-title-row">
              <h3>
                <History size={15} /> Attest- &amp; händelselogg
              </h3>
            </div>
            <ul className="audit-list">
              {(invoice.audit_logs || []).map((log) => (
                <li key={log.id} className="audit-item">
                  <div className="audit-dot" />
                  <div className="audit-content">
                    <div className="audit-top">
                      <strong>{log.actor_name}</strong>
                      <span className="muted small-text">
                        <Clock size={11} /> {formatDateTime(log.created_at)}
                      </span>
                    </div>
                    <p>{log.note}</p>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
    </div>
  );
}
