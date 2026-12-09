import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { hashReply } from '../cloud/redis.js';
import { cloudEvent, cloudKeys, encodePatient, flatten, MAX_EVENTS, STATION_FIELDS } from '../cloud/schema.js';

const COMMAND_BATCH = 50;

/**
 * Mirrors the station's SQLite records into the shared Redis database and applies edits made by
 * administrators in the cloud dashboard. SQLite stays the station's working store, so scanning keeps
 * working offline; changes are diffed field by field and pushed whenever the cloud is reachable.
 *
 * Each cycle is one atomic Redis transaction: pop pending admin commands + push local changes.
 * Only fields that changed locally are written, so an administrator's edit is never overwritten by
 * an unrelated station update (for example a repeat read updating lastSeenAt).
 */
export class CloudSync {
  constructor({
    redis, store, prefix = 'respondr', getStation = () => ({}), applyCommand = () => false,
    onApplied = () => {}, onStatus = () => {}, dashboardUrl = null,
    pollMs = 2000, throttleMs = 400, heartbeatMs = 10_000, maxBackoffMs = 30_000, now = Date.now,
  }) {
    Object.assign(this, { redis, store, getStation, applyCommand, onApplied, onStatus, dashboardUrl, pollMs, throttleMs, heartbeatMs, maxBackoffMs, now });
    this.keys = cloudKeys(prefix);
    this.hostname = hostname();
    this.phase = 'connecting';
    this.lastError = null;
    this.lastSyncAt = null;
    this.lastPushAt = null;
    this.initialized = false;
    this.lastPushed = new Map();
    this.lastEventId = 0;
    this.lastStationSignature = null;
    this.lastHeartbeatAt = 0;
    this.failures = 0;
    this.dirty = true;
    this.timer = null;
    this.dueAt = Infinity;
    this.running = null;
    this.stopped = false;
  }

  get status() {
    return {
      enabled: true, phase: this.phase, provider: this.redis.provider, label: this.redis.label, host: this.redis.host,
      prefix: this.keys.prefix, lastSyncAt: this.lastSyncAt, lastPushAt: this.lastPushAt, lastError: this.lastError,
      dashboardUrl: this.dashboardUrl, stationId: this.stationId ?? null, pending: this.dirty,
    };
  }

  start() {
    this.stopped = false;
    this.schedule(0);
  }

  /** Called on every local change. Pushes are throttled; an offline backoff is respected. */
  notify() {
    this.dirty = true;
    if (this.phase !== 'offline') this.schedule(this.throttleMs);
  }

  schedule(delay) {
    if (this.stopped) return;
    const due = this.now() + delay;
    if (this.timer && this.dueAt <= due) return;
    clearTimeout(this.timer);
    this.dueAt = due;
    this.timer = setTimeout(() => { this.timer = null; this.dueAt = Infinity; void this.cycle(); }, delay);
    this.timer.unref?.();
  }

  /** Runs one sync cycle now (used by tests and on shutdown). */
  async flush() {
    clearTimeout(this.timer);
    this.timer = null;
    this.dueAt = Infinity;
    await this.cycle();
  }

  initialize = async () => {
    const { store, redis, keys } = this;
    this.stationId = store.getSetting('cloud:stationId');
    if (!this.stationId) {
      this.stationId = randomUUID();
      store.setSetting('cloud:stationId', this.stationId);
    }
    this.eventCursorKey = `cloud:lastEventId:${redis.host}/${keys.prefix}`;
    const saved = store.getSetting(this.eventCursorKey);
    if (saved !== undefined && Number.isFinite(Number(saved))) this.lastEventId = Number(saved);
    else {
      // First sync to this database: include the latest 100 meaningful events as history.
      const row = store.db.prepare("SELECT id FROM events WHERE type != 'repeat_read' ORDER BY id DESC LIMIT 1 OFFSET 99").get();
      this.lastEventId = row ? row.id - 1 : 0;
    }
    // Learn what this station already published, so restarts only push real differences and
    // records deleted locally while offline are removed from the cloud.
    const ids = (await redis.cmd('ZRANGE', keys.patientIds, 0, -1)) || [];
    const hashes = ids.length ? await redis.pipeline(ids.map(id => ['HGETALL', keys.patient(id)])) : [];
    this.lastPushed = new Map();
    hashes.forEach((raw, index) => {
      const hash = hashReply(raw);
      if (hash.stationId === this.stationId) this.lastPushed.set(ids[index], Object.fromEntries(STATION_FIELDS.map(field => [field, hash[field] ?? ''])));
    });
    this.initialized = true;
  };

  plan() {
    const { keys } = this;
    const ops = [];
    const nextPushed = new Map();
    for (const patient of this.store.patients()) {
      const fields = encodePatient(patient);
      const previous = this.lastPushed.get(patient.id);
      if (!previous) {
        ops.push(['HSET', keys.patient(patient.id), ...flatten({ ...fields, stationId: this.stationId })]);
        ops.push(['ZADD', keys.patientIds, Date.parse(patient.arrivedAt) || this.now(), patient.id]);
      } else {
        const changed = Object.entries(fields).filter(([field, value]) => previous[field] !== value);
        if (changed.length) ops.push(['HSET', keys.patient(patient.id), ...changed.flat()]);
      }
      nextPushed.set(patient.id, fields);
    }
    for (const id of this.lastPushed.keys()) {
      if (!nextPushed.has(id)) ops.push(['DEL', keys.patient(id)], ['ZREM', keys.patientIds, id]);
    }
    const events = this.store.db.prepare("SELECT * FROM events WHERE id > ? AND type != 'repeat_read' ORDER BY id ASC LIMIT 200").all(this.lastEventId);
    let nextEventId = this.lastEventId, pushedEvents = 0;
    for (const event of events) {
      nextEventId = event.id;
      if (event.source === 'cloud') continue; // already recorded in the cloud log by the admin action
      pushedEvents++;
      ops.push(['LPUSH', keys.events, cloudEvent({
        id: `st-${this.stationId.slice(0, 8)}-${event.id}`, type: event.type, message: event.message, source: event.source,
        timestamp: event.timestamp, patientId: event.patientId, uid: event.uid,
      })]);
    }
    if (pushedEvents) ops.push(['LTRIM', keys.events, 0, MAX_EVENTS - 1]);
    const dataChanged = ops.length > 0;
    if (dataChanged) ops.push(['INCR', keys.version]);

    const station = { ...this.getStation(), stationId: this.stationId, hostname: this.hostname, online: true };
    const signature = JSON.stringify(station);
    const heartbeat = dataChanged || signature !== this.lastStationSignature || this.now() - this.lastHeartbeatAt >= this.heartbeatMs;
    if (heartbeat) ops.push(['SET', keys.station, JSON.stringify({ ...station, updatedAt: new Date(this.now()).toISOString() })]);
    return { ops, nextPushed, nextEventId, signature, heartbeat, dataChanged };
  }

  async cycle() {
    if (this.stopped) return;
    if (this.running) { this.dirty = true; return this.running; }
    this.running = this.runCycle().finally(() => { this.running = null; });
    await this.running;
  }

  async runCycle() {
    const previousPhase = this.phase, previousError = this.lastError;
    let changed = false;
    try {
      if (!this.initialized) await this.initialize();
      this.dirty = false;
      const plan = this.plan();
      const results = await this.redis.multi([['LPOP', this.keys.commands, COMMAND_BATCH], ...plan.ops]);
      this.lastPushed = plan.nextPushed;
      if (plan.nextEventId !== this.lastEventId) {
        this.lastEventId = plan.nextEventId;
        this.store.setSetting(this.eventCursorKey, this.lastEventId);
      }
      if (plan.heartbeat) { this.lastStationSignature = plan.signature; this.lastHeartbeatAt = this.now(); }
      if (plan.dataChanged) { this.lastPushAt = new Date(this.now()).toISOString(); changed = true; }
      const popped = Array.isArray(results[0]) ? results[0] : results[0] ? [results[0]] : [];
      let applied = 0;
      for (const raw of popped) {
        let command = null;
        try { command = JSON.parse(raw); } catch { continue; }
        try { if (this.applyCommand(command)) applied++; } catch (error) { console.error(`Cloud command ignored: ${error.message}`); }
      }
      this.phase = 'synced';
      this.lastError = null;
      this.failures = 0;
      this.lastSyncAt = new Date(this.now()).toISOString();
      if (applied) { this.dirty = true; changed = true; this.onApplied(); }
    } catch (error) {
      this.failures++;
      this.phase = 'offline';
      this.lastError = error.message || 'Cloud database unavailable.';
    }
    if (changed || this.phase !== previousPhase || this.lastError !== previousError) this.onStatus(this.status, previousPhase);
    if (this.stopped) return;
    if (this.phase === 'offline') this.schedule(Math.min(this.maxBackoffMs, 2000 * 2 ** Math.min(this.failures - 1, 4)));
    else this.schedule(this.dirty ? this.throttleMs : this.pollMs);
  }

  /** Stops syncing. Pushes outstanding changes and marks the station offline when reachable. */
  async stop() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.running) await this.running.catch(() => {});
    if (this.initialized && this.phase === 'synced') {
      await Promise.race([this.runCycle(), new Promise(resolve => setTimeout(resolve, 2500))]).catch(() => {});
      const station = { ...this.getStation(), stationId: this.stationId, hostname: this.hostname, online: false, updatedAt: new Date(this.now()).toISOString() };
      await Promise.race([this.redis.cmd('SET', this.keys.station, JSON.stringify(station)), new Promise(resolve => setTimeout(resolve, 2500))]).catch(() => {});
    }
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
