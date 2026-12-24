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
    let bookingEstimate = 650;
    let approvedWorkItem: Record<string, unknown> | undefined;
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
          booking: {
            rider: { userId: '11111111-1111-4111-8111-111111111111' },
            garageBranchId: null,
            showroomBranchId: '33333333-3333-4333-8333-333333333333',
            supervisorId: 'sup-1',
            status: jobStatus,
          },
          approvals: approvals.filter((a) => a.status === ApprovalStatus.PENDING),
        }),
        update: async ({ data }: { data: { status: BookingStatus } }) => {
          jobStatus = data.status;
          return { id: 'job-1', status: jobStatus };
        },
      },
      serviceBooking: {
        update: async ({
          data,
        }: {
          data: { status?: BookingStatus; estimatedCostInr?: { increment: number } };
        }) => {
          if (data.status) jobStatus = data.status;
          if (data.estimatedCostInr) bookingEstimate += data.estimatedCostInr.increment;
          return {};
        },
      },
      bookingStatusHistory: { create: async () => ({}) },
      jobStatusHistory: { create: async () => ({}) },
      serviceJobItem: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          approvedWorkItem = data;
          return data;
        },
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
    expect(bookingEstimate).toBe(2100);
    expect(approvedWorkItem).toMatchObject({
      itemType: 'ADDITIONAL_WORK',
      description: 'Replace worn clutch plate',
      unitPriceInr: 1450,
      approved: true,
    });
  });

  it('rejects cross-branch booking changes and skips to completed', async () => {
    let updateCount = 0;
    const mockPrisma = {
      serviceBooking: {
        findUnique: async () => ({
          id: '44444444-4444-4444-8444-444444444444',
          garageBranchId: null,
          showroomBranchId: '33333333-3333-4333-8333-333333333333',
          supervisorId: 'sup-1',
          status: BookingStatus.CONFIRMED,
          serviceJob: { id: 'job-1' },
          garageBranch: null,
          showroomBranch: { name: 'Test Showroom' },
        }),
        update: async () => {
          updateCount += 1;
          return {};
        },
      },
      serviceJob: {
        updateMany: async () => {
          updateCount += 1;
          return { count: 1 };
        },
      },
      bookingStatusHistory: {
        create: async () => {
          updateCount += 1;
          return {};
        },
      },
      jobStatusHistory: { create: async () => ({}) },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mockPrisma),
    } as unknown as PrismaClient;
    const app = createBackendApp(mockPrisma);
    const otherSupervisorToken = signAccessToken({
      sub: '77777777-7777-4777-8777-777777777777',
      sessionId: 'sess-other',
      role: 'SUPERVISOR',
      phone: '+919999999999',
      name: 'Other Supervisor',
      garageBranchIds: [],
      showroomBranchIds: ['33333333-3333-4333-8333-333333333333'],
      supervisorId: 'sup-other',
    });

    const crossBranchRes = await request(app)
      .patch('/api/v1/bookings/44444444-4444-4444-8444-444444444444/status')
      .set('Authorization', `Bearer ${otherSupervisorToken}`)
      .send({ status: BookingStatus.INSPECTION });
    expect(crossBranchRes.status).toBe(403);

    const skippedWorkflowRes = await request(app)
      .patch('/api/v1/bookings/44444444-4444-4444-8444-444444444444/status')
      .set('Authorization', `Bearer ${supervisorToken}`)
      .send({ status: BookingStatus.COMPLETED });
    expect(skippedWorkflowRes.status).toBe(409);
    expect(skippedWorkflowRes.body.error.code).toBe('INVALID_BOOKING_STATUS_TRANSITION');
    expect(updateCount).toBe(0);
  });

  it('persists branch-verified spare responses and rider ratings for completed bookings', async () => {
    const spareBookingId = '88888888-8888-4888-8888-888888888888';
    const ratedBookingId = '99999999-9999-4999-8999-999999999999';
    let storedSpares: Array<Record<string, unknown>> = [{ partName: 'Brake Pads', response: 'pending' }];
    let createdRating: Record<string, unknown> | undefined;
    const mockPrisma = {
      serviceBooking: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === spareBookingId
            ? {
                id: spareBookingId,
                riderId: 'rp-1',
                garageBranchId: null,
                showroomBranchId: '33333333-3333-4333-8333-333333333333',
                supervisorId: 'sup-1',
                status: BookingStatus.IN_PROGRESS,
                sparesRequested: storedSpares,
              }
            : {
                id: ratedBookingId,
                riderId: 'rp-1',
                garageBranchId: null,
                showroomBranchId: '33333333-3333-4333-8333-333333333333',
                status: BookingStatus.COMPLETED,
                rider: { userId: '11111111-1111-4111-8111-111111111111' },
              },
        update: async ({ data }: { data: { sparesRequested: unknown } }) => {
          storedSpares = data.sparesRequested as Array<Record<string, unknown>>;
          return { id: spareBookingId, sparesRequested: storedSpares };
        },
      },
      sparePart: {
        findFirst: async () => ({ priceInr: 799 }),
      },
      rating: {
        findUnique: async () => null,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          createdRating = data;
          return data;
        },
      },
    } as unknown as PrismaClient;
    const app = createBackendApp(mockPrisma);

    const spareResponse = await request(app)
      .post(`/api/v1/bookings/${spareBookingId}/spares/respond`)
      .set('Authorization', `Bearer ${supervisorToken}`)
      .send({ index: 0, response: 'in_stock' });
    expect(spareResponse.status).toBe(200);
    expect(spareResponse.body.data.booking.sparesRequested[0]).toMatchObject({
      response: 'in_stock',
      price: 799,
    });

    const expectedDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const orderedResponse = await request(app)
      .post(`/api/v1/bookings/${spareBookingId}/spares/respond`)
      .set('Authorization', `Bearer ${supervisorToken}`)
      .send({ index: 0, response: 'ordered', expectedDate });
    expect(orderedResponse.status).toBe(200);
    expect(orderedResponse.body.data.booking.sparesRequested[0]).toMatchObject({
      response: 'ordered',
      expectedDate,
    });

    const ratingResponse = await request(app)
      .post(`/api/v1/bookings/${ratedBookingId}/rating`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ score: 4 });
    expect(ratingResponse.status).toBe(201);
    expect(createdRating).toMatchObject({
      sourceType: 'BOOKING',
      sourceId: ratedBookingId,
      score: 4,
    });
  });

  it('assigns a mechanic only from the booking branch', async () => {
    const bookingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    let assignmentCreated: Record<string, unknown> | undefined;
    let mechanicUpdated: Record<string, unknown> | undefined;
    const mockPrisma = {
      serviceJob: {
        findUnique: async () => ({
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          booking: {
            id: bookingId,
            garageBranchId: null,
            showroomBranchId: '33333333-3333-4333-8333-333333333333',
            supervisorId: 'sup-1',
          },
        }),
      },
      showroomMechanic: {
        updateMany: async ({ data }: { data: Record<string, unknown> }) => {
          mechanicUpdated = data;
          return { count: 1 };
        },
      },
      jobAssignment: {
        findFirst: async () => null,
        deleteMany: async () => ({ count: 0 }),
        create: async ({ data }: { data: Record<string, unknown> }) => {
          assignmentCreated = data;
          return data;
        },
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mockPrisma),
    } as unknown as PrismaClient;
    const app = createBackendApp(mockPrisma);

    const response = await request(app)
      .patch(`/api/v1/bookings/${bookingId}/assign-mechanic`)
      .set('Authorization', `Bearer ${supervisorToken}`)
      .send({ mechanicId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' });

    expect(response.status).toBe(200);
    expect(assignmentCreated).toMatchObject({
      serviceJobId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      showroomMechanicId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    });
    expect(mechanicUpdated).toMatchObject({ activeJobs: { increment: 1 }, status: 'BUSY' });
  });

  it('creates walk-in jobs with the catalog price instead of a client-provided price', async () => {
    let createdBooking: Record<string, unknown> | undefined;
    const mockPrisma = {
      showroomBranch: {
        findFirst: async () => ({
          workingHours: [{ openTime: '00:00', closeTime: '23:59', isClosed: false }],
        }),
      },
      showroomService: {
        findFirst: async () => ({ name: 'Full Service', basePriceInr: 1250, durationMins: 90 }),
      },
      showroomCapacity: { findUnique: async () => ({ slotsPerWindow: 3 }) },
      showroomMechanic: {
        updateMany: async () => ({ count: 1 }),
      },
      bookingCapacity: {
        upsert: async () => ({ id: 'capacity-1', maxCapacity: 3, bookedCount: 0 }),
      },
      bookingSlot: { create: async () => ({ id: 'slot-1' }) },
      serviceBooking: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          createdBooking = data;
          return { id: 'walk-in-1', code: 'BK-12345', ...data };
        },
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mockPrisma),
    } as unknown as PrismaClient;
    const app = createBackendApp(mockPrisma);

    const response = await request(app)
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${supervisorToken}`)
      .send({
        outletType: 'SHOWROOM',
        outletId: '33333333-3333-4333-8333-333333333333',
        serviceId: '66666666-6666-4666-8666-666666666666',
        serviceType: 'Fake service name',
        problemDescription: 'Walk-in service intake',
        scheduledDate: new Date().toISOString().slice(0, 10),
        timeSlot: 'Walk-In',
        estimatedCostInr: 1,
        isWalkIn: true,
        walkInRiderName: 'Walk-in customer',
        walkInVehicleLabel: 'Honda Activa · TS09AB1234',
        mechanicId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      });

    expect(response.status).toBe(201);
    expect(createdBooking).toMatchObject({
      serviceType: 'Full Service',
      estimatedCostInr: 1250,
      isWalkIn: true,
    });
    expect(response.body.data.booking.id).toBe('walk-in-1');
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
