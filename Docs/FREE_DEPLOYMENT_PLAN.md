# BIKE SOS — Free-Tier Deployment Plan (₹0 / No Domain Required)

> **Scope:** 100% free-tier testing deployment for the **BIKE SOS** platform using your existing GitHub repos, **without a custom domain** and **without touching** [GCP_DEPLOYMENT_PLAN.md](file:///d:/Bike%20sos/Bike-Backend/backend/Docs/GCP_DEPLOYMENT_PLAN.md).
>
> - **Web Portals (Garage, Manager, Supervisor, Admin):** Hosted free on **Vercel** (or **Netlify**).
> - **Rider App:** **Android APK** built via Capacitor (`npm run cap:sync`).
> - **Backend API + Socket.IO:** Hosted free on **Render** (persistent Node.js web service).
> - **Database (PostgreSQL + PostGIS):** Hosted free on **Supabase** or **Neon**.
> - **Redis / BullMQ:** **Skipped for initial free testing** (optional **Upstash Redis** free tier later).

---

## 1. Quick Answer: Best Free Platform Combination

| Layer | Best Free Choice | Alternative | Why? |
| --- | --- | --- | --- |
| **Frontend (Web)** | **Vercel** (Hobby Free) | **Netlify** (Free) | Fast global CDN, automatic HTTPS (`*.vercel.app`), zero-config Vite build, instant GitHub auto-deploys. |
| **Backend (API + Socket.IO)** | **Render** (Free Web Service) | **Koyeb** (Free) | Runs a persistent Node.js server (`node dist/server.mjs`), so **Socket.IO WebSockets** and background SOS expiry sweeps actually work. |
| **Database (Postgres + PostGIS)** | **Neon** (Free Tier) | **Supabase** (Free Tier) | Both support **PostGIS**, which BIKE SOS requires (`geography(Point, 4326)`). Avoid Render Free Postgres for long tests because it expires after 30 days. |
| **Redis + BullMQ** | *Not required for testing* | **Upstash** (Free Tier) | Backend checks `getRedisClient()` and runs without Redis when `REDIS_URL` is unset. Add Upstash only when you want to test BullMQ queues. |
| **File / Photo Storage** | **Cloudflare R2** (Free Tier) | *Skip during smoke test* | 10 GB/month free storage with ₹0 egress fees; already matches `@aws-sdk/client-s3` in `backend/package.json`. |
| **Rider Mobile App** | **Local Android APK** (Capacitor) | — | Build with `npm run cap:sync` + Android Studio and point it to your live Render backend URL. |

### Why NOT Deploy the Backend on Vercel or Netlify?
Vercel and Netlify are **serverless** platforms designed for short-lived HTTP requests and static sites:
- They **do not support persistent Socket.IO WebSocket connections** (used for live SOS dispatch alerts, rider tracking, and status updates).
- They **cannot keep background timers / BullMQ workers running** (such as expired SOS offer sweeps in `src/server.ts`).
- **Use Vercel/Netlify for the React/Vite frontend only**, and **Render** for the Express + Socket.IO backend.

---

## 2. Frontend Comparison: Vercel vs Netlify

| Feature | Vercel (Recommended) | Netlify |
| --- | --- | --- |
| Free Plan | Hobby (free forever for personal/testing) | Free (100 GB/mo bandwidth, 300 build min/mo) |
| HTTPS Subdomain | `https://<project>.vercel.app` | `https://<project>.netlify.app` |
| Vite + React 19 Support | Zero-config auto-detect | Zero-config auto-detect |
| SPA Routing Fix | `vercel.json` rewrite | `public/_redirects` or `netlify.toml` |
| GitHub Auto-Deploy | Yes (main + PR previews) | Yes (main + deploy previews) |

**Verdict:** Pick **Vercel** for slightly faster builds and simpler config, or **Netlify** if you already have an account there — both work identically for this Vite SPA.

---

## 3. Architecture (Free Testing Setup)

```text
  [ Web Browser: Garage / Manager / Supervisor / Admin ]
                         │
                         ▼ (HTTPS)
             Vercel (*.vercel.app)
         React 19 + Vite Static Build
                         │
                         │ REST API + Socket.IO (WSS)
                         ▼
             Render Free Web Service
           (*.onrender.com, Node.js)
         Express + Socket.IO + Prisma 6
          ▲              │
          │              ▼ (SSL / Pooling)
   [ Android Rider APK ]  Neon / Supabase
   (Capacitor Build)      PostgreSQL + PostGIS
```

---

## 4. Step-by-Step Deployment Guide

### Step 1: Set Up PostgreSQL + PostGIS (Neon or Supabase)

1. Create a free account at **Neon** (`https://neon.tech`) or **Supabase** (`https://supabase.com`).
2. Create a new project in the closest region to India (e.g., **Singapore `ap-southeast-1`** or **Mumbai `ap-south-1`** if available).
3. Enable **PostGIS** in the SQL Editor:
   ```sql
   CREATE EXTENSION IF NOT EXISTS postgis;
   ```
4. Copy the PostgreSQL connection string (`DATABASE_URL`).
   - Add `?sslmode=require` if it is not already present.
   - On Supabase, use the **Session Pooler** or **Direct connection** string for Prisma schema push/migrations (`db push`).
5. Push your current schema (including the new `code` serial columns) from your local machine:
   ```powershell
   cd "d:\Bike sos\Bike-Backend\backend"
   $env:DATABASE_URL="YOUR_NEON_OR_SUPABASE_CONNECTION_STRING"
   npx prisma db push --accept-data-loss
   ```
   *(Optional)* Seed demo/reference data if needed:
   ```powershell
   npm run prisma:seed
   ```

> **Note:** On this repo, `prisma migrate dev` previously flagged extra default PostGIS extensions (`fuzzystrmatch`, `postgis_tiger_geocoder`, `postgis_topology`), so `prisma db push` is the cleanest way to sync your schema on a fresh free database without resetting it.

---

### Step 2: Deploy the Backend on Render (Free Web Service)

1. Push your backend repo to GitHub.
2. Go to **Render** (`https://render.com`) → **New +** → **Web Service** → connect your backend repository.
3. Configure the service:
   - **Runtime:** `Node`
   - **Region:** `Singapore` (closest free region to Hyderabad/India)
   - **Root Directory:** *(leave blank if repo root is `backend`, or set to `backend` if monorepo)*
   - **Build Command:**
     ```bash
     npm install --include=dev && npm run build
     ```
     *(Note: `--include=dev` is required when `NODE_ENV=production` is set so `esbuild` is installed; `postinstall` also runs `prisma generate` automatically.)*
   - **Start Command:**
     ```bash
     npm start
     ```
     *(Runs `node dist/server.mjs`.)*
   - **Instance Type:** `Free`
4. Add **Environment Variables** in Render (adjust values to match your `.env`):
   ```env
   NODE_ENV=production
   PORT=10000
   DATABASE_URL=<your-neon-or-supabase-url>
   DIRECT_URL=<your-neon-direct-url-without-pooler>
   JWT_ACCESS_SECRET=<generate-a-long-random-string>
   JWT_REFRESH_SECRET=<generate-a-long-random-string>
   OTP_HASH_SECRET=<generate-a-long-random-string>
   FRONTEND_ORIGIN=https://<your-app>.vercel.app
   CORS_ORIGINS=https://<your-app>.vercel.app
   TRUST_PROXY=1
   PAYMENT_TEST_MODE=false
   DEMO_MODE=false
   ```
   **Leave `REDIS_URL` empty** for initial free testing so the backend skips BullMQ/Redis cleanly.
5. Deploy and copy your live backend URL:
   ```text
   https://<your-backend>.onrender.com
   ```
6. Verify it works by opening:
   ```text
   https://<your-backend>.onrender.com/api/health
   ```

> **Cold-start tip:** Render's free tier sleeps after ~15 minutes of inactivity. The first request after sleep takes **30–50 seconds** to wake up. Once awake, REST API and Socket.IO work normally.

---

### Step 3: Deploy the Frontend on Vercel (or Netlify)

1. Push your frontend repo to GitHub.
2. **If using Vercel** (`https://vercel.com`):
   - **New Project** → import your frontend repository.
   - **Framework Preset:** `Vite`
   - **Root Directory:** *(leave blank or set to `frontend`)*
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
   - Add Environment Variable:
     ```env
     VITE_API_BASE_URL=https://<your-backend>.onrender.com
     ```
   - Add a `vercel.json` at the frontend root for SPA client-side routing:
     ```json
     {
       "rewrites": [{ "source": "/(.*)", "destination": "/index.html" }]
     }
     ```
   - Click **Deploy**.
3. **If using Netlify** (`https://netlify.com`):
   - **Add new site** → **Import an existing project** → connect GitHub.
   - **Build command:** `npm run build`
   - **Publish directory:** `dist`
   - Add Environment Variable:
     ```env
     VITE_API_BASE_URL=https://<your-backend>.onrender.com
     ```
   - Add `public/_redirects` containing:
     ```text
     /*  /index.html  200
     ```
   - Click **Deploy**.
4. **Go back to Render** and update `FRONTEND_ORIGIN` / `CORS_ORIGINS` with your exact live `https://<your-app>.vercel.app` (or `*.netlify.app`) URL so CORS allows requests and Socket.IO upgrades.

---

### Step 4: Connect the Android Rider APK (Capacitor)

1. In your frontend project, set `VITE_API_BASE_URL=https://<your-backend>.onrender.com` in `.env.production` (or in your shell before building).
2. Build and sync Android:
   ```powershell
   cd "d:\Bike sos\Bike-frontend\frontend"
   npm run cap:sync
   npm run cap:open:android
   ```
3. Build a **Debug APK** in Android Studio (`Build → Build Bundle(s) / APK(s) → Build APK(s)`) and install it on your test Android phone.
4. For Capacitor WebView CORS, make sure Render's `CORS_ORIGINS` also includes `https://localhost,capacitor://localhost` if your auth/API checks origin headers strictly.

---

## 5. Free-Tier Limits & Important Gotchas

| Issue | What Happens | How to Handle |
| --- | --- | --- |
| **Render sleep (cold start)** | Server spins down after 15 min idle; first API call takes 30–50 s. | Normal for free testing. Open `/health` before a demo or upgrade to Render Starter ($7/mo) later when ready. |
| **Supabase pause** | Free Supabase DB pauses after 7 days of no activity. | Click **Resume** in the Supabase dashboard, or use **Neon** (auto-wakes instantly on connection). |
| **Cross-site refresh cookies** | Frontend is on `*.vercel.app` and backend is on `*.onrender.com`. Modern browsers may block third-party cookies in Safari/Incognito. | Ensure refresh cookies use `SameSite=None; Secure` in production, or later put both on subdomains of the same custom domain (`app.yourdomain.com` & `api.yourdomain.com`). |
| **No Redis (`REDIS_URL` unset)** | BullMQ queue is disabled; SOS dispatch runs in-process. | Fine for testing on a single Render instance. When you need multi-instance scaling, add **Upstash Redis Free Tier** and set `REDIS_URL`. |
| **Image uploads (R2)** | Listing/avatar uploads fail if R2 keys aren't set. | Either skip photo uploads during basic API testing or create a free **Cloudflare R2** bucket (10 GB free). |
| **Free-tier Postgres expiry** | Render's free PostgreSQL deletes itself after 30 days. | **Do not use Render Free Postgres** — use **Neon** or **Supabase** instead. |

---

## 6. Post-Deployment Smoke Test Checklist

- [ ] `GET https://<your-backend>.onrender.com/api/health` returns `200 OK`
- [ ] Frontend loads cleanly at `https://<your-app>.vercel.app` (no console/CORS errors)
- [ ] Login works for **Admin**, **Manager**, **Supervisor**, **Garage**, and **Rider**
- [ ] Socket.IO connects (`wss://<your-backend>.onrender.com/socket.io/...`)
- [ ] Creating a Showroom / Garage / Vehicle / Mechanic / Supervisor saves a `BKS-*` serial code in Postgres
- [ ] Admin, Garage, Manager, and Supervisor pages show **Table view by default** with **Table / Grid toggle**, search, and pagination
- [ ] Rider Android APK connects to the live Render API and submits a booking / SOS request

---

## 7. When to Move to GCP (or Paid Tiers)

Switch to [GCP_DEPLOYMENT_PLAN.md](file:///d:/Bike%20sos/Bike-Backend/backend/Docs/GCP_DEPLOYMENT_PLAN.md) once you:
- Buy your custom domain and want zero cold starts
- Onboard real paying garages/showrooms in Hyderabad
- Need SLA uptime, automated backups, and multi-instance Redis/BullMQ dispatch
