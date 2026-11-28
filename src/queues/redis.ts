import Redis from 'ioredis';
import { env, isRedisConfigured } from '../config/env';

let redisClient: Redis | null = null;

export function getRedisClient(): Redis | null {
  if (!isRedisConfigured()) return null;
  if (!redisClient) {
    redisClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null, // required by BullMQ
      lazyConnect: true,
      enableReadyCheck: true,
    });
    redisClient.on('error', (err) => {
      console.error('[REDIS_ERROR]', err.message);
    });
  }
  return redisClient;
}

export async function closeRedis(): Promise<void> {
  if (redisClient) {
    await redisClient.quit().catch(() => {});
    redisClient = null;
  }
}
