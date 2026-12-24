import { PrismaClient } from '@prisma/client';
import { dispatchPushNotification } from '../../integrations/fcm.service';

const REMINDER_BATCH_SIZE = 200;
const REMINDER_SCAN_INTERVAL_MS = 60 * 60 * 1000;

export async function processDueMaintenanceReminders(
  prisma: PrismaClient,
  now = new Date()
): Promise<number> {
  let cursor: string | undefined;
  let notificationsCreated = 0;

  while (true) {
    const reminders = await prisma.maintenanceReminder.findMany({
      where: {
        id: cursor ? { gt: cursor } : undefined,
        notifiedAt: null,
        acknowledged: false,
        OR: [{ dueDate: { lte: now } }, { dueOdoKm: { not: null } }],
        vehicle: { is: { deletedAt: null } },
      },
      include: {
        vehicle: {
          include: {
            brand: true,
            rider: { select: { userId: true, pushOptIn: true } },
          },
        },
      },
      orderBy: { id: 'asc' },
      take: REMINDER_BATCH_SIZE,
    });

    if (reminders.length === 0) break;
    cursor = reminders[reminders.length - 1].id;

    for (const reminder of reminders) {
      const dateDue = Boolean(reminder.dueDate && reminder.dueDate <= now);
      const distanceDue = Boolean(reminder.dueOdoKm !== null && reminder.vehicle.odometerKm >= reminder.dueOdoKm);
      if (!dateDue && !distanceDue) continue;

      const vehicle = reminder.vehicle;
      const title = `Service reminder: ${vehicle.brand.name} ${vehicle.modelName}`;
      const message = dateDue
        ? `Your ${vehicle.reminderDaysInterval}-day maintenance interval is due.`
        : `Your odometer has reached ${reminder.dueOdoKm?.toLocaleString('en-IN')} km.`;
      const notification = await prisma.$transaction(async (tx) => {
        const claimed = await tx.maintenanceReminder.updateMany({
          where: { id: reminder.id, notifiedAt: null, acknowledged: false },
          data: { notifiedAt: now },
        });
        if (claimed.count !== 1) return null;

        return tx.notification.create({
          data: {
            userId: vehicle.rider.userId,
            targetRole: 'RIDER',
            title,
            message,
            type: 'reminder',
            deliveryStatus: vehicle.rider.pushOptIn ? 'PENDING' : 'SKIPPED_OPT_OUT',
          },
        });
      });

      if (!notification) continue;
      notificationsCreated += 1;

      if (vehicle.rider.pushOptIn) {
        const delivery = await dispatchPushNotification(prisma, {
          userId: vehicle.rider.userId,
          notificationId: notification.id,
          title,
          body: message,
          data: { type: 'reminder', reminderId: reminder.id, vehicleId: vehicle.id },
        });
        await prisma.notification.update({
          where: { id: notification.id },
          data: { deliveryStatus: delivery.status },
        });
      }
    }

    if (reminders.length < REMINDER_BATCH_SIZE) break;
  }

  return notificationsCreated;
}

export function startMaintenanceReminderScheduler(prisma: PrismaClient): () => Promise<void> {
  let activeScan: Promise<void> | undefined;
  const run = () => {
    if (activeScan) return activeScan;
    activeScan = processDueMaintenanceReminders(prisma)
      .then(() => undefined)
      .catch((error: unknown) => {
        console.error(
          '[MAINTENANCE_REMINDER_SCAN_FAILED]',
          error instanceof Error ? error.message : 'Unknown reminder scan error'
        );
      })
      .finally(() => {
        activeScan = undefined;
      });
    return activeScan;
  };

  void run();
  const timer = setInterval(() => void run(), REMINDER_SCAN_INTERVAL_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    if (activeScan) await activeScan;
  };
}
