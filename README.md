# BIKE SOS — Backend API Service

Node.js + Express + TypeScript + PostgreSQL/PostGIS + Prisma ORM + Redis/BullMQ + Socket.IO backend for the BIKE SOS Android & web ecosystem.

## Setup & Local Development

1. Copy `.env.example` to `.env` and fill in your PostgreSQL (`DATABASE_URL`, `DIRECT_URL`), Redis (`REDIS_URL`), JWT secrets, and provider keys:
   ```bash
   cp .env.example .env
   npm install
   ```
2. Apply PostGIS migrations and seed Hyderabad partner & rider records:
   ```bash
   npm run prisma:migrate
   npm run prisma:seed
   ```
3. Run development server, tests, and production build:
   ```bash
   npm run dev
   npm test
   npm run lint
   npm run build
   npm start
   ```

## Key Endpoints

- Health: `GET /api/health`, `GET /api/v1/health/live`, `GET /api/v1/health/ready`
- Swagger / OpenAPI: `GET /api/v1/docs`, `GET /api/v1/openapi.json`
- Domain APIs: `/api/v1/{auth,riders,discovery,sos,garages,showrooms,bookings,payments,marketplace,cx,uploads,ai,admin}`
