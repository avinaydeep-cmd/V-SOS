import { PrismaClient } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchPushNotification } from '../src/integrations/fcm.service';
import { processDueMaintenanceReminders } from '../src/modules/riders/maintenanceReminder.service';

vi.mock('../src/integrations/fcm.service', () => ({
  dispatchPushNotification: vi.fn(),
}));

const now = new Date('2026-11-30T12:00:00.000Z');

function makeReminder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    ruleType: 'KM_3000',
    dueDate: null,
    dueOdoKm: 12000,
    notifiedAt: null,
    acknowledged: false,
    vehicle: {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      odometerKm: 12000,
      reminderDaysInterval: 90,
      modelName: 'Activa 6G',
      brand: { name: 'Honda' },
      rider: { userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', pushOptIn: true },
    },
    ...overrides,
  };
}

describe('maintenance reminder delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates one rider notification and sends opted-in push when an odometer interval is due', async () => {
    const reminder = makeReminder();
    const tx = {
      maintenanceReminder: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      notification: {
        create: vi.fn().mockResolvedValue({
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        }),
      },
    };
    const prisma = {
      maintenanceReminder: {
        findMany: vi.fn().mockResolvedValueOnce([reminder]).mockResolvedValueOnce([]),
      },
      notification: { update: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    vi.mocked(dispatchPushNotification).mockResolvedValue({ sentCount: 1, status: 'SENT' });

    const created = await processDueMaintenanceReminders(prisma, now);

    expect(created).toBe(1);
    expect(tx.maintenanceReminder.updateMany).toHaveBeenCalledWith({
      where: { id: reminder.id, notifiedAt: null, acknowledged: false },
      data: { notifiedAt: now },
    });
    expect(tx.notification.create).toHaveBeenCalledWith({
      data: {
        userId: reminder.vehicle.rider.userId,
        targetRole: 'RIDER',
        title: 'Service reminder: Honda Activa 6G',
        message: 'Your odometer has reached 12,000 km.',
        type: 'reminder',
        deliveryStatus: 'PENDING',
      },
    });
    expect(dispatchPushNotification).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        userId: reminder.vehicle.rider.userId,
        notificationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        data: { type: 'reminder', reminderId: reminder.id, vehicleId: reminder.vehicle.id },
      })
    );
    expect(prisma.notification.update).toHaveBeenCalledWith({
      where: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
      data: { deliveryStatus: 'SENT' },
    });
  });

  it('does not notify for an interval that has not been reached', async () => {
    const reminder = makeReminder({
      dueOdoKm: 13000,
      vehicle: {
        ...makeReminder().vehicle,
        odometerKm: 12000,
        rider: { userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', pushOptIn: false },
      },
    });
    const tx = {
      maintenanceReminder: { updateMany: vi.fn() },
      notification: { create: vi.fn() },
    };
    const prisma = {
      maintenanceReminder: { findMany: vi.fn().mockResolvedValue([reminder]) },
      $transaction: vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    const created = await processDueMaintenanceReminders(prisma, now);

    expect(created).toBe(0);
    expect(tx.maintenanceReminder.updateMany).not.toHaveBeenCalled();
    expect(tx.notification.create).not.toHaveBeenCalled();
  });

  it('creates an in-app notification for due dates without push when the rider opted out', async () => {
    const reminder = makeReminder({
      ruleType: 'DAYS_90',
      dueDate: new Date('2026-11-29T12:00:00.000Z'),
      dueOdoKm: null,
      vehicle: {
        ...makeReminder().vehicle,
        rider: { userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', pushOptIn: false },
      },
    });
    const tx = {
      maintenanceReminder: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      notification: { create: vi.fn().mockResolvedValue({ id: 'notification-id' }) },
    };
    const prisma = {
      maintenanceReminder: { findMany: vi.fn().mockResolvedValue([reminder]) },
      $transaction: vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    const created = await processDueMaintenanceReminders(prisma, now);

    expect(created).toBe(1);
    expect(tx.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        message: 'Your 90-day maintenance interval is due.',
        type: 'reminder',
        deliveryStatus: 'SKIPPED_OPT_OUT',
      }),
    });
    expect(dispatchPushNotification).not.toHaveBeenCalled();
  });

  it('does not duplicate notifications when another worker claims the reminder first', async () => {
    const reminder = makeReminder();
    const tx = {
      maintenanceReminder: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      notification: { create: vi.fn() },
    };
    const prisma = {
      maintenanceReminder: { findMany: vi.fn().mockResolvedValue([reminder]) },
      $transaction: vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;

    const created = await processDueMaintenanceReminders(prisma, now);

    expect(created).toBe(0);
    expect(tx.notification.create).not.toHaveBeenCalled();
    expect(dispatchPushNotification).not.toHaveBeenCalled();
  });
});
