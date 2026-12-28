# BIKE SOS — GCP Testing Deployment Plan (Free Credits, No Domain, Web Portal + Android Rider)

## 1. Deployment Scope & Constraints

This plan covers deploying BIKE SOS for **GCP testing using Free Trial Credits ($300 / 90 days)** under these constraints:
- **No custom domain yet:** Uses Cloud Run's built-in HTTPS + WebSocket URLs (`*.a.run.app`). Custom domain & Load Balancer are deferred until production launch.
- **No Firebase Hosting:** Web frontend is served via a lightweight **Cloud Run Nginx container (`bikesos-web`)** instead of Firebase Hosting.
- **Redis & BullMQ optional for testing:**
  - **Default (Recommended to save credits):** Omit Memorystore Redis (`REDIS_URL` empty). As implemented in `src/server.ts` and `src/modules/health/health.routes.ts`, the backend automatically falls back to a **1-second PostgreSQL sweep** for 30s SOS timeouts and passes `/api/v1/health/ready` without Redis.
  - **Optional (If testing BullMQ within free credits):** Add **Memorystore Basic 1 GB** (~$35/mo covered by $300 free credits) + Direct VPC Egress to exercise BullMQ delayed jobs (`bikesos-sos-dispatch-timeout`).
- **Platform Split (Rider on Android, Remaining Roles on Web Only):**
  - **Android APK (`com.bikesos.app`):** Rider screens (`RIDER` role — SOS, Service Booking, Bike Doctor, Marketplace, Vehicles/History, Profile).
  - **Web Portal (`bikesos-web`):** Garage Partner (`GARAGE`), Showroom Manager (`MANAGER`), Showroom Supervisor (`SUPERVISOR`), and Super Admin (`ADMIN`).

---

## 2. Verified Codebase Baseline

| Component | Path | Status |
|---|---|---|
| **Backend API** | `Bike-Backend/backend/package.json` | `tsc --noEmit`, `esbuild` (`dist/server.mjs`), and `vitest run` (**17 files, 77 tests**) all passing |
| **Frontend App** | `Bike-frontend/frontend/package.json` | `tsc --noEmit` and `vite build` passing |

### Code Changes Needed Before Deploying This Split
1. **Surface Gating in Frontend** (`Bike-frontend/frontend/src/App.tsx`, `Bike-frontend/frontend/src/components/auth/LoginScreen.tsx`):
   - Currently, `App.tsx` renders all 5 roles in both web and Android builds, and `LoginScreen.tsx` allows `rider`, `garage`, and `manager` registration everywhere.
   - Add a build-time / runtime surface flag (e.g., `VITE_APP_SURFACE=android_rider` vs `web_portal`, combined with `nativeBridge.isNative()`):
     - **Android build (`android_rider`):** Hide partner registration (`garage`/`manager`) on `LoginScreen`; allow `RIDER` role only (block `GARAGE`/`MANAGER`/`SUPERVISOR`/`ADMIN` with a message directing them to the web portal).
     - **Web build (`web_portal`):** Expose `GARAGE`, `MANAGER`, `SUPERVISOR`, and `ADMIN` login/partner registration; if a `RIDER` signs in on web, display an "Open BIKE SOS Android App" notice instead of `<RiderApp />`.
2. **Backend Containerization:**
   - Add `Dockerfile` and `.dockerignore` in `Bike-Backend/backend` (Node 22-alpine multi-stage build producing `dist/server.mjs` + Prisma client/migrations).
3. **Web Portal Containerization:**
   - Add `Dockerfile` (multi-stage Vite build -> `nginx:alpine` serving `dist/` on port `8080` with SPA `try_files $uri /index.html` fallback) in `Bike-frontend/frontend`.

---

## 3. Target GCP Testing Architecture (`asia-south1` Mumbai)

Deploy everything in **`asia-south1` (Mumbai)** for lowest latency to Hyderabad (~15–20 ms) and zero cross-region egress charges.

```mermaid
flowchart LR
    Android["Android APK (Rider Only: com.bikesos.app)"] -->|"HTTPS / WSS"| API["Cloud Run: bikesos-api (https://bikesos-api-xxx.a.run.app)"]
    Browser["Web Browser (Garage / Manager / Supervisor / Admin)"] -->|"HTTPS"| WEB["Cloud Run: bikesos-web (https://bikesos-web-xxx.a.run.app)"]
    WEB -->|"HTTPS / WSS (CORS)"| API

    API -->|"Unix Socket (/cloudsql/...)"| SQL["Cloud SQL PostgreSQL 16 + PostGIS (db-f1-micro)"]
    API -.->|"Optional (Direct VPC Egress)"| REDIS["Memorystore Redis 7 (Optional for BullMQ)"]
    API -->|"Env Secrets"| SM["Secret Manager"]

    API --> R2["Cloudflare R2 (bikesos-media)"]
    API --> RZP["Razorpay (Test / Live)"]
    API --> F2S["Fast2SMS OTP"]
    API --> FCM["FCM Push (Android Rider)"]
    API --> AI["Gemini / OpenAI"]
```

### Estimated Monthly Consumption Against $300 Free Credits (Testing)

| Resource | Testing Tier | Est. Monthly Cost | Notes |
|---|---|---|---|
| **Cloud SQL PostgreSQL 16** | `db-f1-micro` (shared vCPU, 0.6 GB RAM, 10 GB SSD, Zonal) | ~$10–$12 / mo | Supports `postgis` + `pgcrypto`; set `?connection_limit=5` in `DATABASE_URL` |
| **Cloud Run: `bikesos-api`** | `512Mi` / `1 vCPU`, `--min-instances=0 --max-instances=1` (or `min=1` during active QA) | ~$0 (idle) to ~$18 / mo (24/7 `min=1`) | Covered by Cloud Run Always Free quota + free credits |
| **Cloud Run: `bikesos-web`** | `256Mi` / `1 vCPU`, `--min-instances=0 --max-instances=2` | ~$0 / mo | Scales to zero when no partner/admin is browsing |
| **Secret Manager & Artifact Registry** | Small secrets + 1–2 Docker images | <$1 / mo | Minimal footprint |
| **Memorystore Redis 7** *(Optional)* | Basic M1 (1 GB) | ~$0 (omitted) or ~$35 / mo | Omit for testing unless specifically testing BullMQ |
| **Total (Without Redis)** | — | **~$11–$30 / mo** | Easily covered for full 90-day trial by **$300 free credits** |

> **Cloud Run `min-instances=0` vs `min-instances=1` during testing:**
> - Use `--min-instances=0 --max-instances=1` to spend ~$0 when nobody is testing. Note that cold-starting takes ~1–2s and the hourly maintenance reminder scanner in `src/modules/riders/maintenanceReminder.service.ts` only runs while an instance is awake.
> - Switch to `--min-instances=1 --no-cpu-throttling --max-instances=1` during active SOS/reminder QA sessions so Socket.IO rooms and the 1s SOS timeout poller stay warm continuously.

---

## 4. Step-by-Step GCP Setup & Deployment

### Step 1 — Enable APIs & Create Artifact Registry
1. Create a GCP project (linked to your Free Trial billing account) in region **`asia-south1`**.
2. Enable APIs:
   - `run.googleapis.com`
   - `sqladmin.googleapis.com`
   - `secretmanager.googleapis.com`
   - `artifactregistry.googleapis.com`
   - *(Only if enabling Redis/BullMQ)* `redis.googleapis.com`, `servicenetworking.googleapis.com`
3. Create Docker repository: `asia-south1-docker.pkg.dev/<PROJECT_ID>/bikesos/images`.

### Step 2 — Provision Cloud SQL (PostgreSQL 16 + PostGIS)
1. Create instance `bikesos-pg-test` (`POSTGRES_16`, `db-f1-micro`, `asia-south1`, 10 GB SSD, Zonal).
2. Create database `bikesos` and user `bikesos_app` with a strong password.
3. No VPC connector needed for Cloud Run -> Cloud SQL: Cloud Run connects natively via Unix socket `/cloudsql/<PROJECT_ID>:asia-south1:bikesos-pg-test`.
   - `DATABASE_URL`: `postgresql://bikesos_app:<PASSWORD>@localhost/bikesos?host=/cloudsql/<PROJECT_ID>:asia-south1:bikesos-pg-test&connection_limit=5`
   - `DIRECT_URL`: same socket URL for the Cloud Run migration job (or Public IP with authorized network during local CLI migration).

### Step 3 — *(Optional)* Provision Memorystore Redis (Only if Testing BullMQ)
- If skipping Redis/BullMQ for testing: **leave `REDIS_URL` unset** and skip this step.
- If testing BullMQ within free credits:
  1. Create Memorystore for Redis 7 Basic M1 (1 GB) in `asia-south1` with `maxmemory-policy=noeviction`.
  2. Deploy `bikesos-api` with Direct VPC Egress (`--network=default --subnet=default --vpc-egress=private-ranges-only`) and set `REDIS_URL=redis://<REDIS_PRIVATE_IP>:6379`.

### Step 4 — Configure Secret Manager & Production Env Vars
Store secrets in Secret Manager and attach to `bikesos-api`:

- **Required Security Secrets** (enforced by `src/config/env.ts` when `NODE_ENV=production`):
  - `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `OTP_HASH_SECRET` (32+ byte random hex strings)
  - `DATABASE_URL`, `DIRECT_URL`
- **Provider Keys:**
  - `FAST2SMS_API_KEY`, `FAST2SMS_ROUTE`, `FAST2SMS_SENDER_ID`, `FAST2SMS_TEMPLATE_ID`
  - `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` *(use Razorpay Test Keys first if testing payments, and set Razorpay webhook URL to `https://bikesos-api-<hash>-el.a.run.app/api/v1/payments/webhooks/razorpay`)*
  - `R2_ACCESS_KEY`, `R2_SECRET_KEY`, `R2_ENDPOINT`, `R2_PUBLIC_BASE`, `R2_BUCKET_NAME` *(update Cloudflare R2 CORS to allow `https://bikesos-web-<hash>-el.a.run.app`, `https://localhost`, `capacitor://localhost`)*
  - `GEMINI_API_KEY`, `OPENAI_API_KEY`, `SMTP_EMAIL`, `SMTP_PASSWORD`
  - `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` *(needed only for Android FCM push testing)*
  - `GOOGLE_MAPS_API_KEY` *(optional for testing; falls back to Haversine x 1.25 if empty)*
- **Runtime Flags:**
  - `NODE_ENV=production`
  - `OTP_DEV_FALLBACK_ENABLED=false`
  - `PAYMENT_TEST_MODE=false` *(note `src/modules/payments/payments.routes.ts` disables `PAYMENT_TEST_MODE` whenever `NODE_ENV === 'production'`)*

### Step 5 — Build, Migrate & Deploy `bikesos-api` (Cloud Run)
1. Build & push backend Docker image to Artifact Registry.
2. Create & execute **Cloud Run Job `bikesos-migrate`** (with `--add-cloudsql-instances`):
   - Runs `npx prisma migrate deploy` (applies `0000`–`0006` including PostGIS extension & constraints).
   - Run `npx tsx prisma/seed.ts` once to seed roles, brands, subscription plans, system settings, and initial Super Admin / sample Hyderabad garage.
3. Deploy **Cloud Run Service `bikesos-api`**:
   - `--region=asia-south1`, `--allow-unauthenticated`, `--timeout=3600` (for Socket.IO WebSockets)
   - `--add-cloudsql-instances=<PROJECT_ID>:asia-south1:bikesos-pg-test`
   - `--max-instances=1` (required until Socket.IO Redis adapter is added)
   - Note the generated URL: `https://bikesos-api-<hash>-el.a.run.app`.

### Step 6 — Build & Deploy `bikesos-web` (Cloud Run Web Portal — No Firebase Hosting)
1. Build the Web Portal frontend image with:
   - `VITE_API_BASE_URL=https://bikesos-api-<hash>-el.a.run.app`
   - `VITE_ENABLE_DEMO_MODE=false`
   - `VITE_APP_SURFACE=web_portal` *(after implementing surface gating)*
2. Deploy **Cloud Run Service `bikesos-web`** (`nginx:alpine` on port `8080`, `--region=asia-south1`, `--allow-unauthenticated`, `--min-instances=0 --max-instances=2`).
3. Note the generated URL: `https://bikesos-web-<hash>-el.a.run.app`.
4. Update `bikesos-api` env vars with the web URL and redeploy revision:
   - `FRONTEND_URL=https://bikesos-web-<hash>-el.a.run.app`
   - `BACKEND_PUBLIC_URL=https://bikesos-api-<hash>-el.a.run.app`
   - `CORS_ORIGINS=https://bikesos-web-<hash>-el.a.run.app,https://localhost,capacitor://localhost`

> **Cross-origin cookie note for `*.a.run.app` during testing:**
> Because `bikesos-web-...a.run.app` and `bikesos-api-...a.run.app` are on separate `.a.run.app` subdomains, refresh cookies use `SameSite=None; Secure` (configured in `src/modules/auth/auth.routes.ts`). Test the Web Portal in **Chrome/Edge** during testing (Safari blocks cross-site cookies by default). When a custom domain is added later, placing both on the same root domain (or behind one Load Balancer) resolves Safari completely.

### Step 7 — Build Android Rider APK (`com.bikesos.app`)
1. In `Bike-frontend/frontend`, set `.env.production` (or CLI env):
   - `VITE_API_BASE_URL=https://bikesos-api-<hash>-el.a.run.app`
   - `VITE_ENABLE_DEMO_MODE=false`
   - `VITE_APP_SURFACE=android_rider` *(after implementing surface gating)*
2. Run `npm run cap:sync` (generates/syncs `android/`).
3. Place Firebase `google-services.json` into `android/app/google-services.json` (if testing FCM push notifications).
4. Build debug/test APK (`cd android && ./gradlew assembleDebug`) and install via ADB on an Android test device.

---

## 5. Testing & Verification Checklist

1. **Backend Health:** `GET https://bikesos-api-<hash>-el.a.run.app/api/v1/health/ready` -> `200 OK` (`database: "connected"`, `redis: "unconfigured"` or `"connected"`).
2. **Platform Split:**
   - Open `https://bikesos-web-<hash>-el.a.run.app` -> verify Garage, Manager, Supervisor, and Admin workflows; verify Rider sign-in is blocked/redirected to Android app.
   - Open Android APK -> verify Rider registration/login, GPS discovery, Bike Doctor, Bookings, Marketplace, and SOS; verify Partner/Admin access is blocked on APK.
3. **End-to-End SOS Flow (Rider APK <-> Garage Web Portal):**
   - Rider gets SOS quote -> completes Razorpay Test Checkout -> Socket.IO delivers live SOS offer to Garage Web Portal -> test both **Garage Accept** and **30s Timeout Cascade** (verifies either PostgreSQL fallback poller or BullMQ).
4. **Media & Push:** Test presigned upload to Cloudflare R2 and FCM push notification to the Android APK.

---

## 6. Future Upgrade Path (When Purchasing a Custom Domain)
When ready to go to production with a custom domain (e.g., `bikesos.in`):
1. Point DNS to a **Global External Application Load Balancer** routing `/*` -> `bikesos-web` (or GCS + Cloud CDN) and `/api/*` + `/socket.io/*` -> `bikesos-api` (same-origin cookies + Cloud Armor WAF).
2. Enable **Memorystore Redis** + `@socket.io/redis-adapter` + `rate-limit-redis` so `bikesos-api` can autoscale beyond 1 instance.
3. Upgrade Cloud SQL from `db-f1-micro` to a production tier with HA & automated backups.
