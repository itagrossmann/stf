import { AlertTriangle, ArrowDown, ArrowUp, FileText, Trash2, Upload, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import {
  api,
  DuplicateInvoiceError,
  formatDateTime,
  STATUS_META,
  SUGGESTED_ACCOUNTS,
} from '../api';
import type { Invoice } from '../types';

interface Props {
  onCreated: (inv: Invoice) => void;
  onJumpToExisting?: (id: string, status: Invoice['status']) => void;
  onClose: () => void;
}

export function UploadModal({ onCreated, onJumpToExisting, onClose }: Props) {
  const [files, setFiles] = useState<File[]>([]);
  const [supplierName, setSupplierName] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [amount, setAmount] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [paymentAccount, setPaymentAccount] = useState('');
  const [ocrNumber, setOcrNumber] = useState('');
  const [accountCode, setAccountCode] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [duplicateInfo, setDuplicateInfo] = useState<DuplicateInvoiceError | null>(null);

  function moveFile(idx: number, delta: -1 | 1) {
    const target = idx + delta;
    if (target < 0 || target >= files.length) return;
    const next = [...files];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    setFiles(next);
  }

  function removeFile(idx: number) {
    setFiles((prev) => prev.filter((_, i) => i !== idx));
    setDuplicateInfo(null);
  }

  async function submitInvoice(force: boolean) {
    if (files.length === 0 && !supplierName.trim()) {
      setError('Bifoga minst en PDF/bild eller ange leverantörens namn.');
      return;
    }
    setSaving(true);
    setError('');
    if (force) setDuplicateInfo(null);
    try {
      const fd = new FormData();
      for (const f of files) {
        fd.append('files', f);
      }
      if (supplierName.trim()) fd.append('supplier_name', supplierName.trim());
      if (invoiceNumber.trim()) fd.append('invoice_number', invoiceNumber.trim());
      if (amount.trim()) fd.append('amount', amount.trim());
      if (dueDate) fd.append('due_date', dueDate);
      if (paymentAccount.trim()) fd.append('payment_account', paymentAccount.trim());
      if (ocrNumber.trim()) fd.append('ocr_number', ocrNumber.trim());
      if (accountCode.trim()) fd.append('account_code', accountCode.trim());
      if (description.trim()) fd.append('description', description.trim());
      if (force) fd.append('force', 'true');

      const created = await api.uploadInvoice(fd);
      onCreated(created);
    } catch (err) {
      if (err instanceof DuplicateInvoiceError) {
        setDuplicateInfo(err);
      } else {
        setError(err instanceof Error ? err.message : 'Kunde inte spara fakturan.');
      }
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    submitInvoice(false);
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h2>Lägg in leverantörsfaktura manuellt</h2>
            <p className="muted">
              Ladda upp en PDF eller bild – systemet läser automatiskt ut uppgifter och kontrollerar
              om fakturan redan finns inläst.
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} title="Stäng">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="modal-body">
          <div>
            <label className={`dropzone ${files.length > 0 ? 'has-file' : ''}`}>
              <input
                type="file"
                accept=".pdf,image/*"
                multiple
                onChange={(e) => {
                  const picked = Array.from(e.target.files || []);
                  e.target.value = '';
                  if (picked.length > 0) {
                    setFiles((prev) => [...prev, ...picked]);
                    setDuplicateInfo(null);
                  }
                }}
              />
              <div className={files.length > 0 ? 'dropzone-picked' : 'dropzone-empty'}>
                {files.length > 0 ? <FileText size={22} /> : <Upload size={22} />}
                <div>
                  <strong>
                    {files.length > 0
                      ? `${files.length} fil(er) valda – klicka för att lägga till fler`
                      : 'Välj en eller flera PDF-fakturor / bilder'}
                  </strong>
                  <span>PDF-text tolkas automatiskt från samtliga bifogade PDF:er</span>
                </div>
              </div>
            </label>

            {files.length > 0 && (
              <div className="upload-files-list">
                {files.map((f, idx) => (
                  <div key={`${f.name}-${idx}`} className="upload-file-row">
                    <div className="upload-file-info">
                      <span className="attachment-order-num">{idx + 1}</span>
                      <span className="upload-file-name" title={f.name}>
                        {f.name}
                      </span>
                      <span className="muted small-text">({(f.size / 1024).toFixed(0)} KB)</span>
                    </div>
                    <div className="attachment-chip-actions">
                      {files.length > 1 && (
                        <>
                          <button
                            type="button"
                            className="att-icon-btn"
                            disabled={idx === 0}
                            onClick={() => moveFile(idx, -1)}
                            title="Flytta upp"
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            type="button"
                            className="att-icon-btn"
                            disabled={idx === files.length - 1}
                            onClick={() => moveFile(idx, 1)}
                            title="Flytta ner"
                          >
                            <ArrowDown size={13} />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="att-icon-btn danger"
                        onClick={() => removeFile(idx)}
                        title="Ta bort fil"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="form-grid">
            <label>
              <span>Leverantör</span>
              <input
                type="text"
                placeholder="t.ex. Vattenfall AB (läses från PDF om tomt)"
                value={supplierName}
                onChange={(e) => {
                  setSupplierName(e.target.value);
                  setDuplicateInfo(null);
                }}
              />
            </label>
            <label>
              <span>Fakturanummer</span>
              <input
                type="text"
                placeholder="t.ex. 2026-1044"
                value={invoiceNumber}
                onChange={(e) => {
                  setInvoiceNumber(e.target.value);
                  setDuplicateInfo(null);
                }}
              />
            </label>
            <label>
              <span>Belopp inkl. moms (SEK)</span>
              <input
                type="text"
                inputMode="decimal"
                placeholder="t.ex. 4500,00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
            <label>
              <span>Förfallodatum</span>
              <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
            </label>
            <label>
              <span>Bankgiro / Plusgiro</span>
              <input
                type="text"
                placeholder="t.ex. BG 5123-4567"
                value={paymentAccount}
                onChange={(e) => setPaymentAccount(e.target.value)}
              />
            </label>
            <label>
              <span>OCR / Referens</span>
              <input
                type="text"
                placeholder="t.ex. 8842109001"
                value={ocrNumber}
                onChange={(e) => {
                  setOcrNumber(e.target.value);
                  setDuplicateInfo(null);
                }}
              />
            </label>
            <label className="span-2">
              <span>Konto / Kostnadsställe (valfritt)</span>
              <input
                type="text"
                list="suggested-accounts-upload"
                placeholder="Välj eller skriv konto..."
                value={accountCode}
                onChange={(e) => setAccountCode(e.target.value)}
              />
              <datalist id="suggested-accounts-upload">
                {SUGGESTED_ACCOUNTS.map((acc) => (
                  <option key={acc} value={acc} />
                ))}
              </datalist>
            </label>
            <label className="span-2">
              <span>Beskrivning / Vad fakturan avser</span>
              <input
                type="text"
                placeholder="t.ex. Snöröjning kyrkogård, kaffe till kyrkkaffe..."
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
          </div>

          {duplicateInfo && (
            <div className="duplicate-warning-box">
              <div className="duplicate-warning-head">
                <AlertTriangle size={18} />
                <div>
                  <strong>Varning – Fakturan verkar redan vara inläst!</strong>
                  <p>{duplicateInfo.reason}</p>
                </div>
              </div>
              <div className="duplicate-existing-meta">
                <span>
                  Befintlig: <strong>{duplicateInfo.existing.email_subject}</strong> · Status:{' '}
                  <strong>{STATUS_META[duplicateInfo.existing.status]?.shortLabel || duplicateInfo.existing.status}</strong>{' '}
                  · Inläst {formatDateTime(duplicateInfo.existing.created_at)}
                </span>
                <div className="btn-row" style={{ marginTop: 8 }}>
                  {onJumpToExisting && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() =>
                        onJumpToExisting(duplicateInfo.existing.id, duplicateInfo.existing.status)
                      }
                    >
                      Visa befintlig faktura
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-hold btn-xs"
                    disabled={saving}
                    onClick={() => submitInvoice(true)}
                  >
                    Lägg in ändå (dubblett)
                  </button>
                </div>
              </div>
            </div>
          )}

          {error && <div className="alert-error">{error}</div>}

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Avbryt
            </button>
            {!duplicateInfo && (
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? 'Sparar & kontrollerar...' : 'Registrera faktura'}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
