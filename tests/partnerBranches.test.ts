import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';
import { ApiRole, signAccessToken } from '../src/common/auth.middleware';

const garageBranchId = '11111111-1111-4111-8111-111111111111';
const showroomBranchId = '22222222-2222-4222-8222-222222222222';
const scheduleInput = {
  workingHours: Array.from({ length: 7 }, (_, dayOfWeek) => ({
    dayOfWeek,
    openTime: '09:00',
    closeTime: '18:00',
    isClosed: dayOfWeek === 0,
  })),
  slotIntervalMins: 45,
};

function tokenFor(role: ApiRole, branchId: string) {
  return signAccessToken({
    sub: '00000000-0000-4000-8000-000000000001',
    sessionId: `sess-${role}`,
    role,
    phone: '+919000000000',
    name: `${role} User`,
    garageBranchIds: role === 'GARAGE' ? [branchId] : [],
    showroomBranchIds: role === 'MANAGER' || role === 'SUPERVISOR' ? [branchId] : [],
  });
}

describe('partner branch hydration endpoints', () => {
  it('returns garage staff and operating data for the authenticated garage branches', async () => {
    const branch = {
      id: garageBranchId,
      brandCompatibility: [
        {
          id: 'compatibility-id',
          garageBranchId,
          brandId: 'brand-id',
          brand: { id: 'brand-id', name: 'Honda' },
        },
      ],
    };
    const findMany = vi.fn().mockResolvedValue([branch]);
    const app = createBackendApp({
      garageBranch: { findMany },
    } as unknown as PrismaClient);
    const token = tokenFor('GARAGE', garageBranchId);

    const response = await request(app)
      .get('/api/v1/garages/me')
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.data.branches[0].brands).toEqual(branch.brandCompatibility);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: [garageBranchId] }, deletedAt: null },
        include: expect.objectContaining({
          mechanics: { where: { deletedAt: null }, include: { skills: true } },
          services: true,
          brandCompatibility: { include: { brand: true } },
          workingHours: true,
          holidays: true,
          capacities: true,
          documents: true,
        }),
      })
    );
  });

  it('returns showroom supervisors, mechanics, services, and operating data', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const app = createBackendApp({
      showroomBranch: { findMany },
    } as unknown as PrismaClient);
    const token = tokenFor('MANAGER', showroomBranchId);

    const response = await request(app)
      .get('/api/v1/showrooms/branches/me')
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.data.branches).toEqual([]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { deletedAt: null, id: { in: [showroomBranchId] } },
        include: expect.objectContaining({
          supervisors: {
            where: { deletedAt: null },
            include: {
              subscriptions: {
                include: { plan: true, transactions: { orderBy: { createdAt: 'desc' } } },
                orderBy: { createdAt: 'desc' },
              },
            },
          },
          mechanics: { where: { deletedAt: null } },
          services: true,
          workingHours: true,
          capacity: true,
        }),
      })
    );
  });

  it('saves a garage schedule and slot interval for an owned branch', async () => {
    const tx = {
      garageBranch: { findFirst: vi.fn().mockResolvedValue({ id: garageBranchId }) },
      garageWorkingHour: {
        upsert: vi.fn().mockImplementation(({ create }) => Promise.resolve(create)),
        findMany: vi.fn().mockResolvedValue(scheduleInput.workingHours),
      },
      garageCapacity: {
        upsert: vi.fn().mockResolvedValue({ slotIntervalMins: scheduleInput.slotIntervalMins }),
      },
    };
    const transaction = vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx));
    const app = createBackendApp({ $transaction: transaction } as unknown as PrismaClient);
    const token = tokenFor('GARAGE', garageBranchId);

    const response = await request(app)
      .put(`/api/v1/garages/me/${garageBranchId}/schedule`)
      .set('Authorization', `Bearer ${token}`)
      .send(scheduleInput);

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      workingHours: scheduleInput.workingHours,
      slotIntervalMins: 45,
    });
    expect(tx.garageWorkingHour.upsert).toHaveBeenCalledTimes(7);
    expect(tx.garageCapacity.upsert).toHaveBeenCalledWith({
      where: { garageBranchId },
      update: { slotIntervalMins: 45 },
      create: { garageBranchId, slotIntervalMins: 45 },
    });

    const forbidden = await request(app)
      .put('/api/v1/garages/me/33333333-3333-4333-8333-333333333333/schedule')
      .set('Authorization', `Bearer ${token}`)
      .send(scheduleInput);
    expect(forbidden.status).toBe(403);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('saves a showroom schedule for a manager-owned branch', async () => {
    const tx = {
      showroomBranch: { findFirst: vi.fn().mockResolvedValue({ id: showroomBranchId }) },
      showroomWorkingHour: {
        upsert: vi.fn().mockImplementation(({ create }) => Promise.resolve(create)),
        findMany: vi.fn().mockResolvedValue(scheduleInput.workingHours),
      },
      showroomCapacity: {
        upsert: vi.fn().mockResolvedValue({ slotIntervalMins: scheduleInput.slotIntervalMins }),
      },
    };
    const app = createBackendApp({
      $transaction: vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient);
    const token = tokenFor('MANAGER', showroomBranchId);

    const response = await request(app)
      .put(`/api/v1/showrooms/branches/${showroomBranchId}/schedule`)
      .set('Authorization', `Bearer ${token}`)
      .send(scheduleInput);

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      workingHours: scheduleInput.workingHours,
      slotIntervalMins: 45,
    });
    expect(tx.showroomWorkingHour.upsert).toHaveBeenCalledTimes(7);
  });

  it('persists garage booking capacity for an owned branch', async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: garageBranchId });
    const upsert = vi.fn().mockResolvedValue({ garageBranchId, slotsPerWindow: 4 });
    const app = createBackendApp({
      garageBranch: { findFirst },
      garageCapacity: { upsert },
    } as unknown as PrismaClient);
    const token = tokenFor('GARAGE', garageBranchId);
    const endpoint = `/api/v1/garages/me/${garageBranchId}/capacity`;

    const response = await request(app)
      .patch(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({ slotsPerWindow: 4 });

    expect(response.status).toBe(200);
    expect(response.body.data.capacity).toMatchObject({ slotsPerWindow: 4 });
    expect(upsert).toHaveBeenCalledWith({
      where: { garageBranchId },
      update: { slotsPerWindow: 4 },
      create: { garageBranchId, slotsPerWindow: 4 },
    });

    const invalid = await request(app)
      .patch(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({ slotsPerWindow: 0 });
    expect(invalid.status).toBe(400);

    const forbidden = await request(app)
      .patch('/api/v1/garages/me/33333333-3333-4333-8333-333333333333/capacity')
      .set('Authorization', `Bearer ${token}`)
      .send({ slotsPerWindow: 4 });
    expect(forbidden.status).toBe(403);
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('updates showroom capacity without overwriting omitted bay count', async () => {
    const upsert = vi.fn().mockResolvedValue({ showroomBranchId, slotsPerWindow: 5, bayCount: 6 });
    const app = createBackendApp({
      showroomBranch: { findFirst: vi.fn().mockResolvedValue({ id: showroomBranchId }) },
      showroomCapacity: { upsert },
    } as unknown as PrismaClient);
    const token = tokenFor('MANAGER', showroomBranchId);
    const endpoint = `/api/v1/showrooms/branches/${showroomBranchId}/capacity`;

    const response = await request(app)
      .patch(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({ slotsPerWindow: 5 });

    expect(response.status).toBe(200);
    expect(upsert).toHaveBeenCalledWith({
      where: { showroomBranchId },
      update: { slotsPerWindow: 5 },
      create: { showroomBranchId, slotsPerWindow: 5 },
    });
  });

  it('persists supervisor activation on the manager branch and rejects a different branch', async () => {
    const supervisorId = '33333333-3333-4333-8333-333333333333';
    const supervisor = { id: supervisorId, showroomBranchId, active: false };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const app = createBackendApp({
      showroomBranch: { findFirst: vi.fn().mockResolvedValue({ id: showroomBranchId }) },
      showroomSupervisor: {
        updateMany,
        findFirst: vi.fn().mockResolvedValue(supervisor),
      },
    } as unknown as PrismaClient);
    const token = tokenFor('MANAGER', showroomBranchId);
    const endpoint = `/api/v1/showrooms/branches/${showroomBranchId}/supervisors/${supervisorId}`;

    const response = await request(app)
      .patch(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({ active: false });

    expect(response.status).toBe(200);
    expect(response.body.data.supervisor).toEqual(supervisor);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: supervisorId, showroomBranchId, deletedAt: null },
      data: { active: false },
    });

    const forbidden = await request(app)
      .patch(`/api/v1/showrooms/branches/${garageBranchId}/supervisors/${supervisorId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ active: true });
    expect(forbidden.status).toBe(403);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('persists temporary garage pauses for an owned branch', async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: garageBranchId });
    const update = vi.fn().mockResolvedValue({ id: garageBranchId, temporaryPause: true });
    const app = createBackendApp({
      garageBranch: { findFirst, update },
    } as unknown as PrismaClient);
    const token = tokenFor('GARAGE', garageBranchId);

    const response = await request(app)
      .patch(`/api/v1/garages/me/${garageBranchId}/temporary-pause`)
      .set('Authorization', `Bearer ${token}`)
      .send({ temporaryPause: true });

    expect(response.status).toBe(200);
    expect(response.body.data.branch.temporaryPause).toBe(true);
    expect(update).toHaveBeenCalledWith({
      where: { id: garageBranchId },
      data: { temporaryPause: true },
    });
  });

  it('persists admin showroom call-only mode and audit entry', async () => {
    const branch = { id: showroomBranchId, name: 'Central Showroom', isCallOnly: false };
    const updated = { ...branch, isCallOnly: true };
    const update = vi.fn().mockResolvedValue(updated);
    const auditCreate = vi.fn().mockResolvedValue({});
    const app = createBackendApp({
      showroomBranch: {
        findFirst: vi.fn().mockResolvedValue(branch),
        update,
      },
      auditLog: { create: auditCreate },
    } as unknown as PrismaClient);
    const token = tokenFor('ADMIN', showroomBranchId);

    const response = await request(app)
      .patch(`/api/v1/admin/showrooms/${showroomBranchId}/call-only`)
      .set('Authorization', `Bearer ${token}`)
      .send({ isCallOnly: true });

    expect(response.status).toBe(200);
    expect(response.body.data.branch.isCallOnly).toBe(true);
    expect(update).toHaveBeenCalledWith({
      where: { id: showroomBranchId },
      data: { isCallOnly: true },
    });
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'Showroom Call-Only Status Updated',
        previousValue: 'false',
        updatedValue: 'true',
      }),
    });
  });

  it('persists admin garage call-only mode', async () => {
    const branch = { id: garageBranchId, name: 'West Garage', isCallOnly: false };
    const updated = { ...branch, isCallOnly: true };
    const update = vi.fn().mockResolvedValue(updated);
    const auditCreate = vi.fn().mockResolvedValue({});
    const app = createBackendApp({
      garageBranch: {
        findFirst: vi.fn().mockResolvedValue(branch),
        update,
      },
      auditLog: { create: auditCreate },
    } as unknown as PrismaClient);
    const token = tokenFor('ADMIN', garageBranchId);

    const response = await request(app)
      .patch(`/api/v1/admin/garages/${garageBranchId}/call-only`)
      .set('Authorization', `Bearer ${token}`)
      .send({ isCallOnly: true });

    expect(response.status).toBe(200);
    expect(response.body.data.branch.isCallOnly).toBe(true);
    expect(update).toHaveBeenCalledWith({
      where: { id: garageBranchId },
      data: { isCallOnly: true },
    });
  });

  it('creates a garage mechanic only when the owned branch is active', async () => {
    const mechanic = {
      id: '33333333-3333-4333-8333-333333333333',
      garageBranchId,
      name: 'Ravi',
      phone: '+919876543210',
      status: 'AVAILABLE',
      skills: [{ skillName: 'General Service' }],
    };
    const create = vi.fn().mockResolvedValue(mechanic);
    const app = createBackendApp({
      garageBranch: { findFirst: vi.fn().mockResolvedValue({ id: garageBranchId }) },
      garageMechanic: { create },
    } as unknown as PrismaClient);
    const token = tokenFor('GARAGE', garageBranchId);

    const response = await request(app)
      .post('/api/v1/garages/me/mechanics')
      .set('Authorization', `Bearer ${token}`)
      .send({
        garageBranchId,
        name: 'Ravi',
        phone: '+919876543210',
        skills: ['General Service'],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.mechanic).toEqual(mechanic);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ garageBranchId }) })
    );
  });

  it('creates a showroom mechanic for an active supervisor branch', async () => {
    const mechanic = {
      id: '33333333-3333-4333-8333-333333333333',
      showroomBranchId,
      name: 'Karthik',
      phone: '+919876543210',
      specialty: 'General Service',
      status: 'AVAILABLE',
    };
    const create = vi.fn().mockResolvedValue(mechanic);
    const app = createBackendApp({
      showroomBranch: { findFirst: vi.fn().mockResolvedValue({ id: showroomBranchId }) },
      showroomMechanic: { create },
    } as unknown as PrismaClient);
    const token = tokenFor('SUPERVISOR', showroomBranchId);

    const response = await request(app)
      .post(`/api/v1/showrooms/branches/${showroomBranchId}/mechanics`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Karthik', phone: '+919876543210', specialty: 'General Service' });

    expect(response.status).toBe(201);
    expect(response.body.data.mechanic).toEqual(mechanic);
    expect(create).toHaveBeenCalledWith({
      data: {
        code: 'BKS-MEC-0001',
        showroomBranchId,
        name: 'Karthik',
        phone: '+919876543210',
        specialty: 'General Service',
        status: 'AVAILABLE',
      },
    });
  });

  it('updates only a mechanic belonging to the authorized garage branch', async () => {
    const mechanicId = '33333333-3333-4333-8333-333333333333';
    const mechanic = { id: mechanicId, garageBranchId, name: 'Ravi', status: 'BUSY', skills: [] };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const findFirst = vi.fn().mockResolvedValue(mechanic);
    const app = createBackendApp({
      garageMechanic: { updateMany, findFirst },
    } as unknown as PrismaClient);
    const token = tokenFor('GARAGE', garageBranchId);
    const endpoint = `/api/v1/garages/me/${garageBranchId}/mechanics/${mechanicId}`;

    const response = await request(app)
      .patch(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'BUSY' });

    expect(response.status).toBe(200);
    expect(response.body.data.mechanic).toEqual(mechanic);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: mechanicId, garageBranchId, deletedAt: null },
      data: { status: 'BUSY' },
    });

    const forbidden = await request(app)
      .patch(`/api/v1/garages/me/${showroomBranchId}/mechanics/${mechanicId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'AVAILABLE' });
    expect(forbidden.status).toBe(403);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('updates showroom mechanic profile for an authorized supervisor branch', async () => {
    const mechanicId = '33333333-3333-4333-8333-333333333333';
    const mechanic = { id: mechanicId, showroomBranchId, name: 'Karthik', status: 'AVAILABLE' };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const findFirst = vi.fn().mockResolvedValue(mechanic);
    const app = createBackendApp({
      showroomMechanic: { updateMany, findFirst },
    } as unknown as PrismaClient);
    const token = tokenFor('SUPERVISOR', showroomBranchId);
    const endpoint = `/api/v1/showrooms/branches/${showroomBranchId}/mechanics/${mechanicId}`;

    const response = await request(app)
      .patch(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Karthik' });

    expect(response.status).toBe(200);
    expect(response.body.data.mechanic).toEqual(mechanic);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: mechanicId, showroomBranchId, deletedAt: null },
      data: { name: 'Karthik' },
    });
  });

  it('creates a validated garage service and rejects invalid catalog values', async () => {
    const service = {
      id: '33333333-3333-4333-8333-333333333333',
      garageBranchId,
      name: 'General Service',
      category: 'Maintenance',
      basePriceInr: 750,
      durationMins: 90,
      isActive: true,
    };
    const findFirst = vi.fn().mockResolvedValue({ id: garageBranchId });
    const create = vi.fn().mockResolvedValue(service);
    const app = createBackendApp({
      garageBranch: { findFirst },
      garageService: { create },
    } as unknown as PrismaClient);
    const token = tokenFor('GARAGE', garageBranchId);
    const endpoint = `/api/v1/garages/me/${garageBranchId}/services`;

    const response = await request(app)
      .post(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: ' General Service ',
        category: ' Maintenance ',
        basePriceInr: 750,
        durationMins: 90,
      });

    expect(response.status).toBe(201);
    expect(response.body.data.service).toEqual(service);
    expect(create).toHaveBeenCalledWith({
      data: {
        garageBranchId,
        name: 'General Service',
        category: 'Maintenance',
        basePriceInr: 750,
        durationMins: 90,
      },
    });

    const invalid = await request(app)
      .post(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Invalid price',
        category: 'Maintenance',
        basePriceInr: -1,
        durationMins: 90,
      });
    expect(invalid.status).toBe(400);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('updates and deactivates only a garage service in the authorized branch', async () => {
    const serviceId = '33333333-3333-4333-8333-333333333333';
    const service = {
      id: serviceId,
      garageBranchId,
      name: 'General Service',
      category: 'Maintenance',
      basePriceInr: 750,
      durationMins: 90,
      isActive: false,
    };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const findFirst = vi.fn().mockResolvedValue(service);
    const app = createBackendApp({
      garageService: { updateMany, findFirst },
    } as unknown as PrismaClient);
    const token = tokenFor('GARAGE', garageBranchId);
    const endpoint = `/api/v1/garages/me/${garageBranchId}/services/${serviceId}`;

    const response = await request(app)
      .patch(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({ isActive: false });

    expect(response.status).toBe(200);
    expect(response.body.data.service).toEqual(service);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: serviceId, garageBranchId },
      data: { isActive: false },
    });

    const forbidden = await request(app)
      .patch('/api/v1/garages/me/44444444-4444-4444-8444-444444444444/services/33333333-3333-4333-8333-333333333333')
      .set('Authorization', `Bearer ${token}`)
      .send({ isActive: true });
    expect(forbidden.status).toBe(403);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it('supports showroom service creation and updates for a manager branch', async () => {
    const serviceId = '33333333-3333-4333-8333-333333333333';
    const service = {
      id: serviceId,
      showroomBranchId,
      name: 'Brake Inspection',
      category: 'Inspection',
      basePriceInr: 500,
      durationMins: 45,
      isActive: true,
    };
    const findBranch = vi.fn().mockResolvedValue({ id: showroomBranchId });
    const create = vi.fn().mockResolvedValue(service);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const findService = vi.fn().mockResolvedValue(service);
    const app = createBackendApp({
      showroomBranch: { findFirst: findBranch },
      showroomService: { create, updateMany, findFirst: findService },
    } as unknown as PrismaClient);
    const token = tokenFor('MANAGER', showroomBranchId);
    const endpoint = `/api/v1/showrooms/branches/${showroomBranchId}/services`;

    const created = await request(app)
      .post(endpoint)
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: service.name,
        category: service.category,
        basePriceInr: service.basePriceInr,
        durationMins: service.durationMins,
      });
    expect(created.status).toBe(201);
    expect(created.body.data.service).toEqual(service);

    const updated = await request(app)
      .patch(`${endpoint}/${serviceId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ basePriceInr: 550 });
    expect(updated.status).toBe(200);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: serviceId, showroomBranchId },
      data: { basePriceInr: 550 },
    });
  });
});
