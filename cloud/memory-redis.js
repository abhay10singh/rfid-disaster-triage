// Small in-process Redis used by tests, the offline mock server and `REDIS_URL=memory://`.
// It implements only the commands this project sends, with Redis-compatible replies.
const WRONGTYPE = 'WRONGTYPE Operation against a key holding the wrong kind of value';

function globToRegExp(pattern) {
  let source = '';
  for (const char of pattern) {
    if (char === '*') source += '.*';
    else if (char === '?') source += '.';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

export class MemoryRedis {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.data = new Map();
  }

  entry(key) {
    const item = this.data.get(key);
    if (item && item.expiresAt !== null && item.expiresAt <= this.now()) {
      this.data.delete(key);
      return undefined;
    }
    return item;
  }

  typed(key, type, create = false) {
    let item = this.entry(key);
    if (!item && create) {
      const value = type === 'hash' ? new Map() : type === 'list' ? [] : type === 'zset' ? new Map() : '';
      item = { type, value, expiresAt: null };
      this.data.set(key, item);
    }
    if (item && item.type !== type) throw new Error(WRONGTYPE);
    return item;
  }

  cleanup(key) {
    const item = this.data.get(key);
    if (!item) return;
    const size = item.type === 'list' ? item.value.length : item.type === 'string' ? 1 : item.value.size;
    if (!size) this.data.delete(key);
  }

  execute(input) {
    const [rawName, ...rawArgs] = input;
    const name = String(rawName).toUpperCase();
    const args = rawArgs.map(value => String(value));
    switch (name) {
      case 'PING': return args[0] ?? 'PONG';
      case 'GET': return this.typed(args[0], 'string')?.value ?? null;
      case 'MGET': return args.map(key => {
        const item = this.entry(key);
        return item?.type === 'string' ? item.value : null;
      });
      case 'SET': {
        const [key, value, ...options] = args;
        let expiresAt = null, nx = false;
        for (let i = 0; i < options.length; i++) {
          const option = options[i].toUpperCase();
          if (option === 'EX') expiresAt = this.now() + Number(options[++i]) * 1000;
          else if (option === 'PX') expiresAt = this.now() + Number(options[++i]);
          else if (option === 'NX') nx = true;
        }
        if (nx && this.entry(key)) return null;
        this.data.set(key, { type: 'string', value, expiresAt });
        return 'OK';
      }
      case 'DEL': return args.reduce((count, key) => count + (this.entry(key) && this.data.delete(key) ? 1 : 0), 0);
      case 'EXISTS': return args.reduce((count, key) => count + (this.entry(key) ? 1 : 0), 0);
      case 'INCR': case 'INCRBY': {
        const item = this.typed(args[0], 'string', true);
        const next = Number(item.value || 0) + (name === 'INCR' ? 1 : Number(args[1]));
        if (!Number.isInteger(next)) throw new Error('ERR value is not an integer or out of range');
        item.value = String(next);
        return next;
      }
      case 'EXPIRE': {
        const item = this.entry(args[0]);
        if (!item) return 0;
        item.expiresAt = this.now() + Number(args[1]) * 1000;
        return 1;
      }
      case 'TTL': {
        const item = this.entry(args[0]);
        if (!item) return -2;
        return item.expiresAt === null ? -1 : Math.ceil((item.expiresAt - this.now()) / 1000);
      }
      case 'TYPE': return this.entry(args[0])?.type ?? 'none';
      case 'STRLEN': return this.typed(args[0], 'string')?.value.length ?? 0;
      case 'DBSIZE': return [...this.data.keys()].filter(key => this.entry(key)).length;
      case 'SCAN': {
        let pattern = '*', count = 10;
        for (let i = 1; i < args.length; i++) {
          if (args[i].toUpperCase() === 'MATCH') pattern = args[++i];
          else if (args[i].toUpperCase() === 'COUNT') count = Number(args[++i]);
        }
        const keys = [...this.data.keys()].filter(key => this.entry(key)).sort();
        const start = Number(args[0]) || 0;
        const page = keys.slice(start, start + count);
        const next = start + count >= keys.length ? '0' : String(start + count);
        const matcher = globToRegExp(pattern);
        return [next, page.filter(key => matcher.test(key))];
      }
      case 'HSET': {
        const item = this.typed(args[0], 'hash', true);
        let added = 0;
        for (let i = 1; i < args.length; i += 2) {
          if (!item.value.has(args[i])) added++;
          item.value.set(args[i], args[i + 1] ?? '');
        }
        return added;
      }
      case 'HGET': return this.typed(args[0], 'hash')?.value.get(args[1]) ?? null;
      case 'HEXISTS': return this.typed(args[0], 'hash')?.value.has(args[1]) ? 1 : 0;
      case 'HGETALL': return [...(this.typed(args[0], 'hash')?.value ?? new Map())].flat();
      case 'HLEN': return this.typed(args[0], 'hash')?.value.size ?? 0;
      case 'HDEL': {
        const item = this.typed(args[0], 'hash');
        if (!item) return 0;
        const removed = args.slice(1).reduce((count, field) => count + (item.value.delete(field) ? 1 : 0), 0);
        this.cleanup(args[0]);
        return removed;
      }
      case 'ZADD': {
        const item = this.typed(args[0], 'zset', true);
        let added = 0;
        for (let i = 1; i < args.length; i += 2) {
          if (!item.value.has(args[i + 1])) added++;
          item.value.set(args[i + 1], Number(args[i]));
        }
        return added;
      }
      case 'ZREM': {
        const item = this.typed(args[0], 'zset');
        if (!item) return 0;
        const removed = args.slice(1).reduce((count, member) => count + (item.value.delete(member) ? 1 : 0), 0);
        this.cleanup(args[0]);
        return removed;
      }
      case 'ZSCORE': {
        const score = this.typed(args[0], 'zset')?.value.get(args[1]);
        return score === undefined ? null : String(score);
      }
      case 'ZCARD': return this.typed(args[0], 'zset')?.value.size ?? 0;
      case 'ZRANGE': {
        const item = this.typed(args[0], 'zset');
        const sorted = [...(item?.value ?? new Map())].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
        const slice = this.slice(sorted, Number(args[1]), Number(args[2]));
        return args[3]?.toUpperCase() === 'WITHSCORES' ? slice.flatMap(([member, score]) => [member, String(score)]) : slice.map(([member]) => member);
      }
      case 'LPUSH': case 'RPUSH': {
        const item = this.typed(args[0], 'list', true);
        for (const value of args.slice(1)) name === 'LPUSH' ? item.value.unshift(value) : item.value.push(value);
        return item.value.length;
      }
      case 'LPOP': {
        const item = this.typed(args[0], 'list');
        if (!item) return null;
        if (args[1] === undefined) {
          const value = item.value.shift() ?? null;
          this.cleanup(args[0]);
          return value;
        }
        const values = item.value.splice(0, Number(args[1]));
        this.cleanup(args[0]);
        return values.length ? values : null;
      }
      case 'LLEN': return this.typed(args[0], 'list')?.value.length ?? 0;
      case 'LRANGE': return this.slice(this.typed(args[0], 'list')?.value ?? [], Number(args[1]), Number(args[2]));
      case 'LTRIM': {
        const item = this.typed(args[0], 'list');
        if (!item) return 'OK';
        item.value = this.slice(item.value, Number(args[1]), Number(args[2]));
        this.cleanup(args[0]);
        return 'OK';
      }
      case 'FLUSHALL': this.data.clear(); return 'OK';
      default: throw new Error(`ERR unknown command '${name}' in memory Redis`);
    }
  }

  slice(list, start, stop) {
    const length = list.length;
    let from = start < 0 ? Math.max(0, length + start) : start;
    let to = stop < 0 ? length + stop : Math.min(stop, length - 1);
    if (from > to || from >= length) return [];
    return list.slice(from, to + 1);
  }
}
