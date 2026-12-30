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
      { id: 'completed-sos', status: 'REPAIR_COMPLETED' },
      { id: 'failed-sos', status: 'FAILED_NO_GARAGE' },
      { id: 'cancelled-sos', status: 'CANCELLED' },
    ];
    const findMany = vi.fn().mockResolvedValue(records);
    const app = createBackendApp({
      riderProfile: { findUnique: vi.fn().mockResolvedValue({ id: riderId }) },
      sosRequest: { findMany },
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
    expect(response.body.data.sosRequests).toEqual(records);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { riderId },
        orderBy: { createdAt: 'desc' },
      })
    );
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('status');
  });
});
