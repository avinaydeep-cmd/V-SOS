import http from 'http';
import { createBackendApp } from './app';
import { AccessTokenClaims } from './common/auth.middleware';
import { env, isDatabaseConfigured, isRedisConfigured } from './config/env';
import { disconnectPrisma, getPrismaClient } from './database/prisma';
import { startMaintenanceReminderScheduler } from './modules/riders/maintenanceReminder.service';
import { SosDispatchService } from './modules/sos/sos.service';
import { closeRedis } from './queues/redis';
import { closeSosDispatchQueue, initSosDispatchQueue } from './queues/sosDispatch.queue';
import { socketGateway } from './realtime/socket.gateway';
import { createDemoSandboxRouter } from './sandbox/demoRoutes';

async function startServer() {
  const prisma = getPrismaClient();
  const app = createBackendApp(prisma);
  const stopMaintenanceReminderScheduler = isDatabaseConfigured()
    ? startMaintenanceReminderScheduler(prisma)
    : undefined;

  const demoSandboxEnabled =
    env.NODE_ENV !== 'production' && !isDatabaseConfigured() && process.env.ALLOW_DEMO_MODE !== 'false';

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'bikesos-api',
      postgresConfigured: isDatabaseConfigured(),
      redisConfigured: isRedisConfigured(),
      demoMode: demoSandboxEnabled,
    });
  });

  if (demoSandboxEnabled) {
    app.use('/api', createDemoSandboxRouter());
  }

  const httpServer = http.createServer(app);
  let stopSosTimeoutFallback: (() => void) | undefined;

  socketGateway.attach(httpServer, {
    async canSubscribeSos(auth: AccessTokenClaims, sosId: string) {
      if (!isDatabaseConfigured()) return false;
      if (auth.role === 'ADMIN') return true;
      const sos = await prisma.sosRequest.findUnique({
        where: { id: sosId },
        include: { rider: true, assignment: true },
      });
      if (!sos) return false;
      if (auth.role === 'RIDER') return sos.rider.userId === auth.sub;
      if (auth.role === 'GARAGE') {
        return Boolean(
          (sos.currentGarageId && auth.garageBranchIds.includes(sos.currentGarageId)) ||
            (sos.assignment && auth.garageBranchIds.includes(sos.assignment.garageBranchId))
        );
      }
      return false;
    },
  });

  if (isRedisConfigured()) {
    const sosService = new SosDispatchService(prisma);
    initSosDispatchQueue(async (jobData) => {
      await sosService.rejectOrTimeoutSos({
        sosRequestId: jobData.sosRequestId,
        garageBranchId: jobData.garageBranchId,
        attemptOrder: jobData.attemptOrder,
        outcome: 'TIMED_OUT',
        reason: '30-second acceptance window elapsed',
      });
    });
  } else if (isDatabaseConfigured()) {
    const sosService = new SosDispatchService(prisma);
    let sweepRunning = false;
    const timer = setInterval(async () => {
      if (sweepRunning) return;
      sweepRunning = true;
      try {
        const expiredOffers = await prisma.sosRequest.findMany({
          where: {
            status: 'OFFERED',
            offerExpiresAt: { lte: new Date() },
            currentGarageId: { not: null },
          },
          select: { id: true, currentGarageId: true, attemptNumber: true },
          take: 50,
        });
        for (const offer of expiredOffers) {
          if (!offer.currentGarageId) continue;
          await sosService.rejectOrTimeoutSos({
            sosRequestId: offer.id,
            garageBranchId: offer.currentGarageId,
            attemptOrder: offer.attemptNumber,
            outcome: 'TIMED_OUT',
            reason: '30-second acceptance window elapsed',
          });
        }
      } catch (error) {
        console.error('[SOS_TIMEOUT_FALLBACK]', error);
      } finally {
        sweepRunning = false;
      }
    }, 1000);
    stopSosTimeoutFallback = () => clearInterval(timer);
  }

  const listenPort = process.env.NGINX_PORT
    ? Number(process.env.DEFAULT_APP_PORT || 3000)
    : env.PORT;

  httpServer.listen(listenPort, '0.0.0.0', () => {
    console.log(
      `BIKE SOS backend API listening on http://0.0.0.0:${listenPort} (postgres=${isDatabaseConfigured()}, redis=${isRedisConfigured()}, demoSandbox=${demoSandboxEnabled})`
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`[SHUTDOWN] Received ${signal}, closing services...`);
    httpServer.close(async () => {
      if (stopMaintenanceReminderScheduler) await stopMaintenanceReminderScheduler();
      if (stopSosTimeoutFallback) stopSosTimeoutFallback();
      await closeSosDispatchQueue().catch(() => {});
      await closeRedis().catch(() => {});
      await disconnectPrisma().catch(() => {});
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[FATAL_STARTUP]', err);
  process.exit(1);
});
