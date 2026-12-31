import {
  DispatchAttemptStatus,
  PaymentPurpose,
  PaymentStatus,
  PrismaClient,
  RefundStatus,
  SosStatus,
} from '@prisma/client';
import { recordAuditLog } from '../../common/audit.service';
import { AppError } from '../../common/errors';
import { findNearbyEligibleGaragesPostGIS } from '../../database/prisma';
import { dispatchPushNotification } from '../../integrations/fcm.service';
import { getRoadDistanceAndEta } from '../../integrations/maps.service';
import { cancelSosAttemptTimeout, scheduleSosAttemptTimeout } from '../../queues/sosDispatch.queue';
import { socketGateway } from '../../realtime/socket.gateway';
import { computeAuthoritativeSosPricing, haversineDistanceKm } from './pricing.service';
import { SOS_DISPATCH_RADIUS_KM, SOS_GARAGE_RESPONSE_WINDOW_MS } from './sos.constants';

const TERMINAL_SOS_STATUSES: SosStatus[] = [
  SosStatus.REPAIR_COMPLETED,
  SosStatus.UNABLE_TO_SERVICE,
  SosStatus.FAILED_NO_GARAGE,
  SosStatus.CANCELLED,
];

export class SosDispatchService {
  constructor(private readonly prisma: PrismaClient) {}

  private async notifyRider(
    userId: string,
    title: string,
    message: string,
    data: { sosId: string; garageId?: string }
  ) {
    const notification = await this.prisma.notification.create({
      data: { userId, targetRole: 'RIDER', title, message, type: 'sos' },
    });
    await dispatchPushNotification(this.prisma, {
      userId,
      notificationId: notification.id,
      title: notification.title,
      body: notification.message,
      data,
    });
  }

  private async findEligibleGarages(lat: number, lng: number, brandName: string) {
    let candidates = await findNearbyEligibleGaragesPostGIS(
      this.prisma,
      lat,
      lng,
      brandName,
      SOS_DISPATCH_RADIUS_KM
    );

    if (candidates.length === 0) {
      const branches = await this.prisma.garageBranch.findMany({
        where: {
          deletedAt: null,
          isVerified: true,
          verificationStatus: 'APPROVED',
          sosEnabled: true,
          temporaryPause: false,
        },
        include: { brandCompatibility: { include: { brand: true } } },
      });

      candidates = branches
        .map((branch) => {
          const distanceKm = haversineDistanceKm(lat, lng, branch.lat, branch.lng);
          const brandMatch = branch.brandCompatibility.some(
            (compatibility) => compatibility.brand.name.toLowerCase() === brandName.toLowerCase()
          );
          return {
            id: branch.id,
            name: branch.name,
            area: branch.area,
            address: branch.address,
            phone: branch.phone,
            lat: branch.lat,
            lng: branch.lng,
            distanceMeters: distanceKm * 1000,
            ratingAvg: branch.ratingAvg,
            sosEnabled: branch.sosEnabled,
            brandMatch,
          };
        })
        .filter((candidate) => candidate.distanceMeters <= SOS_DISPATCH_RADIUS_KM * 1000)
        .sort((a, b) => Number(b.brandMatch) - Number(a.brandMatch) || a.distanceMeters - b.distanceMeters);
    }

    return candidates;
  }

  async createSos(params: {
    userId: string;
    vehicleId: string;
    lat: number;
    lng: number;
    area: string;
    address: string;
    gpsAccuracyMeters?: number;
    issueSummary: string;
    idempotencyKey: string;
    paymentId: string;
  }) {
    // 1. Idempotency check
    const existingByKey = await this.prisma.sosRequest.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
      include: { dispatchAttempts: true, assignment: true, statusHistory: true },
    });
    if (existingByKey) {
      const owner = await this.prisma.riderProfile.findUnique({
        where: { userId: params.userId },
        select: { id: true },
      });
      if (!owner || existingByKey.riderId !== owner.id) {
        throw new AppError(409, 'SOS_IDEMPOTENCY_KEY_REUSED', 'This SOS request key belongs to a different rider.');
      }
      return existingByKey;
    }

    const payment = await this.prisma.payment.findUnique({ where: { id: params.paymentId } });
    if (
      !payment ||
      payment.userId !== params.userId ||
      payment.purpose !== PaymentPurpose.SOS_FEE ||
      payment.referenceId !== params.idempotencyKey ||
      payment.status !== PaymentStatus.CAPTURED
    ) {
      throw new AppError(402, 'SOS_FEE_PAYMENT_REQUIRED', 'A verified SOS dispatch fee payment is required.');
    }

    const rider = await this.prisma.riderProfile.findUnique({
      where: { userId: params.userId },
      include: { user: { include: { profile: true } } },
    });
    if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile required before triggering SOS.');

    const vehicle = await this.prisma.vehicle.findFirst({
      where: { id: params.vehicleId, riderId: rider.id, deletedAt: null },
      include: { brand: true },
    });
    if (!vehicle) throw new AppError(404, 'VEHICLE_NOT_FOUND', 'Selected vehicle does not belong to you.');

    // 2. Active duplicate SOS guard
    const activeExisting = await this.prisma.sosRequest.findFirst({
      where: {
        riderId: rider.id,
        OR: [
          { status: { notIn: TERMINAL_SOS_STATUSES } },
          {
            status: {
              in: [SosStatus.FAILED_NO_GARAGE, SosStatus.UNABLE_TO_SERVICE, SosStatus.CANCELLED],
            },
            bikeSosFeePaid: true,
            OR: [
              { sosRefund: { is: { status: { not: RefundStatus.PROCESSED } } } },
              { sosRefund: { is: null } },
            ],
          },
        ],
      },
      include: { dispatchAttempts: true, assignment: true, statusHistory: true },
    });
    if (activeExisting) {
      throw new AppError(409, 'ACTIVE_SOS_EXISTS', `Active SOS (${activeExisting.code}) is already in progress.`);
    }

    // 3. Discover eligible garages within 20 km (PostGIS primary, Prisma fallback).
    const orderedCandidates = await this.findEligibleGarages(params.lat, params.lng, vehicle.brand.name);

    const code = `SOS-${Math.floor(10000 + Math.random() * 89999)}`;
    const firstCandidate = orderedCandidates[0];

    if (!firstCandidate) {
      // No eligible garages within 20 km -> record eligibility for a rider refund request.
      const failed = await this.prisma.$transaction(async (tx) => {
        const sos = await tx.sosRequest.create({
          data: {
            code,
            riderId: rider.id,
            vehicleId: vehicle.id,
            area: params.area,
            address: params.address,
            lat: params.lat,
            lng: params.lng,
            gpsAccuracyMeters: params.gpsAccuracyMeters ?? 15,
            issueSummary: params.issueSummary,
            status: SosStatus.FAILED_NO_GARAGE,
            bikeSosFeeInr: payment.amountInr,
            bikeSosFeePaid: true,
            idempotencyKey: params.idempotencyKey,
            statusHistory: {
              create: [
                {
                  status: SosStatus.SEARCHING,
                  label: 'SOS Activated',
                  detail: `Locked at ${params.area}. Checking verified garages within ${SOS_DISPATCH_RADIUS_KM} km.`,
                  actorUserId: params.userId,
                },
                {
                  status: SosStatus.FAILED_NO_GARAGE,
                  label: 'No Garage Available',
                  detail: `No online garage available within ${SOS_DISPATCH_RADIUS_KM} km. A ₹${payment.amountInr} refund may be requested.`,
                },
              ],
            },
          },
        });

        await tx.sosRefund.create({
          data: {
            sosRequestId: sos.id,
            eligibility: 'ELIGIBLE_NO_GARAGE_ACCEPTED',
            amountInr: payment.amountInr,
            status: RefundStatus.NONE,
          },
        });

        return sos;
      });

      socketGateway.emitToUser(params.userId, 'sos:failed', {
        sosId: failed.id,
        refundAmountInr: payment.amountInr,
      });
      await this.notifyRider(
        params.userId,
        `No garage available (${failed.code})`,
        'Your SOS fee remains paid. Retry this request later or submit a refund request.',
        { sosId: failed.id }
      );
      return failed;
    }

    const routeInfo = await getRoadDistanceAndEta(params.lat, params.lng, firstCandidate.lat, firstCandidate.lng);
    const quote = computeAuthoritativeSosPricing(routeInfo.distanceKm, {
      riderSosFeeInr: payment.amountInr,
    });
    const offerExpiresAt = new Date(Date.now() + SOS_GARAGE_RESPONSE_WINDOW_MS);

    const createdSos = await this.prisma.$transaction(async (tx) => {
      const sos = await tx.sosRequest.create({
        data: {
          code,
          riderId: rider.id,
          vehicleId: vehicle.id,
          area: params.area,
          address: params.address,
          lat: params.lat,
          lng: params.lng,
          gpsAccuracyMeters: params.gpsAccuracyMeters ?? 15,
          issueSummary: params.issueSummary,
          status: SosStatus.OFFERED,
          currentGarageId: firstCandidate.id,
          attemptNumber: 1,
          offerExpiresAt,
          garageDistanceKm: quote.roadDistanceKm,
          etaMinutes: routeInfo.etaMinutes,
          bikeSosFeeInr: quote.riderSosFeeInr,
          garageBaseFeeInr: quote.garageBaseFeeInr,
          extraKmFeeInr: quote.extraKmFeeInr,
          totalGarageFeeInr: quote.totalGarageFeeInr,
          bikeSosFeePaid: true,
          idempotencyKey: params.idempotencyKey,
          dispatchQueue: {
            create: {
              orderedGarageIds: orderedCandidates.map((c) => c.id),
              currentIndex: 0,
            },
          },
          dispatchAttempts: {
            create: {
              garageBranchId: firstCandidate.id,
              attemptOrder: 1,
              distanceKm: quote.roadDistanceKm,
              status: DispatchAttemptStatus.OFFERED,
              expiresAt: offerExpiresAt,
            },
          },
          statusHistory: {
            create: {
              status: SosStatus.OFFERED,
              label: `Offered to ${firstCandidate.name}`,
              detail: `${quote.roadDistanceKm} km away · 60s acceptance window`,
              actorUserId: params.userId,
            },
          },
        },
        include: { dispatchAttempts: true, statusHistory: true },
      });

      return sos;
    });

    // Schedule the authoritative 60-second response window.
    await scheduleSosAttemptTimeout(
      { sosRequestId: createdSos.id, garageBranchId: firstCandidate.id, attemptOrder: 1 },
      SOS_GARAGE_RESPONSE_WINDOW_MS
    );

    socketGateway.emitToGarage(firstCandidate.id, 'sos:offer', {
      sosId: createdSos.id,
      code: createdSos.code,
      vehicle: `${vehicle.brand.name} ${vehicle.modelName}`,
      area: params.area,
      distanceKm: quote.roadDistanceKm,
      totalGarageFeeInr: quote.totalGarageFeeInr,
      expiresAt: offerExpiresAt.toISOString(),
    });
    socketGateway.emitToRole('ADMIN', 'sos:created', { sosId: createdSos.id, code: createdSos.code });

    return createdSos;
  }

  async retrySos(params: {
    sosRequestId: string;
    userId: string;
    location?: { lat: number; lng: number; area?: string; address?: string; gpsAccuracyMeters?: number };
  }) {
    const sos = await this.prisma.sosRequest.findUnique({
      where: { id: params.sosRequestId },
      include: {
        rider: { include: { user: true } },
        vehicle: { include: { brand: true } },
        sosRefund: { include: { refund: true } },
      },
    });
    if (!sos || sos.rider.userId !== params.userId) {
      throw new AppError(404, 'SOS_NOT_FOUND', 'SOS request not found.');
    }
    if (sos.status !== SosStatus.FAILED_NO_GARAGE) {
      throw new AppError(409, 'SOS_NOT_RETRYABLE', 'Only an SOS with no accepting garage can be retried.');
    }
    if (
      sos.sosRefund &&
      (sos.sosRefund.status === RefundStatus.INITIATED ||
        sos.sosRefund.status === RefundStatus.APPROVED ||
        sos.sosRefund.status === RefundStatus.PROCESSED)
    ) {
      throw new AppError(409, 'SOS_REFUND_IN_PROGRESS', 'This SOS has a refund request in progress or completed.');
    }

    const payment = await this.prisma.payment.findFirst({
      where: {
        userId: params.userId,
        purpose: PaymentPurpose.SOS_FEE,
        referenceId: sos.idempotencyKey,
        status: PaymentStatus.CAPTURED,
      },
      select: { id: true, amountInr: true },
    });
    if (!payment || !sos.bikeSosFeePaid) {
      throw new AppError(409, 'SOS_FEE_NOT_PAID', 'A captured SOS fee is required to retry this request.');
    }

    const location = {
      lat: params.location?.lat ?? sos.lat,
      lng: params.location?.lng ?? sos.lng,
      area: params.location?.area ?? sos.area,
      address: params.location?.address ?? sos.address,
      gpsAccuracyMeters: params.location?.gpsAccuracyMeters ?? sos.gpsAccuracyMeters,
    };
    const candidates = await this.findEligibleGarages(location.lat, location.lng, sos.vehicle.brand.name);
    if (candidates.length === 0) {
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.sosRequest.updateMany({
          where: { id: sos.id, status: SosStatus.FAILED_NO_GARAGE },
          data: location,
        });
        if (claimed.count !== 1) {
          throw new AppError(409, 'SOS_RETRY_IN_PROGRESS', 'This SOS retry has already started.');
        }

        await tx.sosStatusHistory.create({
          data: {
            sosRequestId: sos.id,
            status: SosStatus.FAILED_NO_GARAGE,
            label: 'Retry Unavailable',
            detail: `No online garage is currently available within ${SOS_DISPATCH_RADIUS_KM} km. Your existing ₹${payment.amountInr} SOS fee remains paid.`,
            actorUserId: params.userId,
          },
        });
        await tx.sosRefund.upsert({
          where: { sosRequestId: sos.id },
          update: {
            eligibility: 'ELIGIBLE_NO_GARAGE_ACCEPTED',
            amountInr: payment.amountInr,
          },
          create: {
            sosRequestId: sos.id,
            eligibility: 'ELIGIBLE_NO_GARAGE_ACCEPTED',
            amountInr: payment.amountInr,
            status: RefundStatus.NONE,
          },
        });
      });

      const notification = await this.prisma.notification.create({
        data: {
          userId: params.userId,
          targetRole: 'RIDER',
          title: `No garage available (${sos.code})`,
          message: 'Your SOS fee remains paid. Retry this request later or submit a refund request.',
          type: 'sos',
        },
      });
      await dispatchPushNotification(this.prisma, {
        userId: params.userId,
        notificationId: notification.id,
        title: notification.title,
        body: notification.message,
        data: { sosId: sos.id },
      });
      return { status: SosStatus.FAILED_NO_GARAGE, sosRequestId: sos.id };
    }

    const firstCandidate = candidates[0];
    const routeInfo = await getRoadDistanceAndEta(
      location.lat,
      location.lng,
      firstCandidate.lat,
      firstCandidate.lng
    );
    const quote = computeAuthoritativeSosPricing(routeInfo.distanceKm, {
      riderSosFeeInr: payment.amountInr,
    });
    const attemptOrder = sos.attemptNumber + 1;
    const expiresAt = new Date(Date.now() + SOS_GARAGE_RESPONSE_WINDOW_MS);

    const offered = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.sosRequest.updateMany({
        where: { id: sos.id, status: SosStatus.FAILED_NO_GARAGE },
        data: {
          ...location,
          status: SosStatus.OFFERED,
          currentGarageId: firstCandidate.id,
          attemptNumber: attemptOrder,
          offerExpiresAt: expiresAt,
          garageDistanceKm: quote.roadDistanceKm,
          etaMinutes: routeInfo.etaMinutes,
          garageBaseFeeInr: quote.garageBaseFeeInr,
          extraKmFeeInr: quote.extraKmFeeInr,
          totalGarageFeeInr: quote.totalGarageFeeInr,
          bikeSosFeeInr: payment.amountInr,
          bikeSosFeePaid: true,
        },
      });
      if (claimed.count !== 1) {
        throw new AppError(409, 'SOS_RETRY_IN_PROGRESS', 'This SOS retry has already started.');
      }

      await tx.sosDispatchQueue.upsert({
        where: { sosRequestId: sos.id },
        update: { orderedGarageIds: candidates.map((candidate) => candidate.id), currentIndex: 0 },
        create: {
          sosRequestId: sos.id,
          orderedGarageIds: candidates.map((candidate) => candidate.id),
          currentIndex: 0,
        },
      });

      const existingAttempt = await tx.sosDispatchAttempt.findUnique({
        where: { sosRequestId_garageBranchId: { sosRequestId: sos.id, garageBranchId: firstCandidate.id } },
        select: { id: true },
      });
      const attemptData = {
        attemptOrder,
        distanceKm: quote.roadDistanceKm,
        status: DispatchAttemptStatus.OFFERED,
        offeredAt: new Date(),
        expiresAt,
        respondedAt: null,
        reason: null,
      };
      if (existingAttempt) {
        await tx.sosDispatchAttempt.update({ where: { id: existingAttempt.id }, data: attemptData });
      } else {
        await tx.sosDispatchAttempt.create({
          data: {
            sosRequestId: sos.id,
            garageBranchId: firstCandidate.id,
            ...attemptData,
          },
        });
      }

      await tx.sosStatusHistory.create({
        data: {
          sosRequestId: sos.id,
          status: SosStatus.OFFERED,
          label: `Retry offered to ${firstCandidate.name}`,
          detail: `${quote.roadDistanceKm} km · Attempt #${attemptOrder} · Existing SOS fee remains paid`,
          actorUserId: params.userId,
        },
      });

      return { riderUserId: sos.rider.userId };
    });

    await scheduleSosAttemptTimeout(
      { sosRequestId: sos.id, garageBranchId: firstCandidate.id, attemptOrder },
      SOS_GARAGE_RESPONSE_WINDOW_MS
    );
    socketGateway.emitToGarage(firstCandidate.id, 'sos:offer', {
      sosId: sos.id,
      code: sos.code,
      vehicle: `${sos.vehicle.brand.name} ${sos.vehicle.modelName}`,
      area: location.area,
      distanceKm: quote.roadDistanceKm,
      totalGarageFeeInr: quote.totalGarageFeeInr,
      expiresAt: expiresAt.toISOString(),
    });
    socketGateway.emitToUser(offered.riderUserId, 'sos:retry_offered', {
      sosId: sos.id,
      garageName: firstCandidate.name,
      attemptNumber: attemptOrder,
    });
    const notification = await this.prisma.notification.create({
      data: {
        userId: offered.riderUserId,
        targetRole: 'RIDER',
        title: `SOS retry sent (${sos.code})`,
        message: `Your already-paid request is now offered to ${firstCandidate.name}.`,
        type: 'sos',
      },
    });
    await dispatchPushNotification(this.prisma, {
      userId: offered.riderUserId,
      notificationId: notification.id,
      title: notification.title,
      body: notification.message,
      data: { sosId: sos.id, garageId: firstCandidate.id },
    });

    return {
      status: SosStatus.OFFERED,
      sosRequestId: sos.id,
      garageName: firstCandidate.name,
      attemptNumber: attemptOrder,
    };
  }

  /**
   * Atomic acceptance using Prisma transaction + UNIQUE (sos_request_id) on SosAssignment.
   * Prevents multiple garages from accepting the same SOS simultaneously.
   */
  async acceptSos(params: {
    sosRequestId: string;
    garageBranchId: string;
    actorUserId: string;
    mechanicId?: string;
  }) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const sos = await tx.sosRequest.findUnique({ where: { id: params.sosRequestId } });
      if (!sos) throw new AppError(404, 'SOS_NOT_FOUND', 'SOS request not found.');

      if (sos.status !== SosStatus.OFFERED || sos.currentGarageId !== params.garageBranchId) {
        throw new AppError(409, 'SOS_OFFER_EXPIRED', 'This SOS offer is no longer assigned to your garage.');
      }

      if (sos.offerExpiresAt && sos.offerExpiresAt < new Date()) {
        throw new AppError(409, 'SOS_WINDOW_ELAPSED', 'The 60-second acceptance window has elapsed.');
      }

      const garage = await tx.garageBranch.findUnique({ where: { id: params.garageBranchId } });
      if (!garage || !garage.isVerified || !garage.sosEnabled) {
        throw new AppError(403, 'GARAGE_INELIGIBLE', 'Garage is not verified or SOS-enabled.');
      }

      // Conditional update ensures single transition from OFFERED -> ACCEPTED
      const claimed = await tx.sosRequest.updateMany({
        where: {
          id: sos.id,
          status: SosStatus.OFFERED,
          currentGarageId: params.garageBranchId,
        },
        data: {
          status: SosStatus.ACCEPTED,
          offerExpiresAt: null,
        },
      });
      if (claimed.count === 0) {
        throw new AppError(409, 'SOS_ALREADY_CLAIMED', 'Another garage already accepted or offer expired.');
      }

      const mechanic = params.mechanicId
        ? await tx.garageMechanic.findFirst({
            where: { id: params.mechanicId, garageBranchId: params.garageBranchId, deletedAt: null },
          })
        : await tx.garageMechanic.findFirst({
            where: { garageBranchId: params.garageBranchId, status: 'AVAILABLE', deletedAt: null },
          });

      await tx.sosDispatchAttempt.updateMany({
        where: {
          sosRequestId: sos.id,
          garageBranchId: params.garageBranchId,
          status: DispatchAttemptStatus.OFFERED,
        },
        data: { status: DispatchAttemptStatus.ACCEPTED, respondedAt: new Date() },
      });

      const assignment = await tx.sosAssignment.create({
        data: {
          sosRequestId: sos.id,
          garageBranchId: params.garageBranchId,
          garageMechanicId: mechanic?.id,
        },
      });

      if (mechanic) {
        await tx.garageMechanic.update({
          where: { id: mechanic.id },
          data: { status: 'BUSY', activeJobs: { increment: 1 } },
        });
      }

      await tx.sosStatusHistory.create({
        data: {
          sosRequestId: sos.id,
          status: SosStatus.ACCEPTED,
          label: `Accepted by ${garage.name}`,
          detail: `Mechanic ${mechanic?.name || 'On-duty technician'} dispatched`,
          actorUserId: params.actorUserId,
        },
      });

      const rider = await tx.riderProfile.findUnique({ where: { id: sos.riderId } });
      return { sos, assignment, garage, mechanic, riderUserId: rider?.userId, attemptNumber: sos.attemptNumber };
    });

    await cancelSosAttemptTimeout(params.sosRequestId, updated.attemptNumber);

    if (updated.riderUserId) {
      socketGateway.emitToUser(updated.riderUserId, 'sos:accepted', {
        sosId: params.sosRequestId,
        garageName: updated.garage.name,
        mechanicName: updated.mechanic?.name,
        etaMinutes: updated.sos.etaMinutes,
      });

      const notif = await this.prisma.notification.create({
        data: {
          userId: updated.riderUserId,
          targetRole: 'RIDER',
          title: `Garage Accepted (${updated.sos.code})`,
          message: `${updated.garage.name} accepted your SOS. ETA ~${updated.sos.etaMinutes} min.`,
          type: 'sos',
        },
      });
      await dispatchPushNotification(this.prisma, {
        userId: updated.riderUserId,
        notificationId: notif.id,
        title: notif.title,
        body: notif.message,
        data: { sosId: params.sosRequestId },
      });
    }

    socketGateway.emitToSosRoom(params.sosRequestId, 'sos:status', {
      sosId: params.sosRequestId,
      status: SosStatus.ACCEPTED,
    });

    return updated.assignment;
  }

  async rejectOrTimeoutSos(params: {
    sosRequestId: string;
    garageBranchId: string;
    attemptOrder: number;
    outcome: 'REJECTED' | 'TIMED_OUT';
    reason?: string;
    actorUserId?: string;
  }) {
    const nextAction = await this.prisma.$transaction(async (tx) => {
      const sos = await tx.sosRequest.findUnique({
        where: { id: params.sosRequestId },
        include: { dispatchQueue: true },
      });
      if (!sos || sos.status !== SosStatus.OFFERED || sos.currentGarageId !== params.garageBranchId) {
        return null; // Already accepted/cancelled/advanced (idempotent)
      }

      await tx.sosDispatchAttempt.updateMany({
        where: {
          sosRequestId: sos.id,
          garageBranchId: params.garageBranchId,
          status: DispatchAttemptStatus.OFFERED,
        },
        data: {
          status: params.outcome === 'REJECTED' ? DispatchAttemptStatus.REJECTED : DispatchAttemptStatus.TIMED_OUT,
          respondedAt: new Date(),
          reason: params.reason || (params.outcome === 'TIMED_OUT' ? '60s acceptance window elapsed' : 'Declined'),
        },
      });

      const queueIds = sos.dispatchQueue?.orderedGarageIds || [];
      const currentIdx = sos.dispatchQueue?.currentIndex ?? 0;

      // Find next still-eligible garage
      let nextGarage = null;
      let nextIdx = currentIdx + 1;
      while (nextIdx < queueIds.length) {
        const candidate = await tx.garageBranch.findFirst({
          where: {
            id: queueIds[nextIdx],
            deletedAt: null,
            isVerified: true,
            verificationStatus: 'APPROVED',
            sosEnabled: true,
            temporaryPause: false,
          },
        });
        if (candidate) {
          nextGarage = candidate;
          break;
        }
        nextIdx += 1;
      }

      if (!nextGarage) {
        await tx.sosRequest.update({
          where: { id: sos.id },
          data: {
            status: SosStatus.FAILED_NO_GARAGE,
            currentGarageId: null,
            offerExpiresAt: null,
          },
        });

        const refundAmountInr = sos.bikeSosFeeInr;

        await tx.sosRefund.upsert({
          where: { sosRequestId: sos.id },
          update: {
            eligibility: 'ELIGIBLE_NO_GARAGE_ACCEPTED',
            amountInr: refundAmountInr,
          },
          create: {
            sosRequestId: sos.id,
            eligibility: 'ELIGIBLE_NO_GARAGE_ACCEPTED',
            amountInr: refundAmountInr,
            status: RefundStatus.NONE,
          },
        });

        await tx.sosStatusHistory.create({
          data: {
            sosRequestId: sos.id,
            status: SosStatus.FAILED_NO_GARAGE,
            label: 'No Garage Accepted',
            detail: `All garages skipped/timed out. A ₹${refundAmountInr} BIKE SOS refund may be requested.`,
          },
        });

        const rider = await tx.riderProfile.findUnique({ where: { id: sos.riderId } });
        return { kind: 'FAILED' as const, sos, riderUserId: rider?.userId, refundAmountInr };
      }

      const routeInfo = await getRoadDistanceAndEta(sos.lat, sos.lng, nextGarage.lat, nextGarage.lng);
      const quote = computeAuthoritativeSosPricing(routeInfo.distanceKm);
      const nextAttemptOrder = sos.attemptNumber + 1;
      const offerExpiresAt = new Date(Date.now() + SOS_GARAGE_RESPONSE_WINDOW_MS);

      await tx.sosRequest.update({
        where: { id: sos.id },
        data: {
          currentGarageId: nextGarage.id,
          attemptNumber: nextAttemptOrder,
          offerExpiresAt,
          garageDistanceKm: quote.roadDistanceKm,
          etaMinutes: routeInfo.etaMinutes,
          garageBaseFeeInr: quote.garageBaseFeeInr,
          extraKmFeeInr: quote.extraKmFeeInr,
          totalGarageFeeInr: quote.totalGarageFeeInr,
        },
      });

      await tx.sosDispatchQueue.update({
        where: { sosRequestId: sos.id },
        data: { currentIndex: nextIdx },
      });

      await tx.sosDispatchAttempt.create({
        data: {
          sosRequestId: sos.id,
          garageBranchId: nextGarage.id,
          attemptOrder: nextAttemptOrder,
          distanceKm: quote.roadDistanceKm,
          status: DispatchAttemptStatus.OFFERED,
          expiresAt: offerExpiresAt,
        },
      });

      await tx.sosStatusHistory.create({
        data: {
          sosRequestId: sos.id,
          status: SosStatus.OFFERED,
          label: `Cascaded to ${nextGarage.name}`,
          detail: `${quote.roadDistanceKm} km · Attempt #${nextAttemptOrder}`,
          actorUserId: params.actorUserId,
        },
      });

      return {
        kind: 'CASCADED' as const,
        sos,
        nextGarage,
        nextAttemptOrder,
        quote,
        offerExpiresAt,
      };
    });

    if (!nextAction) return { status: 'NO_OP' };

    await cancelSosAttemptTimeout(params.sosRequestId, params.attemptOrder);

    if (nextAction.kind === 'CASCADED') {
      await scheduleSosAttemptTimeout(
        {
          sosRequestId: nextAction.sos.id,
          garageBranchId: nextAction.nextGarage.id,
          attemptOrder: nextAction.nextAttemptOrder,
        },
        SOS_GARAGE_RESPONSE_WINDOW_MS
      );
      socketGateway.emitToGarage(nextAction.nextGarage.id, 'sos:offer', {
        sosId: nextAction.sos.id,
        code: nextAction.sos.code,
        distanceKm: nextAction.quote.roadDistanceKm,
        totalGarageFeeInr: nextAction.quote.totalGarageFeeInr,
        expiresAt: nextAction.offerExpiresAt.toISOString(),
      });
      socketGateway.emitToSosRoom(nextAction.sos.id, 'sos:cascaded', {
        sosId: nextAction.sos.id,
        attemptNumber: nextAction.nextAttemptOrder,
        garageName: nextAction.nextGarage.name,
      });
      const rider = await this.prisma.riderProfile.findUnique({
        where: { id: nextAction.sos.riderId },
        select: { userId: true },
      });
      if (rider) {
        await this.notifyRider(
          rider.userId,
          `SOS sent to another garage (${nextAction.sos.code})`,
          `The previous garage did not accept. Your existing paid request is now offered to ${nextAction.nextGarage.name}.`,
          { sosId: nextAction.sos.id, garageId: nextAction.nextGarage.id }
        );
      }
    } else if (nextAction.kind === 'FAILED' && nextAction.riderUserId) {
      socketGateway.emitToUser(nextAction.riderUserId, 'sos:failed', {
        sosId: nextAction.sos.id,
        refundAmountInr: nextAction.refundAmountInr,
      });
      await this.notifyRider(
        nextAction.riderUserId,
        `No garage accepted (${nextAction.sos.code})`,
        `No garage accepted your request. Your ₹${nextAction.refundAmountInr} SOS fee remains paid; retry or request a refund.`,
        { sosId: nextAction.sos.id }
      );
    }

    return nextAction;
  }

  async updateJobStatus(params: {
    sosRequestId: string;
    nextStatus: SosStatus;
    actorUserId: string;
    actorRole: string;
    garageBranchIds: string[];
  }) {
    const sos = await this.prisma.sosRequest.findUnique({
      where: { id: params.sosRequestId },
      include: { assignment: true, rider: true },
    });
    if (!sos) throw new AppError(404, 'SOS_NOT_FOUND', 'SOS request not found.');

    if (
      params.actorRole !== 'ADMIN' &&
      (!sos.assignment || !params.garageBranchIds.includes(sos.assignment.garageBranchId))
    ) {
      throw new AppError(403, 'FORBIDDEN_SOS_UPDATE', 'Only the assigned garage or admin can update job status.');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.sosRequest.update({
        where: { id: sos.id },
        data: { status: params.nextStatus },
      });

      await tx.sosStatusHistory.create({
        data: {
          sosRequestId: sos.id,
          status: params.nextStatus,
          label: params.nextStatus.replace(/_/g, ' '),
          detail: `Updated to ${params.nextStatus}`,
          actorUserId: params.actorUserId,
        },
      });

      if (params.nextStatus === SosStatus.ARRIVED && sos.assignment) {
        await tx.sosAssignment.update({
          where: { id: sos.assignment.id },
          data: { arrivedAt: new Date() },
        });
      }

      if (
        (params.nextStatus === SosStatus.REPAIR_COMPLETED ||
          params.nextStatus === SosStatus.UNABLE_TO_SERVICE) &&
        sos.assignment
      ) {
        await tx.sosAssignment.update({
          where: { id: sos.assignment.id },
          data: { completedAt: new Date() },
        });
        if (sos.assignment.garageMechanicId) {
          await tx.garageMechanic.update({
            where: { id: sos.assignment.garageMechanicId },
            data: {
              status: 'AVAILABLE',
              activeJobs: { decrement: 1 },
              completedJobs: { increment: 1 },
            },
          });
        }
      }

      if (params.nextStatus === SosStatus.UNABLE_TO_SERVICE) {
        const refundAmountInr = sos.bikeSosFeeInr;
        await tx.sosRefund.create({
          data: {
            sosRequestId: sos.id,
            eligibility: 'ELIGIBLE_UNABLE_TO_SERVICE_ONSITE',
            amountInr: refundAmountInr,
            status: RefundStatus.NONE,
          },
        });
      }
    });

    await recordAuditLog(this.prisma, {
      actorUserId: params.actorUserId,
      actorName: params.actorUserId,
      actorRole: params.actorRole,
      action: `SOS_STATUS_${params.nextStatus}`,
      module: 'SOS',
      entity: sos.code,
      previousValue: sos.status,
      updatedValue: params.nextStatus,
    });

    socketGateway.emitToSosRoom(sos.id, 'sos:status', { sosId: sos.id, status: params.nextStatus });
    socketGateway.emitToUser(sos.rider.userId, 'sos:status', { sosId: sos.id, status: params.nextStatus });

    return { ok: true, status: params.nextStatus };
  }

  async recordMechanicLocation(params: {
    sosRequestId: string;
    lat: number;
    lng: number;
    heading?: number;
    speedKmph?: number;
    garageBranchIds: string[];
  }) {
    const sos = await this.prisma.sosRequest.findUnique({
      where: { id: params.sosRequestId },
      include: { assignment: true, rider: true },
    });
    if (!sos || !sos.assignment || !sos.assignment.garageMechanicId) {
      throw new AppError(404, 'ASSIGNMENT_NOT_FOUND', 'Active mechanic assignment required.');
    }
    if (!params.garageBranchIds.includes(sos.assignment.garageBranchId)) {
      throw new AppError(403, 'FORBIDDEN_LOCATION_POST', 'Unauthorized garage branch.');
    }
    if (TERMINAL_SOS_STATUSES.includes(sos.status)) {
      throw new AppError(400, 'SOS_NOT_ACTIVE', 'Location tracking stops automatically after job completion.');
    }

    const loc = await this.prisma.mechanicLocation.create({
      data: {
        sosAssignmentId: sos.assignment.id,
        garageMechanicId: sos.assignment.garageMechanicId,
        lat: params.lat,
        lng: params.lng,
        heading: params.heading,
        speedKmph: params.speedKmph,
      },
    });

    const route = await getRoadDistanceAndEta(params.lat, params.lng, sos.lat, sos.lng);
    await this.prisma.sosRequest.update({
      where: { id: sos.id },
      data: { etaMinutes: route.etaMinutes },
    });

    socketGateway.emitToSosRoom(sos.id, 'sos:mechanic_location', {
      sosId: sos.id,
      lat: params.lat,
      lng: params.lng,
      etaMinutes: route.etaMinutes,
      recordedAt: loc.recordedAt.toISOString(),
    });

    return { loc, etaMinutes: route.etaMinutes };
  }
}
