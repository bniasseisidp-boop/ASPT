import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, initializeCsrf } from './api';

type Role = 'SUPER_ADMIN' | 'ADMIN' | 'STOCK_MANAGER' | 'USER';
type PageId = 'dashboard' | 'stock' | 'requests' | 'movements' | 'documents' | 'reports' | 'team' | 'admin' | 'audit';
type User = { id: string; name: string; email: string; role: Role; active?: boolean; memberships: Membership[] };
type Establishment = { id: string; name: string; sectors: Sector[] };
type Sector = { id: string; name: string; establishmentId: string; establishment?: { id: string; name: string } };
type Membership = { establishmentId: string; sectorId?: string | null; establishment?: { name: string }; sector?: { name: string } | null };
type Item = { id: string; name: string; category: string; unit: string; threshold: number; stock: StockLevel[] };
type StockLevel = { id: string; quantity: number; item: Item; sector: Sector };
type RequestRecord = {
  id: string; reference: string; quantity: number; status: string; note?: string | null;
  refusalReason?: string | null; requestedAt: string; item: Item; sector: Sector;
  requester: { id: string; name: string }; createdBy: { name: string };
};
type Movement = {
  id: string; reference: string; kind: string; quantity: number; delta: number;
  note?: string | null; createdAt: string; item: Item; sector: Sector; actor: { name: string };
  corrections?: { delta: number }[];
};
type DocumentRecord = {
  id: string; reference: string; kind: string; createdAt: string;
  movement?: Movement | null;
  request?: RequestRecord & { issuedBy?: { name: string } | null } | null;
};
type AuditEntry = { id: string; action: string; entity: string; entityId?: string | null; createdAt: string; actor?: { name: string; email: string } | null };
type AlertRecipient = { sectorId: string; userId: string; user: Pick<User, 'id' | 'name' | 'email' | 'active'>; sector: Sector };
type AlertSettings = { dailyReminderTime: string; smtpConfigured: boolean; recipients: AlertRecipient[] };
type SmtpSettings = { configured: boolean; host: string; port: number; secure: boolean; fromAddress: string };
type AuthChallenge = { requiresTwoFactor: true; setupRequired: boolean; challengeToken: string; otpAuthUri?: string; mustChangePassword?: boolean };

const UNIT_GROUPS = [
  {
    label: 'Comptage',
    values: ['unité(s)', 'pièce(s)', 'paire(s)', 'douzaine', 'lot(s)', 'ensemble(s)', 'kit(s)'],
  },
  {
    label: 'Conditionnement',
    values: ['boîte(s)', 'carton(s)', 'paquet(s)', 'sachet(s)', 'rouleau(x)', 'ramette(s)', 'feuille(s)', 'sac(s)', 'palette(s)', 'bouteille(s)', 'bidon(s)', 'flacon(s)'],
  },
  {
    label: 'Poids',
    values: ['g', 'kg', 'tonne(s)'],
  },
  {
    label: 'Volume',
    values: ['mL', 'L', 'm³'],
  },
  {
    label: 'Longueur et surface',
    values: ['mm', 'cm', 'm', 'cm²', 'm²'],
  },
  {
    label: 'Durée',
    values: ['heure(s)', 'jour(s)'],
  },
] as const;

const CUSTOM_UNIT = '__custom__';

const pageTitles: Record<PageId, string> = {
  dashboard: 'Vue d’ensemble',
  stock: 'Articles & stocks',
  requests: 'Demandes',
  movements: 'Mouvements',
  documents: 'Bons & décharges',
  reports: 'Rapports',
  team: 'Équipe & accès',
  admin: 'Établissements & secteurs',
  audit: 'Journal d’activité',
};

const roleTitles: Record<Role, string> = {
  SUPER_ADMIN: 'Super administrateur',
  ADMIN: 'Administrateur',
  STOCK_MANAGER: 'Gestionnaire de stock',
  USER: 'Utilisateur',
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Une erreur inattendue est survenue.';
}

function dateLabel(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function dateOnlyLabel(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long' }).format(date);
}

function numberLabel(value: number): string {
  return new Intl.NumberFormat('fr-FR').format(value);
}

function isAdmin(role: Role): boolean {
  return role === 'SUPER_ADMIN' || role === 'ADMIN';
}

function isStockManager(role: Role): boolean {
  return role !== 'USER';
}

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    PENDING: 'À traiter',
    APPROVED: 'Acceptée',
    REJECTED: 'Refusée',
    AWAITING_SIGNATURE: 'À signer',
    COMPLETED: 'Remise confirmée',
    CONTESTED: 'Contestée',
    ENTRY: 'Entrée',
    ISSUE: 'Sortie',
    ADJUSTMENT: 'Ajustement',
  };
  return labels[status] ?? status;
}

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [bootstrapRequired, setBootstrapRequired] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const [serviceReady, setServiceReady] = useState(false);
  const [connectionRetry, setConnectionRetry] = useState(0);
  const [authChallenge, setAuthChallenge] = useState<AuthChallenge | null>(null);
  const [passwordChangeRequired, setPasswordChangeRequired] = useState(false);
  const [resetPasswordToken, setResetPasswordToken] = useState('');
  const [qrImage, setQrImage] = useState('');
  const [authError, setAuthError] = useState('');
  const [pageError, setPageError] = useState('');
  const [page, setPage] = useState<PageId>('dashboard');
  const [pageData, setPageData] = useState<Record<string, unknown>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [reportMonth, setReportMonth] = useState(new Date().toISOString().slice(0, 7));
  const [documentPreview, setDocumentPreview] = useState<DocumentRecord | null>(null);

  useEffect(() => {
    let active = true;
    setInitializing(true);
    void (async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await initializeCsrf();
          const status = await api<{ required: boolean }>('/auth/bootstrap-status');
          if (!active) return;
          setBootstrapRequired(status.required);
          if (!status.required) {
            try {
              const currentUser = await api<User>('/auth/me');
              if (active) setUser(currentUser);
            } catch (error) {
              if (!(error instanceof ApiError) || error.status !== 401) throw error;
            }
          }
          setServiceReady(true);
          setAuthError('');
          return;
        } catch (error) {
          if (!active) return;
          if (attempt === 4) {
            setAuthError(`Le service est indisponible : ${messageOf(error)}`);
          } else {
            await new Promise((resolve) => window.setTimeout(resolve, Math.min(500 * 2 ** attempt, 2500)));
          }
        }
      }
    })().finally(() => {
      if (active) setInitializing(false);
    });
    return () => { active = false; };
  }, [connectionRetry]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.pathname === '/reset-password') {
      setResetPasswordToken(url.searchParams.get('token') ?? '');
    }
  }, []);

  useEffect(() => {
    const otpAuthUri = authChallenge?.otpAuthUri;
    if (!otpAuthUri) {
      setQrImage('');
      return;
    }
    let active = true;
    void import('qrcode')
      .then(({ default: QRCode }) => QRCode.toDataURL(otpAuthUri, { width: 220, margin: 1 }))
      .then((image) => { if (active) setQrImage(image); })
      .catch(() => { if (active) setAuthError('Impossible de préparer le code QR. Copiez le lien de configuration affiché.'); });
    return () => { active = false; };
  }, [authChallenge]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    setLoading(true);
    setPageError('');
    void loadPage(page, reportMonth)
      .then((result) => { if (active) setPageData(result); })
      .catch((error: unknown) => {
        if (!active) return;
        if (error instanceof ApiError && error.status === 401) {
          setUser(null);
          setAuthChallenge(null);
          setAuthError('Votre session a expiré. Connectez-vous de nouveau.');
        } else {
          setPageError(messageOf(error));
        }
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [user, page, reportMonth, refreshKey]);

  async function loadPage(currentPage: PageId, month: string): Promise<Record<string, unknown>> {
    if (currentPage === 'dashboard') return { dashboard: await api('/dashboard') };
    if (currentPage === 'stock') {
      const [items, stock, sectors] = await Promise.all([
        api<Item[]>('/items'), api<StockLevel[]>('/stock'), api<Sector[]>('/sectors'),
      ]);
      return { items, stock, sectors };
    }
    if (currentPage === 'requests') {
      const [requests, items, sectors, users] = await Promise.all([
        api<RequestRecord[]>('/requests'), api<Item[]>('/items'), api<Sector[]>('/sectors'),
        user && isAdmin(user.role) ? api<User[]>('/users') : Promise.resolve([] as User[]),
      ]);
      return { requests, items, sectors, users, pendingCount: requests.filter((request) => request.status === 'PENDING').length };
    }
    if (currentPage === 'movements') return { movements: await api<Movement[]>('/movements') };
    if (currentPage === 'documents') return { documents: await api<DocumentRecord[]>('/documents') };
    if (currentPage === 'reports') return { report: await api<{ month: string; movements: Movement[] }>(`/reports?month=${encodeURIComponent(month)}`) };
    if (currentPage === 'team') {
      const [users, establishments, sectors] = await Promise.all([
        api<User[]>('/users'), api<Establishment[]>('/establishments'), api<Sector[]>('/sectors'),
      ]);
      return { users, establishments, sectors };
    }
    if (currentPage === 'admin') {
      const [establishments, sectors, users, alertSettings, smtpSettings] = await Promise.all([
        api<Establishment[]>('/establishments'),
        api<Sector[]>('/sectors'),
        api<User[]>('/users'),
        api<AlertSettings>('/alerts/settings'),
        user?.role === 'SUPER_ADMIN' ? api<SmtpSettings>('/super-admin/smtp-settings') : Promise.resolve(undefined),
      ]);
      return { establishments, sectors, users, alertSettings, smtpSettings };
    }
    return { audit: await api<AuditEntry[]>('/audit') };
  }

  async function submitAuthentication(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setAuthError('');
    const form = new FormData(event.currentTarget);
    const input = Object.fromEntries(form.entries());
    try {
      const challenge = bootstrapRequired
        ? await api<AuthChallenge>('/auth/bootstrap', {
          method: 'POST',
          body: JSON.stringify({
            name: input.name,
            email: input.email,
            password: input.password,
            bootstrapToken: input.bootstrapToken,
          }),
        })
        : await api<AuthChallenge>('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email: input.email, password: input.password }),
        });
      setAuthChallenge(challenge);
      setNotice('');
    } catch (error) {
      const text = messageOf(error);
      setAuthError(text);
      if (
        error instanceof ApiError
        && (error.status === 401 || /expiré|maximum|recommencez/i.test(text))
      ) {
        setAuthChallenge(null);
      }
    } finally {
      setBusy(false);
    }
  }

  async function verifyCode(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!authChallenge || busy) return;
    setBusy(true);
    setAuthError('');
    const form = new FormData(event.currentTarget);
    try {
      const result = await api<{ user: User & { mustChangePassword?: boolean } }>('/auth/verify-2fa', {
        method: 'POST',
        body: JSON.stringify({
          challengeToken: authChallenge.challengeToken,
          code: form.get('code'),
        }),
      });
      setUser(result.user);
      setPasswordChangeRequired(Boolean(result.user.mustChangePassword || authChallenge.mustChangePassword));
      setBootstrapRequired(false);
      setAuthChallenge(null);
      setPage('dashboard');
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 429)) {
        const text = messageOf(error);
        setAuthError(text);
        if (/expiré|invalide|sécurité|jeton|maximum|recommencez/i.test(text)) {
          setAuthChallenge(null);
        }
      } else {
        setAuthError(messageOf(error));
      }
    } finally {
      setBusy(false);
    }
  }

  async function logout(): Promise<void> {
    try {
      await api('/auth/logout', { method: 'POST' });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        setPageError(messageOf(error));
      }
    } finally {
      setUser(null);
      setPage('dashboard');
      setPageData({});
      setAuthChallenge(null);
      setAuthError('');
    }
  }

  async function perform(
    path: string,
    body: unknown,
    method = 'POST',
    successText = 'Enregistré.',
  ): Promise<void> {
    if (busy) return;
    setBusy(true);
    setPageError('');
    try {
      await api(path, { method, body: JSON.stringify(body) });
      setNotice(successText);
      setRefreshKey((key) => key + 1);
    } catch (error) {
      setPageError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }

  function navigate(next: PageId): void {
    setPage(next);
    setPageError('');
    setNotice('');
    setDocumentPreview(null);
  }

  if (initializing) return <main className="loading-screen" aria-live="polite">Connexion au service sécurisé…</main>;
  if (resetPasswordToken) {
    return <ResetPasswordScreen
      token={resetPasswordToken}
      busy={busy}
      onCancel={() => {
        setResetPasswordToken('');
        window.history.replaceState({}, '', '/');
      }}
    />;
  }
  if (passwordChangeRequired) {
    return <PasswordChangeScreen
      busy={busy}
      onComplete={() => setPasswordChangeRequired(false)}
    />;
  }
  if (!user) {
    return <AuthScreen
      bootstrapRequired={bootstrapRequired}
      serviceReady={serviceReady}
      challenge={authChallenge}
      qrImage={qrImage}
      error={authError}
      busy={busy}
      onRetry={() => setConnectionRetry((retry) => retry + 1)}
      onAuthenticate={submitAuthentication}
      onVerify={verifyCode}
      onCancelChallenge={() => { setAuthChallenge(null); setAuthError(''); }}
      onForgotPassword={async (email) => {
        await api('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
      }}
    />;
  }

  const pages: PageId[] = isAdmin(user.role)
    ? ['dashboard', 'stock', 'requests', 'movements', 'documents', 'reports', 'admin', 'team', 'audit']
    : user.role === 'STOCK_MANAGER'
      ? ['dashboard', 'stock', 'requests', 'movements', 'documents', 'reports']
      : ['dashboard', 'stock', 'requests', 'documents'];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); navigate('dashboard'); }}>
          <img src="/logo-aspt.png" alt="Logo de l’ASPT" />
          <span><strong>ASPT</strong><small>GESTION DE STOCK</small></span>
        </a>
        <p className="nav-caption">ESPACE DE TRAVAIL</p>
        <nav className="main-nav" aria-label="Navigation principale">
          {pages.map((item) => (
            <button key={item} className={`nav-link ${page === item ? 'active' : ''}`} onClick={() => navigate(item)}>
              <span className="nav-mark" aria-hidden="true">{pageTitles[item].slice(0, 1)}</span>
              <span>{pageTitles[item]}</span>
              {item === 'requests' && Number(pageData.pendingCount) > 0 && <span className="nav-count">{pageData.pendingCount as number}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="secure-card"><span className="secure-dot" /> Session sécurisée<br /><small>Authentification à deux facteurs</small></div>
          <div className="sidebar-user">
            <div className="avatar">{user.name.split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()}</div>
            <div className="user-copy"><strong>{user.name}</strong><span>{roleTitles[user.role]}</span></div>
          </div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div><span className="crumb">Gestion de stock <b>/</b> {pageTitles[page]}</span></div>
          <div className="topbar-actions">
            <span className="role-pill">{roleTitles[user.role]}</span>
            <button className="btn btn-secondary" onClick={() => setPasswordChangeRequired(true)}>Changer le mot de passe</button>
            <button className="btn btn-quiet" onClick={() => void logout()}>Se déconnecter</button>
          </div>
        </header>
        <section className="page-content">
          <PageHeader title={pageTitles[page]} subtitle={pageSubtitle(page)} />
          {notice && <p className="notice success" role="status">{notice}</p>}
          {pageError && <p className="notice error" role="alert">{pageError}</p>}
          {loading && <div className="loading-line">Chargement des données…</div>}
          {!loading && renderPage(page, pageData, user, busy, perform, setDocumentPreview, reportMonth, setReportMonth)}
        </section>
        <footer className="page-footer"><span>Agence Sénégalaise de Promotion Touristique</span><span>Accès limité à votre rôle et à vos secteurs</span></footer>
      </main>
      {documentPreview && <DocumentModal documentData={documentPreview} onClose={() => setDocumentPreview(null)} />}
    </div>
  );
}

function pageSubtitle(page: PageId): string {
  const descriptions: Record<PageId, string> = {
    dashboard: 'Suivez les niveaux de stock et les opérations à traiter.',
    stock: 'Consultez les articles et les quantités disponibles par secteur.',
    requests: 'Traitez les demandes et suivez les remises aux bénéficiaires.',
    movements: 'Historique des entrées, sorties et ajustements.',
    documents: 'Consultez et imprimez les pièces liées aux mouvements.',
    reports: 'Analyse des mouvements enregistrés pour la période choisie.',
    team: 'Gérez les comptes, les rôles et les affectations.',
    admin: 'Configurez les établissements et leurs secteurs.',
    audit: 'Historique chronologique des opérations et des accès.',
  };
  return descriptions[page];
}

function PasswordChangeScreen({ busy, onComplete }: { busy: boolean; onComplete: () => void }) {
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const passwordStrength = newPassword.length >= 16 && /[A-Z]/.test(newPassword) && /\d/.test(newPassword) && /[^A-Za-z0-9]/.test(newPassword)
    ? 'Fort'
    : newPassword.length >= 14
      ? 'Moyen'
      : 'À renforcer';
  return (
    <main className="password-change-screen">
      <section className="password-change-card">
        <img src="/logo-aspt.png" alt="Logo ASPT" />
        <span className="eyebrow">CHANGEMENT OBLIGATOIRE</span>
        <h1>Créez votre nouveau mot de passe</h1>
        <p className="muted">Ce mot de passe temporaire ne pourra plus être utilisé après ce changement.</p>
        {done ? (
          <>
            <p className="notice success">Mot de passe modifié avec succès.</p>
            <button className="btn btn-primary btn-block" onClick={onComplete}>Continuer</button>
          </>
        ) : (
          <form className="auth-form" onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const confirmPassword = String(form.get('confirmPassword') ?? '');
            if (String(form.get('newPassword')) !== confirmPassword) {
              setError('La confirmation ne correspond pas au nouveau mot de passe.');
              return;
            }
            setError('');
            void api('/auth/change-password', {
              method: 'POST',
              body: JSON.stringify({
                currentPassword: form.get('currentPassword'),
                newPassword: form.get('newPassword'),
              }),
            }).then(() => setDone(true)).catch((caught) => setError(messageOf(caught)));
          }}>
            <label htmlFor="currentPassword">Mot de passe actuel ou temporaire</label>
            <input id="currentPassword" name="currentPassword" type="password" autoComplete="current-password" minLength={14} maxLength={128} required />
            <label htmlFor="newPassword">Nouveau mot de passe</label>
            <input id="newPassword" name="newPassword" type="password" autoComplete="new-password" minLength={14} maxLength={128} value={newPassword} onChange={(event) => setNewPassword(event.currentTarget.value)} required />
            <div className={`password-strength strength-${passwordStrength.toLowerCase().replace(' ', '-')}`}><span /><b>Force : {passwordStrength}</b></div>
            <label htmlFor="confirmPassword">Confirmer le nouveau mot de passe</label>
            <input id="confirmPassword" name="confirmPassword" type="password" autoComplete="new-password" minLength={14} maxLength={128} required />
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="btn btn-primary btn-block" disabled={busy}>Changer le mot de passe</button>
          </form>
        )}
      </section>
    </main>
  );
}

function ResetPasswordScreen({ token, busy, onCancel }: { token: string; busy: boolean; onCancel: () => void }) {
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  return (
    <main className="password-change-screen">
      <section className="password-change-card">
        <img src="/logo-aspt.png" alt="Logo ASPT" />
        <span className="eyebrow">RÉINITIALISATION SÉCURISÉE</span>
        <h1>Créer un nouveau mot de passe</h1>
        {done ? (
          <>
            <p className="notice success">Mot de passe réinitialisé. Vous pouvez vous reconnecter.</p>
            <button className="btn btn-primary btn-block" onClick={onCancel}>Retour à la connexion</button>
          </>
        ) : (
          <form className="auth-form" onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const confirmPassword = String(form.get('confirmPassword') ?? '');
            if (String(form.get('password')) !== confirmPassword) {
              setError('La confirmation ne correspond pas au nouveau mot de passe.');
              return;
            }
            setError('');
            void api('/auth/reset-password', {
              method: 'POST',
              body: JSON.stringify({
                token,
                code: form.get('code'),
                password: form.get('password'),
              }),
            }).then(() => setDone(true)).catch((caught) => setError(messageOf(caught)));
          }}>
            <label htmlFor="resetCode">Code à 6 chiffres de votre application d’authentification</label>
            <input id="resetCode" name="code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" required />
            <label htmlFor="resetPassword">Nouveau mot de passe</label>
            <input id="resetPassword" name="password" type="password" autoComplete="new-password" minLength={14} maxLength={128} value={newPassword} onChange={(event) => setNewPassword(event.currentTarget.value)} required />
            <label htmlFor="resetConfirmPassword">Confirmer le nouveau mot de passe</label>
            <input id="resetConfirmPassword" name="confirmPassword" type="password" autoComplete="new-password" minLength={14} maxLength={128} required />
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="btn btn-primary btn-block" disabled={busy}>Réinitialiser</button>
            <button type="button" className="text-button" onClick={onCancel}>Annuler</button>
          </form>
        )}
      </section>
    </main>
  );
}

function AuthScreen(props: {
  bootstrapRequired: boolean;
  serviceReady: boolean;
  challenge: AuthChallenge | null;
  qrImage: string;
  error: string;
  busy: boolean;
  onRetry: () => void;
  onAuthenticate: (event: FormEvent<HTMLFormElement>) => void;
  onVerify: (event: FormEvent<HTMLFormElement>) => void;
  onCancelChallenge: () => void;
  onForgotPassword: (email: string) => Promise<void>;
}) {
  const [forgotMode, setForgotMode] = useState(false);
  const [forgotSent, setForgotSent] = useState(false);
  const [forgotError, setForgotError] = useState('');
  return (
    <main className="auth-screen">
      <section className="auth-visual">
        <a className="brand auth-brand" href="/"><img src="/logo-aspt.png" alt="Logo de l’ASPT" /><span><strong>ASPT</strong><small>GESTION DE STOCK</small></span></a>
        <div className="auth-message"><span className="kicker">ESPACE DE GESTION</span><h1>Votre stock.<br /><span>Maîtrisé, sécurisé.</span></h1><p>Une gestion claire des articles, demandes, mouvements et établissements.</p></div>
        <svg className="auth-activity-chart" viewBox="0 0 360 112" role="presentation" aria-hidden="true">
          <path className="auth-chart-grid" d="M18 20H342 M18 56H342 M18 92H342" />
          <path className="auth-chart-area" d="M18 88 C58 72 72 82 104 58 S156 76 188 48 S246 62 278 34 S318 48 342 22 L342 112 L18 112 Z" />
          <path className="auth-chart-line" d="M18 88 C58 72 72 82 104 58 S156 76 188 48 S246 62 278 34 S318 48 342 22" />
          <g className="auth-chart-bars">
            <rect x="62" y="82" width="7" height="18" rx="3" />
            <rect x="112" y="68" width="7" height="32" rx="3" />
            <rect x="162" y="74" width="7" height="26" rx="3" />
            <rect x="212" y="52" width="7" height="48" rx="3" />
            <rect x="262" y="58" width="7" height="42" rx="3" />
            <rect x="312" y="38" width="7" height="62" rx="3" />
          </g>
        </svg>
        <div className="auth-benefits">
          <div><strong>Accès contrôlé</strong><span>Rôles et périmètres par secteur</span></div>
          <div><strong>Traçabilité complète</strong><span>Chaque opération est enregistrée</span></div>
          <div><strong>Données centralisées</strong><span>Un suivi partagé par vos équipes</span></div>
        </div>
        <footer className="auth-developer">Développé par <strong>MULTI BRAIN TECH</strong></footer>
      </section>
      <section className="auth-panel">
        <div className="auth-card">
          <div className="auth-mobile-brand"><img src="/logo-aspt.png" alt="Logo de l’ASPT" /><strong>ASPT</strong></div>
          <div className="auth-mobile-animation" aria-hidden="true"><span /><span /><span /><span /><span /></div>
          {!props.serviceReady ? (
            <>
              <span className="eyebrow">SERVICE INDISPONIBLE</span>
              <h2>Connexion impossible</h2>
              <p className="muted">Vérifiez que l’API est démarrée, puis réessayez.</p>
              {props.error && <p className="form-error" role="alert">{props.error}</p>}
              <button type="button" className="btn btn-primary btn-block" onClick={props.onRetry} disabled={props.busy}>Réessayer</button>
            </>
          ) : props.challenge ? (
            <>
              <span className="eyebrow">SÉCURITÉ DU COMPTE</span>
              <h2>{props.challenge.setupRequired ? 'Activez la double authentification' : 'Vérifiez votre identité'}</h2>
              <p className="muted">{props.challenge.setupRequired ? 'Scannez ce code avec une application d’authentification, puis saisissez le code à six chiffres.' : 'Saisissez le code à six chiffres de votre application d’authentification.'}</p>
              {props.challenge.setupRequired && <div className="qr-box">{props.qrImage ? <img src={props.qrImage} alt="Code QR pour configurer l’application d’authentification" /> : <p>Préparation du code QR…</p>}</div>}
              {props.challenge.setupRequired && props.challenge.otpAuthUri && <details className="otp-fallback"><summary>Saisie manuelle du code de configuration</summary><code>{props.challenge.otpAuthUri}</code></details>}
              <form className="auth-form" onSubmit={props.onVerify}>
                <label htmlFor="totp-code">Code d’authentification</label>
                <input id="totp-code" name="code" inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" maxLength={6} required />
                {props.error && <p className="form-error" role="alert">{props.error}</p>}
                <button className="btn btn-primary btn-block" disabled={props.busy}>{props.busy ? 'Vérification…' : 'Vérifier et continuer'}</button>
                <button type="button" className="text-button" onClick={props.onCancelChallenge}>Retour à la connexion</button>
              </form>
            </>
          ) : (
            <>
              <span className="eyebrow">{props.bootstrapRequired ? 'INITIALISATION SÉCURISÉE' : 'ACCÈS SÉCURISÉ'}</span>
              <h2>{props.bootstrapRequired ? 'Créer le compte principal' : 'Connectez-vous'}</h2>
              <p className="muted">{props.bootstrapRequired ? 'Créez le premier compte administrateur. Aucun compte n’est préinstallé.' : 'Utilisez les identifiants qui vous ont été remis par votre administrateur.'}</p>
              <form className="auth-form" onSubmit={props.onAuthenticate}>
                {props.bootstrapRequired && <>
                  <label htmlFor="bootstrap-name">Nom complet</label><input id="bootstrap-name" name="name" autoComplete="name" minLength={2} maxLength={120} required />
                </>}
                <label htmlFor="email">Adresse e-mail</label><input id="email" name="email" type="email" autoComplete="username" maxLength={254} required />
                <label htmlFor="password">Mot de passe</label><input id="password" name="password" type="password" autoComplete={props.bootstrapRequired ? 'new-password' : 'current-password'} minLength={props.bootstrapRequired ? 14 : 1} maxLength={128} required />
                {props.bootstrapRequired && <>
                  <label htmlFor="bootstrap-token">Code initial (BOOTSTRAP_TOKEN du fichier .env)</label><input id="bootstrap-token" name="bootstrapToken" type="password" minLength={32} maxLength={128} autoComplete="off" required />
                </>}
                  {props.bootstrapRequired && <p className="field-note">Aucun mot de passe n’est préinstallé. Conservez ce code localement et ne le partagez pas.</p>}
                {props.error && <p className="form-error" role="alert">{props.error}</p>}
                <button className="btn btn-primary btn-block" disabled={props.busy}>{props.busy ? 'Veuillez patienter…' : props.bootstrapRequired ? 'Initialiser le compte' : 'Continuer'}</button>
              </form>
              {!props.bootstrapRequired && (
                forgotMode ? (
                  <form className="auth-form" onSubmit={(event) => {
                    event.preventDefault();
                    const form = new FormData(event.currentTarget);
                    setForgotError('');
                    void props.onForgotPassword(String(form.get('forgotEmail') ?? ''))
                      .then(() => setForgotSent(true))
                      .catch((caught) => setForgotError(messageOf(caught)));
                  }}>
                    <label htmlFor="forgotEmail">Adresse e-mail du compte</label>
                    <input id="forgotEmail" name="forgotEmail" type="email" autoComplete="email" maxLength={254} required />
                    {forgotError && <p className="form-error" role="alert">{forgotError}</p>}
                    {forgotSent && <p className="recovery-success">Si le compte existe et que l’email est configuré, un lien sécurisé vient d’être envoyé. Le lien expire dans 30 minutes.</p>}
                    <button className="btn btn-secondary btn-block" disabled={props.busy || forgotSent}>{forgotSent ? 'Demande envoyée si le compte existe' : 'Envoyer le lien de récupération'}</button>
                    <button type="button" className="text-button" onClick={() => { setForgotMode(false); setForgotSent(false); }}>Retour à la connexion</button>
                  </form>
                ) : (
                  <button type="button" className="text-button auth-forgot" onClick={() => setForgotMode(true)}>Mot de passe oublié ?</button>
                )
              )}
              <p className="auth-security-note">Les connexions sont protégées par une vérification à deux facteurs. Les données sont enregistrées sur le serveur.</p>
            </>
          )}
        </div>
        <footer className="auth-mobile-developer">Développé par <strong>MULTI BRAIN TECH</strong></footer>
      </section>
    </main>
  );
}

function PageHeader({ title, subtitle, actions }: { title: string; subtitle: string; actions?: ReactNode }) {
  return <div className="page-heading"><div><span className="eyebrow">GESTION DES STOCKS</span><h1>{title}</h1><p>{subtitle}</p></div>{actions && <div className="heading-actions">{actions}</div>}</div>;
}

function renderPage(
  page: PageId,
  data: Record<string, unknown>,
  user: User,
  busy: boolean,
  perform: (path: string, body: unknown, method?: string, successText?: string) => Promise<void>,
  setDocumentPreview: (document: DocumentRecord) => void,
  reportMonth: string,
  setReportMonth: (month: string) => void,
): ReactNode {
  if (page === 'dashboard') return <Dashboard data={data.dashboard as DashboardData | undefined} />;
  if (page === 'stock') return <StockPage data={data} user={user} busy={busy} perform={perform} />;
  if (page === 'requests') return <RequestsPage data={data} user={user} busy={busy} perform={perform} />;
  if (page === 'movements') return <MovementsPage movements={(data.movements as Movement[] | undefined) ?? []} user={user} busy={busy} perform={perform} />;
  if (page === 'documents') return <DocumentsPage documents={(data.documents as DocumentRecord[] | undefined) ?? []} setPreview={setDocumentPreview} user={user} busy={busy} perform={perform} />;
  if (page === 'reports') return <ReportsPage report={data.report as { month: string; movements: Movement[] } | undefined} month={reportMonth} setMonth={setReportMonth} />;
  if (page === 'team') return <TeamPage data={data} user={user} busy={busy} perform={perform} />;
  if (page === 'admin') return <AdminPage data={data} user={user} busy={busy} perform={perform} />;
  return <AuditPage entries={(data.audit as AuditEntry[] | undefined) ?? []} user={user} busy={busy} perform={perform} />;
}

type DashboardData = {
  itemCount: number;
  pendingRequests: number;
  lowStockCount: number;
  lowStock: StockLevel[];
  recentMovements: Movement[];
};

function Dashboard({ data }: { data?: DashboardData }) {
  const chartMovements = (data?.recentMovements ?? []).slice(0, 7).reverse();
  return <>
    <div className="metric-grid">
      <Metric title="Articles actifs" value={data?.itemCount} detail="Références du catalogue" />
      <Metric title="Demandes à traiter" value={data?.pendingRequests} detail="En attente de décision" />
      <Metric title="Alertes de stock" value={data?.lowStockCount} detail="Au seuil ou en dessous" />
    </div>
    <MovementChart movements={chartMovements} />
    <div className="content-grid">
      <section className="panel"><PanelTitle title="Niveaux à surveiller" detail="Quantités issues de la base de données" />
        <DataTable headers={['ARTICLE', 'SECTEUR', 'QUANTITÉ', 'SEUIL']} empty="Aucun niveau de stock à afficher." rows={(data?.lowStock ?? []).map((level) => <tr key={level.id}><td><strong>{level.item.name}</strong><small>{level.item.category}</small></td><td>{level.sector.establishment?.name} · {level.sector.name}</td><td className={level.quantity <= level.item.threshold ? 'warning-text' : ''}>{numberLabel(level.quantity)} {level.item.unit}</td><td>{numberLabel(level.item.threshold)} {level.item.unit}</td></tr>)} />
      </section>
      <section className="panel"><PanelTitle title="Mouvements récents" detail="Activité enregistrée" />
        <div className="activity-list">{(data?.recentMovements ?? []).length ? data?.recentMovements.map((movement) => <div className="activity-row" key={movement.id}><span className={`movement-mark ${movement.delta < 0 ? 'out' : ''}`}>{movement.delta < 0 ? '−' : '+'}</span><div><strong>{movement.item.name}</strong><small>{movement.sector.establishment?.name} · {movement.actor.name}</small></div><b>{movement.delta > 0 ? '+' : ''}{numberLabel(movement.delta)}</b></div>) : <EmptyState>Aucun mouvement enregistré.</EmptyState>}</div>
      </section>
    </div>
  </>;
}

function MovementChart({ movements }: { movements: Movement[] }) {
  const maximum = Math.max(1, ...movements.map((movement) => Math.abs(movement.delta)));
  return <section className="panel movement-chart-panel">
    <PanelTitle title="Évolution des mouvements" detail="Dernières opérations de la base; la valeur garde l’unité de chaque article" />
    {movements.length ? (
      <div className="movement-chart" role="list" aria-label="Graphique des quantités des mouvements récents">
        {movements.map((movement, index) => {
          const valueHeight = Math.max(8, (Math.abs(movement.delta) / maximum) * 68);
          return <div
            className="movement-chart-column"
            role="listitem"
            key={movement.id}
            title={`${movement.item.name} · ${dateLabel(movement.createdAt)}`}
          >
            <strong className={movement.delta < 0 ? 'negative-value' : ''}>{movement.delta > 0 ? '+' : ''}{numberLabel(movement.delta)} {movement.item.unit}</strong>
            <div className={`movement-chart-bar ${movement.delta < 0 ? 'negative' : ''}`} style={{ height: `${valueHeight}%`, animationDelay: `${index * 80}ms` }} />
            <small>{new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: '2-digit' }).format(new Date(movement.createdAt))}</small>
          </div>;
        })}
      </div>
    ) : <EmptyState>Le graphique s’affichera après les premières opérations enregistrées.</EmptyState>}
  </section>;
}

function Metric({ title, value, detail }: { title: string; value?: number; detail: string }) {
  const displayedValue = useAnimatedNumber(value);
  return <article className="metric-card"><span>{title}</span><strong>{displayedValue === undefined ? '—' : numberLabel(displayedValue)}</strong><small>{detail}</small></article>;
}

function useAnimatedNumber(value?: number): number | undefined {
  const [displayedValue, setDisplayedValue] = useState<number>();
  const previousValue = useRef(0);

  useEffect(() => {
    if (value === undefined) {
      setDisplayedValue(undefined);
      previousValue.current = 0;
      return;
    }

    const startValue = previousValue.current;
    const startTime = performance.now();
    const duration = 650;
    let frame = 0;

    const animate = (now: number) => {
      const progress = Math.min((now - startTime) / duration, 1);
      const eased = 1 - (1 - progress) ** 3;
      const nextValue = Math.round(startValue + (value - startValue) * eased);
      previousValue.current = nextValue;
      setDisplayedValue(nextValue);
      if (progress < 1) frame = requestAnimationFrame(animate);
    };

    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [value]);

  return displayedValue;
}

function PanelTitle({ title, detail }: { title: string; detail: string }) {
  return <div className="panel-title"><div><h2>{title}</h2><p>{detail}</p></div></div>;
}

function DataTable({ headers, rows, empty }: { headers: string[]; rows: ReactNode[]; empty: string }) {
  return <div className="table-wrap"><table><thead><tr>{headers.map((header) => <th key={header}>{header}</th>)}</tr></thead><tbody>{rows.length ? rows : <tr><td className="empty-cell" colSpan={headers.length}>{empty}</td></tr>}</tbody></table></div>;
}

function EmptyState({ children }: { children: ReactNode }) {
  return <div className="empty-state">{children}</div>;
}

function StockPage({ data, user, busy, perform }: { data: Record<string, unknown>; user: User; busy: boolean; perform: (path: string, body: unknown, method?: string, successText?: string) => Promise<void> }) {
  const items = (data.items as Item[] | undefined) ?? [];
  const stock = (data.stock as StockLevel[] | undefined) ?? [];
  const sectors = (data.sectors as Sector[] | undefined) ?? [];
  const [category, setCategory] = useState('');
  const [unit, setUnit] = useState('');
  const [customUnit, setCustomUnit] = useState('');
  const [filter, setFilter] = useState('');
  const [entryItemId, setEntryItemId] = useState('');
  const [stockDeleteTarget, setStockDeleteTarget] = useState<{ kind: 'item' | 'level'; id: string; name: string } | null>(null);
  const visibleItems = useMemo(() => items.filter((item) => !filter || `${item.name} ${item.category}`.toLowerCase().includes(filter.toLowerCase())), [items, filter]);
  return <>
    {isAdmin(user.role) && <section className="panel form-panel"><PanelTitle title="Ajouter un article" detail="Le catalogue est partagé par les établissements." />
      <form className="inline-form" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const selectedUnit = String(form.get('unit') ?? '');
        const unitValue = selectedUnit === CUSTOM_UNIT ? customUnit.trim() : selectedUnit;
        void perform('/items', { name: form.get('name'), category, unit: unitValue, threshold: Number(form.get('threshold')) }, 'POST', 'Article ajouté au catalogue.');
        event.currentTarget.reset(); setCategory(''); setUnit(''); setCustomUnit('');
      }}>
        <Field label="Nom de l’article"><input name="name" minLength={2} maxLength={160} required /></Field>
        <Field label="Catégorie"><input value={category} onChange={(event) => setCategory(event.target.value)} minLength={2} maxLength={100} required /></Field>
        <Field label="Unité"><select name="unit" value={unit} onChange={(event) => setUnit(event.target.value)} required>
          <option value="">Choisir une unité</option>
          {UNIT_GROUPS.map((group) => <optgroup key={group.label} label={group.label}>{group.values.map((value) => <option key={value} value={value}>{value}</option>)}</optgroup>)}
          <option value={CUSTOM_UNIT}>Autre unité…</option>
        </select></Field>
        {unit === CUSTOM_UNIT && <Field label="Unité personnalisée"><input name="customUnit" value={customUnit} onChange={(event) => setCustomUnit(event.target.value)} maxLength={32} required /></Field>}
        <Field label="Seuil d’alerte"><input name="threshold" type="number" min="0" max="1000000" defaultValue="5" required /></Field>
        <button className="btn btn-primary" disabled={busy}>Ajouter l’article</button>
      </form>
    </section>}
    {isStockManager(user.role) && <section className="panel form-panel"><PanelTitle title="Enregistrer une réception" detail="La quantité est ajoutée au stock du secteur choisi." />
      <form className="inline-form" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void perform('/stock/entries', { itemId: form.get('itemId'), sectorId: form.get('sectorId'), quantity: Number(form.get('quantity')), note: form.get('note') }, 'POST', 'Réception enregistrée.');
        event.currentTarget.reset();
      }}>
        <Field label="Article"><select name="itemId" value={entryItemId} onChange={(event) => setEntryItemId(event.target.value)} required><option value="">Choisir un article</option>{items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        <Field label="Secteur"><select name="sectorId" required><option value="">Choisir un secteur</option>{sectors.map((sector) => <option key={sector.id} value={sector.id}>{sector.establishment?.name} · {sector.name}</option>)}</select></Field>
        <Field label="Quantité reçue"><input name="quantity" type="number" min="1" max="1000000" required /></Field>
        <Field label="Fournisseur / référence"><input name="note" maxLength={1000} /></Field>
        <button className="btn btn-primary" disabled={busy}>Enregistrer</button>
      </form>
    </section>}
    {isStockManager(user.role) && <section className="panel form-panel"><PanelTitle title="Réaliser un inventaire" detail="Un motif est obligatoire et chaque correction est conservée dans l’historique." />
      <form className="inline-form" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void perform('/stock/adjustments', { itemId: form.get('itemId'), sectorId: form.get('sectorId'), countedQuantity: Number(form.get('countedQuantity')), reason: form.get('reason') }, 'POST', 'Inventaire enregistré.');
        event.currentTarget.reset();
      }}>
        <Field label="Article"><select name="itemId" required><option value="">Choisir un article</option>{items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        <Field label="Secteur"><select name="sectorId" required><option value="">Choisir un secteur</option>{sectors.map((sector) => <option key={sector.id} value={sector.id}>{sector.establishment?.name} · {sector.name}</option>)}</select></Field>
        <Field label="Quantité comptée"><input name="countedQuantity" type="number" min="0" max="1000000" required /></Field>
        <Field label="Motif de correction"><input name="reason" minLength={3} maxLength={1000} required /></Field>
        <button className="btn btn-secondary" disabled={busy}>Valider l’inventaire</button>
      </form>
    </section>}
    <section className="panel"><div className="toolbar"><input aria-label="Rechercher un article" placeholder="Rechercher un article…" value={filter} onChange={(event) => setFilter(event.target.value)} /><span className="toolbar-spacer" /><span>{stock.length} niveaux de stock · {items.length} articles</span></div>
      <DataTable headers={['ARTICLE', 'CATÉGORIE', 'SECTEUR', 'DISPONIBLE', 'SEUIL', 'ACTION']} empty="Aucun article n’est encore enregistré." rows={visibleItems.flatMap((item) => {
        const levels = stock.filter((level) => level.item.id === item.id);
        return levels.length ? levels.map((level) => <tr key={level.id}><td><strong>{item.name}</strong><small>{item.unit}</small></td><td>{item.category}</td><td>{level.sector.establishment?.name} · {level.sector.name}</td><td className={level.quantity <= item.threshold ? 'warning-text' : ''}>{numberLabel(level.quantity)} {item.unit}</td><td>{numberLabel(item.threshold)} {item.unit}</td><td><div className="table-actions">{isStockManager(user.role) && level.quantity === 0 && <button className="btn btn-small btn-danger" disabled={busy} onClick={() => setStockDeleteTarget({ kind: 'level', id: level.id, name: item.name })}>Supprimer quantité</button>} {isAdmin(user.role) && <button className="btn btn-small btn-danger" disabled={busy} onClick={() => setStockDeleteTarget({ kind: 'item', id: item.id, name: item.name })}>Supprimer article</button>}</div></td></tr>) : [<tr key={`${item.id}-empty`}><td><strong>{item.name}</strong><small>{item.unit}</small></td><td>{item.category}</td><td>—</td><td>0 {item.unit}</td><td>{numberLabel(item.threshold)} {item.unit}</td><td>{isAdmin(user.role) && <button className="btn btn-small btn-danger" disabled={busy} onClick={() => setStockDeleteTarget({ kind: 'item', id: item.id, name: item.name })}>Supprimer article</button>}</td></tr>];
      })} />
    </section>
    {stockDeleteTarget && <div className="danger-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setStockDeleteTarget(null); }}>
      <section className="danger-modal" role="dialog" aria-modal="true">
        <span className="danger-modal-icon" aria-hidden="true">!</span>
        <h2>{stockDeleteTarget.kind === 'item' ? 'Supprimer l’article ?' : 'Supprimer la quantité ?'}</h2>
        <p><strong>{stockDeleteTarget.name}</strong> sera supprimé selon les règles de sécurité. Les opérations liées restent conservées et peuvent bloquer la suppression.</p>
        <div className="danger-modal-actions">
          <button type="button" className="btn btn-secondary" onClick={() => setStockDeleteTarget(null)}>Annuler</button>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => {
            const path = stockDeleteTarget.kind === 'item'
              ? `/items/${stockDeleteTarget.id}`
              : `/stock/${stockDeleteTarget.id}`;
            void perform(path, {}, 'DELETE', stockDeleteTarget.kind === 'item' ? 'Article supprimé.' : 'Quantité supprimée.');
            setStockDeleteTarget(null);
          }}>Confirmer</button>
        </div>
      </section>
    </div>}
  </>;
}

function RequestsPage({ data, user, busy, perform }: { data: Record<string, unknown>; user: User; busy: boolean; perform: (path: string, body: unknown, method?: string, successText?: string) => Promise<void> }) {
  const requests = (data.requests as RequestRecord[] | undefined) ?? [];
  const items = (data.items as Item[] | undefined) ?? [];
  const sectors = (data.sectors as Sector[] | undefined) ?? [];
  const users = (data.users as User[] | undefined) ?? [];
  const adminOrManager = isStockManager(user.role);
  const [selectedItemId, setSelectedItemId] = useState('');
  const [selectedSectorId, setSelectedSectorId] = useState('');
  const [quantity, setQuantity] = useState('');
  const selectedItem = items.find((item) => item.id === selectedItemId);
  const availableQuantity = selectedItem?.stock.find((level) => level.sector.id === selectedSectorId)?.quantity ?? 0;
  const requestedQuantity = Number(quantity);
  const quantityExceedsStock = requestedQuantity > availableQuantity;
  return <>
    <section className="panel form-panel"><PanelTitle title="Nouvelle demande" detail={adminOrManager ? 'Choisissez un compte actif enregistré ou faites la demande pour vous-même.' : 'La demande est transmise au gestionnaire de stock du secteur.'} />
      <form className="inline-form" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const body: Record<string, unknown> = {
          itemId: form.get('itemId'),
          sectorId: form.get('sectorId'),
          quantity: requestedQuantity,
          note: form.get('note'),
        };
        if (!selectedItemId || !selectedSectorId || requestedQuantity < 1 || requestedQuantity > availableQuantity) {
          event.currentTarget.reportValidity();
          return;
        }
        if (adminOrManager && form.get('requesterId')) body.requesterId = form.get('requesterId');
        void perform('/requests', body, 'POST', 'Demande transmise.');
        event.currentTarget.reset();
        setSelectedItemId('');
        setSelectedSectorId('');
        setQuantity('');
      }}>
        {(selectedItemId || selectedSectorId) && (
          <div className={`stock-request-status ${quantityExceedsStock ? 'stock-request-status-error' : ''}`} role="status">
            {selectedItemId && selectedSectorId
              ? quantityExceedsStock
                ? `Stock insuffisant : ${availableQuantity} ${selectedItem?.unit ?? ''} disponible(s).`
                : `Disponible : ${availableQuantity} ${selectedItem?.unit ?? ''}.`
              : 'Choisissez un article et un secteur pour vérifier le stock.'}
          </div>
        )}
        {adminOrManager && <Field label="Demandeur"><select name="requesterId"><option value="">Moi-même</option>{users.filter((entry) => entry.id !== user.id && entry.active).map((entry) => <option key={entry.id} value={entry.id}>{entry.name} · {entry.email}</option>)}</select></Field>}
        <Field label="Article"><select name="itemId" value={selectedItemId} onChange={(event) => { setSelectedItemId(event.currentTarget.value); setQuantity(''); }} required><option value="">Choisir un article</option>{items.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.unit}</option>)}</select></Field>
        <Field label="Secteur"><select name="sectorId" value={selectedSectorId} onChange={(event) => { setSelectedSectorId(event.currentTarget.value); setQuantity(''); }} required><option value="">Choisir un secteur</option>{sectors.map((sector) => <option key={sector.id} value={sector.id}>{sector.establishment?.name} · {sector.name}</option>)}</select></Field>
        <Field label="Quantité souhaitée"><input name="quantity" type="number" min="1" max={availableQuantity} value={quantity} onChange={(event) => setQuantity(event.currentTarget.value)} required /></Field>
        <Field label="Motif"><input name="note" maxLength={1000} /></Field>
        <button className="btn btn-primary" disabled={busy || availableQuantity < 1 || requestedQuantity < 1 || quantityExceedsStock}>Envoyer la demande</button>
      </form>
    </section>
    <section className="panel"><PanelTitle title="Suivi des demandes" detail={`${requests.length} demande(s) accessibles selon votre rôle et vos affectations`} />
      <DataTable headers={['RÉFÉRENCE', 'DEMANDEUR', 'ARTICLE', 'SECTEUR', 'QUANTITÉ', 'DATE', 'STATUT', 'ACTION']} empty="Aucune demande enregistrée." rows={requests.map((request) => <tr key={request.id}>
        <td><strong>{request.reference}</strong></td><td>{request.requester.name}</td><td>{request.item.name}</td><td>{request.sector.establishment?.name} · {request.sector.name}</td><td>{numberLabel(request.quantity)} {request.item.unit}</td><td>{dateLabel(request.requestedAt)}</td><td><Status status={request.status} />{request.refusalReason && <small>{request.refusalReason}</small>}</td>
        <td className="table-actions">{adminOrManager && request.status === 'PENDING' && <><button className="btn btn-small btn-secondary" disabled={busy} onClick={() => { const reason = window.prompt('Motif du refus'); if (reason?.trim()) void perform(`/requests/${request.id}/reject`, { reason }, 'PATCH', 'Demande refusée.'); }}>Refuser</button><button className="btn btn-small btn-primary" disabled={busy} onClick={() => void perform(`/requests/${request.id}/approve`, {}, 'PATCH', 'Demande acceptée.')}>Accepter</button></>}
          {adminOrManager && request.status === 'APPROVED' && <button className="btn btn-small btn-primary" disabled={busy} onClick={() => void perform(`/requests/${request.id}/issue`, {}, 'PATCH', 'Remise effectuée; le stock a été débité.')}>Enregistrer la remise</button>}
          {!adminOrManager && request.status === 'AWAITING_SIGNATURE' && <><button className="btn btn-small btn-primary" disabled={busy} onClick={() => void perform(`/requests/${request.id}/confirm`, {}, 'PATCH', 'Remise confirmée.')}>Confirmer la remise</button><button className="btn btn-small btn-secondary" disabled={busy} onClick={() => { const reason = window.prompt('Expliquez la contestation'); if (reason?.trim()) void perform(`/requests/${request.id}/contest`, { reason }, 'PATCH', 'Contestation transmise à l’administration.'); }}>Contester</button></>}
          {adminOrManager && ['PENDING', 'REJECTED', 'CONTESTED'].includes(request.status) && <button className="btn btn-small btn-danger" disabled={busy} onClick={() => {
            if (window.confirm(`Supprimer la demande ${request.reference} ?`)) void perform(`/requests/${request.id}`, {}, 'DELETE', 'Demande supprimée.');
          }}>Supprimer</button>}
        </td>
      </tr>)} />
    </section>
  </>;
}

function Status({ status }: { status: string }) {
  return <span className={`status status-${status.toLowerCase()}`}>{statusLabel(status)}</span>;
}

function MovementsPage({ movements, user, busy = false, perform }: {
  movements: Movement[];
  user?: User;
  busy?: boolean;
  perform?: (path: string, body: unknown, method?: string, successText?: string) => Promise<void>;
}) {
  const [movementDeleteTarget, setMovementDeleteTarget] = useState<Movement | null>(null);
  function correctReceipt(movement: Movement): void {
    const currentQuantity = movement.quantity + (movement.corrections ?? []).reduce((sum, correction) => sum + correction.delta, 0);
    const raw = window.prompt('Nouvelle quantité totale reçue (0 pour annuler)', String(currentQuantity));
    if (raw === null) return;
    if (!raw.trim()) {
      window.alert('Saisissez une quantité; utilisez 0 pour annuler la réception.');
      return;
    }
    const quantity = Number(raw);
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 1_000_000) {
      window.alert('Saisissez un nombre entier entre 0 et 1 000 000.');
      return;
    }
    if (quantity === 0 && !window.confirm('Confirmer l’annulation de cette réception ? Le mouvement d’origine restera dans l’historique.')) return;
    void perform?.(
      `/movements/${movement.id}/correction`,
      { quantity },
      'PATCH',
      quantity === 0 ? 'Réception annulée par une correction traçable.' : 'Réception corrigée par un mouvement traçable.',
    );
  }

  return <section className="panel"><PanelTitle title="Historique des mouvements" detail={`${movements.length} opération(s) accessibles`} />
    <DataTable headers={['RÉFÉRENCE', 'TYPE', 'ARTICLE', 'SECTEUR', 'QUANTITÉ', 'AUTEUR', 'DATE', 'MOTIF', 'ACTION']} empty="Aucun mouvement enregistré." rows={movements.map((movement) => <tr key={movement.id}><td><strong>{movement.reference}</strong></td><td><Status status={movement.kind} /></td><td>{movement.item.name}</td><td>{movement.sector.establishment?.name} · {movement.sector.name}</td><td className={movement.delta < 0 ? 'warning-text' : ''}>{movement.delta > 0 ? '+' : ''}{numberLabel(movement.delta)} {movement.item.unit}{movement.corrections?.length ? <small>Corrections : {numberLabel(movement.corrections.reduce((sum, correction) => sum + correction.delta, 0))} {movement.item.unit}</small> : null}</td><td>{movement.actor.name}</td><td>{dateLabel(movement.createdAt)}</td><td>{movement.note || '—'}</td><td><div className="table-actions">{user && isStockManager(user.role) && movement.kind === 'ENTRY' && <button className="btn btn-small btn-secondary" disabled={busy} onClick={() => correctReceipt(movement)}>{(movement.corrections?.length ?? 0) > 0 ? 'Corriger' : 'Modifier / annuler'}</button>}{user && isStockManager(user.role) && movement.kind === 'ADJUSTMENT' && <button className="btn btn-small btn-danger" disabled={busy} onClick={() => setMovementDeleteTarget(movement)}>Supprimer</button>}</div></td></tr>)} />
    {movementDeleteTarget && <div className="danger-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setMovementDeleteTarget(null); }}>
      <section className="danger-modal" role="dialog" aria-modal="true">
        <span className="danger-modal-icon" aria-hidden="true">!</span>
        <h2>Supprimer le mouvement ?</h2>
        <p><strong>{movementDeleteTarget.reference}</strong> sera supprimé uniquement s’il s’agit d’un ajustement isolé sans document ni demande liée.</p>
        <div className="danger-modal-actions"><button type="button" className="btn btn-secondary" onClick={() => setMovementDeleteTarget(null)}>Annuler</button><button type="button" className="btn btn-danger" disabled={busy} onClick={() => {
          void perform?.(`/movements/${movementDeleteTarget.id}`, {}, 'DELETE', 'Mouvement supprimé.');
          setMovementDeleteTarget(null);
        }}>Confirmer</button></div>
      </section>
    </div>}
  </section>;
}

function DocumentsPage({ documents, setPreview, user, busy, perform }: { documents: DocumentRecord[]; setPreview: (document: DocumentRecord) => void; user: User; busy: boolean; perform: (path: string, body: unknown, method?: string, successText?: string) => Promise<void> }) {
  return <section className="panel"><PanelTitle title="Documents de stock" detail="Chaque document est lié à une opération enregistrée." />
    <DataTable headers={['RÉFÉRENCE', 'TYPE', 'ARTICLE', 'SECTEUR', 'BÉNÉFICIAIRE / AUTEUR', 'DATE', 'ACTION']} empty="Aucun document n’est encore disponible." rows={documents.map((document) => {
      const item = document.movement?.item ?? document.request?.item;
      const sector = document.movement?.sector ?? document.request?.sector;
      const person = document.request?.requester.name ?? document.movement?.actor.name ?? '—';
      return <tr key={document.id}><td><strong>{document.reference}</strong></td><td>{document.kind === 'RECEIPT' ? 'Bon de réception' : 'Décharge de retrait'}</td><td>{item?.name ?? '—'}</td><td>{sector?.establishment?.name} · {sector?.name}</td><td>{person}</td><td>{dateLabel(document.createdAt)}</td><td><div className="table-actions"><button className="btn btn-small btn-secondary" onClick={() => setPreview(document)}>Aperçu / imprimer</button>{isStockManager(user.role) && <button className="btn btn-small btn-danger" disabled={busy} onClick={() => {
        if (window.confirm(`Supprimer le document ${document.reference} ?`)) void perform(`/documents/${document.id}`, {}, 'DELETE', 'Document supprimé.');
      }}>Supprimer</button>}</div></td></tr>;
    })} />
  </section>;
}

function DocumentModal({ documentData, onClose }: { documentData: DocumentRecord; onClose: () => void }) {
  const movement = documentData.movement;
  const request = documentData.request;
  const item = movement?.item ?? request?.item;
  const isReceipt = documentData.kind === 'RECEIPT';
  const quantity = movement?.quantity ?? request?.quantity ?? 0;
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="document-modal" role="dialog" aria-modal="true" aria-labelledby="document-title">
      <header className="modal-header"><div><h2>{isReceipt ? 'Bon de réception' : 'Décharge'}</h2><p>{documentData.reference} · document à signer</p></div><button className="modal-close" aria-label="Fermer" onClick={onClose}>×</button></header>
      <div className="document-preview">
        <article className="receipt-document">
          <header className="receipt-letterhead">
            <div className="receipt-heading-left">
              <span>Agence Sénégalaise de Promotion Touristique</span>
              <p>Direction Administrative<br />et Financière</p>
            </div>
            <div className="receipt-heading-right">
              <strong>MCAT/ASPT/DG/SG/CCG/DAF/fdn</strong>
              <p>Dakar, le<br />{dateOnlyLabel(documentData.createdAt)}</p>
            </div>
          </header>
          <h1 id="document-title"><u>{isReceipt ? 'Bon de réception' : 'Décharge'} N°</u> {documentData.reference}</h1>
          <div className="receipt-fields">
            <p><span>Moi, Mr/Mme</span><strong>{request?.requester.name ?? ''}</strong></p>
            <p><span>Département</span><strong /></p>
            <p><span>Direction</span><strong /></p>
          </div>
          <p className="receipt-attestation">J’atteste, avoir reçu du gestionnaire du comptables des Matières de l’ASPT,</p>
          <p className="receipt-fields receipt-single-field"><span>Quantité</span><strong>{numberLabel(quantity)} {item?.unit ?? ''}</strong></p>
          <p className="receipt-fields receipt-single-field"><span>Items :</span><strong>{item?.name ?? ''}</strong></p>
          <div className="receipt-writing-lines"><span /><span /></div>
          <p className="receipt-purpose">Ces articles serviront aux missions de l’agence.</p>
          <div className="signature-grid">
            <div><span className="signature-line" /><strong>Le Comptable des Matières</strong></div>
            <div><span className="signature-line" /><strong>Le bénéficiaire</strong></div>
          </div>
          <footer className="receipt-footer">VDN – Annexe Caisse de Sécurité Sociale Lot B - Immeuble ASPT - Tél. : 33 869 61 90 - BP 29753 Dakar – Yoff – NINEA 005073771 Email : courrier@aspt.sn</footer>
        </article>
      </div>
      <footer className="modal-actions"><button className="btn btn-secondary" onClick={onClose}>Fermer</button><button className="btn btn-primary" onClick={() => window.print()}>Imprimer / enregistrer en PDF</button></footer>
    </section>
  </div>;
}

function ReportsPage({ report, month, setMonth }: { report?: { month: string; movements: Movement[] }; month: string; setMonth: (month: string) => void }) {
  const movements = report?.movements ?? [];
  const entries = movements.filter((movement) => movement.kind === 'ENTRY').reduce((sum, movement) => sum + movement.quantity, 0);
  const issues = movements.filter((movement) => movement.kind === 'ISSUE').reduce((sum, movement) => sum + movement.quantity, 0);
  const adjustments = movements.filter((movement) => movement.kind === 'ADJUSTMENT').reduce((sum, movement) => sum + movement.delta, 0);

  function downloadCsv(): void {
    const header = ['Date', 'Référence', 'Type', 'Article', 'Catégorie', 'Établissement', 'Secteur', 'Quantité', 'Variation', 'Acteur', 'Note'];
    const rows = movements.map((movement) => [
      dateLabel(movement.createdAt),
      movement.reference,
      statusLabel(movement.kind),
      movement.item.name,
      movement.item.category,
      movement.sector.establishment?.name ?? '',
      movement.sector.name,
      movement.quantity,
      movement.delta,
      movement.actor.name,
      movement.note ?? '',
    ]);
    const escapeCell = (value: string | number) => `"${String(value).replaceAll('"', '""')}"`;
    const csv = [header, ...rows].map((row) => row.map(escapeCell).join(';')).join('\r\n');
    const blob = new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `rapport-ASPT-${month}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function downloadReport(format: 'xls' | 'pdf'): void {
    const link = document.createElement('a');
    link.href = `/api/v1/reports/export.${format}?month=${encodeURIComponent(month)}`;
    link.download = `rapport-ASPT-${month}.${format}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  return <>
    <div className="report-controls"><label htmlFor="report-month">Période</label><input id="report-month" type="month" value={month} onChange={(event) => setMonth(event.target.value)} /><span className="toolbar-spacer" /><button className="btn btn-secondary" disabled={!movements.length} onClick={downloadCsv}>CSV</button><button className="btn btn-secondary" disabled={!movements.length} onClick={() => downloadReport('xls')}>Télécharger Excel</button><button className="btn btn-primary" disabled={!movements.length} onClick={() => downloadReport('pdf')}>Télécharger PDF</button></div>
    <section className="report-print-header">
      <img src="/logo-aspt.png" alt="Logo ASPT" />
      <div><span>Rapport mensuel de gestion des stocks</span><h2>Période : {month}</h2></div>
      <strong>ASPT</strong>
    </section>
    <div className="metric-grid"><Metric title="Entrées enregistrées" value={entries} detail="Quantités réceptionnées" /><Metric title="Sorties enregistrées" value={issues} detail="Quantités remises" /><Metric title="Écart d’inventaire" value={adjustments} detail="Somme des corrections" /></div>
    <MovementsPage movements={movements} />
  </>;
}

function TeamPage({ data, user, busy, perform }: { data: Record<string, unknown>; user: User; busy: boolean; perform: (path: string, body: unknown, method?: string, successText?: string) => Promise<void> }) {
  const users = (data.users as User[] | undefined) ?? [];
  const establishments = (data.establishments as Establishment[] | undefined) ?? [];
  const sectors = (data.sectors as Sector[] | undefined) ?? [];
  return <>
    <section className="panel form-panel"><PanelTitle title="Créer un compte" detail="L’utilisateur devra configurer son authentification à deux facteurs lors de sa première connexion." />
      <form className="inline-form" onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const establishmentId = String(form.get('establishmentId') ?? '');
        const sectorId = String(form.get('sectorId') ?? '');
        const memberships = establishmentId ? [{ establishmentId, ...(sectorId ? { sectorId } : {}) }] : [];
        void perform('/users', { name: form.get('name'), email: form.get('email'), role: form.get('role'), memberships }, 'POST', 'Compte créé. Les identifiants temporaires sont envoyés par email.');
        event.currentTarget.reset();
      }}>
        <Field label="Nom complet"><input name="name" minLength={2} maxLength={120} required /></Field>
        <Field label="Adresse e-mail"><input name="email" type="email" maxLength={254} required /></Field>
        <Field label="Rôle"><select name="role" defaultValue="USER" required>{user.role === 'SUPER_ADMIN' && <option value="SUPER_ADMIN">Super administrateur</option>}<option value="ADMIN">Administrateur</option><option value="STOCK_MANAGER">Gestionnaire de stock</option><option value="USER">Utilisateur</option></select></Field>
        <Field label="Établissement"><select name="establishmentId"><option value="">Aucune affectation</option>{establishments.map((entry) => <option value={entry.id} key={entry.id}>{entry.name}</option>)}</select></Field>
        <Field label="Secteur (facultatif)"><select name="sectorId"><option value="">Tous les secteurs de l’établissement</option>{sectors.map((sector) => <option value={sector.id} key={sector.id}>{sector.establishment?.name} · {sector.name}</option>)}</select></Field>
        <button className="btn btn-primary" disabled={busy}>Créer le compte</button>
      </form>
    </section>
    <section className="panel"><PanelTitle title="Comptes utilisateurs" detail={`${users.length} compte(s)`} />
      <DataTable headers={['NOM', 'E-MAIL', 'RÔLE', 'AFFECTATIONS', '2FA', 'ACCÈS']} empty="Aucun compte utilisateur." rows={users.map((entry) => <tr key={entry.id}><td><strong>{entry.name}</strong></td><td>{entry.email}</td><td>{roleTitles[entry.role]}</td><td>{entry.memberships.map((membership) => `${membership.establishment?.name ?? '—'}${membership.sector?.name ? ` · ${membership.sector.name}` : ''}`).join(', ') || 'Tous les établissements'}</td><td>{entry.id === user.id || entry.role === 'SUPER_ADMIN' ? 'Activée' : 'À configurer'}</td><td><div className="table-actions"><button className="btn btn-small btn-secondary" disabled={busy || entry.id === user.id} onClick={() => void perform(`/users/${entry.id}/active`, { active: !entry.active }, 'PATCH', entry.active ? 'Compte désactivé et sessions révoquées.' : 'Compte réactivé.')}>{entry.active ? 'Désactiver' : 'Réactiver'}</button>{entry.id !== user.id && <button className="btn btn-small btn-danger" disabled={busy} onClick={() => {
        if (window.confirm(`Supprimer définitivement l’accès du compte « ${entry.name} » ?`)) {
          void perform(`/users/${entry.id}`, {}, 'DELETE', 'Compte supprimé et accès révoqué.');
        }
      }}>Supprimer</button>}</div></td></tr>)} />
    </section>
  </>;
}

function AdminPage({ data, user, busy, perform }: { data: Record<string, unknown>; user: User; busy: boolean; perform: (path: string, body: unknown, method?: string, successText?: string) => Promise<void> }) {
  const establishments = (data.establishments as Establishment[] | undefined) ?? [];
  const sectors = (data.sectors as Sector[] | undefined) ?? [];
  const users = (data.users as User[] | undefined) ?? [];
  const alerts = data.alertSettings as AlertSettings | undefined;
  const smtp = data.smtpSettings as SmtpSettings | undefined;
  const [smtpConfigured, setSmtpConfigured] = useState(smtp?.configured ?? false);
  const [smtpFeedback, setSmtpFeedback] = useState('');
  const [recipientFeedback, setRecipientFeedback] = useState('');
  const [selectedAlertSector, setSelectedAlertSector] = useState(sectors[0]?.id ?? '');
  const [selectedRecipients, setSelectedRecipients] = useState<string[]>([]);
  const [dailyReminderTime, setDailyReminderTime] = useState(alerts?.dailyReminderTime ?? '08:00');
  const [deleteTarget, setDeleteTarget] = useState<{ kind: 'establishment' | 'sector'; id: string; name: string } | null>(null);
  useEffect(() => {
    const activeUserIds = new Set(users.filter((entry) => entry.active).map((entry) => entry.id));
    const serverRecipients = alerts?.recipients
      .filter((entry) => entry.sectorId === selectedAlertSector && activeUserIds.has(entry.userId))
      .map((entry) => entry.userId) ?? [];
    let recipientIds = serverRecipients;
    try {
      const saved = window.localStorage.getItem(`aspt-alert-recipients:${selectedAlertSector}`);
      if (saved) recipientIds = (JSON.parse(saved) as string[]).filter((id) => activeUserIds.has(id));
    } catch {
      recipientIds = serverRecipients;
    }
    setSelectedRecipients(recipientIds);
  }, [alerts?.recipients, selectedAlertSector, users]);
  useEffect(() => {
    if (alerts?.dailyReminderTime) setDailyReminderTime(alerts.dailyReminderTime);
  }, [alerts?.dailyReminderTime]);
  useEffect(() => {
    if (smtp?.configured) setSmtpConfigured(true);
  }, [smtp?.configured]);
  return <>
    <section className="panel form-panel"><PanelTitle title="Ajouter un établissement" detail="Les établissements et secteurs sont gérés par l’administration." />
      <form className="inline-form" onSubmit={(event) => {
        event.preventDefault(); const form = new FormData(event.currentTarget);
        void perform('/establishments', { name: form.get('name') }, 'POST', 'Établissement ajouté.'); event.currentTarget.reset();
      }}><Field label="Nom de l’établissement"><input name="name" minLength={2} maxLength={120} required /></Field><button className="btn btn-primary" disabled={busy}>Ajouter</button></form>
    </section>
    <section className="panel form-panel"><PanelTitle title="Ajouter un secteur" detail="Chaque secteur appartient à un établissement existant." />
      <form className="inline-form" onSubmit={(event) => {
        event.preventDefault(); const form = new FormData(event.currentTarget);
        void perform('/sectors', { establishmentId: form.get('establishmentId'), name: form.get('name') }, 'POST', 'Secteur ajouté.'); event.currentTarget.reset();
      }}><Field label="Établissement"><select name="establishmentId" required><option value="">Choisir un établissement</option>{establishments.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select></Field><Field label="Nom du secteur"><input name="name" minLength={2} maxLength={120} required /></Field><button className="btn btn-primary" disabled={busy}>Ajouter le secteur</button></form>
    </section>
    <div className="content-grid">
      <section className="panel"><PanelTitle title="Établissements" detail={`${establishments.length} établissement(s)`} /><DataTable headers={['NOM', 'SECTEURS', 'ACTION']} empty="Aucun établissement." rows={establishments.map((entry) => <tr key={entry.id}><td><strong>{entry.name}</strong></td><td>{entry.sectors.map((sector) => sector.name).join(', ') || 'Aucun secteur'}</td><td><button className="btn btn-small btn-danger" disabled={busy} onClick={() => setDeleteTarget({ kind: 'establishment', id: entry.id, name: entry.name })}>Supprimer</button></td></tr>)} /></section>
      <section className="panel"><PanelTitle title="Secteurs" detail={`${sectors.length} secteur(s)`} /><DataTable headers={['SECTEUR', 'ÉTABLISSEMENT', 'ACTION']} empty="Aucun secteur." rows={sectors.map((sector) => <tr key={sector.id}><td>{sector.name}</td><td>{sector.establishment?.name}</td><td><button className="btn btn-small btn-danger" disabled={busy} onClick={() => setDeleteTarget({ kind: 'sector', id: sector.id, name: sector.name })}>Supprimer</button></td></tr>)} /></section>
    </div>
    <section className="panel form-panel">
      <PanelTitle title="Alertes email de stock bas" detail={alerts?.smtpConfigured ? 'Envoi email configuré par le super administrateur.' : 'En attente de la configuration du serveur email.'} />
      <div className="alert-setup-guide" aria-label="Étapes de configuration des alertes email">
        <p><strong>Configurer les alertes en trois étapes</strong></p>
        <ol>
          <li>Le super administrateur configure le serveur SMTP ci-dessous avec les paramètres fournis par le service de messagerie, puis envoie un email de test.</li>
          <li>Choisissez un secteur, cochez les comptes actifs qui doivent recevoir ses alertes, puis enregistrez les destinataires.</li>
          <li>Choisissez l’heure du rappel quotidien (heure de Dakar) et enregistrez-la.</li>
        </ol>
        <p className="muted">Les alertes de seuil sont envoyées aux destinataires du secteur concerné. Le rappel quotidien est envoyé à l’heure choisie.</p>
      </div>
      <form className="inline-form" onSubmit={(event) => {
        event.preventDefault();
        void perform('/alerts/settings', { dailyReminderTime }, 'PATCH', 'Heure des rappels enregistrée.');
      }}>
        <Field label="Rappel quotidien (heure de Dakar)"><input type="time" value={dailyReminderTime} onChange={(event) => setDailyReminderTime(event.currentTarget.value)} required /></Field>
        <button className="btn btn-primary" disabled={busy}>Enregistrer l’heure</button>
      </form>
      <form className="alert-recipient-form" onSubmit={(event) => {
        event.preventDefault();
        if (!selectedAlertSector) return;
        window.localStorage.setItem(`aspt-alert-recipients:${selectedAlertSector}`, JSON.stringify(selectedRecipients));
        void (async () => {
          try {
            await api(`/alerts/sectors/${selectedAlertSector}/recipients`, {
              method: 'PATCH',
              body: JSON.stringify({ userIds: selectedRecipients }),
            });
            setRecipientFeedback('Destinataires enregistrés avec succès.');
          } catch (caught) {
            setRecipientFeedback(messageOf(caught));
          }
        })();
      }}>
        <Field label="Secteur">
          <select value={selectedAlertSector} onChange={(event) => setSelectedAlertSector(event.currentTarget.value)} required>
            <option value="">Choisir un secteur</option>
            {sectors.map((sector) => <option value={sector.id} key={sector.id}>{sector.establishment?.name} · {sector.name}</option>)}
          </select>
        </Field>
        <fieldset className="recipient-list">
          <legend>Comptes actifs à prévenir pour ce secteur</legend>
          {users.filter((entry) => entry.active).map((entry) => (
            <label key={entry.id}>
              <input
                type="checkbox"
                checked={selectedRecipients.includes(entry.id)}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setSelectedRecipients((current) => checked ? [...current, entry.id] : current.filter((id) => id !== entry.id));
                }}
              />
              <span>{entry.name} · {entry.email}</span>
            </label>
          ))}
          {users.every((entry) => !entry.active) && <p>Aucun compte actif disponible.</p>}
        </fieldset>
        <p className="muted">Les alertes de ce secteur ne sont envoyées qu’aux comptes cochés.</p>
        {recipientFeedback && <p className="recipient-feedback" role="status">{recipientFeedback}</p>}
        <div className="table-actions"><button className="btn btn-primary" disabled={busy || !selectedAlertSector}>Enregistrer les destinataires</button>{selectedRecipients.length > 0 && <button type="button" className="btn btn-danger" disabled={busy} onClick={() => {
          setSelectedRecipients([]);
          window.localStorage.setItem(`aspt-alert-recipients:${selectedAlertSector}`, '[]');
        }}>Retirer tous les destinataires</button>}</div>
      </form>
      {user.role === 'SUPER_ADMIN' && smtp && (
        <section className="smtp-settings-section">
          <PanelTitle title="Configuration du serveur email" detail={smtpConfigured ? 'Identifiants chiffrés sur le serveur.' : 'À configurer pour activer les envois automatiques.'} />
          <p className="muted">Le mot de passe ou code d’application est chiffré avec la clé du serveur et n’est jamais réaffiché.</p>
          <p className="muted">Saisissez l’hôte et le port SMTP de votre fournisseur. Pour le port 465, activez TLS ; pour le port 587, laissez cette option désactivée. Si une authentification est requise, indiquez l’identifiant et le code d’application fournis par votre messagerie, puis enregistrez et envoyez un test.</p>
          <form className="inline-form" onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            void (async () => {
              try {
                const settings = await api<SmtpSettings>('/super-admin/smtp-settings', {
                  method: 'PATCH',
                  body: JSON.stringify({
                    host: form.get('host'),
                    port: Number(form.get('port')),
                    secure: form.get('secure') === 'on',
                    fromAddress: form.get('fromAddress'),
                    username: form.get('username'),
                    password: form.get('password'),
                    clearCredentials: form.get('clearCredentials') === 'on',
                  }),
                });
                setSmtpConfigured(settings.configured);
                setSmtpFeedback(settings.configured
                  ? 'Configuration enregistrée avec succès.'
                  : 'Configuration enregistrée, mais le test n’est pas encore disponible.');
              } catch (caught) {
                setSmtpConfigured(false);
                setSmtpFeedback(messageOf(caught));
              }
            })();
          }}>
            <Field label="Serveur SMTP"><input name="host" defaultValue={smtp.host} maxLength={253} required /></Field>
            <Field label="Port"><input
              name="port"
              type="number"
              min="1"
              max="65535"
              defaultValue={smtp.port}
              onChange={(event) => {
                const port = Number(event.currentTarget.value);
                const secureInput = event.currentTarget.form?.elements.namedItem('secure');
                if (secureInput instanceof HTMLInputElement) secureInput.checked = port === 465;
              }}
              required
            /></Field>
            <Field label="Adresse expéditeur"><input name="fromAddress" type="email" defaultValue={smtp.fromAddress} maxLength={254} required /></Field>
            <Field label="Identifiant SMTP (facultatif)"><input name="username" autoComplete="username" placeholder="Vide pour conserver l’actuel" /></Field>
            <Field label="Mot de passe / code d’application SMTP (facultatif)"><input name="password" type="password" autoComplete="new-password" placeholder="Vide pour conserver l’actuel" /></Field>
            <label className="check-field"><input name="secure" type="checkbox" defaultChecked={smtp.secure} /><span>Connexion TLS sécurisée (port 465)</span></label>
            <label className="check-field"><input name="clearCredentials" type="checkbox" /><span>Effacer l’identifiant et le mot de passe actuels</span></label>
            <button className="btn btn-primary" disabled={busy}>Enregistrer le SMTP</button>
          </form>
          {smtpFeedback && <p className={`smtp-feedback ${smtpConfigured ? 'success' : 'error'}`} role="status">{smtpFeedback}</p>}
          <div className="smtp-test-row">
            <p>Le test envoie un email à l’adresse du super administrateur connecté.</p>
            <button className="btn btn-secondary" disabled={busy || !smtpConfigured} onClick={() => void perform('/super-admin/smtp-test', {}, 'POST', 'Email de test envoyé au super administrateur.')}>Envoyer un test</button>
          </div>
        </section>
      )}
    </section>
    {deleteTarget && (
      <div className="danger-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setDeleteTarget(null); }}>
        <section className="danger-modal" role="dialog" aria-modal="true">
          <span className="danger-modal-icon" aria-hidden="true">!</span>
          <h2>Supprimer {deleteTarget.kind === 'establishment' ? 'l’établissement' : 'le secteur'} ?</h2>
          <p><strong>{deleteTarget.name}</strong> sera archivé. La suppression échouera si des données ou affectations sont encore reliées.</p>
          <div className="danger-modal-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setDeleteTarget(null)}>Annuler</button>
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => {
              const path = deleteTarget.kind === 'establishment'
                ? `/establishments/${deleteTarget.id}`
                : `/sectors/${deleteTarget.id}`;
              void perform(path, {}, 'DELETE', `${deleteTarget.kind === 'establishment' ? 'Établissement' : 'Secteur'} supprimé.`);
              setDeleteTarget(null);
            }}>Confirmer la suppression</button>
          </div>
        </section>
      </div>
    )}
  </>;
}

function AuditPage({ entries, user, busy, perform }: { entries: AuditEntry[]; user: User; busy: boolean; perform: (path: string, body: unknown, method?: string, successText?: string) => Promise<void> }) {
  const [resetOpen, setResetOpen] = useState(false);
  const [resetPassword, setResetPassword] = useState('');
  const [resetConfirmed, setResetConfirmed] = useState(false);
  return <section className="panel"><PanelTitle title="Journal d’activité" detail="Événements consultables; aucun écran ne permet de les modifier ou de les supprimer." />
    {user.role === 'SUPER_ADMIN' && <div className="reset-system-panel">
      <div><strong>Réinitialiser toute la plateforme</strong><p>Supprime les données de test : utilisateurs invités, articles, stocks, demandes, mouvements, documents, secteurs et établissements. Votre compte super administrateur et la configuration SMTP sont conservés.</p></div>
      <button className="btn btn-danger" disabled={busy} onClick={() => { setResetOpen(true); setResetConfirmed(false); setResetPassword(''); }}>Réinitialiser la plateforme</button>
    </div>}
    <DataTable headers={['DATE', 'ACTEUR', 'ACTION', 'OBJET', 'IDENTIFIANT']} empty="Aucun événement enregistré." rows={entries.map((entry) => <tr key={entry.id}><td>{dateLabel(entry.createdAt)}</td><td>{entry.actor?.name ?? 'Système'}</td><td>{entry.action}</td><td>{entry.entity}</td><td>{entry.entityId ?? '—'}</td></tr>)} />
    {resetOpen && <div className="danger-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setResetOpen(false); }}>
      <section className="danger-modal reset-modal" role="dialog" aria-modal="true">
        <span className="danger-modal-icon" aria-hidden="true">!</span>
        <h2>Réinitialiser toute la plateforme ?</h2>
        <p>Cette opération supprimera les données de test, les comptes invités, les articles, stocks, demandes, mouvements, documents, secteurs et établissements. Votre compte super administrateur et la configuration SMTP sont conservés.</p>
        <label className="field reset-password-field"><span>Mot de passe super administrateur</span><input type="password" value={resetPassword} onChange={(event) => setResetPassword(event.currentTarget.value)} autoComplete="current-password" minLength={14} required /></label>
        <label className="check-field reset-confirm-field"><input type="checkbox" checked={resetConfirmed} onChange={(event) => setResetConfirmed(event.currentTarget.checked)} /><span>Je confirme que cette réinitialisation est définitive.</span></label>
        <div className="danger-modal-actions">
          <button type="button" className="btn btn-secondary" onClick={() => setResetOpen(false)}>Annuler</button>
          <button type="button" className="btn btn-danger" disabled={busy || !resetConfirmed || resetPassword.length < 14} onClick={() => {
            void perform('/system/reset', { password: resetPassword }, 'POST', 'Plateforme réinitialisée. Votre compte super administrateur a été conservé.');
            setResetOpen(false);
            setResetPassword('');
          }}>Réinitialiser définitivement</button>
        </div>
      </section>
    </div>}
  </section>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

export default App;
