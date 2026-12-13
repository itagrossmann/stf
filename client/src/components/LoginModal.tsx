import {
  Building2,
  CheckCircle2,
  KeyRound,
  Lock,
  LogOut,
  Pencil,
  Plus,
  Save,
  ShieldCheck,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api } from '../api';
import type { User, UserRole } from '../types';

interface Props {
  users: User[];
  currentUser: User | null;
  onLoggedIn: (user: User) => void;
  onLogout?: () => void;
  onUsersChanged: (updatedUser?: User) => void;
  onClose?: () => void;
}

export function LoginModal({
  users,
  currentUser,
  onLoggedIn,
  onLogout,
  onUsersChanged,
  onClose,
}: Props) {
  const board = users.filter((u) => u.role === 'styrelse');
  const accounting = users.filter((u) => u.role === 'redovisningsbyra');
  const admins = users.filter((u) => u.role === 'admin');
  const canManageUsers = currentUser?.role === 'admin';

  const [mode, setMode] = useState<'none' | 'create' | 'edit' | 'password'>('none');
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [pendingLoginUser, setPendingLoginUser] = useState<User | null>(null);
  const [loginPassword, setLoginPassword] = useState('');

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRole>('styrelse');
  const [title, setTitle] = useState('');
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  function startCreate() {
    setMode('create');
    setEditingUser(null);
    setPendingLoginUser(null);
    setName('');
    setEmail('');
    setRole('styrelse');
    setTitle('');
    setPassword('');
    setClearPassword(false);
    setError('');
  }

  function startEdit(u: User) {
    setMode('edit');
    setEditingUser(u);
    setPendingLoginUser(null);
    setName(u.name);
    setEmail(u.email || '');
    setRole(u.role);
    setTitle(u.title || '');
    setPassword('');
    setClearPassword(false);
    setError('');
  }

  async function handleUserClick(u: User) {
    setError('');
    if (currentUser?.id === u.id) {
      onClose?.();
      return;
    }
    if (u.has_password) {
      setMode('password');
      setPendingLoginUser(u);
      setEditingUser(null);
      setLoginPassword('');
      return;
    }
    setSaving(true);
    try {
      const res = await api.loginUser(u.id, '');
      onLoggedIn(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte logga in.');
    } finally {
      setSaving(false);
    }
  }

  function closeForm() {
    setMode('none');
    setEditingUser(null);
    setPendingLoginUser(null);
    setLoginPassword('');
    setPassword('');
    setClearPassword(false);
    setError('');
  }

  async function handlePasswordLogin(e: FormEvent) {
    e.preventDefault();
    if (!pendingLoginUser) return;
    setSaving(true);
    setError('');
    try {
      const res = await api.loginUser(pendingLoginUser.id, loginPassword);
      closeForm();
      onLoggedIn(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Fel lösenord.');
    } finally {
      setSaving(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    setError('');
    try {
      const organization =
        role === 'redovisningsbyra' ? 'Extern Redovisningsbyrå' : 'St Peters Församling';
      if (mode === 'create') {
        const created = await api.createUser({
          name: name.trim(),
          email: email.trim(),
          role,
          title: title.trim(),
          organization,
          password: password || undefined,
        });
        closeForm();
        onUsersChanged(created);
      } else if (mode === 'edit' && editingUser) {
        const updated = await api.updateUser(editingUser.id, {
          name: name.trim(),
          email: email.trim(),
          role,
          title: title.trim(),
          organization,
          password: password || undefined,
          clear_password: clearPassword,
        });
        closeForm();
        onUsersChanged(currentUser?.id === updated.id ? updated : undefined);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte spara användaren.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!editingUser) return;
    if (!window.confirm(`Ta bort användaren "${editingUser.name}"?`)) return;
    setSaving(true);
    setError('');
    try {
      await api.deleteUser(editingUser.id);
      closeForm();
      onUsersChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte ta bort användaren.');
    } finally {
      setSaving(false);
    }
  }

  function renderUserTile(u: User, avatarClass: string, fallbackSubtitle: string) {
    return (
      <div key={u.id} className={`user-tile-wrap ${currentUser?.id === u.id ? 'active' : ''}`}>
        <button className="user-tile-main" onClick={() => handleUserClick(u)}>
          <div className={`avatar ${avatarClass}`}>{u.name.slice(0, 2).toUpperCase()}</div>
          <div className="user-tile-info">
            <strong className="user-tile-name">
              <span>{u.name}</span>
              {u.has_password && (
                <Lock size={12} className="lock-icon" aria-label="Skyddad med lösenord" />
              )}
            </strong>
            <span>{u.title || fallbackSubtitle}</span>
          </div>
          {currentUser?.id === u.id && <CheckCircle2 size={16} className="check-accent" />}
        </button>
        {canManageUsers && (
          <button
            type="button"
            className="tile-edit-btn"
            title={`Redigera ${u.name}`}
            onClick={(e) => {
              e.stopPropagation();
              startEdit(u);
            }}
          >
            <Pencil size={14} />
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="modal-backdrop">
      <div className="modal-card login-card">
        <div className="login-hero">
          <div style={{ flex: 1 }}>
            <h1>Välj användare för att hantera fakturor</h1>
          </div>
          {onClose && currentUser && (
            <button className="icon-btn" onClick={onClose} title="Stäng">
              <X size={18} />
            </button>
          )}
        </div>

        <div className="login-groups">
          {board.length > 0 && (
            <section className="login-group">
              <div className="login-group-header">
                <ShieldCheck size={16} />
                <span>Styrelsen</span>
              </div>
              <div className="user-grid">
                {board.map((u) => renderUserTile(u, 'avatar-navy', 'Styrelseledamot'))}
              </div>
            </section>
          )}

          {accounting.length > 0 && (
            <section className="login-group">
              <div className="login-group-header">
                <Building2 size={16} />
                <span>Extern Redovisningsbyrå</span>
              </div>
              <div className="user-grid">
                {accounting.map((u) => renderUserTile(u, 'avatar-emerald', 'Redovisningsbyrå'))}
              </div>
            </section>
          )}

          {admins.length > 0 && (
            <section className="login-group">
              <div className="login-group-header">
                <UserCheck size={16} />
                <span>Administratör</span>
              </div>
              <div className="user-grid">
                {admins.map((u) => renderUserTile(u, 'avatar-gold', 'Administratör'))}
              </div>
            </section>
          )}

          {mode === 'password' && pendingLoginUser && (
            <form
              onSubmit={handlePasswordLogin}
              className="settings-section"
              style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
            >
              <div className="section-title-row" style={{ marginBottom: 0 }}>
                <h3>
                  <KeyRound size={15} /> Ange lösenord för {pendingLoginUser.name}
                </h3>
                <button type="button" className="btn btn-ghost btn-sm" onClick={closeForm}>
                  Avbryt
                </button>
              </div>
              <div className="password-login-row">
                <input
                  type="password"
                  autoFocus
                  required
                  placeholder="Skriv lösenord..."
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                />
                <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                  {saving ? 'Kontrollerar...' : 'Logga in'}
                </button>
              </div>
              {error && <div className="alert-error">{error}</div>}
            </form>
          )}

          {(mode === 'create' || mode === 'edit') && (
            <form
              onSubmit={handleSubmit}
              className="settings-section"
              style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
            >
              <div className="section-title-row" style={{ marginBottom: 0 }}>
                <h3>{mode === 'create' ? 'Lägg till ny användare' : 'Redigera användare'}</h3>
                <button type="button" className="btn btn-ghost btn-sm" onClick={closeForm}>
                  Avbryt
                </button>
              </div>
              <div className="form-grid">
                <label>
                  <span>Namn</span>
                  <input
                    type="text"
                    required
                    placeholder="Förnamn Efternamn"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label>
                  <span>Roll</span>
                  <select value={role} onChange={(e) => setRole(e.target.value as UserRole)}>
                    <option value="styrelse">Styrelsen (Attest)</option>
                    <option value="redovisningsbyra">Extern Redovisningsbyrå</option>
                    <option value="admin">Administratör</option>
                  </select>
                </label>
                <label>
                  <span>Titel (valfritt)</span>
                  <input
                    type="text"
                    placeholder="t.ex. Kassör, Ledamot, Konsult"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                </label>
                <label>
                  <span>E-post (valfritt)</span>
                  <input
                    type="email"
                    placeholder="namn@exempel.se"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </label>
                <label className="span-2">
                  <span>
                    {mode === 'edit' && editingUser?.has_password
                      ? 'Nytt lösenord (lämna tomt för att behålla befintligt)'
                      : 'Lösenord (valfritt)'}
                  </span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    disabled={clearPassword}
                    placeholder={
                      mode === 'edit' && editingUser?.has_password
                        ? 'Skriv nytt lösenord för att byta...'
                        : 'Lämna tomt för inloggning utan lösenord'
                    }
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
              </div>

              {mode === 'edit' && editingUser?.has_password && (
                <label className="checkbox-inline">
                  <input
                    type="checkbox"
                    checked={clearPassword}
                    onChange={(e) => {
                      setClearPassword(e.target.checked);
                      if (e.target.checked) setPassword('');
                    }}
                  />
                  <span>Ta bort lösenordskrav för denna användare</span>
                </label>
              )}

              {error && <div className="alert-error">{error}</div>}
              <div className="btn-row" style={{ justifyContent: 'space-between' }}>
                <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                  {mode === 'create' ? <Plus size={14} /> : <Save size={14} />}
                  {saving ? 'Sparar...' : mode === 'create' ? 'Skapa användare' : 'Spara ändringar'}
                </button>
                {mode === 'edit' && users.length > 1 && (
                  <button
                    type="button"
                    className="btn btn-warn btn-sm"
                    disabled={saving}
                    onClick={handleDelete}
                  >
                    <Trash2 size={14} /> Ta bort
                  </button>
                )}
              </div>
            </form>
          )}

          {mode === 'none' && (canManageUsers || (currentUser && onLogout)) && (
            <div className="btn-row" style={{ justifyContent: 'space-between' }}>
              {canManageUsers ? (
                <button type="button" className="btn btn-secondary btn-sm" onClick={startCreate}>
                  <Plus size={14} /> Lägg till ny användare
                </button>
              ) : (
                <span />
              )}
              {currentUser && onLogout && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={onLogout}>
                  <LogOut size={14} /> Logga ut
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
