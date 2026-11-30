import crypto from 'crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ApprovalStatus, BookingStatus, PaymentStatus, PrismaClient } from '@prisma/client';
import { createBackendApp } from '../src/app';
import { signAccessToken } from '../src/common/auth.middleware';
import { env } from '../src/config/env';

describe('Concurrent Booking Capacity Guard, Additional Work Approval & Razorpay Webhooks', () => {
  const riderToken = signAccessToken({
    sub: '11111111-1111-4111-8111-111111111111',
    sessionId: 'sess-r1',
    role: 'RIDER',
    phone: '+919121088220',
    name: 'Ananya Reddy',
    garageBranchIds: [],
    showroomBranchIds: [],
    riderProfileId: 'rp-1',
  });

  const supervisorToken = signAccessToken({
    sub: '22222222-2222-4222-8222-222222222222',
    sessionId: 'sess-s1',
    role: 'SUPERVISOR',
    phone: '+919848055444',
    name: 'Suresh',
    garageBranchIds: [],
    showroomBranchIds: ['33333333-3333-4333-8333-333333333333'],
    supervisorId: 'sup-1',
  });

  it('blocks booking oversell with 409 SLOT_FULL and enforces owner-only additional work approval', async () => {
    let bookedCount = 2; // Capacity already maxed out (maxCapacity = 2)
    let jobStatus: BookingStatus = BookingStatus.IN_PROGRESS;
    const approvals: Array<Record<string, unknown>> = [];

    const mockPrisma = {
      garageBranch: {
        findFirst: async () => ({
          temporaryPause: false,
          workingHours: [{ openTime: '09:00', closeTime: '17:00', isClosed: false }],
          holidays: [],
        }),
      },
      riderProfile: {
        findUnique: async () => ({ id: 'rp-1', userId: '11111111-1111-4111-8111-111111111111' }),
      },
      garageCapacity: {
        findUnique: async () => ({ slotsPerWindow: 2 }),
      },
      garageService: {
        findFirst: async () => ({ name: 'General Service', basePriceInr: 650, durationMins: 60 }),
      },
      bookingCapacity: {
        upsert: async () => ({ id: 'cap-1', maxCapacity: 2, bookedCount }),
        updateMany: async () => {
          if (bookedCount < 2) {
            bookedCount += 1;
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
      serviceJob: {
        findUnique: async () => ({
          id: 'job-1',
          bookingId: '44444444-4444-4444-8444-444444444444',
          booking: { rider: { userId: '11111111-1111-4111-8111-111111111111' } },
          approvals: approvals.filter((a) => a.status === ApprovalStatus.PENDING),
        }),
        update: async ({ data }: { data: { status: BookingStatus } }) => {
          jobStatus = data.status;
          return { id: 'job-1', status: jobStatus };
        },
      },
      serviceBooking: {
        update: async () => ({}),
      },
      customerApproval: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const item = { id: 'appr-1', ...data };
          approvals.push(item);
          return item;
        },
        update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const item = approvals.find((a) => a.id === where.id)!;
          Object.assign(item, data);
          return item;
        },
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mockPrisma),
    } as unknown as PrismaClient;

    const app = createBackendApp(mockPrisma);

    const oversellRes = await request(app)
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({
        outletType: 'GARAGE',
        outletId: '55555555-5555-4555-8555-555555555555',
        serviceId: '66666666-6666-4666-8666-666666666666',
        serviceType: 'General Service',
        problemDescription: 'Routine checkup',
        scheduledDate: '2026-11-25',
        timeSlot: '09:00 AM',
      });

    expect(oversellRes.status).toBe(409);
    expect(oversellRes.body.error.code).toBe('SLOT_FULL');

    // Supervisor requests additional work approval
    const addWorkRes = await request(app)
      .post('/api/v1/bookings/44444444-4444-4444-8444-444444444444/additional-work')
      .set('Authorization', `Bearer ${supervisorToken}`)
      .send({ description: 'Replace worn clutch plate', costInr: 1450 });

    expect(addWorkRes.status).toBe(201);
    expect(jobStatus).toBe(BookingStatus.WAITING_FOR_APPROVAL);

    // Supervisor cannot approve their own extra-work request (must be RIDER owner)
    const forbiddenApprove = await request(app)
      .post('/api/v1/bookings/44444444-4444-4444-8444-444444444444/additional-work/respond')
      .set('Authorization', `Bearer ${supervisorToken}`)
      .send({ approved: true });
    expect(forbiddenApprove.status).toBe(403);

    // Rider owner approves
    const riderApprove = await request(app)
      .post('/api/v1/bookings/44444444-4444-4444-8444-444444444444/additional-work/respond')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ approved: true });
    expect(riderApprove.status).toBe(200);
    expect(riderApprove.body.data.status).toBe(BookingStatus.IN_PROGRESS);
  });

  it('verifies Razorpay webhook HMAC signatures and deduplicates webhook replays', async () => {
    env.RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret_123';
    const webhooks = new Set<string>();
    let paymentStatus: PaymentStatus = PaymentStatus.CREATED;

    const mockPrisma = {
      paymentWebhook: {
        findUnique: async ({ where }: { where: { razorpayEventId: string } }) =>
          webhooks.has(where.razorpayEventId) ? { id: 'wh-1' } : null,
        create: async ({ data }: { data: { razorpayEventId: string } }) => {
          webhooks.add(data.razorpayEventId);
          return data;
        },
      },
      payment: {
        findUnique: async ({ where }: { where: { razorpayOrderId: string } }) =>
          where.razorpayOrderId === 'order_123'
            ? {
                id: 'payment-1',
                userId: 'user-1',
                purpose: 'SOS_FEE',
                referenceId: 'sos-1',
                amountInr: 50,
                currency: 'INR',
                status: paymentStatus,
                razorpayOrderId: 'order_123',
                razorpayPaymentId: null,
              }
            : null,
        update: async ({ data }: { data: { status: PaymentStatus } }) => {
          paymentStatus = data.status;
          return { status: data.status };
        },
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mockPrisma),
    } as unknown as PrismaClient;

    const app = createBackendApp(mockPrisma);
    const payload = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_123',
            order_id: 'order_123',
            amount: 5000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });

    // Invalid signature -> 401
    const badSig = await request(app)
      .post('/api/v1/payments/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', '0000')
      .set('x-razorpay-event-id', 'evt_1')
      .send(payload);
    expect(badSig.status).toBe(401);

    // Valid signature -> processed
    const validSig = crypto
      .createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
      .update(payload)
      .digest('hex');

    const firstRes = await request(app)
      .post('/api/v1/payments/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', validSig)
      .set('x-razorpay-event-id', 'evt_1')
      .send(payload);
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.data.processed).toBe(true);
    expect(paymentStatus).toBe(PaymentStatus.CAPTURED);

    // Duplicate replay -> idempotent no-op
    const replayRes = await request(app)
      .post('/api/v1/payments/webhooks/razorpay')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', validSig)
      .set('x-razorpay-event-id', 'evt_1')
      .send(payload);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.data.duplicate).toBe(true);
  });
});
