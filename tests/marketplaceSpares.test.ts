import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';
import { ApiRole, signAccessToken } from '../src/common/auth.middleware';

const riderId = '00000000-0000-4000-8000-000000000001';
const garageBranchId = '11111111-1111-4111-8111-111111111111';
const sparePartId = '33333333-3333-4333-8333-333333333333';
const orderId = '44444444-4444-4444-8444-444444444444';
const sellerProfileId = '55555555-5555-4555-8555-555555555555';

function tokenFor(role: ApiRole, branchIds: string[] = []) {
  return signAccessToken({
    sub: riderId,
    sessionId: `spares-${role}`,
    role,
    phone: '+919000000000',
    name: `${role} User`,
    garageBranchIds: role === 'GARAGE' ? branchIds : [],
    showroomBranchIds: role === 'MANAGER' ? branchIds : [],
  });
}

function sparePart(stockQuantity: number) {
  return {
    id: sparePartId,
    sellerProfileId,
    garageBranchId,
    showroomBranchId: null,
    name: 'Brake pads',
    brand: 'Honda',
    category: 'Brakes',
    compatibleModels: ['Activa'],
    priceInr: 750,
    stockQuantity,
    isActive: true,
    stockStatus: stockQuantity > 3 ? 'IN_STOCK' : 'LOW_STOCK',
    area: 'Madhapur',
    imageKey: null,
    seller: { name: 'Seller', phone: '+919000000001', sellerType: 'GARAGE' },
    garageBranch: { id: garageBranchId, name: 'Madhapur Garage', area: 'Madhapur', deletedAt: null },
    showroomBranch: null,
  };
}

describe('marketplace spare inventory and stock holds', () => {
  it('prevents a partner from creating stock for a branch outside its token scope', async () => {
    const create = vi.fn();
    const app = createBackendApp({
      sparePart: { create },
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/marketplace/spares')
      .set('Authorization', `Bearer ${tokenFor('GARAGE', [garageBranchId])}`)
      .send({
        branchId: '22222222-2222-4222-8222-222222222222',
        branchType: 'GARAGE',
        name: 'Brake pads',
        brand: 'Honda',
        category: 'Brakes',
        compatibleModels: ['Activa'],
        priceInr: 750,
        stockQuantity: 5,
      });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('FORBIDDEN_BRANCH_SCOPE');
    expect(create).not.toHaveBeenCalled();
  });

  it('creates a server-priced hold and atomically decrements available stock', async () => {
    const tx = {
      sparePartCheckout: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: 'checkout-id', createdAt: new Date('2026-01-01T00:00:00Z') }),
      },
      sparePart: {
        findMany: vi.fn().mockResolvedValue([sparePart(4)]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      sparePartOrder: {
        create: vi.fn().mockResolvedValue({
          id: orderId,
          code: 'SP-TEST-0001',
          status: 'HOLD_REQUESTED',
          totalInr: 1500,
          items: [{ partName: 'Brake pads', quantity: 2, unitPriceInr: 750 }],
        }),
      },
    };
    const transaction = vi.fn((callback: (client: typeof tx) => unknown) => callback(tx));
    const app = createBackendApp({ $transaction: transaction } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/marketplace/spares/orders')
      .set('Authorization', `Bearer ${tokenFor('RIDER')}`)
      .send({ idempotencyKey: 'hold-request-0001', items: [{ sparePartId, quantity: 2 }] });

    expect(response.status).toBe(201);
    expect(response.body.data.checkout.orders[0]).toMatchObject({
      code: 'SP-TEST-0001',
      totalInr: 1500,
      status: 'HOLD_REQUESTED',
    });
    expect(tx.sparePartOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ totalInr: 1500 }) })
    );
    expect(tx.sparePart.updateMany).toHaveBeenCalledWith({
      where: { id: sparePartId, isActive: true, stockQuantity: { gte: 2 } },
      data: { stockQuantity: { decrement: 2 } },
    });
  });

  it('rejects a hold when current stock is insufficient', async () => {
    const createCheckout = vi.fn();
    const tx = {
      sparePartCheckout: { findUnique: vi.fn().mockResolvedValue(null), create: createCheckout },
      sparePart: { findMany: vi.fn().mockResolvedValue([sparePart(1)]) },
      sparePartOrder: { create: vi.fn() },
    };
    const transaction = vi.fn((callback: (client: typeof tx) => unknown) => callback(tx));
    const app = createBackendApp({ $transaction: transaction } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/marketplace/spares/orders')
      .set('Authorization', `Bearer ${tokenFor('RIDER')}`)
      .send({ idempotencyKey: 'hold-request-0002', items: [{ sparePartId, quantity: 2 }] });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SPARE_STOCK_CHANGED');
    expect(createCheckout).not.toHaveBeenCalled();
  });

  it('replays the original order for a matching idempotency key without reserving stock twice', async () => {
    const tx = {
      sparePartCheckout: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'existing-checkout',
          riderUserId: riderId,
          fingerprint: `${sparePartId}:2`,
          createdAt: new Date('2026-01-01T00:00:00Z'),
          orders: [{
            id: orderId,
            code: 'SP-ORIGINAL',
            status: 'HOLD_REQUESTED',
            totalInr: 1500,
            items: [{ partName: 'Brake pads', quantity: 2, unitPriceInr: 750 }],
          }],
        }),
        create: vi.fn(),
      },
      sparePart: { findMany: vi.fn(), updateMany: vi.fn() },
      sparePartOrder: { create: vi.fn() },
    };
    const transaction = vi.fn((callback: (client: typeof tx) => unknown) => callback(tx));
    const app = createBackendApp({ $transaction: transaction } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/marketplace/spares/orders')
      .set('Authorization', `Bearer ${tokenFor('RIDER')}`)
      .send({ idempotencyKey: 'hold-request-0001', items: [{ sparePartId, quantity: 2 }] });

    expect(response.status).toBe(201);
    expect(response.body.data.checkout.orders[0].code).toBe('SP-ORIGINAL');
    expect(tx.sparePartCheckout.create).not.toHaveBeenCalled();
    expect(tx.sparePartOrder.create).not.toHaveBeenCalled();
    expect(tx.sparePart.updateMany).not.toHaveBeenCalled();
  });

  it('releases reserved stock when a partner declines a hold', async () => {
    const order = {
      id: orderId,
      garageBranchId,
      showroomBranchId: null,
      status: 'HOLD_REQUESTED',
      items: [{ sparePartId, quantity: 2 }],
    };
    const tx = {
      sparePartOrder: {
        findUnique: vi.fn().mockResolvedValue(order),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({ ...order, status: 'DECLINED' }),
      },
      sparePart: { update: vi.fn().mockResolvedValue({}) },
    };
    const transaction = vi.fn((callback: (client: typeof tx) => unknown) => callback(tx));
    const app = createBackendApp({ $transaction: transaction } as unknown as PrismaClient);

    const response = await request(app)
      .patch(`/api/v1/marketplace/spares/orders/${orderId}`)
      .set('Authorization', `Bearer ${tokenFor('GARAGE', [garageBranchId])}`)
      .send({ status: 'DECLINED' });

    expect(response.status).toBe(200);
    expect(tx.sparePart.update).toHaveBeenCalledWith({
      where: { id: sparePartId },
      data: { stockQuantity: { increment: 2 } },
    });
  });
});
