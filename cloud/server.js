// Standalone cloud server: the live view + admin API in one Node process.
// Used for local development (npm run cloud:dev) and for hosting on Render (npm run cloud:start).
// On Vercel the same API runs as a serverless function (api/index.js) instead.
import { resolve } from 'node:path';
import { createCloudApp } from './app.js';

try { process.loadEnvFile?.('.env'); } catch { /* no .env file */ }

const port = Number(process.env.CLOUD_PORT || process.env.PORT) || 3100;
const host = process.env.CLOUD_HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
const app = createCloudApp({ staticDir: resolve('dist-portal') });
app.listen(port, host, () => console.log(`Respondr cloud dashboard + API on http://${host}:${port}`));
