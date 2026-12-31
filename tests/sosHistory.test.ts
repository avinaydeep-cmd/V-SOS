import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createBackendApp } from '../src/app';
import { signAccessToken } from '../src/common/auth.middleware';

const userId = '11111111-1111-4111-8111-111111111111';
const riderId = '22222222-2222-4222-8222-222222222222';

describe('rider SOS history', () => {
  it('returns all of the authenticated rider’s SOS records, including terminal statuses', async () => {
    const records = [
      { id: 'completed-sos', status: 'REPAIR_COMPLETED', idempotencyKey: 'key-completed' },
      { id: 'failed-sos', status: 'FAILED_NO_GARAGE', idempotencyKey: 'key-failed' },
      { id: 'cancelled-sos', status: 'CANCELLED', idempotencyKey: 'key-cancelled' },
    ];
    const findMany = vi.fn().mockResolvedValue(records);
    const findPayments = vi.fn().mockResolvedValue([]);
    const app = createBackendApp({
      riderProfile: { findUnique: vi.fn().mockResolvedValue({ id: riderId }) },
      sosRequest: { findMany },
      payment: { findMany: findPayments },
    } as unknown as PrismaClient);
    const token = signAccessToken({
      sub: userId,
      sessionId: 'sos-history-session',
      role: 'RIDER',
      phone: '+919000000000',
      name: 'Rider',
      garageBranchIds: [],
      showroomBranchIds: [],
    });

    const response = await request(app)
      .get('/api/v1/sos/history')
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.data.sosRequests).toEqual(
      records.map((record) => ({ ...record, sosFeePayment: null }))
    );
    expect(findPayments).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          referenceId: { in: records.map((record) => record.idempotencyKey) },
        }),
      })
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { riderId },
        orderBy: { createdAt: 'desc' },
      })
    );
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('status');
  });
});
