import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Activity, ArrowDownToLine, Check, ChevronDown, ChevronRight, Clock3, Cloud, Fingerprint, HeartPulse, Info,
  ListFilter, Pencil, Plus, Radio, ScanLine, Search, ShieldCheck, SlidersHorizontal, Tag, Trash2, TriangleAlert,
  UserPlus, Users, Wifi, X, Zap, ArrowUpRight, KeyRound,
} from 'lucide-react';
import type { Triage } from '../types';
import type { CloudEvent, CloudPatient, Station } from './lib';
import { categories, eventLabels, fullDate, relative, sourceLabel, statuses, time, triageInfo } from './lib';

export function Badge({ triage }: { triage: Triage }) {
  return <span className={`triage-badge ${triage.toLowerCase()}`}><span className="dot" />{triage}<span className="sr-only"> priority</span></span>;
}

export function Logo() {
  return <div className="brand"><div className="brand-mark"><Plus strokeWidth={3.4} /></div><span>respondr<span className="brand-period">.</span></span></div>;
}

export function EventRow({ event, now, compact = false }: { event: CloudEvent; now: number; compact?: boolean }) {
  const Icon = event.type === 'arrival' ? Users : event.type === 'rearmed' ? ScanLine
    : event.type.startsWith('admin_user') ? UserPlus : event.type === 'admin_password' ? KeyRound
      : event.type === 'admin_delete' || event.type === 'admin_reset' || event.type === 'admin_clear_events' ? Trash2
        : event.type.startsWith('admin_') ? Pencil : event.type.startsWith('cloud_') ? Cloud
          : event.type.includes('error') || event.type === 'unknown_uid' || event.type === 'cloud_offline' ? TriangleAlert
            : event.type === 'connected' ? Wifi : Activity;
  const tone = event.type === 'arrival' || event.type === 'connected' || event.type === 'cloud_connected' ? 'success'
    : event.type.includes('error') || event.type === 'cloud_offline' || event.type === 'admin_delete' || event.type === 'admin_reset' ? 'warning' : '';
  return <div className={`event-row ${compact ? 'compact' : ''}`}>
    <div className={`event-symbol ${tone}`}><Icon size={15} /></div>
    <div className="event-body">
      <div className="event-heading"><strong>{eventLabels[event.type] || 'System event'}{event.source === 'demo' && <span className="demo-label">DEMO</span>}{event.source === 'admin' && <span className="admin-label">ADMIN</span>}</strong>
        <time title={fullDate(event.timestamp)}>{compact ? relative(event.timestamp, now) : time(event.timestamp)}</time></div>
      <p>{event.message}</p>
      {!compact && <div className="event-meta"><span>{new Date(event.timestamp).toLocaleDateString('en-IN')}</span><span>{event.patientId || 'System'}</span>{event.uid && <code>{event.uid}</code>}<span className="source-chip">{sourceLabel(event.source)}</span></div>}
    </div>
  </div>;
}

export function StatsGrid({ patients, datasetSize, now }: { patients: CloudPatient[]; datasetSize: number; now: number }) {
  const awaiting = patients.filter(p => p.status === 'Awaiting triage').length;
  const recent = patients.filter(p => now - Date.parse(p.arrivedAt) < 30 * 60 * 1000).length;
  const critical = patients.filter(p => p.triage === 'RED' && p.status !== 'Discharged').length;
  const cards = [
    { label: 'Total registered', value: patients.length, Icon: Users, style: 'green', detail: `of ${datasetSize} patient profiles`, foot: 'Stored in the cloud database', FootIcon: Fingerprint },
    { label: 'New arrivals', value: recent, Icon: ArrowDownToLine, style: 'blue', detail: 'in the last 30 minutes', foot: 'Updated with every scan', FootIcon: Activity },
    { label: 'Awaiting triage', value: awaiting, Icon: Clock3, style: 'amber', detail: 'patients in the queue', foot: 'Ready for assessment', FootIcon: ListFilter },
    { label: 'Critical priority', value: critical, Icon: HeartPulse, style: 'red', detail: 'red-category patients', foot: 'Immediate attention', FootIcon: Zap },
  ];
  return <div className="stats-grid">{cards.map(({ label, value, Icon, style, detail, foot, FootIcon }) =>
    <section className={`stat-card ${style}`} key={label}><div className="stat-top"><span>{label}</span><div className="stat-icon"><Icon size={18} /></div></div>
      <div className="stat-value">{value.toString().padStart(2, '0')}<span>{detail}</span></div>
      <div className="stat-footer"><FootIcon size={12} />{foot}{value > 0 && label === 'New arrivals' && <span className="stat-live">LIVE</span>}</div></section>)}</div>;
}

export function Distribution({ patients, onPick }: { patients: CloudPatient[]; onPick: (triage: Triage) => void }) {
  const counts = Object.fromEntries(categories.map(c => [c, patients.filter(p => p.triage === c).length])) as Record<Triage, number>;
  return <section className="panel distribution-panel">
    <div className="panel-heading"><div><h2>Triage distribution<span className="info-tooltip" title="Categories come from the configured patient profiles; no automated clinical assessment."><Info size={14} /></span></h2><p>Priority at a glance. Care where it’s needed.</p></div><span className="subtle-tag">{patients.length} patients</span></div>
    <div className={`distribution-bar ${!patients.length ? 'empty' : ''}`} aria-label="Triage category distribution">{patients.length
      ? categories.filter(c => counts[c]).map(c => <div key={c} className={c.toLowerCase()} style={{ flex: counts[c] }} title={`${triageInfo[c].label}: ${counts[c]}`}>{counts[c]}</div>)
      : <><span /><span /><span /><span /></>}</div>
    <div className="priority-grid">{categories.map(c => <button className={`priority-item ${c.toLowerCase()}`} key={c} onClick={() => onPick(c)}><div><span className="dot" /><span>{triageInfo[c].label}</span><ArrowUpRight size={12} /></div><strong>{counts[c].toString().padStart(2, '0')}</strong><span>{triageInfo[c].short}</span></button>)}</div>
    <div className="distribution-note"><Info size={13} /><span>Categories are assigned from patient profiles.</span><span className="legend-note">Not a clinical assessment</span></div>
  </section>;
}

export function ScannerMirror({ station, stationOnline, lastUpdate, now }: { station: Station | null; stationOnline: boolean; lastUpdate: string | null; now: number }) {
  const present = stationOnline && station?.scanner.phase === 'present';
  const isDemo = station?.mode === 'demo';
  const readerConnected = station?.serial.phase === 'connected';
  const title = !station ? 'No station yet' : !stationOnline ? 'Station offline' : present ? 'Tag detected' : isDemo || readerConnected ? 'Ready for a scan' : 'Waiting for reader';
  const detail = !station ? 'Start the intake station with cloud sync enabled.' : !stationOnline ? `Last heartbeat ${relative(station.updatedAt, now)}. Records remain in the database.`
    : present ? 'A tag is on the reader right now. One arrival per presentation.' : isDemo ? 'Station is in demo mode (simulated scans).' : readerConnected ? `Reader on ${station.serial.path} is listening.` : 'Station is online; the USB reader is not connected.';
  return <section className={`scanner-card ${isDemo ? 'demo' : ''} ${present ? 'scanning' : ''}`}>
    <div className="scanner-card-heading"><span><ScanLine size={16} />STATION SCANNER</span><span className="scanner-source"><span className="dot" />{!stationOnline ? 'OFFLINE' : isDemo ? 'DEMO' : readerConnected ? 'HARDWARE' : 'ONLINE'}</span></div>
    <div className="scanner-main"><div className="scanner-graphic"><div className="scan-orbit orbit-one" /><div className="scan-orbit orbit-two" /><div className="scan-corners" /><Fingerprint size={43} strokeWidth={1.1} /><div className="scan-line" /><span className="scan-check">{present ? <Check size={10} /> : <Radio size={10} />}</span></div>
      <div className="scanner-copy"><h2>{title}</h2><p>{detail}</p><span className="scanner-uid"><Tag size={11} />{station?.knownUid || '93:4E:7A:B7'}</span></div></div>
    <div className="scanner-bottom"><span className="scanner-dot" />Mirrored live from the cloud database<span>{lastUpdate ? `updated ${relative(lastUpdate, now)}` : 'waiting…'}</span></div>
  </section>;
}

export function PatientTable({ patients, full = false, initialTriage = 'ALL', onSelect, onExport, title = 'Live patient intake' }: {
  patients: CloudPatient[]; full?: boolean; initialTriage?: string; onSelect: (p: CloudPatient) => void; onExport: () => void; title?: string;
}) {
  const [query, setQuery] = useState('');
  const [triage, setTriage] = useState(initialTriage);
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [showFilters, setShowFilters] = useState(false);
  useEffect(() => { setTriage(initialTriage); }, [initialTriage]);
  const filtered = patients.filter(p => `${p.name} ${p.id} ${p.uid} ${p.injury}`.toLowerCase().includes(query.toLowerCase())
    && (triage === 'ALL' || p.triage === triage) && (statusFilter === 'ALL' || p.status === statusFilter));
  return <section className={`panel intake-panel ${full ? 'full-intake' : ''}`}>
    <div className="panel-heading intake-heading"><div><div className="heading-with-count"><h2>{title}</h2><span className="count-label">{patients.length}</span><span className="live-tag"><span className="dot" />LIVE</span></div><p>Synced from the RFID station in real time.</p></div><button className="text-button" onClick={onExport}><ArrowDownToLine size={14} /><span>Export</span></button></div>
    <div className="table-toolbar"><div className="search-field"><Search size={16} /><input aria-label="Search patients" placeholder="Search by name, patient ID or RFID…" value={query} onChange={e => setQuery(e.target.value)} />{query && <button className="icon-button" aria-label="Clear search" onClick={() => setQuery('')}><X size={13} /></button>}</div>
      <div className="filter-select"><ListFilter size={14} /><select aria-label="Filter triage priority" value={triage} onChange={e => setTriage(e.target.value)}><option value="ALL">All priorities</option>{categories.map(c => <option key={c} value={c}>{c} · {triageInfo[c].label}</option>)}</select><ChevronDown size={12} /></div>
      <button className={`button button-light filter-button ${showFilters ? 'selected' : ''}`} onClick={() => setShowFilters(!showFilters)}><SlidersHorizontal size={14} />Filters{statusFilter !== 'ALL' && <span className="filter-dot" />}</button>
    </div>
    {showFilters && <div className="extra-filters"><span>Patient status</span><select aria-label="Filter patient status" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}><option value="ALL">All statuses</option>{statuses.map(s => <option key={s}>{s}</option>)}</select><button className="text-button" onClick={() => { setStatusFilter('ALL'); setTriage('ALL'); setQuery(''); }}>Clear filters</button></div>}
    <div className="table-scroll"><table><thead><tr><th>Patient details</th><th>Triage priority</th><th>First arrival</th><th>Last seen</th><th>Status</th><th className="table-end"><span className="sr-only">View details</span></th></tr></thead><tbody>
      {filtered.map(p => <tr key={p.id} onClick={() => onSelect(p)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') onSelect(p); }} aria-label={`View ${p.name}`}>
        <td><div className="patient-cell"><div className={`patient-avatar ${p.triage.toLowerCase()}`}>{p.name.split(' ').at(-1)?.slice(0, 1)}</div><div><strong>{p.name}<span className="patient-age">{p.age} yrs</span></strong><span className="patient-id">{p.id}{p.source === 'demo' && <span className="demo-label">DEMO</span>}{p.editedBy && <span className="admin-label" title={`Edited by ${p.editedBy}`}>EDITED</span>}</span></div></div></td>
        <td><Badge triage={p.triage} /></td>
        <td><span className="time-cell">{time(p.arrivedAt)}</span><span className="cell-sub">{new Date(p.arrivedAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}</span></td>
        <td><span className="time-cell">{time(p.lastSeenAt)}</span><span className="cell-sub">{p.rawScans} raw read{p.rawScans !== 1 ? 's' : ''}</span></td>
        <td><span className={`status-text ${p.status === 'Discharged' ? 'discharged' : ''}`}><span className="dot" />{p.status}</span></td><td><ChevronRight size={15} /></td>
      </tr>)}
    </tbody></table></div>
    {!filtered.length && <div className="table-empty"><div className="empty-illustration"><Users size={28} strokeWidth={1.3} /><span><Plus size={11} /></span></div><h3>{patients.length ? 'No matching patients' : 'Waiting for the first arrival'}</h3><p>{patients.length ? 'Try another search or clear your priority and status filters.' : 'When the RFID station registers a patient, it appears here within about two seconds.'}</p>{!patients.length && <span className="empty-hint"><ShieldCheck size={13} />Every record starts with a scan at the station.</span>}</div>}
    <div className="table-footer"><span>Showing <strong>{filtered.length ? '1' : '0'}–{filtered.length}</strong> of <strong>{filtered.length}</strong> patients</span><div><span>Live · refreshes automatically</span></div></div>
  </section>;
}

export function Modal({ title, children, onClose, icon, wide = false }: { title: string; children: ReactNode; onClose: () => void; icon?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const handle = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', handle);
    const prior = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', handle); document.body.style.overflow = prior; };
  }, [onClose]);
  return <div className="modal-backdrop" onClick={onClose}><section className={`modal ${wide ? 'guide-modal' : ''}`} role="dialog" aria-modal="true" aria-labelledby="modal-title" onClick={e => e.stopPropagation()}>
    <button className="modal-close icon-button" aria-label="Close dialog" onClick={onClose}><X size={20} /></button>
    {icon && <div className="modal-symbol">{icon}</div>}<h2 id="modal-title">{title}</h2>{children}
  </section></div>;
}
