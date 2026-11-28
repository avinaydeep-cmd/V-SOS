import { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { isDatabaseConfigured, isRedisConfigured } from '../../config/env';
import { getRedisClient } from '../../queues/redis';

export function createHealthRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.get('/live', (_req, res) => {
    res.json({ success: true, data: { status: 'live', service: 'bikesos-api-v1' } });
  });

  router.get('/ready', async (_req, res) => {
    let dbOk = false;
    let redisOk = false;

    if (isDatabaseConfigured()) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        dbOk = true;
      } catch {
        dbOk = false;
      }
    }

    if (isRedisConfigured()) {
      try {
        const redis = getRedisClient();
        if (redis) {
          await redis.ping();
          redisOk = true;
        }
      } catch {
        redisOk = false;
      }
    }

    const ready = dbOk && (!isRedisConfigured() || redisOk);
    res.status(ready ? 200 : 503).json({
      success: ready,
      data: {
        database: isDatabaseConfigured() ? (dbOk ? 'connected' : 'error') : 'unconfigured',
        redis: isRedisConfigured() ? (redisOk ? 'connected' : 'error') : 'unconfigured',
      },
    });
  });

  return router;
}
