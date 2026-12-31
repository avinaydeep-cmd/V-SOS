import { describe, expect, it, vi } from 'vitest';
import { DispatchAttemptStatus, PrismaClient, RefundStatus, SosStatus } from '@prisma/client';
import { computeAuthoritativeSosPricing } from '../src/modules/sos/pricing.service';
import { SosDispatchService } from '../src/modules/sos/sos.service';

vi.mock('../src/integrations/fcm.service', () => ({
  dispatchPushNotification: vi.fn(async () => ({ sentCount: 0, status: 'UNCONFIGURED' })),
}));

describe('Authoritative SOS Pricing & Atomic Single-Winner Dispatch', () => {
  it('computes exact Hyderabad SOS fees (₹50 platform + ₹250 first 5km + ₹10/km ceil)', () => {
    expect(computeAuthoritativeSosPricing(3.8)).toMatchObject({
      riderSosFeeInr: 50,
      garageBaseFeeInr: 250,
      extraKmBilled: 0,
      extraKmFeeInr: 0,
      totalGarageFeeInr: 250,
    });
    expect(computeAuthoritativeSosPricing(5.0)).toMatchObject({
      extraKmBilled: 0,
      totalGarageFeeInr: 250,
    });
    expect(computeAuthoritativeSosPricing(7.2)).toMatchObject({
      extraKmBilled: 3,
      extraKmFeeInr: 30,
      totalGarageFeeInr: 280,
    });
    expect(computeAuthoritativeSosPricing(50)).toMatchObject({
      extraKmBilled: 45,
      extraKmFeeInr: 450,
      totalGarageFeeInr: 700,
    });
  });

  it('prevents dual acceptance and records refund eligibility after timeout exhaustion', async () => {
    const sosRow: Record<string, unknown> = {
      id: 'sos-1',
      code: 'SOS-90001',
      riderId: 'rider-1',
      idempotencyKey: 'sos-1-key',
      bikeSosFeeInr: 73,
      bikeSosFeePaid: true,
      status: SosStatus.OFFERED,
      currentGarageId: 'gar-1',
      attemptNumber: 1,
      etaMinutes: 10,
      offerExpiresAt: new Date(Date.now() + 30_000),
      lat: 17.4486,
      lng: 78.3908,
      dispatchQueue: { orderedGarageIds: ['gar-1', 'gar-2'], currentIndex: 0 },
    };
    const assignments: Array<Record<string, unknown>> = [];
    const refunds: Array<Record<string, unknown>> = [];
    const sosRefunds: Array<Record<string, unknown>> = [];
    const history: Array<Record<string, unknown>> = [];

    const branches: Record<string, Record<string, unknown>> = {
      'gar-1': { id: 'gar-1', name: 'Sri Sai Garage', isVerified: true, verificationStatus: 'APPROVED', sosEnabled: true, temporaryPause: false, lat: 17.45, lng: 78.395 },
      'gar-2': { id: 'gar-2', name: 'Deccan Moto Hub', isVerified: true, verificationStatus: 'APPROVED', sosEnabled: true, temporaryPause: false, lat: 17.46, lng: 78.40 },
    };

    const mockPrisma = {
      sosRequest: {
        findUnique: async ({ where }: { where: { id: string } }) => (where.id === 'sos-1' ? sosRow : null),
        updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          if (sosRow.id === where.id && sosRow.status === where.status && sosRow.currentGarageId === where.currentGarageId) {
            Object.assign(sosRow, data);
            return { count: 1 };
          }
          return { count: 0 };
        },
        update: async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(sosRow, data);
          return sosRow;
        },
      },
      garageBranch: {
        findUnique: async ({ where }: { where: { id: string } }) => branches[where.id] || null,
        findFirst: async ({ where }: { where: { id: string } }) => branches[where.id] || null,
      },
      garageMechanic: {
        findFirst: async () => ({ id: 'mech-1', name: 'Raju Tech' }),
        update: async () => ({}),
      },
      sosDispatchAttempt: {
        updateMany: async () => ({ count: 1 }),
        create: async () => ({}),
      },
      sosDispatchQueue: {
        update: async ({ data }: { data: { currentIndex: number } }) => {
          (sosRow.dispatchQueue as { currentIndex: number }).currentIndex = data.currentIndex;
        },
      },
      sosAssignment: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const a = { id: 'assign-1', ...data };
          assignments.push(a);
          return a;
        },
      },
      sosStatusHistory: {
        create: async ({ data }: { data: Record<string, unknown> }) => history.push(data),
      },
      riderProfile: {
        findUnique: async () => ({ id: 'rider-1', userId: 'usr-rider-1' }),
      },
      notification: {
        create: async ({ data }: { data: Record<string, unknown> }) => ({ id: 'ntf-1', ...data }),
      },
      refund: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const r = { id: `ref-${refunds.length + 1}`, ...data };
          refunds.push(r);
          return r;
        },
      },
      sosRefund: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          sosRefunds.push(data);
          return data;
        },
        upsert: async ({
          where,
          create,
          update,
        }: {
          where: { sosRequestId: string };
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        }) => {
          const existing = sosRefunds.find((refund) => refund.sosRequestId === where.sosRequestId);
          if (existing) {
            Object.assign(existing, update);
            return existing;
          }
          sosRefunds.push(create);
          return create;
        },
      },
      payment: {
        findFirst: async () => ({ id: 'payment-sos-1' }),
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mockPrisma),
    } as unknown as PrismaClient;

    const svc = new SosDispatchService(mockPrisma);

    // Garage 1 accepts atomically
    const assignment = await svc.acceptSos({
      sosRequestId: 'sos-1',
      garageBranchId: 'gar-1',
      actorUserId: 'usr-gar-1',
    });
    expect(assignment.garageBranchId).toBe('gar-1');
    expect(sosRow.status).toBe(SosStatus.ACCEPTED);

    // Concurrent second garage acceptance is strictly rejected (409)
    await expect(
      svc.acceptSos({ sosRequestId: 'sos-1', garageBranchId: 'gar-2', actorUserId: 'usr-gar-2' })
    ).rejects.toThrow(/no longer assigned|already accepted/i);

    // Now simulate fresh offered state -> timeout cascade -> exhaustion -> full-fee refund
    sosRow.status = SosStatus.OFFERED;
    sosRow.currentGarageId = 'gar-1';
    sosRow.attemptNumber = 1;
    (sosRow.dispatchQueue as { currentIndex: number }).currentIndex = 0;

    const cascaded = await svc.rejectOrTimeoutSos({
      sosRequestId: 'sos-1',
      garageBranchId: 'gar-1',
      attemptOrder: 1,
      outcome: 'TIMED_OUT',
    });
    expect((cascaded as { kind: string }).kind).toBe('CASCADED');
    expect(sosRow.currentGarageId).toBe('gar-2');

    const exhausted = await svc.rejectOrTimeoutSos({
      sosRequestId: 'sos-1',
      garageBranchId: 'gar-2',
      attemptOrder: 2,
      outcome: 'REJECTED',
      reason: 'Busy',
    });
    expect((exhausted as { kind: string }).kind).toBe('FAILED');
    expect(sosRow.status).toBe(SosStatus.FAILED_NO_GARAGE);
    expect(refunds).toHaveLength(0);
    expect(sosRefunds).toHaveLength(1);
    expect(sosRefunds[0]).toMatchObject({
      eligibility: 'ELIGIBLE_NO_GARAGE_ACCEPTED',
      amountInr: 73,
      status: RefundStatus.NONE,
    });
    expect(DispatchAttemptStatus.OFFERED).toBe('OFFERED');
  });
});
