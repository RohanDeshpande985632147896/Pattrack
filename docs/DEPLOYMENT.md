# Pattrack — Production Deployment Guide (India-Wide External Access)

Pattrack uses **one central Express + Socket.IO backend**, **one central MySQL database (`pattrack_db`)**, **one standalone mobile APK (`mobile/`)**, and **one separate responsive RTO web portal (`rto-portal/`)**.

---

## 1. Local Development Configuration (Preserved Unchanged)
Local LAN & emulator testing continues working identically whenever `EXPO_PUBLIC_APP_ENV` is `development` or unset:
- Mobile ([mobile/src/config/constants.js](file:///d:/pattrack/mobile/src/config/constants.js)): `PHYSICAL_DEVICE_IP = '10.50.143.82'`, `EMULATOR_IP = '10.0.2.2'`, `TARGET_MODE = 'physical'`, `DEFAULT_SERVER_PORT = 5000`.
- Backend (`backend/.env`): `HOST=0.0.0.0`, `PORT=5000`, `DB_NAME=pattrack_db`.

---

## 2. Minimum Hosting Accounts, Services, Credentials & DNS You Need

| Component | Recommended Provider Options | Exact Account / Credentials / DNS Needed |
| --- | --- | --- |
| **Domain & DNS** | Cloudflare / Namecheap / GoDaddy | Custom domain (e.g. `yourdomain.in`), DNS `A` or `CNAME` records for `api.yourdomain.in` -> backend host and `rto.yourdomain.in` -> RTO portal host |
| **Managed MySQL 8 / MariaDB** | Aiven, DigitalOcean Managed MySQL, Railway MySQL, or AWS RDS | `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME=pattrack_db`, `DB_SSL=true`, and provider CA cert (`DB_SSL_CA_BASE64` or `DB_SSL_CA_PATH`) |
| **Node.js Backend Host (Single Persistent Instance)** | Render (`deploy/render.yaml`), Railway, or Ubuntu VPS + Docker/PM2 | Single Web Service (`instances: 1` for in-memory Socket.IO + dispatch timers), persistent disk mounted at `/var/data/pattrack/secure_uploads`, HTTPS/TLS + WebSocket upgrade |
| **RTO Static Web Portal Host** | Render Static Site, Cloudflare Pages, Vercel, or VPS Nginx | Static hosting for `rto-portal/dist/` at `https://rto.yourdomain.in` pointing to `https://api.yourdomain.in` |
| **Expo / EAS Account** | Free/Paid Expo account (`npx eas login`) | Used to run `eas build -p android --profile production-apk` and manage Android release signing keystore once `api.yourdomain.in` is live |
| **Google Cloud (Optional Routing Upgrade)** | Google Cloud Console | Server-restricted `GOOGLE_MAPS_API_KEY` (Directions + Distance Matrix + Places). If omitted, OpenStreetMap (`OSRM` / `Overpass`) fallback runs automatically without fabricated results |

---

## 3. Exact Production Deployment Order

### Step 1: Backup Existing `pattrack_db` & Migrate Managed MySQL
1. Never destroy local `pattrack_db` (`backups/` already preserves snapshots). Take a fresh dump if needed:
   ```bash
   cd backend
   npm run db:backup
   ```
2. Export your local data into your hosted Managed MySQL (or initialize fresh schema + migrations):
   ```bash
   # Set DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME=pattrack_db, DB_SSL=true, DB_SSL_CA_BASE64 in backend/.env
   cd backend
   npm run db:setup:prod
   ```
   To activate the first verified RTO Officer for any customer RTO office after offline ID proof verification, follow [RTO_FIRST_OFFICER_ACTIVATION.md](file:///d:/pattrack/docs/RTO_FIRST_OFFICER_ACTIVATION.md) using `npm run rto:verify -- ...` (there is no `rto_super_admin` bootstrap or public self-approval endpoint).

### Step 2: Deploy Persistent Node.js Backend (`backend/`)
Use [deploy/render.yaml](file:///d:/pattrack/deploy/render.yaml), [deploy/docker-compose.prod.yml](file:///d:/pattrack/deploy/docker-compose.prod.yml), or Ubuntu VPS (`backend/Dockerfile` or [deploy/ecosystem.config.cjs](file:///d:/pattrack/deploy/ecosystem.config.cjs) + [deploy/nginx-pattrack.conf](file:///d:/pattrack/deploy/nginx-pattrack.conf)):
1. Populate production env vars from [backend/.env.production.example](file:///d:/pattrack/backend/.env.production.example):
   - `NODE_ENV=production`, `PORT=5000`, `HOST=0.0.0.0`, `TRUST_PROXY=1`
   - Unique 64+ char `JWT_SECRET` and distinct `REFRESH_SECRET` (`openssl rand -hex 48`)
   - Managed MySQL variables (`DB_HOST`, `DB_USER`, `DB_PASSWORD`, `DB_NAME=pattrack_db`, `DB_SSL=true`, `DB_SSL_CA_BASE64`)
   - `CORS_ALLOWED_ORIGINS=https://rto.yourdomain.in`
   - Durable volume path `SECURE_UPLOAD_DIR=/var/data/pattrack/secure_uploads`
2. Verify external HTTPS health & readiness probes:
   ```bash
   curl https://api.yourdomain.in/api/health
   curl https://api.yourdomain.in/api/ready
   ```
   Confirm `"status": "healthy"` and `"database": "connected"`.

### Step 3: Build & Deploy Separate RTO Portal (`rto-portal/`)
```bash
cd rto-portal
cp .env.production.example .env
# Set:
# VITE_API_BASE_URL=https://api.yourdomain.in/api
# VITE_SOCKET_BASE_URL=https://api.yourdomain.in
npm ci
npm run build
```
Host `rto-portal/dist/` at `https://rto.yourdomain.in` and verify officer login + `● SOCKET LIVE` indicator.

### Step 4: Verify Production URL & Rebuild Standalone Android APK
> Do NOT rebuild the production APK until `https://api.yourdomain.in/api/health` is live and verified!

1. Update `EXPO_PUBLIC_API_URL` in [mobile/eas.json](file:///d:/pattrack/mobile/eas.json) (`preview`, `production-apk`, `production` profiles) to `https://api.yourdomain.in/api` (keeping `development` profile separate).
2. Run the automated pre-build security & endpoint check:
   ```bash
   cd mobile
   EXPO_PUBLIC_API_URL=https://api.yourdomain.in/api npm run verify:prod-env
   ```
3. Build signed standalone APK via EAS (no Expo Go, no Metro, no local IP):
   ```bash
   npx eas login
   npx eas build -p android --profile production-apk
   ```
4. Distribute the resulting signed `.apk` to testers anywhere in India.

### Step 5: Automated Backups & Log Monitoring
- Schedule daily cron (`0 2 * * *`) executing `npm run db:backup` in `backend/` (supports SSL CA + 14-day retention pruning) plus snapshot backups of `/var/data/pattrack/secure_uploads`.
- Keep PM2/container scaling at **`instances: 1`** until an external Redis Socket.IO adapter + distributed scheduler are added.
