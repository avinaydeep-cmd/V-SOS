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

const TERMINAL_SOS_STATUSES: SosStatus[] = [
  SosStatus.REPAIR_COMPLETED,
  SosStatus.UNABLE_TO_SERVICE,
  SosStatus.FAILED_NO_GARAGE,
  SosStatus.CANCELLED,
];

export class SosDispatchService {
  constructor(private readonly prisma: PrismaClient) {}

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
      where: { riderId: rider.id, status: { notIn: TERMINAL_SOS_STATUSES } },
      include: { dispatchAttempts: true, assignment: true, statusHistory: true },
    });
    if (activeExisting) {
      throw new AppError(409, 'ACTIVE_SOS_EXISTS', `Active SOS (${activeExisting.code}) is already in progress.`);
    }

    // 3. Discover eligible garages within 0-50 km (PostGIS primary, Prisma fallback)
    let orderedCandidates = await findNearbyEligibleGaragesPostGIS(
      this.prisma,
      params.lat,
      params.lng,
      vehicle.brand.name,
      50
    );

    if (orderedCandidates.length === 0) {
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

      orderedCandidates = branches
        .map((b) => {
          const km = haversineDistanceKm(params.lat, params.lng, b.lat, b.lng);
          const brandMatch = b.brandCompatibility.some(
            (cb) => cb.brand.name.toLowerCase() === vehicle.brand.name.toLowerCase()
          );
          return {
            id: b.id,
            name: b.name,
            area: b.area,
            address: b.address,
            phone: b.phone,
            lat: b.lat,
            lng: b.lng,
            distanceMeters: km * 1000,
            ratingAvg: b.ratingAvg,
            sosEnabled: b.sosEnabled,
            brandMatch,
          };
        })
        .filter((c) => c.distanceMeters <= 50_000)
        .sort((a, b) => Number(b.brandMatch) - Number(a.brandMatch) || a.distanceMeters - b.distanceMeters);
    }

    const code = `SOS-${Math.floor(10000 + Math.random() * 89999)}`;
    const firstCandidate = orderedCandidates[0];

    if (!firstCandidate) {
      // No eligible garages within 50 km -> mark failed & automatically create a fee refund.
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
                  detail: `Locked at ${params.area}. Checking 0-50 km verified garages.`,
                  actorUserId: params.userId,
                },
                {
                  status: SosStatus.FAILED_NO_GARAGE,
                  label: 'No Garage Available',
                  detail: `No SOS-enabled garage available within 50 km. ₹${payment.amountInr} refund initiated.`,
                },
              ],
            },
          },
        });

        const refund = await tx.refund.create({
          data: {
            code: `REF-${Math.floor(10000 + Math.random() * 89999)}`,
            paymentId: payment.id,
            riderId: rider.id,
            amountInr: payment.amountInr,
            reason: 'No SOS-enabled garage available within 50 km.',
            status: RefundStatus.INITIATED,
          },
        });

        await tx.sosRefund.create({
          data: {
            sosRequestId: sos.id,
            refundId: refund.id,
            eligibility: 'ELIGIBLE_NO_GARAGE_ACCEPTED',
            amountInr: payment.amountInr,
            status: RefundStatus.INITIATED,
          },
        });

        return sos;
      });

      socketGateway.emitToUser(params.userId, 'sos:failed', {
        sosId: failed.id,
        refundAmountInr: payment.amountInr,
      });
      return failed;
    }

    const routeInfo = await getRoadDistanceAndEta(params.lat, params.lng, firstCandidate.lat, firstCandidate.lng);
    const quote = computeAuthoritativeSosPricing(routeInfo.distanceKm, {
      riderSosFeeInr: payment.amountInr,
    });
    const offerExpiresAt = new Date(Date.now() + 30_000);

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
              detail: `${quote.roadDistanceKm} km away · 30s acceptance window`,
              actorUserId: params.userId,
            },
          },
        },
        include: { dispatchAttempts: true, statusHistory: true },
      });

      return sos;
    });

    // Schedule authoritative 30-second BullMQ timeout
    await scheduleSosAttemptTimeout(
      { sosRequestId: createdSos.id, garageBranchId: firstCandidate.id, attemptOrder: 1 },
      30_000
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
        throw new AppError(409, 'SOS_WINDOW_ELAPSED', 'The 30-second acceptance window has elapsed.');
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
          reason: params.reason || (params.outcome === 'TIMED_OUT' ? '30s acceptance window elapsed' : 'Declined'),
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

        const feePayment = await tx.payment.findFirst({
          where: {
            purpose: PaymentPurpose.SOS_FEE,
            referenceId: sos.idempotencyKey,
            status: PaymentStatus.CAPTURED,
          },
          select: { id: true },
        });
        const refundAmountInr = sos.bikeSosFeeInr;
        const refund = await tx.refund.create({
          data: {
            code: `REF-${Math.floor(10000 + Math.random() * 89999)}`,
            riderId: sos.riderId,
            paymentId: feePayment?.id,
            amountInr: refundAmountInr,
            reason: 'All eligible garages declined or timed out.',
            status: RefundStatus.INITIATED,
          },
        });

        await tx.sosRefund.create({
          data: {
            sosRequestId: sos.id,
            refundId: refund.id,
            eligibility: 'ELIGIBLE_NO_GARAGE_ACCEPTED',
            amountInr: refundAmountInr,
            status: RefundStatus.INITIATED,
          },
        });

        await tx.sosStatusHistory.create({
          data: {
            sosRequestId: sos.id,
            status: SosStatus.FAILED_NO_GARAGE,
            label: 'No Garage Accepted',
            detail: `All garages skipped/timed out. ₹${refundAmountInr} BIKE SOS refund initiated.`,
          },
        });

        const rider = await tx.riderProfile.findUnique({ where: { id: sos.riderId } });
        return { kind: 'FAILED' as const, sos, riderUserId: rider?.userId, refundAmountInr };
      }

      const routeInfo = await getRoadDistanceAndEta(sos.lat, sos.lng, nextGarage.lat, nextGarage.lng);
      const quote = computeAuthoritativeSosPricing(routeInfo.distanceKm);
      const nextAttemptOrder = sos.attemptNumber + 1;
      const offerExpiresAt = new Date(Date.now() + 30_000);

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
        30_000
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
    } else if (nextAction.kind === 'FAILED' && nextAction.riderUserId) {
      socketGateway.emitToUser(nextAction.riderUserId, 'sos:failed', {
        sosId: nextAction.sos.id,
        refundAmountInr: nextAction.refundAmountInr,
      });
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
        const feePayment = await tx.payment.findFirst({
          where: {
            purpose: PaymentPurpose.SOS_FEE,
            referenceId: sos.idempotencyKey,
            status: PaymentStatus.CAPTURED,
          },
          select: { id: true },
        });
        const refundAmountInr = sos.bikeSosFeeInr;
        const refund = await tx.refund.create({
          data: {
            code: `REF-${Math.floor(10000 + Math.random() * 89999)}`,
            riderId: sos.riderId,
            paymentId: feePayment?.id,
            amountInr: refundAmountInr,
            reason: 'Mechanic arrived on-site but vehicle could not be serviced on-site.',
            status: RefundStatus.INITIATED,
          },
        });
        await tx.sosRefund.create({
          data: {
            sosRequestId: sos.id,
            refundId: refund.id,
            eligibility: 'ELIGIBLE_UNABLE_TO_SERVICE_ONSITE',
            amountInr: refundAmountInr,
            status: RefundStatus.INITIATED,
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
