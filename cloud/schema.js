import { hashReply } from './redis.js';

// Shared Redis layout. The intake station and the cloud API both import this file.
//
//   <prefix>:version            string  increments on every data change (cheap live polling)
//   <prefix>:station            string  JSON heartbeat from the intake station
//   <prefix>:patients           zset    patient IDs scored by first-arrival time
//   <prefix>:patient:<id>       hash    one patient record (field-level updates avoid overwrites)
//   <prefix>:events             list    newest-first JSON activity log (capped)
//   <prefix>:commands           list    admin edits waiting for the station to apply locally
//   <prefix>:users              hash    username -> JSON account (scrypt password hash)
//   <prefix>:session:<sha256>   string  JSON login session with a TTL
//   <prefix>:login-fail:<user>  string  failed-login counter with a TTL

export const STATUSES = ['Awaiting triage', 'In treatment', 'Discharged'];
export const TRIAGES = ['RED', 'YELLOW', 'GREEN', 'BLACK'];
export const STATION_FIELDS = ['id', 'name', 'age', 'injury', 'triage', 'uid', 'arrivedAt', 'lastSeenAt', 'rawScans', 'source', 'status'];
export const EDITABLE_FIELDS = ['name', 'age', 'injury', 'triage', 'status'];
export const MAX_EVENTS = 1000;
export const MAX_COMMANDS = 500;
export const STATION_STALE_MS = 30_000;

export function cloudKeys(prefix = 'respondr') {
  const p = prefix.replace(/:+$/, '') || 'respondr';
  return {
    prefix: p,
    version: `${p}:version`,
    station: `${p}:station`,
    patientIds: `${p}:patients`,
    patient: id => `${p}:patient:${id}`,
    events: `${p}:events`,
    commands: `${p}:commands`,
    users: `${p}:users`,
    session: hash => `${p}:session:${hash}`,
    loginFail: username => `${p}:login-fail:${username}`,
  };
}

export const prefixFromEnv = (env = process.env) => (env.REDIS_PREFIX || 'respondr').trim();

/** Station record -> flat Redis hash values (all strings). */
export function encodePatient(patient) {
  const fields = {};
  for (const field of STATION_FIELDS) fields[field] = String(patient[field] ?? '');
  return fields;
}

export function decodePatient(raw) {
  const hash = hashReply(raw);
  if (!hash.id || !hash.name) return null;
  return {
    id: hash.id, name: hash.name, age: Number(hash.age) || 0, injury: hash.injury || '',
    triage: TRIAGES.includes(hash.triage) ? hash.triage : 'GREEN', uid: hash.uid || '',
    arrivedAt: hash.arrivedAt || '', lastSeenAt: hash.lastSeenAt || hash.arrivedAt || '',
    rawScans: Number(hash.rawScans) || 0, source: hash.source || 'hardware',
    status: STATUSES.includes(hash.status) ? hash.status : 'Awaiting triage',
    stationId: hash.stationId || null, editedBy: hash.editedBy || null, editedAt: hash.editedAt || null,
  };
}

export const flatten = object => Object.entries(object).flat();

export async function readPatients(redis, keys) {
  const ids = (await redis.cmd('ZRANGE', keys.patientIds, 0, -1)) || [];
  if (!ids.length) return [];
  const hashes = await redis.pipeline(ids.map(id => ['HGETALL', keys.patient(id)]));
  return hashes.map(decodePatient).filter(Boolean)
    .sort((a, b) => b.arrivedAt.localeCompare(a.arrivedAt) || a.id.localeCompare(b.id));
}

export async function readEvents(redis, keys, limit = 50) {
  const rows = (await redis.cmd('LRANGE', keys.events, 0, Math.max(0, limit - 1))) || [];
  return rows.map(row => { try { return JSON.parse(row); } catch { return null; } }).filter(Boolean);
}

export function parseJson(value) {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

export function cloudEvent({ id, type, message, source, timestamp = new Date().toISOString(), patientId = null, uid = null, actor = null }) {
  return JSON.stringify({ id, type, message, source, timestamp, patientId, uid, actor });
}
