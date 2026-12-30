import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  FilePlus2,
  Inbox,
  LayoutGrid,
  List,
  MoreVertical,
  RefreshCw,
  Send,
  ShieldCheck,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  formatDateTime,
  ROLE_LABELS,
  setOnUnauthorized,
  STATUS_META,
} from './api';
import { DuplicateModal } from './components/DuplicateModal';
import { InvoiceDetail } from './components/InvoiceDetail';
import { InvoiceListView } from './components/InvoiceListView';
import { LoginModal } from './components/LoginModal';
import { SendBatchModal } from './components/SendBatchModal';
import { UploadModal } from './components/UploadModal';
import type { Invoice, Stats, SyncDuplicateItem, User } from './types';

type TabKey = 'alla' | 'inkommen' | 'godkand' | 'betald' | 'komplettering' | 'avfardad';

export function App() {
  const [users, setUsers] = useState<User[]>([]);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [showLogin, setShowLogin] = useState(false);
  const [showUpload, setShowUpload] = useState(false);
  const [showSendBatch, setShowSendBatch] = useState(false);
  const [syncDuplicates, setSyncDuplicates] = useState<SyncDuplicateItem[]>([]);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [showIncomingMenu, setShowIncomingMenu] = useState(false);
  const incomingMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showIncomingMenu) return;
    function handleOutside(e: MouseEvent) {
      if (incomingMenuRef.current && !incomingMenuRef.current.contains(e.target as Node)) {
        setShowIncomingMenu(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [showIncomingMenu]);

  const [stats, setStats] = useState<Stats | null>(null);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null);

  const [viewMode, setViewMode] = useState<'workspace' | 'list'>('workspace');
  const [activeTab, setActiveTab] = useState<TabKey>('inkommen');
  const [showDismissed, setShowDismissed] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(
    null
  );

  const showToast = useCallback((tone: 'info' | 'success' | 'error', text: string) => {
    setToast({ tone, text });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 5000);
  }, []);

  const loadUsers = useCallback(async (authenticated = Boolean(currentUser)) => {
    const list = authenticated ? await api.listUsers() : await api.listLoginUsers();
    setUsers(list);
    return list;
  }, [currentUser]);

  const loadStatsAndList = useCallback(
    async (tab: TabKey = activeTab, includeDismissed: boolean = showDismissed) => {
      if (!currentUser) return;
      setLoadingList(true);
      try {
        const [st, list] = await Promise.all([
          api.getStats(),
          api.listInvoices({
            status: tab === 'alla' ? '' : tab,
            includeDismissed: tab === 'inkommen' && includeDismissed,
          }),
        ]);
        setStats(st);
        setInvoices(list);
        setSelectedId((prev) => {
          if (prev && list.some((i) => i.id === prev)) return prev;
          return list[0]?.id ?? null;
        });
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : 'Kunde inte hämta fakturor.');
      } finally {
        setLoadingList(false);
      }
    },
    [activeTab, showDismissed, currentUser, showToast]
  );

  // Initial session check
  useEffect(() => {
    setOnUnauthorized(() => {
      setCurrentUser(null);
      setShowLogin(true);
    });
    Promise.all([api.getMe(), api.listLoginUsers()])
      .then(async ([meRes, loginUsers]) => {
        if (meRes.user) {
          setCurrentUser(meRes.user);
          const fullUsers = await api.listUsers().catch(() => loginUsers);
          setUsers(fullUsers);
        } else {
          setUsers(loginUsers);
          setShowLogin(true);
        }
      })
      .finally(() => setAuthChecked(true));
    return () => setOnUnauthorized(null);
  }, []);

  useEffect(() => {
    if (!currentUser) return;
    setCheckedIds([]);
    loadStatsAndList(activeTab, showDismissed);
  }, [activeTab, showDismissed, currentUser, loadStatsAndList]);

  // Load full details (including audit logs) for selected invoice
  useEffect(() => {
    if (!selectedId || !currentUser) {
      setSelectedInvoice(null);
      return;
    }
    let cancelled = false;
    api
      .getInvoice(selectedId)
      .then((inv) => {
        if (!cancelled) setSelectedInvoice(inv);
      })
      .catch(() => {
        if (!cancelled) setSelectedInvoice(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, currentUser]);

  async function handleLoggedIn(user: User) {
    setCurrentUser(user);
    setShowLogin(false);
    const fullUsers = await api.listUsers().catch(() => users);
    setUsers(fullUsers);
    if (user.role === 'redovisningsbyra') {
      setActiveTab('godkand');
    } else {
      setActiveTab('inkommen');
    }
    showToast('info', `Inloggad som ${user.name} (${ROLE_LABELS[user.role]}).`);
  }

  async function handleLogout() {
    await api.logout().catch(() => {});
    setCurrentUser(null);
    setInvoices([]);
    setSelectedId(null);
    setSelectedInvoice(null);
    setStats(null);
    const loginUsers = await api.listLoginUsers().catch(() => []);
    setUsers(loginUsers);
    setShowLogin(true);
    showToast('info', 'Du har loggats ut.');
  }

  async function handleSyncGmail(includeAllInbox = false, forceMessageIds: string[] = []) {
    setSyncing(true);
    try {
      const res = await api.syncGmail({ includeAllInbox, forceMessageIds });
      await loadStatsAndList(activeTab, showDismissed);

      if (res.duplicates && res.duplicates.length > 0) {
        setSyncDuplicates(res.duplicates);
      }

      const details: string[] = [];
      if (res.movedCount && res.movedCount > 0) {
        details.push(`${res.movedCount} → ${res.processedLabel || 'Mail Synkad'}`);
      }
      if (res.movedExcludedCount && res.movedExcludedCount > 0) {
        details.push(`${res.movedExcludedCount} → ${res.excludedLabel || 'Mail Ej Synkad'}`);
      }
      const detailSuffix = details.length > 0 ? ` (${details.join(', ')})` : '';

      if (res.importedCount > 0) {
        showToast(
          'success',
          `Hämtade ${res.importedCount} ny(a) leverantörsfaktura(or)${detailSuffix}.`
        );
        setActiveTab('inkommen');
      } else if (res.duplicates && res.duplicates.length > 0) {
        showToast(
          'error',
          `Varning: ${res.duplicates.length} dubblett(er) stoppades och flyttades till ${res.excludedLabel || 'Mail Ej Synkad'}.`
        );
      } else if (res.movedExcludedCount && res.movedExcludedCount > 0) {
        showToast(
          'info',
          `Synk klar: inga nya fakturor. ${res.movedExcludedCount} övrigt mejl flyttades till ${res.excludedLabel || 'Mail Ej Synkad'}.`
        );
      } else {
        showToast('info', `Synk klar mot ${res.inboxEmail}: inga nya obehandlade mejl.`);
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Gmail-synk misslyckades.');
    } finally {
      setSyncing(false);
    }
  }

  function jumpToInvoice(id: string, status: Invoice['status']) {
    setViewMode('workspace');
    setShowUpload(false);
    setSyncDuplicates([]);
    if (status === 'avfardad') {
      setActiveTab('inkommen');
      setShowDismissed(true);
    } else {
      setActiveTab(status);
    }
    setSelectedId(id);
  }

  function handleInvoiceDeleted(id: string) {
    setSelectedInvoice(null);
    setCheckedIds((prev) => prev.filter((x) => x !== id));
    loadStatsAndList(activeTab, showDismissed);
    showToast('info', 'Fakturan har tagits bort permanent.');
  }

  function handleInvoiceUpdated(updated: Invoice) {
    setSelectedInvoice(updated);
    loadStatsAndList(activeTab);
    const label = STATUS_META[updated.status]?.label || updated.status;
    showToast('success', `Fakturan uppdaterad – status: ${label}.`);
  }

  function handleInvoiceCreated(created: Invoice) {
    setShowUpload(false);
    setActiveTab('inkommen');
    setSelectedId(created.id);
    setSelectedInvoice(created);
    loadStatsAndList('inkommen');
    showToast('success', `Faktura från ${created.supplier_name} registrerad.`);
  }

  const counts = stats?.byStatus;
  const attestedInList = invoices.filter((i) => i.status === 'godkand');
  const checkedAttested = attestedInList.filter((i) => checkedIds.includes(i.id));
  const allAttestedChecked =
    attestedInList.length > 0 && checkedAttested.length === attestedInList.length;

  // Group sent invoices (Skickade) into one row per sent batch
  const sentBatches =
    activeTab === 'betald'
      ? (() => {
          const map = new Map<
            string,
            {
              key: string;
              voucher: string | null;
              items: Invoice[];
              sentAt: string;
              sentBy: string;
              comment: string;
            }
          >();
          for (const inv of invoices) {
            const isBatch = Boolean(inv.payment_voucher?.startsWith('betalningsunderlag-'));
            const key = isBatch ? inv.payment_voucher! : `single-${inv.id}`;
            const existing = map.get(key);
            if (existing) {
              existing.items.push(inv);
            } else {
              map.set(key, {
                key,
                voucher: isBatch ? inv.payment_voucher : null,
                items: [inv],
                sentAt: inv.paid_at || inv.paid_date || inv.updated_at,
                sentBy: inv.paid_by_name || '–',
                comment: inv.payment_comment || '',
              });
            }
          }
          return Array.from(map.values()).sort((a, b) =>
            (b.sentAt || '').localeCompare(a.sentAt || '')
          );
        })()
      : [];

  function toggleChecked(id: string) {
    setCheckedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  }

  function toggleCheckAllAttested() {
    if (allAttestedChecked) {
      setCheckedIds([]);
    } else {
      setCheckedIds(attestedInList.map((i) => i.id));
    }
  }

  return (
    <div className="app-shell">
      {/* Top Navigation Bar */}
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand-crest">SP</div>
          <div>
            <div className="brand-title">St Peters Församling</div>
            <div className="brand-sub">Leverantörsfakturor</div>
          </div>
        </div>

        <div className="topbar-actions">
          {currentUser && (
            <div className="view-switch" role="tablist" aria-label="Välj vy">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'workspace'}
                className={`view-switch-btn ${viewMode === 'workspace' ? 'active' : ''}`}
                onClick={() => setViewMode('workspace')}
              >
                <LayoutGrid size={14} /> Arbetsvy
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'list'}
                className={`view-switch-btn ${viewMode === 'list' ? 'active' : ''}`}
                onClick={() => setViewMode('list')}
              >
                <List size={14} /> Fakturalista
              </button>
            </div>
          )}

          {currentUser && (
            <button
              className="user-switch-btn"
              onClick={() => setShowLogin(true)}
              title="Byt användare / roll"
            >
              <div className={`avatar-sm avatar-${currentUser.role}`}>
                {currentUser.name.slice(0, 2).toUpperCase()}
              </div>
              <div className="user-switch-text">
                <strong>{currentUser.name}</strong>
                <span>{ROLE_LABELS[currentUser.role]}</span>
              </div>
              <ChevronDown size={14} />
            </button>
          )}
        </div>
      </header>

      {/* Toast Notification */}
      {toast && <div className={`toast toast-${toast.tone}`}>{toast.text}</div>}

      {/* Live Sync Banner / Overlay ("Skylt") */}
      {syncing && (
        <div className="sync-overlay" role="status" aria-live="polite">
          <div className="sync-sign">
            <div className="sync-sign-icon">
              <RefreshCw size={24} className="spin" />
            </div>
            <div>
              <strong>Synkning pågår...</strong>
              <p className="muted">
                Läser in nya leverantörsfakturor från{' '}
                <strong>{stats?.inboxEmail || 'stpeterskyrka12@gmail.com'}</strong>
              </p>
              <div className="sync-progress-track">
                <div className="sync-progress-bar" />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Container (only rendered when authenticated) */}
      <main className="main-wrap">
        {!authChecked ? (
          <div className="empty-detail">Laddar...</div>
        ) : !currentUser ? null : viewMode === 'list' ? (
          <InvoiceListView
            currentUser={currentUser}
            onOpenInvoice={jumpToInvoice}
            onDeletedMany={(count) => {
              setSelectedInvoice(null);
              loadStatsAndList(activeTab, showDismissed);
              showToast('info', `Tog bort ${count} faktura(or) permanent.`);
            }}
          />
        ) : (
          <>
        {/* Workflow Step Strip / KPI Cards */}
        <section className="kpi-grid">
          <div
            role="button"
            tabIndex={0}
            className={`kpi-card kpi-incoming ${activeTab === 'inkommen' ? 'kpi-active' : ''}`}
            onClick={() => setActiveTab('inkommen')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setActiveTab('inkommen');
              }
            }}
          >
            <div>
              <div className="kpi-top">
                <div className="kpi-title-group">
                  <span className="kpi-icon tone-blue">
                    <Inbox size={16} />
                  </span>
                  <span className="kpi-label">Nyinkomna</span>
                </div>
                <div className="kpi-top-right" ref={incomingMenuRef} onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className={`kpi-menu-btn ${showIncomingMenu ? 'open' : ''}`}
                    aria-label="Fler åtgärder för nyinkomna"
                    aria-expanded={showIncomingMenu}
                    onClick={() => setShowIncomingMenu((v) => !v)}
                  >
                    <MoreVertical size={16} />
                  </button>
                  {showIncomingMenu && (
                    <div className="kpi-dropdown" role="menu">
                      <button
                        type="button"
                        role="menuitem"
                        className="kpi-dropdown-item"
                        disabled={syncing}
                        onClick={() => {
                          setShowIncomingMenu(false);
                          handleSyncGmail(false);
                        }}
                      >
                        <RefreshCw size={14} className={syncing ? 'spin' : ''} />
                        <span>{syncing ? 'Synkar mejl...' : 'Synka mejl'}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="kpi-dropdown-item"
                        onClick={() => {
                          setShowIncomingMenu(false);
                          setShowUpload(true);
                        }}
                      >
                        <FilePlus2 size={14} />
                        <span>Manuell faktura</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
              <div className="kpi-value tabular">{counts?.inkommen.count ?? 0} st</div>
            </div>
          </div>

          <button
            className={`kpi-card ${activeTab === 'godkand' ? 'kpi-active' : ''}`}
            onClick={() => setActiveTab('godkand')}
          >
            <div>
              <div className="kpi-top">
                <div className="kpi-title-group">
                  <span className="kpi-icon tone-emerald">
                    <ShieldCheck size={16} />
                  </span>
                  <span className="kpi-label">Attesterade</span>
                </div>
              </div>
              <div className="kpi-value tabular">{counts?.godkand.count ?? 0} st</div>
            </div>
          </button>

          <button
            className={`kpi-card ${activeTab === 'betald' ? 'kpi-active' : ''}`}
            onClick={() => setActiveTab('betald')}
          >
            <div>
              <div className="kpi-top">
                <div className="kpi-title-group">
                  <span className="kpi-icon tone-slate">
                    <CheckCircle2 size={16} />
                  </span>
                  <span className="kpi-label">Skickade</span>
                </div>
              </div>
              <div className="kpi-value tabular">{counts?.betald.count ?? 0} st</div>
            </div>
          </button>

          <button
            className={`kpi-card ${activeTab === 'komplettering' ? 'kpi-active' : ''}`}
            onClick={() => setActiveTab('komplettering')}
          >
            <div>
              <div className="kpi-top">
                <div className="kpi-title-group">
                  <span className="kpi-icon tone-amber">
                    <AlertTriangle size={16} />
                  </span>
                  <span className="kpi-label">Avvakta</span>
                </div>
              </div>
              <div className="kpi-value tabular">{counts?.komplettering.count ?? 0} st</div>
            </div>
          </button>
        </section>

        {/* Master-Detail Split Workspace */}
        <section className="workspace-grid">
          {/* Left: Invoice Queue */}
          <aside className="invoice-list-panel">
            <div className="list-meta-bar">
              {activeTab === 'godkand' && attestedInList.length > 0 ? (
                <label className="dismissed-toggle" style={{ fontWeight: 600, color: 'var(--navy)' }}>
                  <input
                    type="checkbox"
                    checked={allAttestedChecked}
                    onChange={toggleCheckAllAttested}
                  />
                  <span>Markera alla ({attestedInList.length})</span>
                </label>
              ) : activeTab === 'betald' ? (
                <span>
                  {sentBatches.length} {sentBatches.length === 1 ? 'batch' : 'batcher'} (
                  {invoices.length} faktura(or))
                </span>
              ) : (
                <span>{invoices.length} faktura(or)</span>
              )}
              {activeTab === 'inkommen' && (
                <label className="dismissed-toggle">
                  <input
                    type="checkbox"
                    checked={showDismissed}
                    onChange={(e) => setShowDismissed(e.target.checked)}
                  />
                  <span>
                    Visa avfärdade fakturor
                    {(counts?.avfardad.count ?? 0) > 0 ? ` (${counts?.avfardad.count})` : ''}
                  </span>
                </label>
              )}
            </div>

            {activeTab === 'godkand' && checkedAttested.length > 0 && (
              <div className="batch-action-bar">
                <span>{checkedAttested.length} markerad(e)</span>
                <button
                  type="button"
                  className="btn btn-pay btn-xs"
                  onClick={() => setShowSendBatch(true)}
                >
                  <Send size={13} /> Skicka till betalning ({checkedAttested.length})
                </button>
              </div>
            )}

            {loadingList ? (
              <div className="empty-list">Laddar fakturor...</div>
            ) : invoices.length === 0 ? (
              <div className="empty-list">
                <Inbox size={28} />
                <strong>Inga fakturor i denna vy</strong>
                {activeTab !== 'godkand' && activeTab !== 'betald' && activeTab !== 'komplettering' && (
                  <p className="muted">
                    Skicka en leverantörsfaktura till <strong>{stats?.inboxEmail}</strong> och klicka{' '}
                    <em>Synka mejl</em>, eller ladda upp en PDF manuellt.
                  </p>
                )}
              </div>
            ) : activeTab === 'betald' ? (
              <div className="invoice-list">
                {sentBatches.map((batch) => {
                  const isSelected = batch.items.some((i) => i.id === selectedId);
                  const firstInv = batch.items[0];
                  const title =
                    batch.voucher || batch.items.length > 1
                      ? `Batch – ${batch.items.length} ${batch.items.length === 1 ? 'faktura' : 'fakturor'}`
                      : firstInv.email_subject || firstInv.supplier_name;
                  const subline = batch.comment
                    ? `${batch.sentBy} · ${batch.comment}`
                    : `Skickad av ${batch.sentBy}`;
                  return (
                    <div
                      key={batch.key}
                      className={`invoice-row-wrap status-row-betald ${isSelected ? 'selected' : ''}`}
                    >
                      <button
                        className="invoice-row"
                        onClick={() => setSelectedId(firstInv.id)}
                      >
                        <div className="row-top">
                          <strong className="row-supplier">{title}</strong>
                          <span className="row-received tabular muted">
                            {formatDateTime(batch.sentAt)}
                          </span>
                        </div>
                        <div className="row-subject">{subline}</div>
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="invoice-list">
                {invoices.map((inv) => {
                  const canSelectForBatch = activeTab === 'godkand' && inv.status === 'godkand';
                  const isChecked = checkedIds.includes(inv.id);
                  return (
                    <div
                      key={inv.id}
                      className={`invoice-row-wrap status-row-${inv.status} ${selectedId === inv.id ? 'selected' : ''} ${isChecked ? 'checked' : ''}`}
                    >
                      {canSelectForBatch && (
                        <label
                          className="row-check-wrap"
                          onClick={(e) => e.stopPropagation()}
                          title="Markera för samlad betalning"
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleChecked(inv.id)}
                          />
                        </label>
                      )}
                      <button
                        className="invoice-row"
                        onClick={() => setSelectedId(inv.id)}
                      >
                        <div className="row-top">
                          <strong className="row-supplier">{inv.supplier_name}</strong>
                          <span className="row-received tabular muted">
                            {formatDateTime(inv.email_received_at || inv.created_at)}
                          </span>
                        </div>
                        <div className="row-subject">
                          {inv.email_subject || inv.description || 'Leverantörsfaktura'}
                        </div>
                        {(inv.status === 'avfardad' || (inv.attachment_count ?? 0) > 1) && (
                          <div className="row-bottom">
                            {inv.status === 'avfardad' && (
                              <span className="status-pill sm tone-rose">Avfärdad</span>
                            )}
                            {(inv.attachment_count ?? 0) > 1 && (
                              <span className="mini-tag">{inv.attachment_count} bilagor</span>
                            )}
                          </div>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </aside>

          {/* Right: Invoice Detail & PDF Preview */}
          <div className="detail-panel-wrap">
            {selectedInvoice && currentUser ? (
              <InvoiceDetail
                invoice={selectedInvoice}
                currentUser={currentUser}
                users={users}
                onUpdated={handleInvoiceUpdated}
                onDeleted={handleInvoiceDeleted}
                onSelectInvoice={(id) => setSelectedId(id)}
                onOpenUserSwitch={() => setShowLogin(true)}
              />
            ) : (
              <div className="empty-detail">
                <Inbox size={36} />
                <h3>Välj en leverantörsfaktura till vänster</h3>
                <p className="muted">
                  Här granskar du PDF-underlag, styrelsens attest och redovisningsbyråns
                  betalningsmarkering.
                </p>
              </div>
            )}
          </div>
        </section>
          </>
        )}
      </main>

      {/* Modals */}
      {authChecked && (showLogin || !currentUser) && users.length > 0 && (
        <LoginModal
          users={users}
          currentUser={currentUser}
          onLoggedIn={handleLoggedIn}
          onLogout={currentUser ? handleLogout : undefined}
          onUsersChanged={async (updatedUser) => {
            const list = await loadUsers(true);
            if (updatedUser) {
              setCurrentUser(updatedUser);
            } else if (currentUser && !list.some((u) => u.id === currentUser.id)) {
              await handleLogout();
            }
          }}
          onClose={currentUser ? () => setShowLogin(false) : undefined}
        />
      )}

      {showUpload && (
        <UploadModal
          onCreated={handleInvoiceCreated}
          onJumpToExisting={jumpToInvoice}
          onClose={() => setShowUpload(false)}
        />
      )}

      {syncDuplicates.length > 0 && (
        <DuplicateModal
          duplicates={syncDuplicates}
          onJumpToExisting={jumpToInvoice}
          onForceImport={async (gmailMessageId) => {
            await handleSyncGmail(false, [gmailMessageId]);
            setSyncDuplicates((prev) => prev.filter((d) => d.gmailMessageId !== gmailMessageId));
          }}
          onClose={() => setSyncDuplicates([])}
        />
      )}

      {showSendBatch && checkedAttested.length > 0 && (
        <SendBatchModal
          invoices={checkedAttested}
          onSent={(res) => {
            setShowSendBatch(false);
            setCheckedIds([]);
            loadStatsAndList(activeTab, showDismissed);
            showToast(
              'success',
              `Skickade ${res.count} faktura(or) i en samlad PDF till ${res.sentTo}.`
            );
          }}
          onClose={() => setShowSendBatch(false)}
        />
      )}
    </div>
  );
}
