# Cloud dashboard: deploy and demo guide

```text
 RFID reader ──USB──► Station laptop (npm run dev)          Phone / any browser
                      SQLite (works offline)                  │
                      CloudSync ──every ~2 s──► Upstash Redis ◄── Vercel: live view + admin API
                                 ◄── admin edits ──┘   (Mumbai)        (or Render)
```

- **Station** (this laptop) keeps working exactly as before. With Redis credentials in `.env` it mirrors every registration, status change and event to the cloud, and applies edits made in the cloud dashboard. If the internet drops, scans keep working and sync automatically when it returns.
- **Cloud dashboard** shows the live view at `/` (public, read-only) and the administrator console at `/admin` (sign-in). Administrators can edit, delete, reset, export, inspect the raw Redis keys and manage accounts.
- **Database:** Upstash Redis `respondr-rfid-triage` (free tier, AWS Mumbai). Its credentials are in `.env`, which is git-ignored.
- **Professor's account:** username `kuldeep.nagala`. The password is in `cloud-credentials.local.txt` (git-ignored). Issue a new one with `npm run cloud:create-admin -- --reset`.

## Run everything locally

```powershell
npm run dev          # station: http://127.0.0.1:5173 (now syncs to Redis)
npm run cloud:dev    # cloud dashboard: http://127.0.0.1:5175 (live view), /admin (sign-in)
```

## Deploy to Vercel (recommended: one deployment, frontend + API)

1. Push this repository to GitHub (already `origin`).
2. vercel.com → **Add New → Project** → import `rfid-disaster-triage`. Vercel reads `vercel.json` (build `npm run build:portal`, output `dist-portal`, API at `api/index.js`, region Mumbai `bom1`).
3. **Environment Variables:** copy from `.env`:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`
   - `REDIS_PREFIX` = `respondr`
   - `PUBLIC_VIEW` = `true`
4. Deploy, then open `https://<project>.vercel.app/api/health?ping`. It should show `"configured": true`.
5. Put the URL in the station's `.env` as `PUBLIC_DASHBOARD_URL=https://<project>.vercel.app` and restart `npm run dev`. The station's top bar and Reader settings then link to it.

## Deploy to Render (optional)

Not needed: Vercel already hosts both the live view and the API. If you still want a backup, use render.com → **New → Web Service** → this repository:

- Build command: `npm install && npm run build:portal`
- Start command: `npm run cloud:start`
- Health check path: `/api/health`
- Environment: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `REDIS_PREFIX=respondr`, `NODE_VERSION=22`

The free plan sleeps after 15 minutes idle, and the first request then takes about 50 seconds. The repo has no `render.yaml`: Vercel's CLI reads it as a second service and refuses to deploy.

## Demo script

1. On the laptop, run `npm run dev`. Connect the reader, or use Demo mode. The station shows **Cloud synced**.
2. Give the professor the live view URL (`https://<project>.vercel.app`). It works on a phone with no login.
3. Scan the tag. Within about 2 seconds the patient appears on the phone with a "New patient registered" popup, and the station scanner state is mirrored live.
4. The professor signs in at `/admin` and changes a care status or edits a record. The station dashboard updates within about 2 seconds and logs "Edited from cloud dashboard".
5. **Live database** shows the actual Redis keys: one hash per patient, the activity list, the version counter and the station heartbeat.

## Settings

| Variable | Where | Purpose |
|---|---|---|
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | station + cloud | Upstash database (or use `REDIS_URL=rediss://…`) |
| `REDIS_PREFIX` | station + cloud | key namespace, default `respondr` (must match) |
| `PUBLIC_VIEW` | cloud | `false` requires sign-in for the live view too |
| `PUBLIC_DASHBOARD_URL` | station | link to the deployed dashboard |
| `CLOUD_SYNC=off` | station | run local-only |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `ADMIN_DISPLAY_NAME` | cloud | optional: creates that admin on first sign-in if missing |

Run **one** station per database. Each station only removes cloud records it created itself, and admin commands go to whichever station is running.

## Security notes

Passwords are stored as salted scrypt hashes. Sessions are random tokens stored hashed in Redis, sent as `HttpOnly; Secure; SameSite=Lax` cookies, and expire after 12 hours. Sign-in locks for 15 minutes after 8 failed attempts. Mutations must be same-origin JSON. The database view never shows password hashes or session tokens. To revoke everything later, delete the Upstash database or rotate its token in the Upstash console.
