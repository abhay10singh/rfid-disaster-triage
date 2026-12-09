import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  ArrowDownToLine, ArrowRight, Check, CheckCheck, ChevronDown, ChevronRight, Clock3, Cloud, CloudOff, Database, Eye,
  Fingerprint, HeartPulse, History, Info, KeyRound, LayoutDashboard, LoaderCircle, LogIn, LogOut, Menu, Radio,
  RefreshCw, RotateCcw, Search, ShieldCheck, Tag, Trash2, TriangleAlert, UserPlus, Users, Wifi, WifiOff, X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { PatientStatus, Triage } from '../types';
import type { CloudEvent, CloudPatient, DatabaseResponse, LiveResponse, SessionResponse, Station, User } from './lib';
import { api, ApiError, categories, downloadCSV, downloadJSON, fullDate, relative, sourceLabel, statuses, triageInfo } from './lib';
import { Badge, Distribution, EventRow, Logo, Modal, PatientTable, ScannerMirror, StatsGrid } from './ui';

type Page = 'overview' | 'patients' | 'activity' | 'database' | 'access';
const POLL_MS = 2000;
const STATION_STALE_MS = 30_000;

interface LiveState { version: string | null; station: Station | null; patients: CloudPatient[]; events: CloudEvent[]; database: LiveResponse['database'] | null; lastChangeAt: string | null }
const emptyLive: LiveState = { version: null, station: null, patients: [], events: [], database: null, lastChangeAt: null };

export default function Portal() {
  const [path, setPath] = useState(window.location.pathname);
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const go = useCallback((next: string) => { window.history.pushState(null, '', next); setPath(next); }, []);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const loadSession = useCallback(async () => {
    try { setSession(await api<SessionResponse>('/session')); setSessionError(null); }
    catch (error) { setSessionError((error as Error).message); }
  }, []);
  useEffect(() => { void loadSession(); }, [loadSession]);

  if (!session) return <div className="portal-loading">{sessionError ? <><CloudOff size={22} /><p>{sessionError}</p><button className="button button-light" onClick={() => void loadSession()}><RefreshCw size={14} />Try again</button></> : <><LoaderCircle size={22} className="spin" /><p>Connecting to the live database…</p></>}</div>;
  const wantsAdmin = path.startsWith('/admin');
  if (!session.user && (wantsAdmin || !session.publicView))
    return <LoginScreen publicView={session.publicView} database={session.database} onBack={() => go('/')} onSignedIn={user => { setSession({ ...session, user }); go('/admin'); }} />;
  return <Dashboard user={session.user} publicView={session.publicView} onSignIn={() => go('/admin')}
    onSignOut={async () => { await api('/auth/logout', { body: {} }).catch(() => {}); setSession({ ...session, user: null }); go('/'); }}
    onSessionExpired={() => { setSession({ ...session, user: null }); go('/admin'); }} />;
}

function LoginScreen({ publicView, database, onBack, onSignedIn }: { publicView: boolean; database: SessionResponse['database']; onBack: () => void; onSignedIn: (user: User) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(null);
    try { onSignedIn((await api<{ user: User }>('/auth/login', { body: { username, password } })).user); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <div className="portal-login">
    <form className="login-card" onSubmit={submit}>
      <Logo />
      <div className="eyebrow"><span className="dot" />ADMINISTRATOR ACCESS</div>
      <h1>Sign in to the command center<span className="heading-dot">.</span></h1>
      <p>Full access to the live patient database: view, edit, delete and export records, and manage access.</p>
      {!database.configured && <div className="alert error-alert"><TriangleAlert size={16} /><span>{database.error || 'Cloud database is not configured.'}</span></div>}
      {error && <div className="alert error-alert" role="alert"><TriangleAlert size={16} /><span>{error}</span></div>}
      <label className="portal-field"><span>Username</span><input autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={e => setUsername(e.target.value)} placeholder="e.g. kuldeep.nagala" required /></label>
      <label className="portal-field"><span>Password</span><input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required /></label>
      <button className="button button-primary" disabled={busy || !database.configured}>{busy ? <LoaderCircle size={15} className="spin" /> : <LogIn size={15} />}Sign in</button>
      {publicView && <button type="button" className="text-button login-back" onClick={onBack}><Eye size={14} />Continue to the public live view</button>}
      <div className="login-foot"><ShieldCheck size={13} />Passwords are stored as salted scrypt hashes. Sessions expire after 12 hours.</div>
    </form>
  </div>;
}

function Dashboard({ user, publicView, onSignIn, onSignOut, onSessionExpired }: {
  user: User | null; publicView: boolean; onSignIn: () => void; onSignOut: () => Promise<void>; onSessionExpired: () => void;
}) {
  const isAdmin = user?.role === 'admin';
  const [live, setLive] = useState<LiveState>(emptyLive);
  const [online, setOnline] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [lastFetchAt, setLastFetchAt] = useState<number | null>(null);
  const [skew, setSkew] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [page, setPage] = useState<Page>('overview');
  const [mobileNav, setMobileNav] = useState(false);
  const [selected, setSelected] = useState<CloudPatient | null>(null);
  const [arrival, setArrival] = useState<CloudPatient | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [triageFilter, setTriageFilter] = useState('ALL');
  const [confirm, setConfirm] = useState<'reset' | 'clear-events' | null>(null);
  const versionRef = useRef<string | null>(null);
  const knownIds = useRef<Set<string> | null>(null);
  const pollRef = useRef<() => void>(() => {});
  const arrivalTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expiredRef = useRef(onSessionExpired);
  expiredRef.current = onSessionExpired;

  const notify = (message: string) => {
    setNotice(message);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4500);
  };
  const handleError = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 401 && user) { expiredRef.current(); return; }
    setError((e as Error).message);
  }, [user]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    const poll = async () => {
      if (stopped || inFlight) return;
      if (timer) clearTimeout(timer);
      if (document.hidden) { timer = setTimeout(poll, POLL_MS * 3); return; }
      inFlight = true;
      try {
        const result = await api<LiveResponse>(`/live${versionRef.current ? `?v=${encodeURIComponent(versionRef.current)}` : ''}`);
        setSkew(Date.parse(result.serverTime) - Date.now());
        setOnline(true);
        setLastFetchAt(Date.now());
        if (result.unchanged) setLive(current => ({ ...current, station: result.station, database: result.database }));
        else {
          const patients = result.patients || [];
          if (knownIds.current) {
            const fresh = patients.filter(p => !knownIds.current!.has(p.id));
            if (fresh.length) {
              setArrival(fresh[0]);
              if (arrivalTimer.current) clearTimeout(arrivalTimer.current);
              arrivalTimer.current = setTimeout(() => setArrival(null), 8000);
            }
          }
          knownIds.current = new Set(patients.map(p => p.id));
          versionRef.current = result.version;
          setLive({ version: result.version, station: result.station, patients, events: result.events || [], database: result.database, lastChangeAt: result.serverTime });
        }
        setError(current => (current?.startsWith('Network') ? null : current));
      } catch (e) {
        setOnline(false);
        if (e instanceof ApiError && e.status === 401) expiredRef.current();
      } finally {
        inFlight = false;
        setLoaded(true);
        if (!stopped) timer = setTimeout(poll, POLL_MS);
      }
    };
    pollRef.current = () => { versionRef.current = null; void poll(); };
    void poll();
    const onVisible = () => { if (!document.hidden) void poll(); };
    document.addEventListener('visibilitychange', onVisible);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => { stopped = true; if (timer) clearTimeout(timer); clearInterval(clock); document.removeEventListener('visibilitychange', onVisible); };
  }, []);

  const refresh = () => pollRef.current();
  const serverNow = now + skew;
  const station = live.station;
  const stationOnline = Boolean(station && station.online !== false && serverNow - Date.parse(station.updatedAt) < STATION_STALE_MS);
  const datasetSize = station?.datasetSize || 15;
  const navigate = (next: Page) => { setPage(next); setMobileNav(false); if (next !== 'patients') setTriageFilter('ALL'); };
  const exportPatients = () => {
    downloadCSV(`respondr-cloud-intake-${new Date().toISOString().slice(0, 10)}.csv`, [
      ['Patient ID', 'Name', 'Age', 'Injury', 'Triage', 'Status', 'RFID UID', 'First arrival (ISO)', 'Last seen (ISO)', 'Raw reads', 'Source', 'Last edited by'],
      ...live.patients.map(p => [p.id, p.name, p.age, p.injury, p.triage, p.status, p.uid, p.arrivedAt, p.lastSeenAt, p.rawScans, p.source === 'demo' ? 'DEMO SIMULATION' : 'HARDWARE', p.editedBy || '']),
    ]);
    notify('Patient records exported as CSV.');
  };
  const currentSelected = selected ? live.patients.find(p => p.id === selected.id) : undefined;
  const pageTitle = { overview: 'Live command center', patients: 'Patient records', activity: 'Activity log', database: 'Live database', access: 'Access & account' }[page];
  const nav: [Page, LucideIcon, string][] = [
    ['overview', LayoutDashboard, 'Overview'], ['patients', Users, 'Patient records'], ['activity', History, 'Activity log'],
    ...(isAdmin ? [['database', Database, 'Live database'] as [Page, LucideIcon, string]] : []),
    ...(user ? [['access', KeyRound, isAdmin ? 'Access & account' : 'My account'] as [Page, LucideIcon, string]] : []),
  ];

  const runAdmin = async (work: () => Promise<unknown>, success: string) => {
    setError(null);
    try { await work(); notify(success); refresh(); return true; }
    catch (e) { handleError(e); return false; }
  };

  return <div className="app-shell portal">
    {mobileNav && <div className="sidebar-scrim" onClick={() => setMobileNav(false)} />}
    <aside className={`sidebar ${mobileNav ? 'open' : ''}`}>
      <Logo />
      <div className="workspace-switch"><div className="workspace-icon"><HeartPulse size={18} /></div><div><strong>Disaster response</strong><span>Cloud command center</span></div><ChevronDown size={13} /></div>
      <div className="nav-label">WORKSPACE</div>
      <nav aria-label="Main navigation">{nav.map(([id, Icon, label]) => <button key={id} className={`nav-item ${page === id ? 'active' : ''}`} onClick={() => navigate(id)}><Icon size={18} /><span>{label}</span>{id === 'patients' && <span className="nav-count">{live.patients.length}</span>}{id === 'overview' && <span className="nav-active-dot" />}</button>)}</nav>
      <div className="sidebar-bottom">
        <div className="local-card cloud-card"><div className="local-card-icon"><Cloud size={17} /><span className="dot" /></div><strong>{online ? 'Live. Shared. Synced.' : 'Reconnecting…'}</strong><p>Records sync from the RFID station to the cloud database every few seconds.</p><span><Database size={12} />{live.database?.label || 'Redis cloud database'}</span></div>
        {user
          ? <div className="profile"><div className="profile-avatar">{initials(user.displayName)}</div><div><strong>{user.displayName}</strong><span>{user.role === 'admin' ? 'Administrator' : 'Viewer'}</span></div><button className="icon-button profile-action" title="Sign out" aria-label="Sign out" onClick={() => void onSignOut()}><LogOut size={15} /></button></div>
          : <button className="nav-item help-link" onClick={onSignIn}><LogIn size={18} />Administrator sign in<ChevronRight size={13} /></button>}
      </div>
    </aside>

    <div className="main-shell">
      <header className="topbar"><div className="breadcrumb"><button className="icon-button mobile-menu" aria-label="Open navigation" onClick={() => setMobileNav(true)}><Menu size={20} /></button><span className="product-title">Automated RFID Patient Intake System</span><ChevronRight size={13} /><strong>{pageTitle}</strong></div>
        <div className="topbar-right"><span className={`backend-status ${online ? 'online' : ''}`}><span className="dot" />{online ? 'Live · cloud database' : loaded ? 'Reconnecting…' : 'Connecting'}</span><span className="topbar-divider" />
          {user ? <button className="top-avatar" title={`${user.displayName} · sign out`} onClick={() => void onSignOut()}>{initials(user.displayName)}</button>
            : <button className="button button-light topbar-signin" onClick={onSignIn}><LogIn size={13} />Sign in</button>}</div>
      </header>
      <main>
        <div className="page-heading"><div><div className="eyebrow"><span className="dot" />{user ? (isAdmin ? 'ADMINISTRATOR · FULL ACCESS' : 'SIGNED IN · READ ONLY') : publicView ? 'PUBLIC LIVE VIEW · READ ONLY' : 'LIVE VIEW'}</div><h1>{pageTitle}<span className="heading-dot">.</span></h1>
          <p>{page === 'overview' ? 'Every RFID arrival, live from the intake station to the cloud.' : page === 'patients' ? (isAdmin ? 'Search, review, edit or remove patient records.' : 'Every registered patient, as stored in the cloud database.') : page === 'activity' ? 'Scans, sessions, station status and administrator actions.' : page === 'database' ? 'The actual keys and values stored in Redis right now.' : 'Your account, password and who can access this dashboard.'}</p></div>
          <div className="page-heading-actions"><div className="date-chip"><Clock3 size={14} />{new Date(now).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}<span>•</span>{new Date(now).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })}</div><button className="button button-light export-button" onClick={exportPatients}><ArrowDownToLine size={15} />Export report</button></div></div>

        {!online && loaded && <div className="alert warning-alert" role="alert"><WifiOff size={17} /><div><strong>Connection to the cloud database was interrupted.</strong> Retrying automatically. Displayed records may be out of date.</div></div>}
        {error && <div className="alert error-alert" role="alert"><TriangleAlert size={18} /><span>{error}</span><button className="icon-button" aria-label="Dismiss error" onClick={() => setError(null)}><X size={15} /></button></div>}

        <section className="connection-bar station-bar"><div className="connection-bar-title"><div className={`connection-icon ${stationOnline ? 'enabled' : ''}`}><Radio size={18} /></div><div><strong>Intake station <span className={`connection-badge ${stationOnline ? 'connected' : ''}`}><span className="dot" />{!station ? 'Not connected yet' : stationOnline ? 'Online' : 'Offline'}</span></strong>
          <span className="connection-description">{!station ? 'Waiting for the RFID station to sync for the first time' : stationOnline
            ? `${station.mode === 'demo' ? 'Demo mode · simulated scans' : station.serial.phase === 'connected' ? `Reader connected on ${station.serial.path}` : 'Reader not connected'} · heartbeat ${relative(station.updatedAt, serverNow)}`
            : `Last seen ${relative(station.updatedAt, serverNow)} · records stay available here`}</span></div></div>
          <div className="station-sync"><Cloud size={15} /><div><strong>{live.database?.label || 'Cloud database'}</strong><span>{online ? `Version ${live.version ?? '—'} · checked ${lastFetchAt ? relative(new Date(lastFetchAt).toISOString(), now) : '…'}` : 'Reconnecting…'}</span></div></div>
        </section>

        {page === 'overview' && <>
          <StatsGrid patients={live.patients} datasetSize={datasetSize} now={serverNow} />
          <div className="middle-grid"><Distribution patients={live.patients} onPick={c => { setTriageFilter(c); setPage('patients'); }} /><ScannerMirror station={station} stationOnline={stationOnline} lastUpdate={live.lastChangeAt} now={serverNow} /></div>
          <div className="bottom-grid"><PatientTable patients={live.patients} onSelect={setSelected} onExport={exportPatients} />
            <section className="panel recent-panel"><div className="panel-heading"><div><h2>Recent activity<span className="live-dot" /></h2><p>Live timeline from the cloud database.</p></div></div>
              <div className="recent-feed">{live.events.filter(e => e.type !== 'rearmed').slice(0, 5).map(e => <EventRow key={e.id} event={e} now={serverNow} compact />)}{!live.events.length && <div className="feed-empty"><History size={24} /><p>No activity recorded yet.</p></div>}</div>
              <button className="view-events" onClick={() => navigate('activity')}>View all activity<ArrowRight size={14} /></button></section></div>
          <section className="workflow-strip"><div className="workflow-title"><div><Cloud size={17} /></div><span>Station to cloud<strong>One shared, live database.</strong></span></div><div className="workflow-steps"><span><span className="step-number">1</span>Scan RFID tag</span><ChevronRight size={13} /><span><span className="step-number">2</span>Saved locally + Redis</span><ChevronRight size={13} /><span><span className="step-number">3</span>Visible here live</span></div>{!user && <button className="text-button" onClick={onSignIn}>Administrator sign in<LogIn size={13} /></button>}</section>
        </>}

        {page === 'patients' && <>
          <div className="page-info-bar"><Users size={18} /><span><strong>{live.patients.length}</strong> registered <span>·</span> <strong>{live.patients.filter(p => p.status === 'Awaiting triage').length}</strong> awaiting triage <span>·</span> <strong>{live.patients.filter(p => p.triage === 'RED' && p.status !== 'Discharged').length}</strong> critical priority</span>
            {isAdmin ? <button className="button button-danger-light reset-all" disabled={!live.patients.length} onClick={() => setConfirm('reset')}><RotateCcw size={14} />Reset all patient data</button> : <span className="synthetic-label">CLOUD DATABASE</span>}</div>
          <PatientTable full patients={live.patients} initialTriage={triageFilter} onSelect={setSelected} onExport={exportPatients} title="Patient records" />
          <div className="patient-page-note"><Info size={15} />{isAdmin ? 'Select a patient to edit details or care status, or to delete the record. Changes reach the RFID station automatically.' : 'Select a patient to view the full record.'}</div>
        </>}

        {page === 'activity' && <ActivityPage live={live.events} user={user} isAdmin={isAdmin} now={serverNow} version={live.version} onClear={() => setConfirm('clear-events')} onError={handleError} notify={notify} />}
        {page === 'database' && isAdmin && <DatabasePage version={live.version} onError={handleError} now={now} />}
        {page === 'access' && user && <AccessPage user={user} isAdmin={isAdmin} onError={handleError} notify={notify} />}

        <footer className="main-footer"><span><span className={`dot ${online ? 'online-dot' : ''}`} />Automated RFID Patient Intake System<span className="footer-separator">/</span>Cloud command center</span><span><ShieldCheck size={12} />SQLite at the station · Redis in the cloud<span className="footer-version">v2.0</span></span></footer>
      </main>
    </div>

    {arrival && <div className="arrival-toast" role="status"><div className={`arrival-icon ${arrival.triage.toLowerCase()}`}><Check size={20} /></div><div><strong>New patient registered{arrival.source === 'demo' && <span className="demo-label">DEMO</span>}</strong><p>{arrival.name} <span>· {arrival.id}</span></p><span>{new Date(arrival.arrivedAt).toLocaleTimeString('en-IN', { hour12: false })}<Badge triage={arrival.triage} /></span></div><button className="icon-button" aria-label="Dismiss arrival notification" onClick={() => setArrival(null)}><X size={15} /></button></div>}
    {notice && <div className="notice-toast" role="status"><CheckCheck size={17} />{notice}<button className="icon-button" aria-label="Dismiss notice" onClick={() => setNotice(null)}><X size={14} /></button></div>}

    {selected && <PatientDrawer patient={currentSelected} isAdmin={isAdmin} onClose={() => setSelected(null)}
      onSave={changes => runAdmin(() => api(`/admin/patients/${encodeURIComponent(selected.id)}`, { method: 'PATCH', body: changes }), 'Patient record updated. The station will sync it shortly.')}
      onDelete={async () => { if (await runAdmin(() => api(`/admin/patients/${encodeURIComponent(selected.id)}`, { method: 'DELETE' }), 'Patient record deleted.')) setSelected(null); }} />}

    {confirm === 'reset' && <ConfirmModal title="Reset all patient data?" icon={<RotateCcw size={24} />} confirmLabel="Reset patient data" typed="RESET PATIENT DATA"
      body={<>This permanently deletes all <strong>{live.patients.length} patient records</strong> from the cloud database. The RFID station clears its local copy too the next time it syncs. The activity log is kept.</>}
      onCancel={() => setConfirm(null)} onConfirm={async () => { if (await runAdmin(() => api('/admin/reset', { body: { confirm: 'RESET PATIENT DATA' } }), 'All patient data was reset.')) setConfirm(null); }} />}
    {confirm === 'clear-events' && <ConfirmModal title="Clear the activity log?" icon={<Trash2 size={24} />} confirmLabel="Clear activity log"
      body={<>This deletes the cloud activity log. Patient records are not affected, and the station keeps its own local history.</>}
      onCancel={() => setConfirm(null)} onConfirm={async () => { if (await runAdmin(() => api('/admin/events', { method: 'DELETE' }), 'Activity log cleared.')) setConfirm(null); }} />}
  </div>;
}

const initials = (name: string) => name.replace(/^(prof|dr)\.?\s+/i, '').split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase()).join('') || 'U';

function ConfirmModal({ title, body, icon, confirmLabel, typed, onCancel, onConfirm }: {
  title: string; body: ReactNode; icon: ReactNode; confirmLabel: string; typed?: string; onCancel: () => void; onConfirm: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  return <Modal title={title} icon={icon} onClose={onCancel}>
    <p>{body}</p>
    {typed && <label className="portal-field confirm-field"><span>Type <code>{typed}</code> to confirm</span><input value={text} onChange={e => setText(e.target.value)} autoComplete="off" /></label>}
    <div className="modal-actions"><button className="button button-light" onClick={onCancel}>Cancel</button>
      <button className="button button-danger" disabled={busy || (typed ? text !== typed : false)} onClick={async () => { setBusy(true); try { await onConfirm(); } finally { setBusy(false); } }}>{busy ? <LoaderCircle size={14} className="spin" /> : <Trash2 size={14} />}{confirmLabel}</button></div>
  </Modal>;
}

function PatientDrawer({ patient, isAdmin, onClose, onSave, onDelete }: {
  patient: CloudPatient | undefined; isAdmin: boolean; onClose: () => void;
  onSave: (changes: Partial<Pick<CloudPatient, 'name' | 'age' | 'injury' | 'triage' | 'status'>>) => Promise<boolean>; onDelete: () => Promise<void>;
}) {
  const [form, setForm] = useState({ name: '', age: '', injury: '', triage: 'GREEN' as Triage, status: 'Awaiting triage' as PatientStatus });
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const patientKey = patient ? `${patient.id}|${patient.name}|${patient.age}|${patient.injury}|${patient.triage}|${patient.status}` : '';
  useEffect(() => {
    if (patient) setForm({ name: patient.name, age: String(patient.age), injury: patient.injury, triage: patient.triage, status: patient.status });
  }, [patientKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const handle = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', handle);
    return () => document.removeEventListener('keydown', handle);
  }, [onClose]);
  const dirty = patient && (form.name !== patient.name || form.age !== String(patient.age) || form.injury !== patient.injury || form.triage !== patient.triage || form.status !== patient.status);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!patient) return;
    const changes: Record<string, string | number> = {};
    if (form.name.trim() !== patient.name) changes.name = form.name.trim();
    if (form.age !== String(patient.age)) changes.age = Number(form.age);
    if (form.injury.trim() !== patient.injury) changes.injury = form.injury.trim();
    if (form.triage !== patient.triage) changes.triage = form.triage;
    if (form.status !== patient.status) changes.status = form.status;
    setBusy('save');
    try { await onSave(changes); } finally { setBusy(null); }
  };
  return <div className="modal-backdrop drawer-backdrop" onClick={onClose}><section className="patient-drawer" role="dialog" aria-modal="true" aria-labelledby="patient-title" onClick={e => e.stopPropagation()}>
    <div className="drawer-header"><span>PATIENT RECORD · CLOUD DATABASE</span><button className="icon-button" aria-label="Close patient details" onClick={onClose}><X size={20} /></button></div>
    {patient ? <>
      <div className={`drawer-avatar ${patient.triage.toLowerCase()}`}>{patient.name.split(' ').at(-1)?.slice(0, 1)}</div>
      <h2 id="patient-title">{patient.name}</h2>
      <p className="drawer-patient-id">{patient.id} · {patient.age} years old</p>
      <div className="drawer-badges"><Badge triage={patient.triage} />{patient.source === 'demo' && <span className="demo-label">DEMO SIMULATION</span>}<span className="source-chip">{patient.source === 'hardware' ? 'RFID registration' : 'Simulated registration'}</span></div>
      <div className="injury-card"><span>REPORTED INJURY</span><strong>{patient.injury}</strong><p>Category: {triageInfo[patient.triage].label} · status: {patient.status}.</p></div>
      <dl className="record-details">
        <div><dt><Clock3 size={15} />First arrival</dt><dd>{fullDate(patient.arrivedAt)}</dd></div>
        <div><dt><History size={15} />Last seen</dt><dd>{fullDate(patient.lastSeenAt)}</dd></div>
        <div><dt><Tag size={15} />Physical RFID UID</dt><dd><code>{patient.uid}</code></dd></div>
        <div><dt><Fingerprint size={15} />Raw scan count</dt><dd>{patient.rawScans} reads</dd></div>
        <div><dt><Radio size={15} />Input source</dt><dd>{sourceLabel(patient.source)}</dd></div>
        {patient.editedBy && <div><dt><KeyRound size={15} />Last edited</dt><dd>{patient.editedBy}<br />{patient.editedAt ? fullDate(patient.editedAt) : ''}</dd></div>}
      </dl>
      {isAdmin ? <form className="edit-form" onSubmit={save}>
        <div className="drawer-section-title">EDIT RECORD</div>
        <label className="portal-field"><span>Full name</span><input value={form.name} maxLength={80} onChange={e => setForm({ ...form, name: e.target.value })} required /></label>
        <div className="edit-grid">
          <label className="portal-field"><span>Reported injury</span><input value={form.injury} maxLength={120} onChange={e => setForm({ ...form, injury: e.target.value })} required /></label>
          <label className="portal-field"><span>Age</span><input type="number" min={0} max={120} value={form.age} onChange={e => setForm({ ...form, age: e.target.value })} required /></label>
        </div>
        <div className="edit-grid even">
          <label className="portal-field"><span>Triage priority</span><select value={form.triage} onChange={e => setForm({ ...form, triage: e.target.value as Triage })}>{categories.map(c => <option key={c} value={c}>{c} · {triageInfo[c].label}</option>)}</select></label>
          <label className="portal-field"><span>Care status</span><select value={form.status} onChange={e => setForm({ ...form, status: e.target.value as PatientStatus })}>{statuses.map(s => <option key={s}>{s}</option>)}</select></label>
        </div>
        <button className="button button-primary save-button" disabled={!dirty || !!busy}>{busy === 'save' ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}Save changes</button>
        <p className="field-description">Saved to Redis immediately and applied to the RFID station’s local copy on its next sync.</p>
        <div className="danger-zone"><div><strong>Delete this record</strong><span>Removes it from the cloud and the station. The profile can be registered again by a new scan.</span></div>
          {confirmDelete ? <div className="danger-actions"><button type="button" className="button button-light" onClick={() => setConfirmDelete(false)}>Cancel</button><button type="button" className="button button-danger" disabled={!!busy} onClick={async () => { setBusy('delete'); try { await onDelete(); } finally { setBusy(null); } }}>{busy === 'delete' ? <LoaderCircle size={14} className="spin" /> : <Trash2 size={14} />}Confirm delete</button></div>
            : <button type="button" className="button button-danger-light" onClick={() => setConfirmDelete(true)}><Trash2 size={14} />Delete</button>}</div>
      </form> : <div className="settings-info"><Info size={16} /><p>Read-only view. Administrators can sign in to edit or delete records.</p></div>}
    </> : <div className="table-empty"><Users size={28} /><h2 id="patient-title">Record no longer available</h2><p>This patient was deleted or the data was reset.</p></div>}
  </section></div>;
}

function ActivityPage({ live, user, isAdmin, now, version, onClear, onError, notify }: {
  live: CloudEvent[]; user: User | null; isAdmin: boolean; now: number; version: string | null; onClear: () => void; onError: (e: unknown) => void; notify: (m: string) => void;
}) {
  const [all, setAll] = useState<CloudEvent[] | null>(null);
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('all');
  useEffect(() => {
    if (!user) return;
    api<{ events: CloudEvent[] }>('/admin/events?limit=1000').then(r => setAll(r.events)).catch(onError);
  }, [user, version, onError]);
  const events = (all || live).filter(e => (source === 'all' || e.source === source) && e.type !== 'rearmed'
    && `${e.message} ${e.patientId || ''} ${e.uid || ''} ${e.actor || ''}`.toLowerCase().includes(query.toLowerCase()));
  return <section className="panel history-panel">
    <div className="panel-heading"><div><h2>Cloud activity log<span className="count-label">{events.length}</span></h2><p>{user ? 'Up to the latest 1,000 entries stored in Redis.' : 'Latest 60 entries. Sign in to see the full log.'} Times shown in your local timezone.</p></div>
      <div className="panel-actions"><button className="button button-light" onClick={() => { downloadCSV('respondr-cloud-activity.csv', [['ID', 'Time (ISO)', 'Type', 'Source', 'Patient', 'UID', 'Actor', 'Message'], ...events.map(e => [e.id, e.timestamp, e.type, e.source, e.patientId, e.uid, e.actor, e.message])]); notify('Activity log exported.'); }}><ArrowDownToLine size={14} />Export</button>
        {isAdmin && <button className="button button-danger-light" onClick={onClear}><Trash2 size={14} />Clear log</button>}</div></div>
    <div className="table-toolbar"><div className="search-field"><Search size={16} /><input placeholder="Search events, patient IDs, people or RFID…" aria-label="Search activity" value={query} onChange={e => setQuery(e.target.value)} /></div>
      <div className="filter-select"><History size={14} /><select aria-label="Filter source" value={source} onChange={e => setSource(e.target.value)}><option value="all">All sources</option><option value="hardware">RFID reader</option><option value="demo">Simulation</option><option value="system">Station</option><option value="admin">Cloud admin</option></select><ChevronDown size={12} /></div></div>
    <div className="history-list">{events.slice(0, 300).map(e => <EventRow key={e.id} event={e} now={now} />)}{!events.length && <div className="table-empty"><History size={28} /><h3>No activity to show</h3><p>Adjust your search, or scan a tag at the station to start the timeline.</p></div>}</div>
    <div className="history-footer"><ShieldCheck size={14} />Administrator actions are recorded with the name of the person who made them.<span>Showing {Math.min(300, events.length)} of {events.length}</span></div>
  </section>;
}

function DatabasePage({ version, onError, now }: { version: string | null; onError: (e: unknown) => void; now: number }) {
  const [data, setData] = useState<DatabaseResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    try { setData(await api<DatabaseResponse>('/admin/database')); } catch (e) { onError(e); } finally { setLoading(false); }
  }, [onError]);
  useEffect(() => { void load(); }, [load, version]);
  const toggle = (key: string) => setOpen(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const keys = (data?.keys || []).filter(k => k.key.toLowerCase().includes(filter.toLowerCase()));
  return <>
    <section className="panel db-panel">
      <div className="panel-heading"><div><h2><Database size={16} />Redis database<span className="live-tag"><span className="dot" />LIVE</span></h2><p>{data ? `${data.label} · ${data.host} · key prefix “${data.prefix}:”` : 'Connecting…'}</p></div>
        <div className="panel-actions"><button className="button button-light" onClick={() => void load()} disabled={loading}><RefreshCw size={14} className={loading ? 'spin' : ''} />Refresh</button>
          <button className="button button-light" onClick={async () => { try { downloadJSON(`respondr-backup-${new Date().toISOString().slice(0, 10)}.json`, await api('/admin/export')); } catch (e) { onError(e); } }}><ArrowDownToLine size={14} />Backup (JSON)</button></div></div>
      <div className="db-summary">
        <div><span>Round-trip latency</span><strong>{data ? `${data.latencyMs} ms` : '—'}</strong></div>
        <div><span>Keys in this project</span><strong>{data?.keyCount ?? '—'}</strong></div>
        <div><span>Total keys in database</span><strong>{data?.dbsize ?? '—'}</strong></div>
        <div><span>Last checked</span><strong>{data ? relative(data.checkedAt, now) : '—'}</strong></div>
      </div>
      <div className="table-toolbar"><div className="search-field"><Search size={16} /><input placeholder="Filter keys, e.g. patient:PAT-003" aria-label="Filter keys" value={filter} onChange={e => setFilter(e.target.value)} /></div>
        <button className="text-button" onClick={() => setOpen(open.size ? new Set() : new Set(keys.map(k => k.key)))}>{open.size ? 'Collapse all' : 'Expand all'}</button></div>
      <div className="db-keys">{keys.map(k => <div className="db-key" key={k.key}>
        <button onClick={() => toggle(k.key)} aria-expanded={open.has(k.key)}><span className={`db-type ${k.type}`}>{k.type}</span><code>{k.key}</code><span className="db-meta">{k.type === 'string' ? '' : `${k.size} ${k.type === 'hash' ? 'field' : 'item'}${k.size === 1 ? '' : 's'}`}{k.ttl > 0 ? ` · expires in ${Math.round(k.ttl / 60)} min` : ''}</span><ChevronDown size={14} className={open.has(k.key) ? 'flip' : ''} /></button>
        {open.has(k.key) && <pre className="db-value">{typeof k.value === 'string' ? k.value : JSON.stringify(k.value, null, 2)}{k.type === 'list' && k.size > 20 ? `\n… ${k.size - 20} more (showing newest 20)` : ''}</pre>}
      </div>)}{data && !keys.length && <div className="table-empty"><Database size={28} /><h3>No keys found</h3><p>{filter ? 'No key matches this filter.' : 'Nothing has been stored yet.'}</p></div>}</div>
    </section>
    <div className="patient-page-note"><Info size={15} />Patient records are Redis hashes (one per patient), the activity log is a list, and logins are short-lived session keys. Password hashes and session tokens are never shown.</div>
  </>;
}

function AccessPage({ user, isAdmin, onError, notify }: { user: User; isAdmin: boolean; onError: (e: unknown) => void; notify: (m: string) => void }) {
  const [users, setUsers] = useState<User[]>([]);
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [newUser, setNewUser] = useState({ username: '', displayName: '', password: '', role: 'viewer' });
  const [busy, setBusy] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const loadUsers = useCallback(async () => { if (isAdmin) { try { setUsers((await api<{ users: User[] }>('/admin/users')).users); } catch (e) { onError(e); } } }, [isAdmin, onError]);
  useEffect(() => { void loadUsers(); }, [loadUsers]);
  const changePassword = async (event: FormEvent) => {
    event.preventDefault(); setLocalError(null);
    if (pw.next !== pw.confirm) { setLocalError('The new passwords do not match.'); return; }
    setBusy('password');
    try { await api('/account/password', { body: { currentPassword: pw.current, newPassword: pw.next } }); setPw({ current: '', next: '', confirm: '' }); notify('Password changed.'); }
    catch (e) { setLocalError((e as Error).message); } finally { setBusy(null); }
  };
  const addUser = async (event: FormEvent) => {
    event.preventDefault(); setLocalError(null); setBusy('add');
    try { await api('/admin/users', { body: newUser }); setNewUser({ username: '', displayName: '', password: '', role: 'viewer' }); notify('Account created.'); await loadUsers(); }
    catch (e) { setLocalError((e as Error).message); } finally { setBusy(null); }
  };
  const removeUser = async (username: string) => {
    setBusy(`remove:${username}`);
    try { await api(`/admin/users/${encodeURIComponent(username)}`, { method: 'DELETE' }); notify('Account removed.'); await loadUsers(); }
    catch (e) { setLocalError((e as Error).message); } finally { setBusy(null); }
  };
  return <div className="portal-columns">
    <div>
      {localError && <div className="alert error-alert" role="alert"><TriangleAlert size={18} /><span>{localError}</span><button className="icon-button" aria-label="Dismiss" onClick={() => setLocalError(null)}><X size={15} /></button></div>}
      <section className="panel settings-panel"><div className="panel-heading"><div><h2><ShieldCheck size={17} />Signed in</h2><p>Your session expires automatically after 12 hours.</p></div><span className={`role-chip ${user.role}`}>{user.role === 'admin' ? 'Administrator' : 'Viewer'}</span></div>
        <div className="settings-body account-card"><div className="profile-avatar large">{initials(user.displayName)}</div><div><strong>{user.displayName}</strong><span>Username <code>{user.username}</code></span><span>{user.lastLoginAt ? `Signed in ${fullDate(user.lastLoginAt)}` : ''}</span></div></div></section>
      <section className="panel settings-panel"><div className="panel-heading"><div><h2><KeyRound size={17} />Change password</h2><p>At least 10 characters. Stored only as a salted scrypt hash.</p></div></div>
        <form className="settings-body" onSubmit={changePassword}>
          <label className="portal-field"><span>Current password</span><input type="password" autoComplete="current-password" value={pw.current} onChange={e => setPw({ ...pw, current: e.target.value })} required /></label>
          <div className="edit-grid even"><label className="portal-field"><span>New password</span><input type="password" autoComplete="new-password" minLength={10} value={pw.next} onChange={e => setPw({ ...pw, next: e.target.value })} required /></label>
            <label className="portal-field"><span>Confirm new password</span><input type="password" autoComplete="new-password" minLength={10} value={pw.confirm} onChange={e => setPw({ ...pw, confirm: e.target.value })} required /></label></div>
          <button className="button button-primary" disabled={busy === 'password'}>{busy === 'password' ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />}Update password</button>
        </form></section>
    </div>
    {isAdmin && <div>
      <section className="panel settings-panel"><div className="panel-heading"><div><h2><Users size={17} />People with access</h2><p>Administrators can edit everything. Viewers can only look.</p></div><span className="subtle-tag">{users.length} accounts</span></div>
        <div className="user-list">{users.map(u => <div className="user-row" key={u.username}><div className="profile-avatar">{initials(u.displayName)}</div><div><strong>{u.displayName}{u.username === user.username && <span className="you-tag">You</span>}</strong><span>{u.username} · {u.lastLoginAt ? `last sign-in ${relative(u.lastLoginAt, Date.now())}` : 'never signed in'}</span></div><span className={`role-chip ${u.role}`}>{u.role}</span>
          {u.username !== user.username && <button className="icon-button" title={`Remove ${u.username}`} aria-label={`Remove ${u.username}`} disabled={busy === `remove:${u.username}`} onClick={() => void removeUser(u.username)}>{busy === `remove:${u.username}` ? <LoaderCircle size={14} className="spin" /> : <Trash2 size={14} />}</button>}</div>)}</div></section>
      <section className="panel settings-panel"><div className="panel-heading"><div><h2><UserPlus size={17} />Add an account</h2><p>For teammates or examiners. Share the password privately.</p></div></div>
        <form className="settings-body" onSubmit={addUser}>
          <div className="edit-grid even"><label className="portal-field"><span>Full name</span><input value={newUser.displayName} onChange={e => setNewUser({ ...newUser, displayName: e.target.value })} required /></label>
            <label className="portal-field"><span>Username</span><input autoCapitalize="none" spellCheck={false} value={newUser.username} onChange={e => setNewUser({ ...newUser, username: e.target.value.toLowerCase() })} placeholder="e.g. abhay.singh" required /></label></div>
          <div className="edit-grid even"><label className="portal-field"><span>Temporary password</span><input type="text" autoComplete="off" minLength={10} value={newUser.password} onChange={e => setNewUser({ ...newUser, password: e.target.value })} required /></label>
            <label className="portal-field"><span>Access</span><select value={newUser.role} onChange={e => setNewUser({ ...newUser, role: e.target.value })}><option value="viewer">Viewer · read only</option><option value="admin">Administrator · full access</option></select></label></div>
          <button className="button button-primary" disabled={busy === 'add'}>{busy === 'add' ? <LoaderCircle size={14} className="spin" /> : <UserPlus size={14} />}Create account</button>
        </form></section>
    </div>}
    {!isAdmin && <div className="settings-info"><Wifi size={16} /><p>You have read-only access. Ask an administrator if you need to edit records.</p></div>}
  </div>;
}
