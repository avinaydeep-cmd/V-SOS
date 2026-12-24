import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';
import { signAccessToken } from '../src/common/auth.middleware';

const adminId = '00000000-0000-4000-8000-000000000001';
const riderId = '11111111-1111-4111-8111-111111111111';

function adminToken() {
  return signAccessToken({
    sub: adminId,
    sessionId: 'admin-dynamic-data',
    role: 'ADMIN',
    phone: '+919000000000',
    name: 'Admin User',
    garageBranchIds: [],
    showroomBranchIds: [],
  });
}

describe('admin dynamic data and broadcasts', () => {
  it('builds SOS dashboard trends and demand zones from persisted requests', async () => {
    const now = new Date();
    const sosRequest = {
      findMany: vi.fn().mockImplementation((query: { select?: unknown }) =>
        query.select
          ? Promise.resolve([
              { createdAt: now, status: 'OFFERED' },
              { createdAt: now, status: 'ACCEPTED' },
            ])
          : Promise.resolve([])
      ),
      count: vi.fn()
        .mockResolvedValueOnce(12)
        .mockResolvedValueOnce(4)
        .mockResolvedValueOnce(3),
      groupBy: vi.fn().mockResolvedValue([{ area: 'Madhapur', _count: { area: 5 } }]),
    };
    const app = createBackendApp({
      riderProfile: { count: vi.fn().mockResolvedValue(6) },
      garageBranch: { findMany: vi.fn().mockResolvedValue([]) },
      showroomBranch: { findMany: vi.fn().mockResolvedValue([]) },
      sosRequest,
      serviceBooking: { count: vi.fn().mockResolvedValue(8) },
      refund: { findMany: vi.fn().mockResolvedValue([]) },
      complaint: { findMany: vi.fn().mockResolvedValue([]) },
      subscriptionPlan: { findMany: vi.fn().mockResolvedValue([]) },
      systemSetting: { findMany: vi.fn().mockResolvedValue([]) },
      auditLog: { findMany: vi.fn().mockResolvedValue([]) },
      announcement: { findMany: vi.fn().mockResolvedValue([]) },
      marketplaceListing: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient);

    const response = await request(app)
      .get('/api/v1/admin/overview')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(response.status).toBe(200);
    expect(response.body.data.kpis).toMatchObject({
      ridersCount: 6,
      totalSosCount: 12,
      activeSosCount: 4,
      failedSosCount: 3,
      bookingsCount: 8,
    });
    expect(response.body.data.analytics.sosTrend).toHaveLength(7);
    expect(response.body.data.analytics.sosTrend[6]).toMatchObject({ requests: 2, accepted: 1 });
    expect(response.body.data.analytics.demandZones).toEqual([{ area: 'Madhapur', requests: 5 }]);
  });

  it('returns a searchable, paginated rider directory from persisted profiles', async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        id: riderId,
        user: { phone: '+919000000001', profile: { fullName: 'Rider One' } },
        addresses: [{ area: 'Madhapur' }],
        vehicles: [{ id: 'vehicle-1', brand: { name: 'Honda' }, modelName: 'Activa', regNumber: 'TS09AB1234' }],
        _count: { vehicles: 4 },
        createdAt: new Date('2026-03-01T10:00:00.000Z'),
      },
    ]);
    const app = createBackendApp({
      riderProfile: { count: vi.fn().mockResolvedValue(1), findMany },
    } as unknown as PrismaClient);

    const response = await request(app)
      .get('/api/v1/admin/riders?page=2&limit=20&search=Rider%20One')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      page: 2,
      limit: 20,
      total: 1,
      riders: [{
        id: riderId,
        name: 'Rider One',
        phone: '+919000000001',
        area: 'Madhapur',
        vehicleCount: 4,
        vehicles: [{ brand: 'Honda', model: 'Activa', regNumber: 'TS09AB1234' }],
      }],
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 20,
        take: 20,
        where: {
          user: {
            is: {
              OR: [
                { phone: { contains: 'Rider One', mode: 'insensitive' } },
                { profile: { is: { fullName: { contains: 'Rider One', mode: 'insensitive' } } } },
              ],
            },
          },
        },
      })
    );
  });

  it('lists only persisted users assigned the ADMIN role', async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        id: adminId,
        phone: '+919000000000',
        isActive: true,
        profile: { fullName: 'Admin User', email: 'admin@example.test' },
      },
    ]);
    const app = createBackendApp({ user: { findMany } } as unknown as PrismaClient);

    const response = await request(app)
      .get('/api/v1/admin/staff')
      .set('Authorization', `Bearer ${adminToken()}`);

    expect(response.status).toBe(200);
    expect(response.body.data.staff).toEqual([
      {
        id: adminId,
        name: 'Admin User',
        email: 'admin@example.test',
        phone: '+919000000000',
        adminRole: 'Admin',
        active: true,
        permissions: [],
      },
    ]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { deletedAt: null, userRoles: { some: { role: { code: 'ADMIN' } } } } })
    );
  });

  it('persists broadcast notifications for active users with the target role', async () => {
    const announcement = {
      id: 'announcement-1',
      title: 'Rider Alert',
      body: 'Check your tyres before your next trip.',
      targetRole: 'RIDER',
      active: true,
    };
    const createMany = vi.fn().mockResolvedValue({ count: 2 });
    const tx = {
      announcement: { create: vi.fn().mockResolvedValue(announcement) },
      notification: { createMany },
    };
    const transaction = vi.fn((callback: (client: typeof tx) => unknown) => callback(tx));
    const app = createBackendApp({
      user: { findMany: vi.fn().mockResolvedValue([{ id: riderId }, { id: '22222222-2222-4222-8222-222222222222' }]) },
      $transaction: transaction,
      auditLog: { create: vi.fn().mockResolvedValue({}) },
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/admin/announcements')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        title: announcement.title,
        body: announcement.body,
        targetRole: 'RIDER',
      });

    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({ announcement, recipientCount: 2 });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: riderId,
          targetRole: 'RIDER',
          title: announcement.title,
          message: announcement.body,
          type: 'announcement',
        },
        {
          userId: '22222222-2222-4222-8222-222222222222',
          targetRole: 'RIDER',
          title: announcement.title,
          message: announcement.body,
          type: 'announcement',
        },
      ],
    });
  });
});
