import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createBackendApp } from '../src/app';
import { ApiRole, signAccessToken } from '../src/common/auth.middleware';

function tokenFor(role: ApiRole, extras?: { garageBranchIds?: string[]; showroomBranchIds?: string[] }) {
  return signAccessToken({
    sub: `00000000-0000-4000-8000-000000000001`,
    sessionId: `sess-${role}`,
    role,
    phone: '+919000000000',
    name: `${role} User`,
    garageBranchIds: extras?.garageBranchIds ?? [],
    showroomBranchIds: extras?.showroomBranchIds ?? [],
  });
}

describe('Strict RBAC & Branch Scope Isolation across all 5 Roles', () => {
  const mockPrisma = {
    riderProfile: { count: async () => 12 },
    garageBranch: { findMany: async () => [] },
    showroomBranch: { findMany: async () => [] },
    sosRequest: { findMany: async () => [], count: async () => 0, groupBy: async () => [] },
    serviceBooking: {
      count: async () => 5,
      findUnique: async () => ({
        id: 'bk-1',
        showroomBranchId: '99999999-9999-4999-8999-999999999999',
      }),
    },
    refund: { findMany: async () => [] },
    complaint: { findMany: async () => [] },
    subscriptionPlan: { findMany: async () => [] },
    systemSetting: { findMany: async () => [] },
    auditLog: { findMany: async () => [] },
    announcement: { findMany: async () => [] },
    marketplaceListing: { findMany: async () => [] },
  } as unknown as PrismaClient;

  const app = createBackendApp(mockPrisma);

  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app).get('/api/v1/admin/overview');
    expect(res.status).toBe(401);
  });

  it('blocks non-admin roles from Admin overview, verification, refunds, and AI BI', async () => {
    for (const role of ['RIDER', 'GARAGE', 'MANAGER', 'SUPERVISOR'] as ApiRole[]) {
      const tok = tokenFor(role);
      const ov = await request(app).get('/api/v1/admin/overview').set('Authorization', `Bearer ${tok}`);
      expect(ov.status).toBe(403);

      const ref = await request(app)
        .patch('/api/v1/admin/refunds/11111111-1111-4111-8111-111111111111')
        .set('Authorization', `Bearer ${tok}`)
        .send({ status: 'PROCESSED' });
      expect(ref.status).toBe(403);

      const bi = await request(app)
        .post('/api/v1/ai/admin-assistant/query')
        .set('Authorization', `Bearer ${tok}`)
        .send({ question: 'Show KPIs' });
      expect(bi.status).toBe(403);
    }

    const adminTok = tokenFor('ADMIN');
    const adminOk = await request(app).get('/api/v1/admin/overview').set('Authorization', `Bearer ${adminTok}`);
    expect(adminOk.status).toBe(200);
    expect(adminOk.body.data.kpis.ridersCount).toBe(12);
  });

  it('enforces branch ownership isolation for Garages and Showroom Managers', async () => {
    const garageTok = tokenFor('GARAGE', { garageBranchIds: ['11111111-1111-4111-8111-111111111111'] });
    const crossGarageToggle = await request(app)
      .patch('/api/v1/garages/me/88888888-8888-4888-8888-888888888888/sos-toggle')
      .set('Authorization', `Bearer ${garageTok}`);
    expect(crossGarageToggle.status).toBe(403);
    expect(crossGarageToggle.body.error.code).toBe('FORBIDDEN_BRANCH_SCOPE');

    const managerTok = tokenFor('MANAGER', { showroomBranchIds: ['22222222-2222-4222-8222-222222222222'] });
    const crossBranchAssign = await request(app)
      .patch('/api/v1/bookings/bk-1/assign-supervisor')
      .set('Authorization', `Bearer ${managerTok}`)
      .send({ supervisorId: '33333333-3333-4333-8333-333333333333' });
    expect(crossBranchAssign.status).toBe(403);
    expect(crossBranchAssign.body.error.code).toBe('FORBIDDEN_BRANCH');
  });

  it('rejects assigning an inactive supervisor to a showroom booking', async () => {
    const update = vi.fn();
    const app = createBackendApp({
      serviceBooking: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'bk-1',
          showroomBranchId: '22222222-2222-4222-8222-222222222222',
        }),
        update,
      },
      showroomSupervisor: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient);
    const managerTok = tokenFor('MANAGER', {
      showroomBranchIds: ['22222222-2222-4222-8222-222222222222'],
    });

    const response = await request(app)
      .patch('/api/v1/bookings/bk-1/assign-supervisor')
      .set('Authorization', `Bearer ${managerTok}`)
      .send({ supervisorId: '33333333-3333-4333-8333-333333333333' });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SUPERVISOR_NOT_AVAILABLE');
    expect(update).not.toHaveBeenCalled();
  });
});
