import { createApplication } from './app.js';
import { redisFromEnv } from '../cloud/redis.js';
import { prefixFromEnv } from '../cloud/schema.js';

// Optional .env file (cloud database credentials). Missing file = local-only mode.
try { process.loadEnvFile?.('.env'); } catch { /* no .env file */ }

let redis = null;
if (String(process.env.CLOUD_SYNC || 'on').toLowerCase() !== 'off') {
  try { redis = await redisFromEnv(); } catch (error) { console.error(`Cloud database client could not start: ${error.message}`); }
}
const dashboardUrl = process.env.PUBLIC_DASHBOARD_URL?.trim() || null;
const application = createApplication({
  databasePath: process.env.DATABASE_PATH,
  cloud: redis ? { redis, prefix: prefixFromEnv(), dashboardUrl } : null,
});
const port = Number(process.env.PORT) || 3001;
application.http.listen(port, '127.0.0.1', () => {
  console.log(`Respondr API ready at http://127.0.0.1:${port}`);
  console.log('SQLite: local persistence enabled. Reader: disconnected until explicitly connected.');
  console.log(redis
    ? `Cloud sync: ${redis.label} (${redis.host}) · prefix "${prefixFromEnv()}"${dashboardUrl ? ` · live view ${dashboardUrl}` : ''}`
    : 'Cloud sync: off (no Redis credentials in .env). Records stay on this computer.');
});
application.http.on('error', error => {
  console.error(`Could not start API: ${error.message}`);
  process.exitCode = 1;
  application.close();
});
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try { await application.close(); } catch (error) { console.error(error.message); process.exitCode = 1; }
  await redis?.close();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
