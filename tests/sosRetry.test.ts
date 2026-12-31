import { PaymentPurpose, PaymentStatus, PrismaClient, RefundStatus, SosStatus } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const nearbyGarages = vi.hoisted(() => ({
  findNearbyEligibleGaragesPostGIS: vi.fn(),
}));

vi.mock('../src/database/prisma', () => nearbyGarages);
vi.mock('../src/integrations/fcm.service', () => ({
  dispatchPushNotification: vi.fn(async () => ({ sentCount: 0, status: 'UNCONFIGURED' })),
}));
vi.mock('../src/realtime/socket.gateway', () => ({
  socketGateway: {
    emitToGarage: vi.fn(),
    emitToSosRoom: vi.fn(),
    emitToUser: vi.fn(),
  },
}));

import { SosDispatchService } from '../src/modules/sos/sos.service';

const userId = '11111111-1111-4111-8111-111111111111';
const sosId = '22222222-2222-4222-8222-222222222222';

describe('Paid SOS retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nearbyGarages.findNearbyEligibleGaragesPostGIS.mockResolvedValue([]);
  });

  it('keeps the existing captured fee and refund eligibility when no garage is available on retry', async () => {
    const sos = {
      id: sosId,
      code: 'SOS-90001',
      idempotencyKey: 'sos-payment-key',
      status: SosStatus.FAILED_NO_GARAGE,
      rider: { userId },
      vehicle: { brand: { name: 'Test Motors' } },
      sosRefund: { status: RefundStatus.NONE },
      bikeSosFeePaid: true,
      lat: 17.4,
      lng: 78.4,
      area: 'Madhapur',
      address: 'Pickup address',
      gpsAccuracyMeters: 12,
      attemptNumber: 1,
    };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const refundUpsert = vi.fn().mockResolvedValue({});
    const statusHistoryCreate = vi.fn().mockResolvedValue({});
    const notificationCreate = vi.fn().mockResolvedValue({
      id: 'notification-1',
      title: 'No garage available',
      message: 'Retry later or request a refund.',
    });
    const tx = {
      sosRequest: { updateMany },
      sosStatusHistory: { create: statusHistoryCreate },
      sosRefund: { upsert: refundUpsert },
    };
    const paymentFindFirst = vi.fn().mockResolvedValue({
      id: 'payment-1',
      amountInr: 65,
      purpose: PaymentPurpose.SOS_FEE,
      status: PaymentStatus.CAPTURED,
    });
    const prisma = {
      sosRequest: { findUnique: vi.fn().mockResolvedValue(sos) },
      payment: { findFirst: paymentFindFirst },
      garageBranch: { findMany: vi.fn().mockResolvedValue([]) },
      notification: { create: notificationCreate },
      $transaction: vi.fn((callback: (transaction: unknown) => Promise<unknown>) => callback(tx)),
    } as unknown as PrismaClient;

    const result = await new SosDispatchService(prisma).retrySos({ sosRequestId: sosId, userId });

    expect(result).toMatchObject({ status: SosStatus.FAILED_NO_GARAGE, sosRequestId: sosId });
    expect(paymentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          purpose: PaymentPurpose.SOS_FEE,
          status: PaymentStatus.CAPTURED,
        }),
      })
    );
    expect(statusHistoryCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ detail: expect.stringContaining('₹65') }) })
    );
    expect(refundUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          sosRequestId: sosId,
          amountInr: 65,
          status: RefundStatus.NONE,
        }),
      })
    );
    expect(notificationCreate).toHaveBeenCalledOnce();
  });

  it('rejects retry while the rider refund is already in progress', async () => {
    const sos = {
      id: sosId,
      status: SosStatus.FAILED_NO_GARAGE,
      rider: { userId },
      sosRefund: { status: RefundStatus.INITIATED },
    };
    const paymentFindFirst = vi.fn();
    const prisma = {
      sosRequest: { findUnique: vi.fn().mockResolvedValue(sos) },
      payment: { findFirst: paymentFindFirst },
    } as unknown as PrismaClient;

    await expect(new SosDispatchService(prisma).retrySos({ sosRequestId: sosId, userId })).rejects.toMatchObject({
      code: 'SOS_REFUND_IN_PROGRESS',
    });
    expect(paymentFindFirst).not.toHaveBeenCalled();
  });
});
