import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient, RefundStatus, SosStatus } from '@prisma/client';
import { createBackendApp } from '../src/app';
import { ApiRole, signAccessToken } from '../src/common/auth.middleware';

const riderUserId = '00000000-0000-4000-8000-000000000101';
const riderProfileId = '00000000-0000-4000-8000-000000000102';
const sosRequestId = '00000000-0000-4000-8000-000000000103';

function tokenFor(role: ApiRole, userId = riderUserId) {
  return signAccessToken({
    sub: userId,
    sessionId: `refund-${role}`,
    role,
    phone: '+919000000000',
    name: `${role} User`,
    garageBranchIds: [],
    showroomBranchIds: [],
  });
}

function riderApp(options?: {
  sosStatus?: SosStatus;
  eligibility?: string;
  existingRefund?: Record<string, unknown> | null;
  assignment?: Record<string, unknown> | null;
  noSosRefund?: boolean;
}) {
  const existingRefund = options?.existingRefund || null;
  let sosRefund: Record<string, unknown> | null = options?.noSosRefund
    ? null
    : {
    id: '00000000-0000-4000-8000-000000000104',
    sosRequestId,
    refundId: existingRefund?.id || null,
    eligibility: options?.eligibility || 'ELIGIBLE_NO_GARAGE_ACCEPTED',
    amountInr: 50,
    status: RefundStatus.NONE,
    refund: existingRefund,
  };
  const sos = {
    id: sosRequestId,
    riderId: riderProfileId,
    idempotencyKey: 'sos-payment-reference',
    bikeSosFeePaid: true,
    bikeSosFeeInr: 50,
    status: options?.sosStatus || SosStatus.FAILED_NO_GARAGE,
    sosRefund,
    assignment: options?.assignment ?? null,
  };
  const createdRefunds: Array<Record<string, unknown>> = [];
  const prismaMock = {
    riderProfile: {
      findUnique: vi.fn(async ({ where }: { where: { userId: string } }) =>
        where.userId === riderUserId
          ? {
              id: riderProfileId,
              userId: riderUserId,
              user: { profile: { fullName: 'Test Rider' } },
            }
          : null
      ),
    },
    sosRequest: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; riderId: string } }) =>
        where.id === sosRequestId && where.riderId === riderProfileId ? { ...sos, sosRefund } : null
      ),
    },
    payment: {
      findFirst: vi.fn(async () => ({
        id: '00000000-0000-4000-8000-000000000105',
        userId: riderUserId,
        amountInr: 50,
      })),
    },
    sosRefund: {
      findMany: vi.fn(async () => (sosRefund ? [sosRefund] : [])),
      updateMany: vi.fn(async ({ where, data }: { where: { id: string; status: RefundStatus }; data: { status: RefundStatus } }) => {
        if (!sosRefund || where.id !== sosRefund.id || sosRefund.status !== where.status) return { count: 0 };
        Object.assign(sosRefund, data);
        return { count: 1 };
      }),
      findUnique: vi.fn(async () => sosRefund),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (!sosRefund) throw new Error('SOS refund record missing in test fixture.');
        Object.assign(sosRefund, data);
        if (data.refundId) sosRefund.refund = createdRefunds.find((refund) => refund.id === data.refundId) || existingRefund;
        return sosRefund;
      }),
      upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => {
        if (!sosRefund) {
          sosRefund = {
            id: '00000000-0000-4000-8000-000000000110',
            ...create,
            refund: null,
          };
        }
        return sosRefund;
      }),
    },
    refund: {
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => 0),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const refund = { id: '00000000-0000-4000-8000-000000000106', ...data };
        createdRefunds.push(refund);
        return refund;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { id: string; status: RefundStatus; requestedAt: null }; data: Record<string, unknown> }) => {
        if (!existingRefund || existingRefund.id !== where.id || existingRefund.status !== where.status || existingRefund.requestedAt !== null) {
          return { count: 0 };
        }
        Object.assign(existingRefund, data);
        return { count: 1 };
      }),
      findUniqueOrThrow: vi.fn(async () => existingRefund),
    },
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prismaMock)),
  } as unknown as PrismaClient;

  return {
    app: createBackendApp(prismaMock),
    prismaMock,
    createdRefunds,
    get sosRefund() {
      return sosRefund;
    },
  };
}

function adminApp() {
  const refund = {
    id: '00000000-0000-4000-8000-000000000109',
    code: 'BKS-REF-0001',
    riderId: riderProfileId,
    amountInr: 50,
    reason: 'No eligible garage accepted the SOS request.',
    status: RefundStatus.INITIATED,
    payment: { status: 'CAPTURED', razorpayPaymentId: 'pay_123' },
  };
  const prismaMock = {
    refund: {
      findUnique: vi.fn(async () => refund),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(refund, data);
        return { count: 1 };
      }),
      findUniqueOrThrow: vi.fn(async () => refund),
    },
    sosRefund: { updateMany: vi.fn(async () => ({ count: 1 })) },
    auditLog: {
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => 0),
      create: vi.fn(async () => ({})),
    },
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prismaMock)),
  } as unknown as PrismaClient;

  return { app: createBackendApp(prismaMock), prismaMock, refund };
}

describe('Rider SOS refund request lifecycle', () => {
  it('creates one rider-attributed request and returns the same request on retry', async () => {
    const { app, createdRefunds, sosRefund } = riderApp();
    const token = tokenFor('RIDER');

    const first = await request(app)
      .post(`/api/v1/riders/me/refunds/${sosRequestId}/request`)
      .set('Authorization', `Bearer ${token}`)
      .send({ requestNote: 'Please return the SOS fee.' });

    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data.refund).toMatchObject({
      riderId: riderProfileId,
      requestedByUserId: riderUserId,
      requestNote: 'Please return the SOS fee.',
      status: RefundStatus.INITIATED,
    });
    expect(sosRefund?.status).toBe(RefundStatus.INITIATED);
    expect(createdRefunds).toHaveLength(1);

    const retry = await request(app)
      .post(`/api/v1/riders/me/refunds/${sosRequestId}/request`)
      .set('Authorization', `Bearer ${token}`)
      .send({});

    expect(retry.status).toBe(200);
    expect(retry.body.data.alreadyRequested).toBe(true);
    expect(createdRefunds).toHaveLength(1);
  });

  it('reactivates an existing legacy record instead of creating a duplicate', async () => {
    const legacyRefund = {
      id: '00000000-0000-4000-8000-000000000107',
      status: RefundStatus.NONE,
      requestedAt: null,
    };
    const { app, createdRefunds, prismaMock } = riderApp({ existingRefund: legacyRefund });

    const response = await request(app)
      .post(`/api/v1/riders/me/refunds/${sosRequestId}/request`)
      .set('Authorization', `Bearer ${tokenFor('RIDER')}`)
      .send({});

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data.refund.id).toBe(legacyRefund.id);
    expect(legacyRefund.status).toBe(RefundStatus.INITIATED);
    expect(createdRefunds).toHaveLength(0);
    expect(prismaMock.refund.updateMany).toHaveBeenCalledOnce();
  });

  it('does not allow another rider or an ineligible accepted SOS to request a refund', async () => {
    const crossAccount = riderApp();
    const forbiddenSos = await request(crossAccount.app)
      .post(`/api/v1/riders/me/refunds/${sosRequestId}/request`)
      .set('Authorization', `Bearer ${tokenFor('RIDER', '00000000-0000-4000-8000-000000000108')}`)
      .send({});
    expect(forbiddenSos.status).toBe(404);
    expect(crossAccount.createdRefunds).toHaveLength(0);

    const acceptedSos = riderApp({ sosStatus: SosStatus.ACCEPTED });
    const ineligible = await request(acceptedSos.app)
      .post(`/api/v1/riders/me/refunds/${sosRequestId}/request`)
      .set('Authorization', `Bearer ${tokenFor('RIDER')}`)
      .send({});
    expect(ineligible.status).toBe(409);
    expect(ineligible.body.error.code).toBe('REFUND_NOT_ELIGIBLE');
    expect(acceptedSos.createdRefunds).toHaveLength(0);
  });

  it('allows refund review for a paid SOS cancelled before acceptance, but not after assignment', async () => {
    const cancelled = riderApp({
      sosStatus: SosStatus.CANCELLED,
      eligibility: 'ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE',
    });
    const eligible = await request(cancelled.app)
      .post(`/api/v1/riders/me/refunds/${sosRequestId}/request`)
      .set('Authorization', `Bearer ${tokenFor('RIDER')}`)
      .send({});

    expect(eligible.status, JSON.stringify(eligible.body)).toBe(201);
    expect(eligible.body.data.refund.reason).toBe('The rider cancelled before a garage accepted the SOS request.');

    const assigned = riderApp({
      sosStatus: SosStatus.CANCELLED,
      eligibility: 'ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE',
      assignment: { id: 'assignment-1' },
    });
    const ineligible = await request(assigned.app)
      .post(`/api/v1/riders/me/refunds/${sosRequestId}/request`)
      .set('Authorization', `Bearer ${tokenFor('RIDER')}`)
      .send({});

    expect(ineligible.status).toBe(409);
    expect(ineligible.body.error.code).toBe('REFUND_NOT_ELIGIBLE');
    expect(assigned.createdRefunds).toHaveLength(0);
  });

  it('creates eligibility for a legacy pre-acceptance cancellation when no refund row exists', async () => {
    const legacyCancelled = riderApp({
      sosStatus: SosStatus.CANCELLED,
      noSosRefund: true,
    });
    const response = await request(legacyCancelled.app)
      .post(`/api/v1/riders/me/refunds/${sosRequestId}/request`)
      .set('Authorization', `Bearer ${tokenFor('RIDER')}`)
      .send({});

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.data.refund.reason).toBe('The rider cancelled before a garage accepted the SOS request.');
    expect(legacyCancelled.sosRefund).toMatchObject({
      eligibility: 'ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE',
      status: RefundStatus.INITIATED,
    });
  });

  it('allows only riders to access their refund history', async () => {
    const { app } = riderApp();
    const response = await request(app)
      .get('/api/v1/riders/me/refunds')
      .set('Authorization', `Bearer ${tokenFor('GARAGE')}`);

    expect(response.status).toBe(403);
  });

  it('lets the superadmin reject a pending request with a recorded decision note', async () => {
    const { app, refund } = adminApp();
    const response = await request(app)
      .patch(`/api/v1/admin/refunds/${refund.id}`)
      .set('Authorization', `Bearer ${tokenFor('ADMIN')}`)
      .send({ status: 'REJECTED', note: 'Outside the refund eligibility policy.' });

    expect(response.status).toBe(200);
    expect(refund).toMatchObject({
      status: RefundStatus.REJECTED,
      reviewedByUserId: riderUserId,
      reviewNote: 'Outside the refund eligibility policy.',
    });
  });

  it('does not allow the admin UI to bypass approval by setting a refund to processed', async () => {
    const { app, prismaMock, refund } = adminApp();
    const response = await request(app)
      .patch(`/api/v1/admin/refunds/${refund.id}`)
      .set('Authorization', `Bearer ${tokenFor('ADMIN')}`)
      .send({ status: 'PROCESSED' });

    expect(response.status).toBe(400);
    expect(prismaMock.refund.findUnique).not.toHaveBeenCalled();
  });
});
