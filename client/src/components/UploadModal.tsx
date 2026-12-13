import { AlertTriangle, FileText, Upload, X } from 'lucide-react';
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
  const [file, setFile] = useState<File | null>(null);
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

  async function submitInvoice(force: boolean) {
    if (!file && !supplierName.trim()) {
      setError('Bifoga en PDF/bild eller ange minst leverantörens namn.');
      return;
    }
    setSaving(true);
    setError('');
    if (force) setDuplicateInfo(null);
    try {
      const fd = new FormData();
      if (file) fd.append('file', file);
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
          <label className={`dropzone ${file ? 'has-file' : ''}`}>
            <input
              type="file"
              accept=".pdf,image/*"
              onChange={(e) => {
                setFile(e.target.files?.[0] || null);
                setDuplicateInfo(null);
              }}
            />
            {file ? (
              <div className="dropzone-picked">
                <FileText size={22} />
                <div>
                  <strong>{file.name}</strong>
                  <span>{(file.size / 1024).toFixed(0)} KB · Klicka för att byta fil</span>
                </div>
              </div>
            ) : (
              <div className="dropzone-empty">
                <Upload size={22} />
                <div>
                  <strong>Välj PDF-faktura eller bild</strong>
                  <span>Valfritt – PDF-text tolkas automatiskt vid uppladdning</span>
                </div>
              </div>
            )}
          </label>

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
