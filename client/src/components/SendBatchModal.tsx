import { Eye, FileText, Mail, Send, X } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api, formatDateTime } from '../api';
import type { Invoice } from '../types';

interface Props {
  invoices: Invoice[];
  onSent: (result: { sentTo: string; count: number; pdfUrl: string }) => void;
  onClose: () => void;
}

export function SendBatchModal({ invoices, onSent, onClose }: Props) {
  const [recipientEmail, setRecipientEmail] = useState('ita@itmaskinen.se');
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api
      .getPaymentConfig()
      .then((cfg) => {
        if (cfg.recipientEmail) setRecipientEmail(cfg.recipientEmail);
      })
      .catch(() => {});
  }, []);

  async function handlePreview() {
    setPreviewing(true);
    setError('');
    try {
      const blob = await api.previewPaymentBatchPdf({
        invoice_ids: invoices.map((i) => i.id),
        recipient_email: recipientEmail.trim() || 'ita@itmaskinen.se',
        note: note.trim(),
      });
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank', 'noopener,noreferrer');
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte skapa förhandsgranskning.');
    } finally {
      setPreviewing(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!recipientEmail.trim() || !recipientEmail.includes('@')) {
      setError('Ange en giltig mottagare-postadress.');
      return;
    }
    setSending(true);
    setError('');
    try {
      const res = await api.sendPaymentBatch({
        invoice_ids: invoices.map((i) => i.id),
        recipient_email: recipientEmail.trim(),
        note: note.trim(),
      });
      onSent(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte skicka mejlet.');
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h2>Skicka till betalning ({invoices.length} st)</h2>
            <p className="muted">
              Alla markerade fakturor slås samman till <strong>en PDF</strong> med en sammanställning
              på sida 1 och skickas med samma sammanställning i mejlet.
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} title="Stäng">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="modal-body">
          <div className="batch-preview-list">
            {invoices.map((inv, idx) => (
              <div key={inv.id} className="batch-preview-item">
                <span className="batch-nr">{idx + 1}</span>
                <div className="batch-item-info">
                  <strong>{inv.email_subject || inv.description || inv.supplier_name}</strong>
                  <span className="muted small-text">
                    Attesterad av {inv.approved_by_name || '–'} ({formatDateTime(inv.approved_at)})
                    {inv.account_code ? ` · ${inv.account_code}` : ''}
                  </span>
                </div>
                <FileText size={15} className="muted" />
              </div>
            ))}
          </div>

          <div className="form-grid">
            <label className="span-2">
              <span>
                <Mail size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />
                Mottagarens e-postadress (redovisningsbyrå / test)
              </span>
              <input
                type="email"
                required
                placeholder="ita@itmaskinen.se"
                value={recipientEmail}
                onChange={(e) => setRecipientEmail(e.target.value)}
              />
            </label>
            <label className="span-2">
              <span>Meddelande i mejl &amp; på sida 1 (valfritt)</span>
              <input
                type="text"
                placeholder="t.ex. Här kommer veckans attesterade fakturor för betalning"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
          </div>

          {error && <div className="alert-error">{error}</div>}

          <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={previewing || sending}
              onClick={handlePreview}
            >
              <Eye size={15} /> {previewing ? 'Skapar PDF...' : 'Förhandsgranska PDF'}
            </button>

            <div className="btn-row">
              <button type="button" className="btn btn-ghost" onClick={onClose} disabled={sending}>
                Avbryt
              </button>
              <button type="submit" className="btn btn-pay" disabled={sending}>
                <Send size={15} /> {sending ? 'Skickar mejl...' : `Skicka till ${recipientEmail}`}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
