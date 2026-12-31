import { PaymentPurpose, PrismaClient, RefundStatus, SosStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';
import { cancelSosAttemptTimeout } from '../../queues/sosDispatch.queue';
import { computeAuthoritativeSosPricing } from './pricing.service';
import { SosDispatchService } from './sos.service';

const CreateSosSchema = z.object({
  vehicleId: z.string().uuid(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  area: z.string().min(2).max(80),
  address: z.string().min(4).max(240),
  gpsAccuracyMeters: z.number().int().min(1).max(2000).optional(),
  issueSummary: z.string().min(3).max(400),
  idempotencyKey: z.string().min(8).max(100),
  paymentId: z.string().uuid(),
});

const CancelSosSchema = z.object({
  reason: z.string().min(3).max(250),
});

const RateSosSchema = z.object({
  score: z.number().int().min(1).max(5),
  comment: z.string().max(400).optional(),
});

const RetrySosSchema = z
  .object({
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    area: z.string().min(2).max(80).optional(),
    address: z.string().min(4).max(240).optional(),
    gpsAccuracyMeters: z.number().int().min(1).max(2000).optional(),
  })
  .refine((value) => (value.lat === undefined) === (value.lng === undefined), {
    message: 'lat and lng must be provided together.',
  });

async function attachSosPayments<T extends { idempotencyKey: string }>(
  prisma: PrismaClient,
  userId: string,
  sosRequests: T[]
) {
  if (sosRequests.length === 0) return sosRequests;
  const payments = await prisma.payment.findMany({
    where: {
      userId,
      purpose: PaymentPurpose.SOS_FEE,
      referenceId: { in: sosRequests.map((sos) => sos.idempotencyKey) },
    },
    select: {
      referenceId: true,
      amountInr: true,
      status: true,
      razorpayOrderId: true,
      razorpayPaymentId: true,
      createdAt: true,
    },
  });
  const byReference = new Map(payments.map((payment) => [payment.referenceId, payment]));
  return sosRequests.map((sos) => ({
    ...sos,
    sosFeePayment: byReference.get(sos.idempotencyKey) || null,
  }));
}

export function createSosRouter(prisma: PrismaClient): Router {
  const router = Router();
  const sosService = new SosDispatchService(prisma);

  router.get(
    '/quote',
    asyncHandler(async (req, res) => {
      const distanceKm = Number(req.query.distanceKm || 5);
      const feeSetting = await prisma.systemSetting.findUnique({ where: { key: 'sos.rider_fee_inr' } });
      const riderSosFeeInr = Number(feeSetting?.value || 50);
      res.json({
        success: true,
        data: { quote: computeAuthoritativeSosPricing(distanceKm, { riderSosFeeInr }) },
      });
    })
  );

  router.post(
    '/',
    requireAuth,
    requireRole('RIDER'),
    validateRequest({ body: CreateSosSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const sos = await sosService.createSos({
        userId: req.auth!.sub,
        vehicleId: req.body.vehicleId,
        lat: req.body.lat,
        lng: req.body.lng,
        area: req.body.area,
        address: req.body.address,
        gpsAccuracyMeters: req.body.gpsAccuracyMeters,
        issueSummary: req.body.issueSummary,
        idempotencyKey: req.body.idempotencyKey,
        paymentId: req.body.paymentId,
      });
      res.status(201).json({ success: true, data: { sos } });
    })
  );

  router.get(
    '/active',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const auth = req.auth!;
      const active = await prisma.sosRequest.findMany({
        where: {
          status: { notIn: [SosStatus.FAILED_NO_GARAGE, SosStatus.CANCELLED] },
          ...(auth.role === 'RIDER'
            ? { rider: { userId: auth.sub } }
            : auth.role === 'GARAGE'
              ? {
                  OR: [
                    { currentGarageId: { in: auth.garageBranchIds } },
                    { assignment: { garageBranchId: { in: auth.garageBranchIds } } },
                  ],
                }
              : {}),
        },
        include: {
          currentGarage: true,
          assignment: { include: { garageMechanic: true, locations: { orderBy: { recordedAt: 'desc' }, take: 1 } } },
          statusHistory: { orderBy: { createdAt: 'asc' } },
        },
        orderBy: { createdAt: 'desc' },
      });
      const sosRequests = auth.role === 'RIDER'
        ? await attachSosPayments(prisma, auth.sub, active)
        : active;
      res.json({ success: true, data: { sosRequests } });
    })
  );

  router.get(
    '/history',
    requireAuth,
    requireRole('RIDER'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({
        where: { userId: req.auth!.sub },
        select: { id: true },
      });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      const sosRequests = await prisma.sosRequest.findMany({
        where: { riderId: rider.id },
        include: {
          vehicle: { include: { brand: true } },
          currentGarage: { select: { id: true, name: true, area: true } },
          assignment: {
            include: {
              garageMechanic: true,
              locations: { orderBy: { recordedAt: 'desc' }, take: 1 },
            },
          },
          sosRefund: true,
          statusHistory: { orderBy: { createdAt: 'asc' } },
        },
        orderBy: { createdAt: 'desc' },
      });

      res.json({ success: true, data: { sosRequests: await attachSosPayments(prisma, req.auth!.sub, sosRequests) } });
    })
  );

  router.get(
    '/:id',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const sos = await prisma.sosRequest.findUnique({
        where: { id: req.params.id },
        include: {
          rider: true,
          currentGarage: true,
          assignment: { include: { garageMechanic: true, locations: { orderBy: { recordedAt: 'desc' }, take: 5 } } },
          dispatchAttempts: { orderBy: { attemptOrder: 'asc' } },
          statusHistory: { orderBy: { createdAt: 'asc' } },
          sosRefund: true,
        },
      });
      if (!sos) throw new AppError(404, 'SOS_NOT_FOUND', 'SOS request not found.');

      const auth = req.auth!;
      const isOwner = sos.rider.userId === auth.sub;
      const isGarageParticipant =
        (sos.currentGarageId && auth.garageBranchIds.includes(sos.currentGarageId)) ||
        (sos.assignment && auth.garageBranchIds.includes(sos.assignment.garageBranchId));

      if (auth.role !== 'ADMIN' && !isOwner && !isGarageParticipant) {
        throw new AppError(403, 'FORBIDDEN_SOS_VIEW', 'You are not authorized to view this SOS.');
      }

      const sosWithPayment = isOwner
        ? (await attachSosPayments(prisma, auth.sub, [sos]))[0]
        : sos;
      res.json({ success: true, data: { sos: sosWithPayment } });
    })
  );

  router.post(
    '/:id/retry',
    requireAuth,
    requireRole('RIDER'),
    validateRequest({ body: RetrySosSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const sosRequestId = z.string().uuid().parse(req.params.id);
      const result = await sosService.retrySos({
        sosRequestId,
        userId: req.auth!.sub,
        location: req.body.lat === undefined
          ? undefined
          : {
              lat: req.body.lat,
              lng: req.body.lng,
              area: req.body.area,
              address: req.body.address,
              gpsAccuracyMeters: req.body.gpsAccuracyMeters,
            },
      });
      res.json({ success: true, data: result });
    })
  );

  router.post(
    '/:id/cancel',
    requireAuth,
    requireRole('RIDER', 'ADMIN'),
    validateRequest({ body: CancelSosSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const sos = await prisma.sosRequest.findUnique({
        where: { id: req.params.id },
        include: { rider: true, assignment: true },
      });
      if (!sos) throw new AppError(404, 'SOS_NOT_FOUND', 'SOS not found.');
      if (req.auth!.role !== 'ADMIN' && sos.rider.userId !== req.auth!.sub) {
        throw new AppError(403, 'FORBIDDEN', 'You can only cancel your own SOS request.');
      }
      if (
        sos.assignment ||
        (sos.status !== SosStatus.SEARCHING && sos.status !== SosStatus.OFFERED)
      ) {
        throw new AppError(
          409,
          'SOS_NOT_CANCELLABLE',
          'An SOS can only be cancelled before a garage accepts it. Contact the assigned garage if it has already accepted.'
        );
      }

      await prisma.$transaction(async (tx) => {
        const claimed = await tx.sosRequest.updateMany({
          where: {
            id: sos.id,
            status: { in: [SosStatus.SEARCHING, SosStatus.OFFERED] },
            currentGarageId: sos.currentGarageId,
          },
          data: {
            status: SosStatus.CANCELLED,
            currentGarageId: null,
            offerExpiresAt: null,
          },
        });
        if (claimed.count !== 1) {
          throw new AppError(409, 'SOS_NOT_CANCELLABLE', 'The SOS status changed before cancellation could complete.');
        }
        await tx.sosDispatchAttempt.updateMany({
          where: { sosRequestId: sos.id, status: 'OFFERED' },
          data: {
            status: 'CANCELLED',
            respondedAt: new Date(),
            reason: req.body.reason,
          },
        });
        await tx.sosCancellation.create({
          data: { sosRequestId: sos.id, cancelledByRole: req.auth!.role, reason: req.body.reason },
        });
        await tx.sosStatusHistory.create({
          data: {
            sosRequestId: sos.id,
            status: SosStatus.CANCELLED,
            label: 'Cancelled',
            detail: req.body.reason,
            actorUserId: req.auth!.sub,
          },
        });
        if (sos.bikeSosFeePaid) {
          await tx.sosRefund.upsert({
            where: { sosRequestId: sos.id },
            update: {
              eligibility: 'ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE',
              amountInr: sos.bikeSosFeeInr,
            },
            create: {
              sosRequestId: sos.id,
              eligibility: 'ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE',
              amountInr: sos.bikeSosFeeInr,
              status: RefundStatus.NONE,
            },
          });
        }
      });
      if (sos.status === SosStatus.OFFERED && sos.attemptNumber > 0) {
        await cancelSosAttemptTimeout(sos.id, sos.attemptNumber);
      }

      res.json({ success: true, data: { cancelled: true, refundEligible: sos.bikeSosFeePaid } });
    })
  );

  router.post(
    '/:id/rate',
    requireAuth,
    requireRole('RIDER'),
    validateRequest({ body: RateSosSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const sos = await prisma.sosRequest.findUnique({
        where: { id: req.params.id },
        include: { rider: true, assignment: true },
      });
      if (!sos || sos.rider.userId !== req.auth!.sub) {
        throw new AppError(404, 'SOS_NOT_FOUND', 'SOS request not found.');
      }
      if (!sos.assignment) {
        throw new AppError(400, 'NO_GARAGE_ASSIGNED', 'Only assigned SOS jobs can be rated.');
      }

      const rating = await prisma.rating.create({
        data: {
          riderId: sos.riderId,
          garageBranchId: sos.assignment.garageBranchId,
          sourceType: 'SOS',
          sourceId: sos.id,
          score: req.body.score,
          review: req.body.comment
            ? { create: { riderId: sos.riderId, comment: req.body.comment } }
            : undefined,
        },
        include: { review: true },
      });

      res.status(201).json({ success: true, data: { rating } });
    })
  );

  return router;
}
