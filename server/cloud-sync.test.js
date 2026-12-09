import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApplication } from './app.js';
import { createCloudApp } from '../cloud/app.js';
import { createAuth } from '../cloud/auth.js';
import { createMemoryRedis, hashReply } from '../cloud/redis.js';
import { cloudKeys } from '../cloud/schema.js';

const keys = cloudKeys('respondr');
const fast = { pollMs: 40, throttleMs: 10, heartbeatMs: 200, maxBackoffMs: 80 };
const waitFor = async (check, message, timeout = 4000) => {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out: ${message}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

class FakeSerial {
  constructor(callbacks) { this.callbacks = callbacks; this.status = { phase: 'disconnected', path: null, baudRate: 115200, error: null }; this.port = null; }
  async list() { return []; }
  async connect(path) { this.port = {}; this.status = { ...this.status, phase: 'connected', path }; this.callbacks.onStatus(this.status); }
  async disconnect() { this.port = null; this.status = { ...this.status, phase: 'disconnected' }; this.callbacks.onStatus(this.status); }
}

/** Wraps a Redis client so tests can simulate the internet going away. */
function flaky(redis) {
  const wrapper = { ...redis, down: false };
  for (const method of ['cmd', 'multi', 'pipeline']) {
    wrapper[method] = async (...args) => { if (wrapper.down) throw new Error('Cloud database unreachable (simulated outage).'); return redis[method](...args); };
  }
  return wrapper;
}

async function cloudPatients(redis) {
  const ids = (await redis.cmd('ZRANGE', keys.patientIds, 0, -1)) || [];
  return Promise.all(ids.map(async id => hashReply(await redis.cmd('HGETALL', keys.patient(id)))));
}

test('station ↔ cloud: scans mirror to Redis, admin edits apply locally without being overwritten, resets both ways', async () => {
  const redis = createMemoryRedis();
  const station = createApplication({ databasePath: ':memory:', SerialClass: FakeSerial, tickMs: 20, cloud: { redis, prefix: 'respondr', options: fast } });
  const cloud = createCloudApp({ redis, env: { REDIS_PREFIX: 'respondr' } });
  const server = cloud.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;
  await createAuth({ redis, keys }).createUser({ username: 'prof', displayName: 'Prof. K', password: 'professor password', role: 'admin' });
  const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'prof', password: 'professor password' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const admin = (path, method, body) => fetch(`${base}${path}`, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  try {
    await waitFor(() => station.cloudSync.status.phase === 'synced', 'initial sync');
    assert.equal(station.snapshot().cloud.phase, 'synced');
    assert.ok(JSON.parse(await redis.cmd('GET', keys.station)).online, 'station heartbeat published');

    // A held tag: one arrival, many repeat reads.
    await station.serial.connect('COM25');
    station.serial.callbacks.onLine('Card UID: 93:4E:7A:B7');
    const [local] = station.store.patients();
    const [mirrored] = await waitFor(async () => { const list = await cloudPatients(redis); return list.length === 1 && list; }, 'patient mirrored');
    assert.equal(mirrored.id, local.id);
    assert.equal(mirrored.stationId, station.cloudSync.status.stationId);
    const events = (await redis.cmd('LRANGE', keys.events, 0, -1)).map(JSON.parse);
    assert.ok(events.some(e => e.type === 'arrival' && e.patientId === local.id), 'arrival event pushed');
    assert.ok(!events.some(e => e.type === 'repeat_read'), 'repeat reads stay local');

    // The professor edits while the tag keeps producing reads (rawScans/lastSeenAt keep changing).
    const hold = setInterval(() => station.serial.callbacks.onLine('Card UID: 93:4E:7A:B7'), 15);
    try {
      assert.equal((await admin(`/admin/patients/${local.id}`, 'PATCH', { status: 'In treatment', injury: 'Updated by professor' })).status, 200);
      await waitFor(() => station.store.patients()[0].status === 'In treatment', 'admin edit applied at station');
      await new Promise(resolve => setTimeout(resolve, 200));
    } finally { clearInterval(hold); }
    const afterEdit = hashReply(await redis.cmd('HGETALL', keys.patient(local.id)));
    assert.equal(afterEdit.status, 'In treatment', 'station never overwrote the admin edit');
    assert.equal(afterEdit.injury, 'Updated by professor');
    assert.ok(Number(afterEdit.rawScans) > 1, 'station kept pushing its own fields');
    assert.equal(station.store.patients()[0].injury, 'Updated by professor');
    assert.ok(station.store.events(50, false).some(e => e.type === 'cloud_update' && e.source === 'cloud'));
    assert.equal(await redis.cmd('LLEN', keys.commands), 0, 'command consumed');

    // Admin delete -> station deletes; local reset -> cloud cleared.
    await waitFor(() => station.session.state.phase === 'armed', 'scanner rearmed', 6000);
    station.serial.callbacks.onLine('Card UID: 93:4E:7A:B7');
    await waitFor(async () => (await cloudPatients(redis)).length === 2, 'second patient mirrored');
    const second = station.store.patients().find(p => p.id !== local.id);
    assert.equal((await admin(`/admin/patients/${second.id}`, 'DELETE')).status, 200);
    await waitFor(() => station.store.patients().length === 1, 'deleted at station');
    station.store.reset();
    station.cloudSync.notify();
    await waitFor(async () => (await cloudPatients(redis)).length === 0, 'local reset mirrored');

    // Admin reset -> station reset.
    await waitFor(() => station.session.state.phase === 'armed', 'scanner rearmed', 6000);
    station.serial.callbacks.onLine('Card UID: 93:4E:7A:B7');
    await waitFor(async () => (await cloudPatients(redis)).length === 1, 'third arrival mirrored');
    assert.equal((await admin('/admin/reset', 'POST', { confirm: 'RESET PATIENT DATA' })).status, 200);
    await waitFor(() => station.store.patients().length === 0, 'admin reset applied at station');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await cloudPatients(redis)).length, 0, 'station did not resurrect reset records');
  } finally {
    server.close();
    await station.close();
  }
  assert.equal(JSON.parse(await redis.cmd('GET', keys.station)).online, false, 'shutdown marks the station offline');
});

test('station keeps working offline and catches up when the cloud returns', async () => {
  const memory = createMemoryRedis();
  const redis = flaky(memory);
  const station = createApplication({ databasePath: ':memory:', SerialClass: FakeSerial, tickMs: 20, cloud: { redis, prefix: 'respondr', options: fast } });
  try {
    await waitFor(() => station.cloudSync.status.phase === 'synced', 'initial sync');
    redis.down = true;
    await station.serial.connect('COM25');
    station.serial.callbacks.onLine('Card UID: 93:4E:7A:B7');
    assert.equal(station.store.patients().length, 1, 'registration works offline');
    await waitFor(() => station.cloudSync.status.phase === 'offline', 'offline detected');
    assert.match(station.snapshot().cloud.lastError, /simulated outage/);
    assert.ok(station.store.events(50, false).some(e => e.type === 'cloud_offline'));
    redis.down = false;
    await waitFor(async () => (await cloudPatients(memory)).length === 1, 'caught up after outage', 6000);
    const events = (await memory.cmd('LRANGE', keys.events, 0, -1)).map(JSON.parse);
    assert.ok(events.some(e => e.type === 'arrival'), 'offline arrival event delivered');
    assert.ok(events.some(e => e.type === 'cloud_offline'), 'outage recorded in the cloud log');
  } finally {
    await station.close();
  }
});

test('a restarted station removes records it deleted while it was offline, and ignores other stations', async () => {
  const redis = createMemoryRedis();
  const path = `${process.env.TEMP || '/tmp'}/respondr-sync-${Date.now()}.sqlite`;
  let station = createApplication({ databasePath: path, SerialClass: FakeSerial, tickMs: 20, cloud: { redis, prefix: 'respondr', options: fast } });
  await waitFor(() => station.cloudSync.status.phase === 'synced', 'initial sync');
  await station.serial.connect('COM25');
  station.serial.callbacks.onLine('Card UID: 93:4E:7A:B7');
  await waitFor(async () => (await cloudPatients(redis)).length === 1, 'mirrored');
  await redis.multi([['HSET', keys.patient('OTHER-1'), 'id', 'OTHER-1', 'name', 'Other station patient', 'stationId', 'someone-else'], ['ZADD', keys.patientIds, 1, 'OTHER-1']]);
  await station.close();

  // Offline edit: local data cleared without cloud sync.
  station = createApplication({ databasePath: path, SerialClass: FakeSerial, tickMs: 20 });
  station.store.reset();
  await station.close();

  station = createApplication({ databasePath: path, SerialClass: FakeSerial, tickMs: 20, cloud: { redis, prefix: 'respondr', options: fast } });
  try {
    await waitFor(async () => { const list = await cloudPatients(redis); return list.length === 1 && list[0].id === 'OTHER-1'; }, 'own stale record removed, foreign record kept');
  } finally {
    await station.close();
  }
});
