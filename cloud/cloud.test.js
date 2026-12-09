import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createCloudApp } from './app.js';
import { createAuth } from './auth.js';
import { createMemoryRedis, hashReply } from './redis.js';
import { cloudKeys, encodePatient, flatten } from './schema.js';

const keys = cloudKeys('respondr');
const patient = { id: 'PAT-003', name: 'Rohan Singh', age: 32, injury: 'Severe bleeding', triage: 'RED', uid: '93:4E:7A:B7',
  arrivedAt: '2026-12-09T10:00:00.000Z', lastSeenAt: '2026-12-09T10:00:02.000Z', rawScans: 4, source: 'hardware', status: 'Awaiting triage' };

async function startCloud(env = {}) {
  const redis = createMemoryRedis();
  const app = createCloudApp({ redis, env: { REDIS_PREFIX: 'respondr', ...env } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (path, { method, body, headers = {}, useCookie = true } = {}) => {
    method ||= body !== undefined ? 'POST' : 'GET';
    const response = await fetch(`${url}/api${path}`, {
      method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(useCookie && cookie ? { Cookie: cookie } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return { status: response.status, data: await response.json().catch(() => null), headers: response.headers };
  };
  return { redis, server, url, call, clearCookie: () => { cookie = ''; } };
}

test('cloud API: live view, login, admin edits, commands for the station, database explorer, users', async () => {
  const { redis, server, call, clearCookie } = await startCloud();
  try {
    const auth = createAuth({ redis, keys });
    await auth.createUser({ username: 'kuldeep.nagala', displayName: 'Prof. Kuldeep Singh Nagala', password: 'correct horse battery', role: 'admin' });

    const health = await call('/health?ping');
    assert.equal(health.data.database.configured, true);
    assert.ok(health.data.database.latencyMs >= 0);

    let live = await call('/live');
    assert.equal(live.status, 200);
    assert.deepEqual(live.data.patients, []);

    // The station writes a patient (as CloudSync does).
    await redis.multi([['HSET', keys.patient(patient.id), ...flatten({ ...encodePatient(patient), stationId: 'station-1' })], ['ZADD', keys.patientIds, Date.parse(patient.arrivedAt), patient.id], ['INCR', keys.version]]);
    live = await call('/live');
    assert.equal(live.data.patients.length, 1);
    assert.equal(live.data.patients[0].age, 32);
    const unchanged = await call(`/live?v=${live.data.version}`);
    assert.equal(unchanged.data.unchanged, true);
    assert.equal(unchanged.data.patients, undefined);

    // Admin endpoints require a session.
    assert.equal((await call(`/admin/patients/${patient.id}`, { method: 'PATCH', body: { status: 'In treatment' } })).status, 401);
    assert.equal((await call('/admin/database')).status, 401);
    assert.equal((await call('/auth/login', { body: { username: 'kuldeep.nagala', password: 'wrong password!!' } })).status, 401);
    const login = await call('/auth/login', { body: { username: 'Kuldeep.Nagala ', password: 'correct horse battery' } });
    assert.equal(login.status, 200);
    assert.equal(login.data.user.role, 'admin');
    assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
    assert.equal((await call('/session')).data.user.username, 'kuldeep.nagala');

    // CSRF and content-type protections.
    assert.equal((await call(`/admin/patients/${patient.id}`, { method: 'PATCH', body: { status: 'Discharged' }, headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await call('/admin/reset', { body: 'confirm=RESET', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);
    assert.equal((await call(`/admin/patients/${patient.id}`, { method: 'PATCH', body: { triage: 'PURPLE' } })).status, 400);
    assert.equal((await call(`/admin/patients/${patient.id}`, { method: 'PATCH', body: { age: 300 } })).status, 400);
    assert.equal((await call('/admin/patients/PAT-999', { method: 'PATCH', body: { status: 'Discharged' } })).status, 404);

    const edit = await call(`/admin/patients/${patient.id}`, { method: 'PATCH', body: { status: 'In treatment', triage: 'YELLOW', name: 'Rohan Singh' } });
    assert.equal(edit.status, 200);
    assert.equal(edit.data.changed, true);
    const stored = hashReply(await redis.cmd('HGETALL', keys.patient(patient.id)));
    assert.equal(stored.status, 'In treatment');
    assert.equal(stored.triage, 'YELLOW');
    assert.equal(stored.rawScans, '4', 'station-owned fields are untouched');
    assert.equal(stored.editedBy, 'Prof. Kuldeep Singh Nagala');
    const commands = (await redis.cmd('LRANGE', keys.commands, 0, -1)).map(JSON.parse);
    assert.deepEqual(commands.at(-1).fields, { status: 'In treatment', triage: 'YELLOW' }, 'only real changes are sent to the station');
    const events = (await redis.cmd('LRANGE', keys.events, 0, -1)).map(JSON.parse);
    assert.equal(events[0].type, 'admin_update');
    assert.equal(events[0].actor, 'Prof. Kuldeep Singh Nagala');

    const database = await call('/admin/database');
    assert.equal(database.status, 200);
    const text = JSON.stringify(database.data);
    assert.ok(database.data.keys.some(k => k.key === keys.patient(patient.id) && k.value.status === 'In treatment'));
    assert.ok(!text.includes('scrypt$'), 'password hashes are never returned');
    assert.ok(database.data.keys.some(k => k.key.startsWith('respondr:session:') && k.key.endsWith('…')), 'session keys are masked');

    // Users and roles.
    assert.equal((await call('/admin/users', { body: { username: 'student', displayName: 'Student', password: 'short' } })).status, 400);
    assert.equal((await call('/admin/users', { body: { username: 'student', displayName: 'Student Viewer', password: 'viewer password 1', role: 'viewer' } })).status, 201);
    assert.equal((await call('/admin/users', { body: { username: 'student', displayName: 'Dup', password: 'viewer password 1' } })).status, 409);
    assert.equal((await call('/admin/users')).data.users.length, 2);
    assert.equal((await call('/admin/users/kuldeep.nagala', { method: 'DELETE' })).status, 400, 'cannot remove yourself');
    assert.equal((await call('/account/password', { body: { currentPassword: 'nope', newPassword: 'another long password' } })).status, 400);
    assert.equal((await call('/account/password', { body: { currentPassword: 'correct horse battery', newPassword: 'another long password' } })).status, 200);

    // Viewer is read-only.
    await call('/auth/logout', { body: {} });
    assert.equal((await call('/session')).data.user, null);
    await call('/auth/login', { body: { username: 'student', password: 'viewer password 1' } });
    assert.equal((await call(`/admin/patients/${patient.id}`, { method: 'PATCH', body: { status: 'Discharged' } })).status, 403);
    assert.equal((await call('/admin/events')).status, 200);
    await call('/auth/logout', { body: {} });
    clearCookie();

    // Delete and reset.
    await call('/auth/login', { body: { username: 'kuldeep.nagala', password: 'another long password' } });
    assert.equal((await call(`/admin/patients/${patient.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await call(`/admin/patients/${patient.id}`, { method: 'DELETE' })).status, 404);
    assert.equal((await call('/live')).data.patients.length, 0);
    assert.equal((await call('/admin/reset', { body: { confirm: 'nope' } })).status, 400);
    assert.equal((await call('/admin/reset', { body: { confirm: 'RESET PATIENT DATA' } })).status, 200);
    const queued = (await redis.cmd('LRANGE', keys.commands, 0, -1)).map(JSON.parse).map(c => c.type);
    assert.deepEqual(queued.slice(-2), ['delete', 'reset']);
    assert.equal((await call('/admin/events', { method: 'DELETE' })).status, 200);
    assert.equal((await call('/admin/events')).data.events.length, 1, 'clearing the log leaves a record of who cleared it');
    assert.equal((await call('/admin/users/student', { method: 'DELETE' })).status, 200);
  } finally {
    server.close();
  }
});

test('cloud API: login rate limit and private live view', async () => {
  const { redis, server, call } = await startCloud({ PUBLIC_VIEW: 'false', ADMIN_USERNAME: 'boot.admin', ADMIN_PASSWORD: 'bootstrap password 1' });
  try {
    assert.equal((await call('/live')).status, 401);
    assert.equal((await call('/session')).data.publicView, false);
    for (let i = 0; i < 8; i++) assert.equal((await call('/auth/login', { body: { username: 'someone', password: 'bad password 123' } })).status, 401);
    assert.equal((await call('/auth/login', { body: { username: 'someone', password: 'bad password 123' } })).status, 429);
    // ADMIN_USERNAME/ADMIN_PASSWORD bootstrap an account on first sign-in only.
    assert.equal((await call('/auth/login', { body: { username: 'boot.admin', password: 'bootstrap password 1' } })).status, 200);
    assert.equal((await call('/live')).status, 200);
    assert.equal(await redis.cmd('HEXISTS', keys.users, 'boot.admin'), 1);
  } finally {
    server.close();
  }
});

test('cloud API reports a missing database clearly', async () => {
  const app = createCloudApp({ getRedis: async () => null, env: {} });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}/api`;
    assert.equal((await (await fetch(`${url}/health`)).json()).database.configured, false);
    const live = await fetch(`${url}/live`);
    assert.equal(live.status, 503);
    assert.match((await live.json()).error, /UPSTASH_REDIS_REST_URL/);
  } finally {
    server.close();
  }
});
