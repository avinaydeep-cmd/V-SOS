import { PrismaClient, SosStatus } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';
import { signAccessToken } from '../src/common/auth.middleware';

const userId = '11111111-1111-4111-8111-111111111111';
const sosId = '22222222-2222-4222-8222-222222222222';
const token = signAccessToken({
  sub: userId,
  sessionId: 'sos-cancellation-session',
  role: 'RIDER',
  phone: '+919000000000',
  name: 'Rider',
  garageBranchIds: [],
  showroomBranchIds: [],
});

describe('SOS cancellation and refund eligibility', () => {
  it('records refund eligibility when the rider cancels a paid SOS before garage acceptance', async () => {
    const sos = {
      id: sosId,
      rider: { userId },
      status: SosStatus.OFFERED,
      currentGarageId: 'garage-1',
      attemptNumber: 1,
      bikeSosFeePaid: true,
      bikeSosFeeInr: 65,
    };
    const updateSos = vi.fn().mockResolvedValue({ count: 1 });
    const refundUpsert = vi.fn().mockResolvedValue({});
    const tx = {
      sosRequest: { updateMany: updateSos },
      sosDispatchAttempt: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      sosCancellation: { create: vi.fn().mockResolvedValue({}) },
      sosStatusHistory: { create: vi.fn().mockResolvedValue({}) },
      sosRefund: { upsert: refundUpsert },
    };
    const prisma = {
      sosRequest: { findUnique: vi.fn().mockResolvedValue(sos) },
      $transaction: vi.fn(async (callback: (transaction: unknown) => Promise<unknown>) => callback(tx)),
    } as unknown as PrismaClient;
    const app = createBackendApp(prisma);

    const response = await request(app)
      .post(`/api/v1/sos/${sosId}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'I no longer need assistance.' });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.refundEligible).toBe(true);
    expect(updateSos).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { in: [SosStatus.SEARCHING, SosStatus.OFFERED] } }),
        data: expect.objectContaining({ status: SosStatus.CANCELLED, currentGarageId: null }),
      })
    );
    expect(refundUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          sosRequestId: sosId,
          eligibility: 'ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE',
          amountInr: 65,
        }),
      })
    );
  });

  it('does not let a rider cancel an SOS after a garage accepted it', async () => {
    const prisma = {
      sosRequest: {
        findUnique: vi.fn().mockResolvedValue({
          id: sosId,
          rider: { userId },
          assignment: { id: 'assignment-1' },
          status: SosStatus.ACCEPTED,
        }),
      },
      $transaction: vi.fn(),
    } as unknown as PrismaClient;
    const app = createBackendApp(prisma);

    const response = await request(app)
      .post(`/api/v1/sos/${sosId}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'I no longer need assistance.' });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SOS_NOT_CANCELLABLE');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
