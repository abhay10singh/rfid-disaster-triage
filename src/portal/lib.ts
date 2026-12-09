import type { PatientStatus, Triage } from '../types';

export interface CloudPatient {
  id: string; name: string; age: number; injury: string; triage: Triage; uid: string;
  arrivedAt: string; lastSeenAt: string; rawScans: number; source: string; status: PatientStatus;
  stationId: string | null; editedBy: string | null; editedAt: string | null;
}
export interface CloudEvent {
  id: string; type: string; message: string; source: string; timestamp: string;
  patientId: string | null; uid: string | null; actor: string | null;
}
export interface Station {
  mode: 'hardware' | 'demo'; serial: { phase: string; path: string | null };
  scanner: { phase: 'armed' | 'present' | 'waiting'; patientId: string | null };
  absenceMs: number; datasetSize: number; knownUid: string; stationId: string; hostname: string;
  online: boolean; updatedAt: string;
}
export interface LiveResponse {
  version: string; station: Station | null; serverTime: string; unchanged?: boolean;
  database: { provider: string; label: string };
  patients?: CloudPatient[]; events?: CloudEvent[];
}
export interface User { username: string; displayName: string; role: 'admin' | 'viewer'; createdAt: string; lastLoginAt: string | null }
export interface SessionResponse { user: User | null; publicView: boolean; database: { configured: boolean; label?: string; error?: string } }
export interface DatabaseKey { key: string; type: string; ttl: number; size: number; value: unknown }
export interface DatabaseResponse {
  provider: string; label: string; host: string; prefix: string; latencyMs: number; dbsize: number;
  keyCount: number; keys: DatabaseKey[]; checkedAt: string;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

export async function api<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const init: RequestInit = { method: options.method || (options.body !== undefined ? 'POST' : 'GET'), credentials: 'same-origin' };
  if (options.body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(options.body);
  }
  let response: Response;
  try { response = await fetch(`/api${path}`, init); } catch { throw new ApiError('Network unavailable. Reconnecting…', 0); }
  let data: { error?: string } | null = null;
  try { data = await response.json(); } catch { /* empty or non-JSON body */ }
  if (!response.ok) throw new ApiError(data?.error || `Request failed (${response.status}).`, response.status);
  return data as T;
}

export const triageInfo: Record<Triage, { label: string; short: string }> = {
  RED: { label: 'Immediate', short: 'Immediate care' },
  YELLOW: { label: 'Delayed', short: 'Can wait briefly' },
  GREEN: { label: 'Minor', short: 'Walking wounded' },
  BLACK: { label: 'Expectant', short: 'Expectant' },
};
export const categories: Triage[] = ['RED', 'YELLOW', 'GREEN', 'BLACK'];
export const statuses: PatientStatus[] = ['Awaiting triage', 'In treatment', 'Discharged'];

export const time = (value: string) => new Date(value).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
export const fullDate = (value: string) => new Date(value).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'medium' });
export function relative(value: string | null | undefined, now: number) {
  if (!value) return 'never';
  const seconds = Math.max(0, Math.floor((now - new Date(value).getTime()) / 1000));
  return seconds < 5 ? 'just now' : seconds < 60 ? `${seconds}s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` : seconds < 86400 ? `${Math.floor(seconds / 3600)}h ago` : `${Math.floor(seconds / 86400)}d ago`;
}

export const eventLabels: Record<string, string> = {
  arrival: 'Patient registered', rearmed: 'Ready for next scan', server_started: 'Station started', mode_changed: 'Mode updated',
  connected: 'Reader connected', disconnected: 'Reader disconnected', dataset_exhausted: 'All patients registered',
  serial_error: 'Reader issue', patient_reset: 'Patient data reset', demo_reset: 'Patient data reset', unknown_uid: 'Unknown RFID tag',
  status_changed: 'Status updated at station', settings_changed: 'Station settings updated', cloud_connected: 'Cloud sync active',
  cloud_offline: 'Cloud sync interrupted', admin_update: 'Record edited', admin_delete: 'Record deleted', admin_reset: 'Database reset',
  admin_clear_events: 'Activity log cleared', admin_user: 'Access updated', admin_password: 'Password changed',
};
export const sourceLabel = (source: string) => ({ hardware: 'RFID reader', demo: 'Simulation', system: 'Station', admin: 'Cloud admin' } as Record<string, string>)[source] || source;

export function downloadCSV(name: string, rows: unknown[][]) {
  const csv = '﻿' + rows.map(row => row.map(value => {
    let text = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  }).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  const link = document.createElement('a'); link.href = url; link.download = name; link.click(); URL.revokeObjectURL(url);
}

export function downloadJSON(name: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = name; link.click(); URL.revokeObjectURL(url);
}
