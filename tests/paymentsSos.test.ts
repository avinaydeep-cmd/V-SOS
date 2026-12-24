import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const paymentGateway = vi.hoisted(() => ({
  createRazorpayOrder: vi.fn(),
  fetchRazorpayPayment: vi.fn(),
  verifyRazorpayPaymentSignature: vi.fn(),
  verifyRazorpayWebhookSignature: vi.fn(),
  issueRazorpayRefund: vi.fn(),
}));

vi.mock('../src/integrations/razorpay.service', () => paymentGateway);

import { createBackendApp } from '../src/app';
import { ApiRole, signAccessToken } from '../src/common/auth.middleware';
import { env } from '../src/config/env';

const userId = '11111111-1111-4111-8111-111111111111';
const paymentId = '22222222-2222-4222-8222-222222222222';
const idempotencyKey = 'sos-99999999-9999-4999-8999-999999999999';

function tokenFor(role: ApiRole = 'RIDER') {
  return signAccessToken({
    sub: userId,
    sessionId: `sess-${role}`,
    role,
    phone: '+919000000000',
    name: `${role} User`,
    garageBranchIds: [],
    showroomBranchIds: [],
  });
}

describe('SOS payment checkout and verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.RAZORPAY_KEY_ID = 'rzp_test_public_key';
    env.PAYMENT_TEST_MODE = 'false';
  });

  it('creates a server-priced SOS order and returns reusable checkout details', async () => {
    const payment = {
      id: paymentId,
      userId,
      purpose: 'SOS_FEE',
      referenceId: idempotencyKey,
      amountInr: 65,
      currency: 'INR',
      status: 'CREATED',
      razorpayOrderId: 'order_sos_123',
    };
    const app = createBackendApp({
      payment: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue(payment),
      },
      riderProfile: { findUnique: vi.fn().mockResolvedValue({ id: 'rider-profile-1' }) },
      sosRequest: { findFirst: vi.fn().mockResolvedValue(null) },
      systemSetting: { findUnique: vi.fn().mockResolvedValue({ value: '65' }) },
    } as unknown as PrismaClient);
    paymentGateway.createRazorpayOrder.mockResolvedValue({
      orderId: 'order_sos_123',
      amountPaise: 6500,
      currency: 'INR',
      keyId: 'rzp_test_public_key',
    });

    const response = await request(app)
      .post('/api/v1/payments/orders')
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({
        purpose: 'SOS_FEE',
        referenceId: idempotencyKey,
        idempotencyKey: `sos-fee-${idempotencyKey}`,
      });

    expect(response.status).toBe(201);
    expect(response.body.data.payment).toMatchObject({ amountInr: 65, status: 'CREATED' });
    expect(response.body.data.razorpayOrder).toMatchObject({
      orderId: 'order_sos_123',
      amountPaise: 6500,
      currency: 'INR',
      keyId: 'rzp_test_public_key',
    });
    expect(paymentGateway.createRazorpayOrder).toHaveBeenCalledWith(
      expect.objectContaining({ amountInr: 65 })
    );
  });

  it('does not allow another user to reuse a payment idempotency key', async () => {
    const app = createBackendApp({
      payment: {
        findUnique: vi.fn().mockResolvedValue({
          id: paymentId,
          userId: '33333333-3333-4333-8333-333333333333',
          purpose: 'SOS_FEE',
          referenceId: idempotencyKey,
          amountInr: 50,
          currency: 'INR',
          status: 'CREATED',
          razorpayOrderId: 'order_sos_123',
        }),
      },
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/payments/orders')
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({
        purpose: 'SOS_FEE',
        referenceId: idempotencyKey,
        idempotencyKey: `sos-fee-${idempotencyKey}`,
      });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(paymentGateway.createRazorpayOrder).not.toHaveBeenCalled();
  });

  it('returns the original Razorpay order when checkout is retried with the same key', async () => {
    const app = createBackendApp({
      payment: {
        findUnique: vi.fn().mockResolvedValue({
          id: paymentId,
          userId,
          purpose: 'SOS_FEE',
          referenceId: idempotencyKey,
          amountInr: 50,
          currency: 'INR',
          status: 'CREATED',
          razorpayOrderId: 'order_sos_retry',
        }),
      },
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/payments/orders')
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({
        purpose: 'SOS_FEE',
        referenceId: idempotencyKey,
        idempotencyKey: `sos-fee-${idempotencyKey}`,
      });

    expect(response.status).toBe(200);
    expect(response.body.data.razorpayOrder).toEqual({
      orderId: 'order_sos_retry',
      amountPaise: 5000,
      currency: 'INR',
      keyId: 'rzp_test_public_key',
    });
    expect(paymentGateway.createRazorpayOrder).not.toHaveBeenCalled();
  });

  it('rejects a payment signature for a different order', async () => {
    const app = createBackendApp({
      payment: {
        findUnique: vi.fn().mockResolvedValue({
          id: paymentId,
          userId,
          purpose: 'SOS_FEE',
          referenceId: idempotencyKey,
          amountInr: 50,
          currency: 'INR',
          status: 'CREATED',
          razorpayOrderId: 'order_expected',
        }),
      },
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({
        paymentId,
        razorpayOrderId: 'order_attacker',
        razorpayPaymentId: 'pay_123',
        razorpaySignature: 'signature',
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('PAYMENT_ORDER_MISMATCH');
    expect(paymentGateway.verifyRazorpayPaymentSignature).not.toHaveBeenCalled();
    expect(paymentGateway.fetchRazorpayPayment).not.toHaveBeenCalled();
  });

  it('captures only a valid payment belonging to the stored Razorpay order', async () => {
    const payment = {
      id: paymentId,
      userId,
      purpose: 'SOS_FEE',
      referenceId: idempotencyKey,
      amountInr: 50,
      currency: 'INR',
      status: 'CREATED',
      razorpayOrderId: 'order_expected',
    };
    const capturedPayment = { ...payment, status: 'CAPTURED', razorpayPaymentId: 'pay_123' };
    const update = vi.fn().mockResolvedValue(capturedPayment);
    const app = createBackendApp({
      payment: { findUnique: vi.fn().mockResolvedValue(payment) },
      $transaction: vi.fn((callback: (tx: { payment: { update: typeof update } }) => unknown) =>
        callback({ payment: { update } })
      ),
    } as unknown as PrismaClient);
    paymentGateway.verifyRazorpayPaymentSignature.mockReturnValue(true);
    paymentGateway.fetchRazorpayPayment.mockResolvedValue({
      id: 'pay_123',
      order_id: 'order_expected',
      amount: 5000,
      currency: 'INR',
      status: 'captured',
    });

    const response = await request(app)
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({
        paymentId,
        razorpayOrderId: 'order_expected',
        razorpayPaymentId: 'pay_123',
        razorpaySignature: 'valid-signature',
      });

    expect(response.status).toBe(200);
    expect(response.body.data.payment.status).toBe('CAPTURED');
    expect(paymentGateway.fetchRazorpayPayment).toHaveBeenCalledWith('pay_123');
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: paymentId },
        data: expect.objectContaining({
          razorpayPaymentId: 'pay_123',
          status: 'CAPTURED',
        }),
      })
    );
  });

  it('does not mark an authorized-but-uncaptured Razorpay payment as paid', async () => {
    const payment = {
      id: paymentId,
      userId,
      purpose: 'SOS_FEE',
      referenceId: idempotencyKey,
      amountInr: 50,
      currency: 'INR',
      status: 'CREATED',
      razorpayOrderId: 'order_expected',
    };
    const update = vi.fn();
    const app = createBackendApp({
      payment: { findUnique: vi.fn().mockResolvedValue(payment) },
      $transaction: vi.fn((callback: (tx: { payment: { update: typeof update } }) => unknown) =>
        callback({ payment: { update } })
      ),
    } as unknown as PrismaClient);
    paymentGateway.verifyRazorpayPaymentSignature.mockReturnValue(true);
    paymentGateway.fetchRazorpayPayment.mockResolvedValue({
      id: 'pay_123',
      order_id: 'order_expected',
      amount: 5000,
      currency: 'INR',
      status: 'authorized',
    });

    const response = await request(app)
      .post('/api/v1/payments/verify')
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({
        paymentId,
        razorpayOrderId: 'order_expected',
        razorpayPaymentId: 'pay_123',
        razorpaySignature: 'valid-signature',
      });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('PAYMENT_NOT_CAPTURED');
    expect(update).not.toHaveBeenCalled();
  });

  it('does not dispatch an SOS until its matching fee is captured', async () => {
    const app = createBackendApp({
      sosRequest: { findUnique: vi.fn().mockResolvedValue(null) },
      payment: {
        findUnique: vi.fn().mockResolvedValue({
          id: paymentId,
          userId,
          purpose: 'SOS_FEE',
          referenceId: idempotencyKey,
          amountInr: 50,
          status: 'CREATED',
        }),
      },
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/sos')
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({
        vehicleId: '44444444-4444-4444-8444-444444444444',
        lat: 17.44,
        lng: 78.39,
        area: 'Madhapur',
        address: 'Madhapur, Hyderabad',
        issueSummary: 'Bike stopped suddenly',
        idempotencyKey,
        paymentId,
      });

    expect(response.status).toBe(402);
    expect(response.body.error.code).toBe('SOS_FEE_PAYMENT_REQUIRED');
  });
});
