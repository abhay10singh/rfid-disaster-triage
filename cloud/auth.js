import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { parseJson } from './schema.js';
import { hashReply } from './redis.js';

const scrypt = promisify(scryptCallback);
const KEY_LENGTH = 64;
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
export const SESSION_COOKIE = 'respondr_session';
const MAX_FAILED_LOGINS = 8;
const FAILED_LOGIN_WINDOW_SECONDS = 15 * 60;
export const ROLES = ['admin', 'viewer'];

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, n, r, p, salt, expected] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !expected) return false;
  const expectedKey = Buffer.from(expected, 'base64');
  const key = await scrypt(String(password), Buffer.from(salt, 'base64'), expectedKey.length,
    { N: Number(n), r: Number(r), p: Number(p) });
  return key.length === expectedKey.length && timingSafeEqual(key, expectedKey);
}

// Used when the username does not exist so the response time does not reveal valid usernames.
const DUMMY_HASH = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + Buffer.alloc(KEY_LENGTH).toString('base64');

export const normalizeUsername = value => String(value || '').trim().toLowerCase();
export const tokenHash = token => createHash('sha256').update(token).digest('hex');

export function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 10) return 'Use a password with at least 10 characters.';
  if (password.length > 200) return 'Password is too long.';
  return null;
}

export function validateUsername(username) {
  if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(username)) return 'Usernames use 3-40 lowercase letters, numbers, dots, dashes or underscores.';
  return null;
}

export function publicUser(account) {
  if (!account) return null;
  const { username, displayName, role, createdAt, updatedAt, lastLoginAt } = account;
  return { username, displayName, role, createdAt, updatedAt: updatedAt || null, lastLoginAt: lastLoginAt || null };
}

export function createAuth({ redis, keys, env = process.env }) {
  const getUser = async username => parseJson(await redis.cmd('HGET', keys.users, normalizeUsername(username)));
  const saveUser = account => redis.cmd('HSET', keys.users, account.username, JSON.stringify(account));

  async function createUser({ username, displayName, password, role = 'admin' }) {
    const name = normalizeUsername(username);
    const problem = validateUsername(name) || validatePassword(password);
    if (problem) throw Object.assign(new Error(problem), { status: 400 });
    if (!ROLES.includes(role)) throw Object.assign(new Error('Choose admin or viewer access.'), { status: 400 });
    const now = new Date().toISOString();
    const account = { username: name, displayName: String(displayName || name).trim().slice(0, 80) || name, role,
      passwordHash: await hashPassword(password), createdAt: now, updatedAt: now };
    await saveUser(account);
    return account;
  }

  // Optional recovery path: ADMIN_USERNAME + ADMIN_PASSWORD in the deployment environment create
  // that account the first time someone signs in with it (it never overwrites an existing account).
  async function bootstrapIfConfigured(username) {
    const bootstrapName = normalizeUsername(env.ADMIN_USERNAME);
    if (!bootstrapName || !env.ADMIN_PASSWORD || bootstrapName !== username) return null;
    if (await redis.cmd('HEXISTS', keys.users, bootstrapName)) return null;
    return createUser({ username: bootstrapName, displayName: env.ADMIN_DISPLAY_NAME || bootstrapName, password: env.ADMIN_PASSWORD, role: 'admin' });
  }

  async function login(usernameInput, password) {
    const username = normalizeUsername(usernameInput);
    const failKey = keys.loginFail(username || '-');
    const failures = Number(await redis.cmd('GET', failKey)) || 0;
    if (failures >= MAX_FAILED_LOGINS) throw Object.assign(new Error('Too many failed attempts. Try again in 15 minutes.'), { status: 429 });
    const account = (await getUser(username)) || (await bootstrapIfConfigured(username));
    const valid = await verifyPassword(String(password || ''), account?.passwordHash || DUMMY_HASH);
    if (!account || !valid) {
      await redis.multi([['INCR', failKey], ['EXPIRE', failKey, FAILED_LOGIN_WINDOW_SECONDS]]);
      throw Object.assign(new Error('Incorrect username or password.'), { status: 401 });
    }
    const token = randomBytes(32).toString('base64url');
    const now = new Date().toISOString();
    await redis.multi([
      ['SET', keys.session(tokenHash(token)), JSON.stringify({ username: account.username, createdAt: now }), 'EX', SESSION_TTL_SECONDS],
      ['DEL', failKey],
      ['HSET', keys.users, account.username, JSON.stringify({ ...account, lastLoginAt: now })],
    ]);
    return { token, user: publicUser(account) };
  }

  async function sessionUser(token) {
    if (!token || token.length > 200) return null;
    const session = parseJson(await redis.cmd('GET', keys.session(tokenHash(token))));
    if (!session) return null;
    const account = await getUser(session.username);
    return account ? publicUser(account) : null;
  }

  const logout = token => token ? redis.cmd('DEL', keys.session(tokenHash(token))) : null;

  async function listUsers() {
    const values = Object.values(hashReply(await redis.cmd('HGETALL', keys.users)));
    return values.map(parseJson).filter(Boolean).map(publicUser).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async function changePassword(username, currentPassword, newPassword) {
    const account = await getUser(username);
    if (!account || !(await verifyPassword(String(currentPassword || ''), account.passwordHash)))
      throw Object.assign(new Error('Your current password is incorrect.'), { status: 400 });
    const problem = validatePassword(newPassword);
    if (problem) throw Object.assign(new Error(problem), { status: 400 });
    await saveUser({ ...account, passwordHash: await hashPassword(newPassword), updatedAt: new Date().toISOString() });
  }

  async function deleteUser(username) {
    const name = normalizeUsername(username);
    const users = await listUsers();
    const target = users.find(user => user.username === name);
    if (!target) throw Object.assign(new Error('User not found.'), { status: 404 });
    if (target.role === 'admin' && users.filter(user => user.role === 'admin').length <= 1)
      throw Object.assign(new Error('Keep at least one administrator account.'), { status: 400 });
    await redis.cmd('HDEL', keys.users, name);
  }

  return { getUser, createUser, login, logout, sessionUser, listUsers, changePassword, deleteUser };
}
