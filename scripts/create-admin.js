// Creates (or resets) a cloud dashboard account in the shared Redis database.
//   npm run cloud:create-admin                       -> the professor's administrator account
//   node scripts/create-admin.js <username> "<Display name>" [admin|viewer] [--reset]
// A random password is generated, stored only as a scrypt hash in Redis, and written once to
// cloud-credentials.local.txt (git-ignored) so it can be handed over privately.
import { randomInt } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createAuth, normalizeUsername } from '../cloud/auth.js';
import { redisFromEnv } from '../cloud/redis.js';
import { cloudKeys, prefixFromEnv } from '../cloud/schema.js';

try { process.loadEnvFile?.('.env'); } catch { /* environment variables only */ }

const args = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
const reset = process.argv.includes('--reset');
const username = normalizeUsername(args[0] || 'kuldeep.nagala');
const displayName = args[1] || 'Prof. Kuldeep Singh Nagala';
const role = args[2] || 'admin';

// Readable but strong: 4 groups of 4 from an alphabet without look-alike characters (~82 bits).
const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const group = () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('');
const password = `${group()}-${group()}-${group()}-${group()}`;

const redis = await redisFromEnv();
if (!redis) {
  console.error('No cloud database configured. Add UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to .env first.');
  process.exit(1);
}
const auth = createAuth({ redis, keys: cloudKeys(prefixFromEnv()) });
const existing = await auth.getUser(username);
if (existing && !reset) {
  console.error(`Account "${username}" already exists. Re-run with --reset to issue a new password.`);
  process.exit(1);
}
const account = await auth.createUser({ username, displayName, password, role });
const line = `${new Date().toISOString()}  ${account.displayName} (${account.role})  username: ${account.username}  password: ${password}\n`;
appendFileSync('cloud-credentials.local.txt', line);
console.log(`${existing ? 'Reset' : 'Created'} ${account.role} account "${account.username}" for ${account.displayName}.`);
console.log('Password written to cloud-credentials.local.txt (git-ignored). Share it privately.');
await redis.close();
