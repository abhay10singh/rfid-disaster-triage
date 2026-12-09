import express from 'express';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAuth, normalizeUsername, SESSION_COOKIE, SESSION_TTL_SECONDS } from './auth.js';
import { hashReply, redisFromEnv } from './redis.js';
import {
  cloudEvent, cloudKeys, decodePatient, EDITABLE_FIELDS, flatten, MAX_COMMANDS, MAX_EVENTS,
  parseJson, prefixFromEnv, readEvents, readPatients, STATUSES, TRIAGES,
} from './schema.js';

const RESET_CONFIRMATION = 'RESET PATIENT DATA';
const httpError = (status, message) => Object.assign(new Error(message), { status });
const eventId = () => `cloud-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(id);

function parseCookies(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0) {
      try { cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim()); } catch { /* ignore malformed */ }
    }
  }
  return cookies;
}

// Vercel may hand us an already-parsed body; a plain Node server gives us the raw stream.
async function readJsonBody(req) {
  let preParsed;
  try { preParsed = req.body; } catch { throw httpError(400, 'Request body is not valid JSON.'); }
  if (preParsed && typeof preParsed === 'object' && !Buffer.isBuffer(preParsed)) return preParsed;
  let text = '';
  if (typeof preParsed === 'string') text = preParsed;
  else if (Buffer.isBuffer(preParsed)) text = preParsed.toString('utf8');
  else {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 16_384) throw httpError(413, 'Request body is too large.');
      chunks.push(chunk);
    }
    text = Buffer.concat(chunks).toString('utf8');
  }
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw httpError(400, 'Request body is not valid JSON.'); }
}

function validatePatientChanges(body) {
  const changes = {};
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name || name.length > 80) throw httpError(400, 'Name must be 1-80 characters.');
    changes.name = name;
  }
  if (body.age !== undefined) {
    const age = Number(body.age);
    if (!Number.isInteger(age) || age < 0 || age > 120) throw httpError(400, 'Age must be a whole number from 0 to 120.');
    changes.age = age;
  }
  if (body.injury !== undefined) {
    const injury = String(body.injury).trim();
    if (!injury || injury.length > 120) throw httpError(400, 'Injury must be 1-120 characters.');
    changes.injury = injury;
  }
  if (body.triage !== undefined) {
    if (!TRIAGES.includes(body.triage)) throw httpError(400, 'Choose RED, YELLOW, GREEN or BLACK.');
    changes.triage = body.triage;
  }
  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) throw httpError(400, 'Invalid care status.');
    changes.status = body.status;
  }
  return changes;
}

const describeChange = (field, value) => field === 'age' ? `age → ${value}` : `${field} → ${value}`;

export function createCloudApp({ redis = null, getRedis = () => redisFromEnv(), env = process.env, staticDir = null } = {}) {
  const keys = cloudKeys(prefixFromEnv(env));
  const publicView = String(env.PUBLIC_VIEW ?? 'true').toLowerCase() !== 'false';
  let client = redis;
  let auth = null;
  const db = async () => {
    if (!client) client = await getRedis();
    if (!client) throw httpError(503, 'Cloud database is not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or REDIS_URL).');
    auth ||= createAuth({ redis: client, keys, env });
    return client;
  };
  const getAuth = async () => { await db(); return auth; };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  const route = handler => async (req, res, next) => { try { await handler(req, res, next); } catch (error) { next(error); } };

  app.use('/api', (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
    next();
  });
  // Mutations must be same-origin JSON requests. Combined with SameSite=Lax cookies this blocks CSRF.
  app.use('/api', route(async (req, _res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin');
    if (origin) {
      const host = req.get('x-forwarded-host') || req.get('host');
      let originHost = null;
      try { originHost = new URL(origin).host; } catch { /* invalid */ }
      if (!originHost || originHost !== host) throw httpError(403, 'Cross-origin requests are not allowed.');
    }
    if (['POST', 'PATCH', 'PUT'].includes(req.method)) {
      if (!String(req.get('content-type') || '').includes('application/json')) throw httpError(415, 'Send JSON with Content-Type: application/json.');
      req.payload = await readJsonBody(req);
      if (typeof req.payload !== 'object' || req.payload === null || Array.isArray(req.payload)) throw httpError(400, 'Send a JSON object.');
    } else req.payload = {};
    next();
  }));

  const sessionToken = req => parseCookies(req.get('cookie'))[SESSION_COOKIE] || null;
  const currentUser = async req => {
    if (req.user !== undefined) return req.user;
    const token = sessionToken(req);
    req.user = token ? await (await getAuth()).sessionUser(token) : null;
    return req.user;
  };
  const requireUser = async req => {
    const user = await currentUser(req);
    if (!user) throw httpError(401, 'Sign in to continue.');
    return user;
  };
  const requireAdmin = async req => {
    const user = await requireUser(req);
    if (user.role !== 'admin') throw httpError(403, 'Administrator access is required.');
    return user;
  };
  const setSessionCookie = (req, res, token, maxAge = SESSION_TTL_SECONDS) => {
    const secure = req.secure || req.get('x-forwarded-proto')?.split(',')[0] === 'https';
    res.append('Set-Cookie', `${SESSION_COOKIE}=${token ? encodeURIComponent(token) : ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
  };
  const actorName = user => user.displayName || user.username;
  const adminEvent = (user, type, message, patientId = null) => ['LPUSH', keys.events,
    cloudEvent({ id: eventId(), type, message, source: 'admin', patientId, actor: actorName(user) })];
  const queueCommand = command => [['RPUSH', keys.commands, JSON.stringify({ ...command, at: new Date().toISOString() })], ['LTRIM', keys.commands, -MAX_COMMANDS, -1]];
  const finishWrite = () => [['LTRIM', keys.events, 0, MAX_EVENTS - 1], ['INCR', keys.version]];
  const readPatient = async (redis, id) => decodePatient(await redis.cmd('HGETALL', keys.patient(id)));

  app.get('/api/health', route(async (req, res) => {
    if (!client) client = await getRedis().catch(() => null);
    const configured = Boolean(client);
    const result = { ok: true, database: { configured, provider: client?.provider ?? null, label: client?.label ?? null }, publicView, time: new Date().toISOString() };
    if (configured && req.query.ping !== undefined) {
      const started = performance.now();
      await client.cmd('PING');
      result.database.latencyMs = Math.round(performance.now() - started);
    }
    res.json(result);
  }));

  app.get('/api/session', route(async (req, res) => {
    let user = null, database;
    try {
      const redis = await db();
      database = { configured: true, provider: redis.provider, label: redis.label };
      user = await currentUser(req);
    } catch (error) { database = { ...database, configured: Boolean(database), error: error.message }; }
    res.json({ user, publicView, database });
  }));

  app.get('/api/live', route(async (req, res) => {
    const redis = await db();
    if (!publicView) await requireUser(req);
    const [version, stationJson] = await redis.cmd('MGET', keys.version, keys.station);
    const station = parseJson(stationJson);
    const current = String(version ?? 0);
    const base = { version: current, station, serverTime: new Date().toISOString(), database: { provider: redis.provider, label: redis.label } };
    if (req.query.v !== undefined && String(req.query.v) === current) return res.json({ ...base, unchanged: true });
    const [patients, events] = await Promise.all([readPatients(redis, keys), readEvents(redis, keys, 60)]);
    res.json({ ...base, patients, events });
  }));

  app.post('/api/auth/login', route(async (req, res) => {
    const { username, password } = req.payload;
    if (!username || !password) throw httpError(400, 'Enter your username and password.');
    const { token, user } = await (await getAuth()).login(username, password);
    setSessionCookie(req, res, token);
    res.json({ user });
  }));

  app.post('/api/auth/logout', route(async (req, res) => {
    const token = sessionToken(req);
    if (token) await (await getAuth()).logout(token).catch(() => {});
    setSessionCookie(req, res, null, 0);
    res.json({ ok: true });
  }));

  app.post('/api/account/password', route(async (req, res) => {
    const user = await requireUser(req);
    await (await getAuth()).changePassword(user.username, req.payload.currentPassword, req.payload.newPassword);
    const redis = await db();
    await redis.multi([adminEvent(user, 'admin_password', `${actorName(user)} changed their password.`), ...finishWrite()]);
    res.json({ ok: true });
  }));

  app.patch('/api/admin/patients/:id', route(async (req, res) => {
    const user = await requireAdmin(req);
    const redis = await db();
    if (!validId(req.params.id)) throw httpError(400, 'Invalid patient ID.');
    const current = await readPatient(redis, req.params.id);
    if (!current) throw httpError(404, 'Patient not found. It may have been deleted or reset.');
    const requested = validatePatientChanges(req.payload);
    const changes = Object.fromEntries(Object.entries(requested).filter(([field, value]) => String(current[field]) !== String(value)));
    if (!Object.keys(changes).length) return res.json({ patient: current, changed: false });
    const editedAt = new Date().toISOString();
    const summary = Object.entries(changes).map(([field, value]) => describeChange(field, value)).join(', ');
    await redis.multi([
      ['HSET', keys.patient(current.id), ...flatten({ ...changes, editedBy: actorName(user), editedAt })],
      ...queueCommand({ type: 'update', id: current.id, fields: changes, actor: actorName(user) }),
      adminEvent(user, 'admin_update', `${actorName(user)} updated ${current.id} (${current.name}): ${summary}.`, current.id),
      ...finishWrite(),
    ]);
    res.json({ patient: { ...current, ...changes, editedBy: actorName(user), editedAt }, changed: true });
  }));

  app.delete('/api/admin/patients/:id', route(async (req, res) => {
    const user = await requireAdmin(req);
    const redis = await db();
    if (!validId(req.params.id)) throw httpError(400, 'Invalid patient ID.');
    const current = await readPatient(redis, req.params.id);
    if (!current) throw httpError(404, 'Patient not found. It may already have been deleted.');
    await redis.multi([
      ['DEL', keys.patient(current.id)], ['ZREM', keys.patientIds, current.id],
      ...queueCommand({ type: 'delete', id: current.id, actor: actorName(user) }),
      adminEvent(user, 'admin_delete', `${actorName(user)} deleted ${current.id} (${current.name}) from the database.`, current.id),
      ...finishWrite(),
    ]);
    res.json({ ok: true });
  }));

  app.post('/api/admin/reset', route(async (req, res) => {
    const user = await requireAdmin(req);
    const redis = await db();
    if (req.payload.confirm !== RESET_CONFIRMATION) throw httpError(400, `Type ${RESET_CONFIRMATION} to confirm.`);
    const ids = (await redis.cmd('ZRANGE', keys.patientIds, 0, -1)) || [];
    await redis.multi([
      ...ids.map(id => ['DEL', keys.patient(id)]), ['DEL', keys.patientIds],
      ...queueCommand({ type: 'reset', actor: actorName(user) }),
      adminEvent(user, 'admin_reset', `${actorName(user)} reset all patient data (${ids.length} record${ids.length === 1 ? '' : 's'} removed).`),
      ...finishWrite(),
    ]);
    res.json({ ok: true, removed: ids.length });
  }));

  app.get('/api/admin/events', route(async (req, res) => {
    await requireUser(req);
    const limit = Math.min(MAX_EVENTS, Math.max(1, Number(req.query.limit) || MAX_EVENTS));
    res.json({ events: await readEvents(await db(), keys, limit) });
  }));

  app.delete('/api/admin/events', route(async (req, res) => {
    const user = await requireAdmin(req);
    const redis = await db();
    await redis.multi([['DEL', keys.events], adminEvent(user, 'admin_clear_events', `${actorName(user)} cleared the cloud activity log.`), ...finishWrite()]);
    res.json({ ok: true });
  }));

  app.get('/api/admin/export', route(async (req, res) => {
    await requireUser(req);
    const redis = await db();
    const [patients, events, station] = await Promise.all([readPatients(redis, keys), readEvents(redis, keys, MAX_EVENTS), redis.cmd('GET', keys.station)]);
    res.json({ exportedAt: new Date().toISOString(), database: redis.label, patients, events, station: parseJson(station) });
  }));

  app.get('/api/admin/database', route(async (req, res) => {
    await requireAdmin(req);
    const redis = await db();
    const started = performance.now();
    await redis.cmd('PING');
    const latencyMs = Math.round(performance.now() - started);
    const dbsize = Number(await redis.cmd('DBSIZE')) || 0;
    const found = new Set();
    let cursor = '0';
    do {
      const [next, batch] = await redis.cmd('SCAN', cursor, 'MATCH', `${keys.prefix}:*`, 'COUNT', 250);
      cursor = String(next);
      for (const key of batch || []) found.add(key);
    } while (cursor !== '0' && found.size < 400);
    const names = [...found];
    const meta = names.length ? await redis.pipeline(names.flatMap(key => [['TYPE', key], ['TTL', key]])) : [];
    const items = names.map((key, index) => ({ key, type: String(meta[index * 2]), ttl: Number(meta[index * 2 + 1]) }));
    const reads = items.flatMap(item => item.type === 'string' ? [['GET', item.key]]
      : item.type === 'hash' ? [['HGETALL', item.key]]
        : item.type === 'list' ? [['LRANGE', item.key, 0, 19], ['LLEN', item.key]]
          : item.type === 'zset' ? [['ZRANGE', item.key, 0, 99, 'WITHSCORES'], ['ZCARD', item.key]] : []);
    const values = reads.length ? await redis.pipeline(reads) : [];
    let cursorIndex = 0;
    const sessionPrefix = keys.session('');
    const decorated = items.map(item => {
      let value = null, size = 1;
      if (item.type === 'string') { const raw = values[cursorIndex++]; value = parseJson(raw) ?? raw ?? null; }
      else if (item.type === 'hash') { value = hashReply(values[cursorIndex++]); size = Object.keys(value).length; }
      else if (item.type === 'list') { value = (values[cursorIndex++] || []).map(row => parseJson(row) ?? row); size = Number(values[cursorIndex++]) || 0; }
      else if (item.type === 'zset') {
        const flat = values[cursorIndex++] || [];
        value = [];
        for (let i = 0; i < flat.length; i += 2) value.push({ member: flat[i], score: Number(flat[i + 1]) });
        size = Number(values[cursorIndex++]) || 0;
      }
      let display = item.key;
      if (item.key === keys.users && value) {
        value = Object.fromEntries(Object.entries(value).map(([name, raw]) => {
          const account = parseJson(raw) || {};
          return [name, { ...account, passwordHash: account.passwordHash ? 'scrypt (hidden)' : undefined }];
        }));
      }
      if (item.key.startsWith(sessionPrefix)) display = `${sessionPrefix}${item.key.slice(sessionPrefix.length, sessionPrefix.length + 10)}…`;
      return { key: display, type: item.type, ttl: item.ttl, size, value };
    });
    const order = key => key === keys.version ? 0 : key === keys.station ? 1 : key === keys.patientIds ? 2 : key.startsWith(keys.patient('')) ? 3
      : key === keys.events ? 4 : key === keys.commands ? 5 : key === keys.users ? 6 : key.startsWith(sessionPrefix) ? 7 : 8;
    decorated.sort((a, b) => order(a.key) - order(b.key) || a.key.localeCompare(b.key));
    res.json({ provider: redis.provider, label: redis.label, host: redis.host, prefix: keys.prefix, latencyMs, dbsize, keyCount: decorated.length, keys: decorated, checkedAt: new Date().toISOString() });
  }));

  app.get('/api/admin/users', route(async (req, res) => {
    await requireAdmin(req);
    res.json({ users: await (await getAuth()).listUsers() });
  }));

  app.post('/api/admin/users', route(async (req, res) => {
    const user = await requireAdmin(req);
    const authApi = await getAuth();
    const username = normalizeUsername(req.payload.username);
    if (await authApi.getUser(username)) throw httpError(409, 'That username already exists.');
    const created = await authApi.createUser({ username, displayName: req.payload.displayName, password: req.payload.password, role: req.payload.role || 'viewer' });
    const redis = await db();
    await redis.multi([adminEvent(user, 'admin_user', `${actorName(user)} added ${created.role} account "${created.username}".`), ...finishWrite()]);
    res.status(201).json({ ok: true });
  }));

  app.delete('/api/admin/users/:username', route(async (req, res) => {
    const user = await requireAdmin(req);
    const username = normalizeUsername(req.params.username);
    if (username === user.username) throw httpError(400, 'You cannot remove the account you are signed in with.');
    await (await getAuth()).deleteUser(username);
    const redis = await db();
    await redis.multi([adminEvent(user, 'admin_user', `${actorName(user)} removed account "${username}".`), ...finishWrite()]);
    res.json({ ok: true });
  }));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));

  if (staticDir && existsSync(staticDir)) {
    app.use(express.static(staticDir, { index: false, maxAge: '1h' }));
    app.get('*', (_req, res) => res.sendFile(resolve(staticDir, 'index.html')));
  }

  app.use((error, _req, res, _next) => {
    const status = error.status || (error.type === 'entity.too.large' ? 413 : 500);
    if (status >= 500 && !error.status) console.error('[cloud]', error);
    res.status(status).json({ error: status >= 500 && !error.status ? 'The cloud service could not complete the request.' : error.message });
  });
  return app;
}
