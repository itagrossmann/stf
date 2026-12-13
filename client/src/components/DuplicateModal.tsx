import { AlertTriangle, ExternalLink, X } from 'lucide-react';
import { useState } from 'react';
import { formatDateTime, STATUS_META } from '../api';
import type { Invoice, SyncDuplicateItem } from '../types';

interface Props {
  duplicates: SyncDuplicateItem[];
  onJumpToExisting: (id: string, status: Invoice['status']) => void;
  onForceImport: (gmailMessageId: string) => Promise<void>;
  onClose: () => void;
}

export function DuplicateModal({
  duplicates,
  onJumpToExisting,
  onForceImport,
  onClose,
}: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <AlertTriangle size={22} style={{ color: '#d97706', flexShrink: 0, marginTop: 2 }} />
            <div>
              <h2>Dubblettvarning vid inläsning ({duplicates.length} st)</h2>
              <p className="muted">
                Följande mejl lästes <strong>inte</strong> in automatiskt eftersom fakturan redan
                finns i systemet, och har flyttats till <strong>Mail Ej Synkad</strong> i Gmail.
              </p>
            </div>
          </div>
          <button className="icon-btn" onClick={onClose} title="Stäng">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <div className="duplicate-list">
            {duplicates.map((d) => {
              const statusLabel = STATUS_META[d.existingStatus]?.shortLabel || d.existingStatus;
              return (
                <div key={d.gmailMessageId} className="duplicate-warning-box">
                  <div className="duplicate-warning-head">
                    <div>
                      <strong>{d.subject}</strong>
                      <p>{d.reason}</p>
                    </div>
                  </div>
                  <div className="duplicate-existing-meta">
                    <div className="small-text muted">
                      Nytt mejl från: {d.sender} ({formatDateTime(d.receivedAt)})
                    </div>
                    <div className="small-text" style={{ marginTop: 3 }}>
                      Matchar befintlig: <strong>{d.existingSubject}</strong> · Status:{' '}
                      <strong>{statusLabel}</strong> ({formatDateTime(d.existingCreatedAt)})
                    </div>
                    <div className="btn-row" style={{ marginTop: 9 }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={() => onJumpToExisting(d.existingId, d.existingStatus)}
                      >
                        <ExternalLink size={12} /> Visa befintlig faktura
                      </button>
                      <button
                        type="button"
                        className="btn btn-hold btn-xs"
                        disabled={busyId === d.gmailMessageId}
                        onClick={async () => {
                          setBusyId(d.gmailMessageId);
                          try {
                            await onForceImport(d.gmailMessageId);
                          } finally {
                            setBusyId(null);
                          }
                        }}
                      >
                        {busyId === d.gmailMessageId ? 'Importerar...' : 'Importera ändå'}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Stäng
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
