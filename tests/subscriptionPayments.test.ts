import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const paymentGateway = vi.hoisted(() => ({
  createRazorpayOrder: vi.fn(),
  fetchRazorpayPayment: vi.fn(),
  verifyRazorpayPaymentSignature: vi.fn(),
  verifyRazorpayWebhookSignature: vi.fn(),
}));

vi.mock('../src/integrations/razorpay.service', () => paymentGateway);

import { createBackendApp } from '../src/app';
import { ApiRole, signAccessToken } from '../src/common/auth.middleware';
import { env } from '../src/config/env';

const userId = '11111111-1111-4111-8111-111111111111';
const branchId = '22222222-2222-4222-8222-222222222222';
const supervisorId = '33333333-3333-4333-8333-333333333333';
const paymentId = '44444444-4444-4444-8444-444444444444';
const idempotencyKey = 'subscription-purchase-00000001';

function tokenFor(
  role: ApiRole,
  garageBranchIds: string[] = [],
  showroomBranchIds: string[] = []
) {
  return signAccessToken({
    sub: userId,
    sessionId: `sess-${role}`,
    role,
    phone: '+919000000000',
    name: `${role} User`,
    garageBranchIds,
    showroomBranchIds,
  });
}

describe('subscription payment checkout and activation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.RAZORPAY_KEY_ID = 'rzp_test_public_key';
    env.PAYMENT_TEST_MODE = 'false';
    env.NODE_ENV = 'test';
  });

  it('simulates and activates a subscription without Razorpay in payment test mode, including production deployments', async () => {
    env.PAYMENT_TEST_MODE = 'true';
    env.NODE_ENV = 'production';

    const payment = {
      id: paymentId,
      userId,
      purpose: 'SUBSCRIPTION',
      referenceId: branchId,
      subscriptionPlanCode: 'GARAGE_STD_499_MO',
      amountInr: 499,
      currency: 'INR',
      status: 'CAPTURED',
      razorpayOrderId: `test_order_${idempotencyKey}`,
      razorpayPaymentId: `test_payment_${idempotencyKey}`,
    };
    const createPayment = vi.fn().mockResolvedValue(payment);
    const createSubscription = vi.fn().mockResolvedValue({ id: 'subscription-test' });
    const createTransaction = vi.fn().mockResolvedValue({ id: 'invoice-test' });
    const plan = {
      id: 'plan-garage-monthly',
      code: 'GARAGE_STD_499_MO',
      ownerType: 'GARAGE_BRANCH',
      cadence: 'MONTHLY',
      priceInr: 499,
      isActive: true,
    };
    const app = createBackendApp({
      payment: { findUnique: vi.fn().mockResolvedValue(null) },
      subscriptionPlan: {
        findUnique: vi.fn().mockResolvedValue(plan),
      },
      garageBranch: { findFirst: vi.fn().mockResolvedValue({ id: branchId }) },
      $transaction: vi.fn((callback: (tx: unknown) => unknown) =>
        callback({
          payment: { create: createPayment },
          subscriptionPlan: { findUnique: vi.fn().mockResolvedValue(plan) },
          garageBranch: { findFirst: vi.fn().mockResolvedValue({ id: branchId }) },
          subscription: {
            findFirst: vi.fn().mockResolvedValue(null),
            create: createSubscription,
          },
          subscriptionTransaction: { create: createTransaction },
        })
      ),
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/payments/orders')
      .set('Authorization', `Bearer ${tokenFor('GARAGE', [branchId])}`)
      .send({
        purpose: 'SUBSCRIPTION',
        referenceId: branchId,
        planCode: 'GARAGE_STD_499_MO',
        idempotencyKey,
      });

    expect(response.status).toBe(201);
    expect(response.body.data.payment.status).toBe('CAPTURED');
    expect(response.body.data.razorpayOrder.keyId).toBe('test_mode');
    expect(createSubscription).toHaveBeenCalled();
    expect(createTransaction).toHaveBeenCalled();
    expect(paymentGateway.createRazorpayOrder).not.toHaveBeenCalled();
  });

  it('creates a server-priced order and persists the exact selected plan', async () => {
    const payment = {
      id: paymentId,
      userId,
      purpose: 'SUBSCRIPTION',
      referenceId: branchId,
      subscriptionPlanCode: 'GARAGE_STD_499_MO',
      amountInr: 499,
      currency: 'INR',
      status: 'CREATED',
      razorpayOrderId: 'order_sub_123',
    };
    const createPayment = vi.fn().mockResolvedValue(payment);
    const app = createBackendApp({
      payment: { findUnique: vi.fn().mockResolvedValue(null), create: createPayment },
      subscriptionPlan: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'plan-garage-monthly',
          code: 'GARAGE_STD_499_MO',
          ownerType: 'GARAGE_BRANCH',
          cadence: 'MONTHLY',
          priceInr: 499,
          isActive: true,
        }),
      },
      garageBranch: { findFirst: vi.fn().mockResolvedValue({ id: branchId }) },
    } as unknown as PrismaClient);
    paymentGateway.createRazorpayOrder.mockResolvedValue({
      orderId: 'order_sub_123',
      amountPaise: 49900,
      currency: 'INR',
      keyId: 'rzp_test_public_key',
    });

    const response = await request(app)
      .post('/api/v1/payments/orders')
      .set('Authorization', `Bearer ${tokenFor('GARAGE', [branchId])}`)
      .send({
        purpose: 'SUBSCRIPTION',
        referenceId: branchId,
        planCode: 'GARAGE_STD_499_MO',
        idempotencyKey,
      });

    expect(response.status).toBe(201);
    expect(response.body.data.payment).toMatchObject({
      amountInr: 499,
      subscriptionPlanCode: 'GARAGE_STD_499_MO',
    });
    expect(createPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          subscriptionPlanCode: 'GARAGE_STD_499_MO',
          amountInr: 499,
        }),
      })
    );
    expect(paymentGateway.createRazorpayOrder).toHaveBeenCalledWith(
      expect.objectContaining({ amountInr: 499 })
    );
  });

  it('rejects a showroom plan when the buyer has a garage role', async () => {
    const paymentBase = { findUnique: vi.fn().mockResolvedValue(null) };
    const planLookup = vi.fn().mockResolvedValue({
      id: 'plan-showroom',
      code: 'SHOWROOM_BRANCH_4999_MO',
      ownerType: 'SHOWROOM_BRANCH',
      cadence: 'MONTHLY',
      priceInr: 4999,
      isActive: true,
    });
    const app = createBackendApp({
      payment: paymentBase,
      subscriptionPlan: { findUnique: planLookup },
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/payments/orders')
      .set('Authorization', `Bearer ${tokenFor('GARAGE', [])}`)
      .send({
        purpose: 'SUBSCRIPTION',
        referenceId: branchId,
        planCode: 'SHOWROOM_BRANCH_4999_MO',
        idempotencyKey,
      });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('FORBIDDEN_ROLE');
    expect(paymentGateway.createRazorpayOrder).not.toHaveBeenCalled();
  });

  it('rejects a garage plan purchase when the branch is outside the authenticated scope', async () => {
    const app = createBackendApp({
      payment: { findUnique: vi.fn().mockResolvedValue(null) },
      subscriptionPlan: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'plan-garage-monthly',
          code: 'GARAGE_STD_499_MO',
          ownerType: 'GARAGE_BRANCH',
          cadence: 'MONTHLY',
          priceInr: 499,
          isActive: true,
        }),
      },
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/payments/orders')
      .set('Authorization', `Bearer ${tokenFor('GARAGE', [])}`)
      .send({
        purpose: 'SUBSCRIPTION',
        referenceId: branchId,
        planCode: 'GARAGE_STD_499_MO',
        idempotencyKey,
      });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('FORBIDDEN_BRANCH_SCOPE');
    expect(paymentGateway.createRazorpayOrder).not.toHaveBeenCalled();
  });

  it('allows a showroom manager to buy a license only for an extra seat in their branch', async () => {
    const findSupervisor = vi.fn().mockResolvedValue({
      id: supervisorId,
      showroomBranch: { id: branchId, deletedAt: null },
    });
    const app = createBackendApp({
      payment: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({
          id: paymentId,
          userId,
          purpose: 'SUBSCRIPTION',
          referenceId: supervisorId,
          subscriptionPlanCode: 'EXTRA_SUPERVISOR_500_MO',
          amountInr: 500,
          currency: 'INR',
          status: 'CREATED',
          razorpayOrderId: 'order_extra_sup_1',
        }),
      },
      subscriptionPlan: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'plan-extra-monthly',
          code: 'EXTRA_SUPERVISOR_500_MO',
          ownerType: 'EXTRA_SUPERVISOR',
          cadence: 'MONTHLY',
          priceInr: 500,
          isActive: true,
        }),
      },
      showroomSupervisor: { findFirst: findSupervisor },
    } as unknown as PrismaClient);
    paymentGateway.createRazorpayOrder.mockResolvedValue({
      orderId: 'order_extra_sup_1',
      amountPaise: 50000,
      currency: 'INR',
      keyId: 'rzp_test_public_key',
    });

    const response = await request(app)
      .post('/api/v1/payments/orders')
      .set('Authorization', `Bearer ${tokenFor('MANAGER', [], [branchId])}`)
      .send({
        purpose: 'SUBSCRIPTION',
        referenceId: supervisorId,
        planCode: 'EXTRA_SUPERVISOR_500_MO',
        idempotencyKey,
      });

    expect(response.status).toBe(201);
    expect(response.body.data.payment).toMatchObject({
      referenceId: supervisorId,
      amountInr: 500,
    });
    expect(findSupervisor).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: supervisorId, deletedAt: null, isExtraSeat: true },
      })
    );
  });

  it('activates the plan saved on the payment rather than looking it up by colliding price', async () => {
    const payment = {
      id: paymentId,
      userId,
      purpose: 'SUBSCRIPTION',
      referenceId: branchId,
      subscriptionPlanCode: 'GARAGE_STD_499_MO',
      amountInr: 499,
      currency: 'INR',
      status: 'CREATED',
      razorpayOrderId: 'order_sub_expected',
    };
    const updatePayment = vi.fn().mockResolvedValue({ ...payment, status: 'CAPTURED' });
    const findPlan = vi.fn().mockResolvedValue({
      id: 'plan-garage-monthly',
      code: 'GARAGE_STD_499_MO',
      ownerType: 'GARAGE_BRANCH',
      cadence: 'MONTHLY',
      priceInr: 499,
    });
    const findCurrentSubscription = vi.fn().mockResolvedValue(null);
    const createSubscription = vi.fn().mockResolvedValue({ id: 'subscription-1' });
    const createTransaction = vi.fn().mockResolvedValue({ id: 'invoice-1' });
    const app = createBackendApp({
      payment: { findUnique: vi.fn().mockResolvedValue(payment) },
      $transaction: vi.fn(
        (callback: (tx: unknown) => unknown) =>
          callback({
            payment: { update: updatePayment },
            subscriptionPlan: { findUnique: findPlan },
            garageBranch: { findFirst: vi.fn().mockResolvedValue({ id: branchId }) },
            subscription: {
              findFirst: findCurrentSubscription,
              create: createSubscription,
            },
            subscriptionTransaction: { create: createTransaction },
          })
      ),
    } as unknown as PrismaClient);
    paymentGateway.verifyRazorpayPaymentSignature.mockReturnValue(true);
    paymentGateway.fetchRazorpayPayment.mockResolvedValue({
      id: 'pay_sub_123',
      order_id: 'order_sub_expected',
      amount: 49900,
      currency: 'INR',
      status: 'captured',
    });

    const response = await request(app)
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${tokenFor('GARAGE', [branchId])}`)
      .send({
        paymentId,
        razorpayOrderId: 'order_sub_expected',
        razorpayPaymentId: 'pay_sub_123',
        razorpaySignature: 'valid-signature',
      });

    expect(response.status).toBe(200);
    expect(findPlan).toHaveBeenCalledWith({ where: { code: 'GARAGE_STD_499_MO' } });
    expect(findPlan).not.toHaveBeenCalledWith({ where: { priceInr: 499 } });
    expect(findCurrentSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ garageBranchId: branchId }),
      })
    );
    expect(createSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          planId: 'plan-garage-monthly',
          garageBranchId: branchId,
          status: 'ACTIVE',
        }),
      })
    );
    expect(createTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoiceCode: `SUB-${paymentId}`,
          amountInr: 499,
          status: 'PAID',
        }),
      })
    );
  });

  it('extends the current plan on a successful manual renewal', async () => {
    const payment = {
      id: paymentId,
      userId,
      purpose: 'SUBSCRIPTION',
      referenceId: branchId,
      subscriptionPlanCode: 'GARAGE_STD_499_MO',
      amountInr: 499,
      currency: 'INR',
      status: 'CREATED',
      razorpayOrderId: 'order_sub_expected',
    };
    const currentSubscription = {
      id: 'subscription-existing',
      planId: 'plan-garage-monthly',
      renewalDate: new Date('2030-01-01T00:00:00.000Z'),
    };
    const updateSubscription = vi.fn().mockResolvedValue(currentSubscription);
    const createSubscription = vi.fn();
    const app = createBackendApp({
      payment: { findUnique: vi.fn().mockResolvedValue(payment) },
      $transaction: vi.fn((callback: (tx: unknown) => unknown) =>
        callback({
          payment: { update: vi.fn().mockResolvedValue({ ...payment, status: 'CAPTURED' }) },
          subscriptionPlan: {
            findUnique: vi.fn().mockResolvedValue({
              id: 'plan-garage-monthly',
              code: 'GARAGE_STD_499_MO',
              ownerType: 'GARAGE_BRANCH',
              cadence: 'MONTHLY',
              priceInr: 499,
            }),
          },
          garageBranch: { findFirst: vi.fn().mockResolvedValue({ id: branchId }) },
          subscription: {
            findFirst: vi.fn().mockResolvedValue(currentSubscription),
            update: updateSubscription,
            create: createSubscription,
          },
          subscriptionTransaction: { create: vi.fn().mockResolvedValue({ id: 'invoice-2' }) },
        })
      ),
    } as unknown as PrismaClient);
    paymentGateway.verifyRazorpayPaymentSignature.mockReturnValue(true);
    paymentGateway.fetchRazorpayPayment.mockResolvedValue({
      id: 'pay_sub_renewal',
      order_id: 'order_sub_expected',
      amount: 49900,
      currency: 'INR',
      status: 'captured',
    });

    const response = await request(app)
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${tokenFor('GARAGE', [branchId])}`)
      .send({
        paymentId,
        razorpayOrderId: 'order_sub_expected',
        razorpayPaymentId: 'pay_sub_renewal',
        razorpaySignature: 'valid-signature',
      });

    expect(response.status).toBe(200);
    expect(updateSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: currentSubscription.id },
        data: expect.objectContaining({ status: 'ACTIVE' }),
      })
    );
    expect(createSubscription).not.toHaveBeenCalled();
  });

  it('does not activate a subscription before Razorpay confirms capture', async () => {
    const payment = {
      id: paymentId,
      userId,
      purpose: 'SUBSCRIPTION',
      referenceId: branchId,
      subscriptionPlanCode: 'GARAGE_STD_499_MO',
      amountInr: 499,
      currency: 'INR',
      status: 'CREATED',
      razorpayOrderId: 'order_sub_expected',
    };
    const transaction = vi.fn();
    const app = createBackendApp({
      payment: { findUnique: vi.fn().mockResolvedValue(payment) },
      $transaction: transaction,
    } as unknown as PrismaClient);
    paymentGateway.verifyRazorpayPaymentSignature.mockReturnValue(true);
    paymentGateway.fetchRazorpayPayment.mockResolvedValue({
      id: 'pay_sub_123',
      order_id: 'order_sub_expected',
      amount: 49900,
      currency: 'INR',
      status: 'authorized',
    });

    const response = await request(app)
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${tokenFor('GARAGE', [branchId])}`)
      .send({
        paymentId,
        razorpayOrderId: 'order_sub_expected',
        razorpayPaymentId: 'pay_sub_123',
        razorpaySignature: 'valid-signature',
      });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('PAYMENT_NOT_CAPTURED');
    expect(transaction).not.toHaveBeenCalled();
  });
});
