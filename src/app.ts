import { PrismaClient } from '@prisma/client';
import cors from 'cors';
import express, { Express, Request } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { errorHandlerMiddleware } from './common/errors';
import { generalApiLimiter } from './common/rateLimit.middleware';
import { env } from './config/env';
import { createAdminRouter } from './modules/admin/admin.routes';
import { createAiAndUploadsRouter } from './modules/ai/ai.routes';
import { createAuthRouter } from './modules/auth/auth.routes';
import { createBookingsRouter } from './modules/bookings/bookings.routes';
import { createCxRouter } from './modules/cx/cx.routes';
import { createDiscoveryRouter } from './modules/discovery/discovery.routes';
import { createGaragesRouter } from './modules/garages/garages.routes';
import { createHealthRouter } from './modules/health/health.routes';
import { createMarketplaceRouter } from './modules/marketplace/marketplace.routes';
import { createPaymentsRouter } from './modules/payments/payments.routes';
import { createRidersRouter } from './modules/riders/riders.routes';
import { createShowroomsRouter } from './modules/showrooms/showrooms.routes';
import { createSosRouter } from './modules/sos/sos.routes';
import { openApiSpec } from './openapi/spec';

export interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

export function createBackendApp(prisma: PrismaClient): Express {
  const app = express();
  app.set('trust proxy', 1);

  // Security headers (CSP disabled for Vite/Capacitor compatibility during dev preview; strict in API responses)
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    })
  );

  // Explicit CORS allowlist supporting web + Capacitor Android origin (capacitor://localhost / https://localhost)
  const configuredOrigins = (env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin(origin, cb) {
        if (!origin) {
          cb(null, true);
          return;
        }
        if (
          configuredOrigins.includes(origin) ||
          origin.startsWith('http://localhost') ||
          origin.startsWith('https://localhost') ||
          origin.startsWith('capacitor://')
        ) {
          cb(null, true);
          return;
        }
        cb(null, false);
      },
      credentials: true,
    })
  );

  // Capture rawBody specifically so Razorpay webhook HMAC verification inspects exact bytes
  app.use(
    express.json({
      limit: '8mb',
      verify(req, _res, buf) {
        (req as RawBodyRequest).rawBody = buf;
      },
    })
  );

  app.use('/api/v1', generalApiLimiter);

  const { uploadsRouter, aiRouter } = createAiAndUploadsRouter(prisma);

  app.use('/api/v1/health', createHealthRouter(prisma));
  app.use('/api/v1/auth', createAuthRouter(prisma));
  app.use('/api/v1/riders', createRidersRouter(prisma));
  app.use('/api/v1/discovery', createDiscoveryRouter(prisma));
  app.use('/api/v1/sos', createSosRouter(prisma));
  app.use('/api/v1/garages', createGaragesRouter(prisma));
  app.use('/api/v1/showrooms', createShowroomsRouter(prisma));
  app.use('/api/v1/bookings', createBookingsRouter(prisma));
  app.use('/api/v1/payments', createPaymentsRouter(prisma));
  app.use('/api/v1/marketplace', createMarketplaceRouter(prisma));
  app.use('/api/v1/cx', createCxRouter(prisma));
  app.use('/api/v1/uploads', uploadsRouter);
  app.use('/api/v1/ai', aiRouter);
  app.use('/api/v1/admin', createAdminRouter(prisma));

  app.get('/api/v1/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/api/v1/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Centralized error handler for /api/v1/*
  app.use('/api/v1', errorHandlerMiddleware);

  return app;
}
