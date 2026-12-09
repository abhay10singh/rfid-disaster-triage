import { MemoryRedis } from './memory-redis.js';

// One small interface over three backends:
//   Upstash REST  - UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (or Vercel's KV_REST_API_*)
//   Redis TCP     - REDIS_URL=redis://... or rediss://... (Redis Cloud, Render Key Value, local Redis)
//   Memory        - REDIS_URL=memory:// for tests and offline development only
// Every backend exposes cmd(...args), multi(commands) (atomic) and pipeline(commands).

const stringify = command => command.map(part => (typeof part === 'string' ? part : String(part)));

function createUpstash({ url, token, timeoutMs = 8000 }) {
  const base = url.replace(/\/+$/, '');
  const request = async (path, body) => {
    let response;
    try {
      response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Error(`Cloud database unreachable (${error.name === 'TimeoutError' ? 'timed out' : error.message}).`);
    }
    let payload;
    try { payload = await response.json(); } catch { payload = null; }
    if (!response.ok) {
      const reason = payload?.error || `HTTP ${response.status}`;
      throw new Error(response.status === 401 ? 'Cloud database rejected the token (check UPSTASH_REDIS_REST_TOKEN).' : `Cloud database error: ${reason}`);
    }
    return payload;
  };
  const unwrapAll = items => items.map(item => {
    if (item?.error) throw new Error(`Cloud database error: ${item.error}`);
    return item?.result ?? null;
  });
  return {
    provider: 'upstash',
    label: 'Upstash Redis · REST',
    host: safeHost(base),
    async cmd(...command) {
      const payload = await request('', stringify(command));
      if (payload?.error) throw new Error(`Cloud database error: ${payload.error}`);
      return payload?.result ?? null;
    },
    async multi(commands) {
      if (!commands.length) return [];
      const payload = await request('/multi-exec', commands.map(stringify));
      if (!Array.isArray(payload)) throw new Error(`Cloud database error: ${payload?.error || 'transaction failed'}`);
      return unwrapAll(payload);
    },
    async pipeline(commands) {
      if (!commands.length) return [];
      return unwrapAll(await request('/pipeline', commands.map(stringify)));
    },
    async close() {},
  };
}

async function createTcp({ url }) {
  const { default: Redis } = await import('ioredis');
  const client = new Redis(url, {
    lazyConnect: false, maxRetriesPerRequest: 2, connectTimeout: 8000, enableReadyCheck: true,
    tls: url.startsWith('rediss://') ? {} : undefined,
  });
  client.on('error', () => { /* reported through failed commands */ });
  const run = async (batch, commands) => {
    if (!commands.length) return [];
    for (const command of commands) batch.call(...stringify(command));
    const results = await batch.exec();
    if (!results) throw new Error('Cloud database transaction was aborted.');
    return results.map(([error, result]) => { if (error) throw error; return result; });
  };
  return {
    provider: 'redis',
    label: 'Redis · TCP',
    host: safeHost(url),
    cmd: (...command) => client.call(...stringify(command)),
    multi: commands => run(client.multi(), commands),
    pipeline: commands => run(client.pipeline(), commands),
    async close() { await client.quit().catch(() => client.disconnect()); },
  };
}

export function createMemoryRedis(options) {
  const memory = new MemoryRedis(options);
  return {
    provider: 'memory',
    label: 'In-memory Redis (development only)',
    host: 'memory',
    memory,
    async cmd(...command) { return memory.execute(command); },
    async multi(commands) { return commands.map(command => memory.execute(command)); },
    async pipeline(commands) { return commands.map(command => memory.execute(command)); },
    async close() {},
  };
}

function safeHost(url) {
  try { return new URL(url).host; } catch { return 'configured'; }
}

/** Reads connection settings from the environment. Returns null when no database is configured. */
export function redisConfig(env = process.env) {
  const restUrl = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const restToken = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  if (restUrl && restToken) return { kind: 'upstash', url: restUrl.trim(), token: restToken.trim() };
  const url = (env.REDIS_URL || env.KV_URL || '').trim();
  if (url.startsWith('memory:')) return { kind: 'memory' };
  if (url.startsWith('redis://') || url.startsWith('rediss://')) return { kind: 'tcp', url };
  return null;
}

let shared = null;
/** Creates (once per process) the client described by the environment, or returns null. */
export async function redisFromEnv(env = process.env) {
  if (shared) return shared;
  const config = redisConfig(env);
  if (!config) return null;
  shared = config.kind === 'upstash' ? createUpstash(config)
    : config.kind === 'tcp' ? await createTcp(config)
      : createMemoryRedis();
  return shared;
}

export { createUpstash };

/** Converts an HGETALL reply (flat array from REST/raw TCP, or an object) into a plain object. */
export function hashReply(reply) {
  if (!reply) return {};
  if (!Array.isArray(reply)) return { ...reply };
  const result = {};
  for (let i = 0; i < reply.length; i += 2) result[reply[i]] = reply[i + 1];
  return result;
}
