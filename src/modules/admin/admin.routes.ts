import {
  AuthRoleType,
  ComplaintStatus,
  ListingModerationStatus,
  PrismaClient,
  RefundStatus,
  SosStatus,
  VerificationStatus,
} from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { recordAuditLog } from '../../common/audit.service';
import { AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';
import { env } from '../../config/env';
import { dispatchPushNotification } from '../../integrations/fcm.service';
import { createPresignedReadUrl } from '../../integrations/r2.service';
import { issueRazorpayRefund } from '../../integrations/razorpay.service';
import { socketGateway } from '../../realtime/socket.gateway';
import { hashPassword, normalizeIndianPhone } from '../auth/auth.service';

const VerifyOutletSchema = z.object({
  status: z.nativeEnum(VerificationStatus),
  note: z.string().max(400).optional(),
});

const UpdateCallOnlySchema = z.object({
  isCallOnly: z.boolean(),
});

const ModerateListingSchema = z.object({
  status: z.nativeEnum(ListingModerationStatus),
  note: z.string().max(400).optional(),
});

const UpdateRefundSchema = z.object({
  status: z.nativeEnum(RefundStatus),
  note: z.string().max(400).optional(),
});

const ResolveComplaintSchema = z.object({
  finalStatus: z.nativeEnum(ComplaintStatus),
  adminNote: z.string().min(3).max(600),
});

const UpdatePlanSchema = z.object({
  priceInr: z.number().int().positive().optional(),
  isActive: z.boolean().optional(),
  description: z.string().max(300).optional(),
});

const UpsertSettingSchema = z.object({
  key: z.string().min(2).max(80),
  value: z.string().min(1).max(300),
  description: z.string().max(300).optional(),
});

const AssignRoleSchema = z.object({
  role: z.nativeEnum(AuthRoleType),
  garageBranchId: z.string().uuid().optional(),
  showroomBranchId: z.string().uuid().optional(),
});

const CreateStaffSchema = z.object({
  fullName: z.string().min(2).max(80),
  countryCode: z.string().min(2).max(5).default('+91'),
  phone: z.string().min(7).max(20),
  password: z.string().min(6).max(128),
  role: z.nativeEnum(AuthRoleType).default(AuthRoleType.ADMIN),
});

const CreateAnnouncementSchema = z.object({
  title: z.string().min(3).max(120),
  body: z.string().min(5).max(800),
  targetRole: z.nativeEnum(AuthRoleType).optional(),
});

const AdminRidersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().max(100).optional(),
});

export function createAdminRouter(prisma: PrismaClient): Router {
  const router = Router();
  router.use(requireAuth, requireRole('ADMIN'));

  router.get(
    '/overview',
    asyncHandler(async (_req, res) => {
      const now = new Date();
      const trendStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6));
      const demandStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 29));
      const [
        ridersCount,
        garages,
        showrooms,
        sosRequests,
        totalSosCount,
        activeSosCount,
        failedSosCount,
        sosTrendRows,
        demandZoneRows,
        bookingsCount,
        refunds,
        complaints,
        plans,
        settings,
        auditLogs,
        announcements,
        listings,
      ] = await Promise.all([
        prisma.riderProfile.count(),
        prisma.garageBranch.findMany({
          where: { deletedAt: null },
          include: {
            garage: {
              select: { ownerUserId: true, legalName: true, ownerName: true, complaintsCount: true, qualityFlagged: true },
            },
            documents: true,
            subscriptions: {
              include: { plan: true, transactions: { orderBy: { createdAt: 'desc' } } },
              orderBy: { createdAt: 'desc' },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.showroomBranch.findMany({
          where: { deletedAt: null },
          include: {
            showroom: { include: { brand: true } },
            supervisors: {
              where: { deletedAt: null },
              include: {
                subscriptions: {
                  include: { plan: true, transactions: { orderBy: { createdAt: 'desc' } } },
                  orderBy: { createdAt: 'desc' },
                },
              },
            },
            subscriptions: {
              include: { plan: true, transactions: { orderBy: { createdAt: 'desc' } } },
              orderBy: { createdAt: 'desc' },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.sosRequest.findMany({
          include: {
            rider: { include: { user: { include: { profile: true } } } },
            currentGarage: { select: { id: true, name: true, area: true } },
            sosRefund: true,
            statusHistory: { orderBy: { createdAt: 'asc' } },
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
        prisma.sosRequest.count(),
        prisma.sosRequest.count({
          where: {
            status: {
              in: [
                SosStatus.SEARCHING,
                SosStatus.OFFERED,
                SosStatus.ACCEPTED,
                SosStatus.EN_ROUTE,
                SosStatus.ARRIVED,
                SosStatus.INSPECTING,
                SosStatus.REPAIR_POSSIBLE,
                SosStatus.TOWING_REQUIRED,
              ],
            },
          },
        }),
        prisma.sosRequest.count({
          where: { status: { in: [SosStatus.FAILED_NO_GARAGE, SosStatus.UNABLE_TO_SERVICE] } },
        }),
        prisma.sosRequest.findMany({
          where: { createdAt: { gte: trendStart, lte: now } },
          select: { createdAt: true, status: true },
        }),
        prisma.sosRequest.groupBy({
          by: ['area'],
          where: { createdAt: { gte: demandStart, lte: now } },
          _count: { area: true },
          orderBy: { _count: { area: 'desc' } },
          take: 7,
        }),
        prisma.serviceBooking.count(),
        prisma.refund.findMany({
          include: {
            payment: true,
            transactions: true,
            sosRefund: {
              include: {
                sosRequest: {
                  include: { rider: { include: { user: { include: { profile: true } } } } },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.complaint.findMany({
          include: {
            garageBranch: { select: { id: true, name: true } },
            showroomBranch: { select: { id: true, name: true } },
            resolutions: { orderBy: { createdAt: 'desc' } },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.subscriptionPlan.findMany({ orderBy: [{ ownerType: 'asc' }, { priceInr: 'asc' }] }),
        prisma.systemSetting.findMany({ orderBy: { key: 'asc' } }),
        prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }),
        prisma.announcement.findMany({ where: { active: true }, orderBy: { createdAt: 'desc' }, take: 20 }),
        prisma.marketplaceListing.findMany({
          where: { deletedAt: null },
          include: {
            seller: true,
            category: true,
            moderation: true,
            images: { orderBy: { sortOrder: 'asc' } },
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
      ]);
      const listingRecords = await Promise.all(
        listings.map(async (listing) => ({
          ...listing,
          images: await Promise.all(
            listing.images.map(async (image) => ({
              id: image.id,
              url: await createPresignedReadUrl(image.r2ObjectKey),
              sortOrder: image.sortOrder,
            }))
          ),
        }))
      );
      const trendByDate = new Map<string, { requests: number; accepted: number }>();
      for (let dayOffset = 0; dayOffset < 7; dayOffset += 1) {
        const date = new Date(trendStart);
        date.setUTCDate(date.getUTCDate() + dayOffset);
        trendByDate.set(date.toISOString().slice(0, 10), { requests: 0, accepted: 0 });
      }
      const acceptedDispatchStatuses = new Set<SosStatus>([
        SosStatus.ACCEPTED,
        SosStatus.EN_ROUTE,
        SosStatus.ARRIVED,
        SosStatus.INSPECTING,
        SosStatus.REPAIR_POSSIBLE,
        SosStatus.REPAIR_COMPLETED,
        SosStatus.TOWING_REQUIRED,
        SosStatus.UNABLE_TO_SERVICE,
      ]);
      for (const request of sosTrendRows) {
        const day = trendByDate.get(request.createdAt.toISOString().slice(0, 10));
        if (day) {
          day.requests += 1;
          if (acceptedDispatchStatuses.has(request.status)) day.accepted += 1;
        }
      }
      const sosTrend = [...trendByDate.entries()].map(([date, counts]) => ({
        day: new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`)),
        ...counts,
      }));

      res.json({
        success: true,
        data: {
          kpis: {
            ridersCount,
            garagesCount: garages.length,
            showroomsCount: showrooms.length,
            bookingsCount,
            totalSosCount,
            activeSosCount,
            failedSosCount,
            pendingRefundsCount: refunds.filter((r) => r.status === RefundStatus.INITIATED).length,
            openComplaintsCount: complaints.filter((c) => c.status !== ComplaintStatus.RESOLVED).length,
          },
          analytics: {
            sosTrend,
            demandZones: demandZoneRows.map((zone) => ({ area: zone.area, requests: zone._count.area })),
          },
          garages,
          showrooms,
          sosRequests,
          refunds,
          complaints,
          plans,
          settings,
          auditLogs,
          announcements,
          listings: listingRecords,
        },
      });
    })
  );

  router.get(
    '/riders',
    validateRequest({ query: AdminRidersQuerySchema }),
    asyncHandler(async (req, res) => {
      const { page, limit, search } = AdminRidersQuerySchema.parse(req.query);
      const where = search
        ? {
            user: {
              is: {
                OR: [
                  { phone: { contains: search, mode: 'insensitive' as const } },
                  { profile: { is: { fullName: { contains: search, mode: 'insensitive' as const } } } },
                ],
              },
            },
          }
        : {};
      const [total, riderProfiles] = await Promise.all([
        prisma.riderProfile.count({ where }),
        prisma.riderProfile.findMany({
          where,
          include: {
            user: { select: { phone: true, profile: { select: { fullName: true } } } },
            addresses: { where: { isDefault: true }, select: { area: true }, take: 1 },
            vehicles: {
              where: { deletedAt: null },
              select: { id: true, brand: { select: { name: true } }, modelName: true, regNumber: true },
              orderBy: { createdAt: 'desc' },
              take: 3,
            },
            _count: { select: { vehicles: { where: { deletedAt: null } } } },
          },
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);

      res.json({
        success: true,
        data: {
          riders: riderProfiles.map((rider) => ({
            id: rider.id,
            name: rider.user.profile?.fullName || 'Rider',
            phone: rider.user.phone,
            area: rider.addresses[0]?.area || null,
            createdAt: rider.createdAt,
            vehicleCount: rider._count.vehicles,
            vehicles: rider.vehicles.map((vehicle) => ({
              id: vehicle.id,
              brand: vehicle.brand.name,
              model: vehicle.modelName,
              regNumber: vehicle.regNumber,
            })),
          })),
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    })
  );

  router.get(
    '/staff',
    asyncHandler(async (_req, res) => {
      const users = await prisma.user.findMany({
        where: {
          deletedAt: null,
          userRoles: { some: { role: { code: AuthRoleType.ADMIN } } },
        },
        select: {
          id: true,
          phone: true,
          isActive: true,
          profile: { select: { fullName: true, email: true } },
        },
        orderBy: { createdAt: 'asc' },
      });

      res.json({
        success: true,
        data: {
          staff: users.map((user) => ({
            id: user.id,
            name: user.profile?.fullName || 'Admin',
            email: user.profile?.email || '',
            phone: user.phone,
            adminRole: 'Admin',
            active: user.isActive,
            permissions: [],
          })),
        },
      });
    })
  );

  router.patch(
    '/garages/:branchId/verify',
    validateRequest({ body: VerifyOutletSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branch = await prisma.garageBranch.findUnique({
        where: { id: req.params.branchId },
        include: { garage: true },
      });
      if (!branch) throw new AppError(404, 'GARAGE_BRANCH_NOT_FOUND', 'Garage branch not found.');

      const nextStatus = req.body.status as VerificationStatus;
      const updated = await prisma.garageBranch.update({
        where: { id: branch.id },
        data: {
          verificationStatus: nextStatus,
          isVerified: nextStatus === VerificationStatus.APPROVED,
          sosEnabled: nextStatus === VerificationStatus.APPROVED ? branch.sosEnabled : false,
        },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: `Garage Verification -> ${nextStatus}`,
        module: 'Garages',
        entity: branch.name,
        previousValue: branch.verificationStatus,
        updatedValue: nextStatus,
      });

      const ntf = await prisma.notification.create({
        data: {
          userId: branch.garage.ownerUserId,
          targetRole: AuthRoleType.GARAGE,
          title: `Garage Verification ${nextStatus}`,
          message:
            nextStatus === VerificationStatus.APPROVED
              ? `${branch.name} is verified! Activate your subscription and toggle SOS online.`
              : `${branch.name} status updated to ${nextStatus}.${req.body.note ? ` Note: ${req.body.note}` : ''}`,
          type: 'verification',
        },
      });
      void dispatchPushNotification(prisma, {
        userId: branch.garage.ownerUserId,
        notificationId: ntf.id,
        title: ntf.title,
        body: ntf.message,
      });
      socketGateway.emitToGarage(branch.id, 'garage:verification_updated', { status: nextStatus });

      res.json({ success: true, data: { branch: updated } });
    })
  );

  router.patch(
    '/showrooms/:branchId/verify',
    validateRequest({ body: VerifyOutletSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branch = await prisma.showroomBranch.findUnique({ where: { id: req.params.branchId } });
      if (!branch) throw new AppError(404, 'SHOWROOM_BRANCH_NOT_FOUND', 'Showroom branch not found.');

      const nextStatus = req.body.status as VerificationStatus;
      const updated = await prisma.showroomBranch.update({
        where: { id: branch.id },
        data: {
          verificationStatus: nextStatus,
          isVerified: nextStatus === VerificationStatus.APPROVED,
        },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: `Showroom Verification -> ${nextStatus}`,
        module: 'Showrooms',
        entity: branch.name,
        previousValue: branch.verificationStatus,
        updatedValue: nextStatus,
      });

      socketGateway.emitToShowroom(branch.id, 'showroom:verification_updated', { status: nextStatus });
      res.json({ success: true, data: { branch: updated } });
    })
  );

  router.patch(
    '/garages/:branchId/call-only',
    validateRequest({ body: UpdateCallOnlySchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const branch = await prisma.garageBranch.findFirst({
        where: { id: branchId, deletedAt: null },
        select: { id: true, name: true, isCallOnly: true },
      });
      if (!branch) throw new AppError(404, 'GARAGE_BRANCH_NOT_FOUND', 'Garage branch not found.');

      const updated = await prisma.garageBranch.update({
        where: { id: branch.id },
        data: { isCallOnly: req.body.isCallOnly },
      });
      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Garage Call-Only Status Updated',
        module: 'Garages',
        entity: branch.name,
        previousValue: String(branch.isCallOnly),
        updatedValue: String(updated.isCallOnly),
      });
      socketGateway.emitToGarage(branch.id, 'garage:call_only_updated', { isCallOnly: updated.isCallOnly });
      res.json({ success: true, data: { branch: updated } });
    })
  );

  router.patch(
    '/showrooms/:branchId/call-only',
    validateRequest({ body: UpdateCallOnlySchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const branch = await prisma.showroomBranch.findFirst({
        where: { id: branchId, deletedAt: null },
        select: { id: true, name: true, isCallOnly: true },
      });
      if (!branch) throw new AppError(404, 'SHOWROOM_BRANCH_NOT_FOUND', 'Showroom branch not found.');

      const updated = await prisma.showroomBranch.update({
        where: { id: branch.id },
        data: { isCallOnly: req.body.isCallOnly },
      });
      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Showroom Call-Only Status Updated',
        module: 'Showrooms',
        entity: branch.name,
        previousValue: String(branch.isCallOnly),
        updatedValue: String(updated.isCallOnly),
      });
      socketGateway.emitToShowroom(branch.id, 'showroom:call_only_updated', { isCallOnly: updated.isCallOnly });
      res.json({ success: true, data: { branch: updated } });
    })
  );

  router.patch(
    '/marketplace/:listingId/moderate',
    validateRequest({ body: ModerateListingSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const listing = await prisma.marketplaceListing.findUnique({ where: { id: req.params.listingId } });
      if (!listing) throw new AppError(404, 'LISTING_NOT_FOUND', 'Marketplace listing not found.');

      const nextStatus = req.body.status as ListingModerationStatus;
      const updated = await prisma.$transaction(async (tx) => {
        const l = await tx.marketplaceListing.update({
          where: { id: listing.id },
          data: { status: nextStatus },
        });
        await tx.listingModeration.upsert({
          where: { listingId: listing.id },
          update: { moderatorId: req.auth!.sub, status: nextStatus, note: req.body.note, moderatedAt: new Date() },
          create: { listingId: listing.id, moderatorId: req.auth!.sub, status: nextStatus, note: req.body.note },
        });
        return l;
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: `Marketplace Moderation -> ${nextStatus}`,
        module: 'Marketplace',
        entity: `${listing.code} (${listing.brand} ${listing.model})`,
        previousValue: listing.status,
        updatedValue: nextStatus,
      });

      res.json({ success: true, data: { listing: updated } });
    })
  );

  router.get(
    '/refunds',
    asyncHandler(async (_req, res) => {
      const refunds = await prisma.refund.findMany({
        include: { payment: true, transactions: true, sosRefund: true },
        orderBy: { createdAt: 'desc' },
      });
      res.json({ success: true, data: { refunds } });
    })
  );

  router.patch(
    '/refunds/:refundId',
    validateRequest({ body: UpdateRefundSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const refund = await prisma.refund.findUnique({
        where: { id: req.params.refundId },
        include: { payment: true, sosRefund: true },
      });
      if (!refund) throw new AppError(404, 'REFUND_NOT_FOUND', 'Refund record not found.');

      const nextStatus = req.body.status as RefundStatus;
      let rzpRefundId: string | undefined;

      if (
        nextStatus === RefundStatus.PROCESSED &&
        refund.payment?.razorpayPaymentId &&
        env.RAZORPAY_KEY_ID &&
        env.RAZORPAY_KEY_SECRET
      ) {
        const gatewayRes = await issueRazorpayRefund(refund.payment.razorpayPaymentId, refund.amountInr, {
          refundCode: refund.code,
          reason: refund.reason,
        });
        rzpRefundId = gatewayRes.id;
      }

      const updated = await prisma.$transaction(async (tx) => {
        const ref = await tx.refund.update({
          where: { id: refund.id },
          data: { status: nextStatus },
        });
        await tx.sosRefund.updateMany({
          where: { refundId: refund.id },
          data: { status: nextStatus },
        });
        if (nextStatus === RefundStatus.APPROVED || nextStatus === RefundStatus.PROCESSED) {
          await tx.refundTransaction.create({
            data: {
              refundId: refund.id,
              razorpayRefundId: rzpRefundId,
              status: nextStatus,
              amountInr: refund.amountInr,
              processedAt: nextStatus === RefundStatus.PROCESSED ? new Date() : undefined,
            },
          });
        }
        return ref;
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: `Refund Status -> ${nextStatus}`,
        module: 'Refunds',
        entity: refund.code,
        previousValue: refund.status,
        updatedValue: nextStatus,
      });

      res.json({ success: true, data: { refund: updated, razorpayRefundId: rzpRefundId } });
    })
  );

  router.patch(
    '/complaints/:complaintId/resolve',
    validateRequest({ body: ResolveComplaintSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const complaint = await prisma.complaint.findUnique({ where: { id: req.params.complaintId } });
      if (!complaint) throw new AppError(404, 'COMPLAINT_NOT_FOUND', 'Complaint not found.');

      const finalStatus = req.body.finalStatus as ComplaintStatus;
      const updated = await prisma.$transaction(async (tx) => {
        const c = await tx.complaint.update({
          where: { id: complaint.id },
          data: { status: finalStatus },
        });
        await tx.complaintResolution.create({
          data: {
            complaintId: complaint.id,
            adminNote: req.body.adminNote,
            finalStatus,
            resolvedById: req.auth!.sub,
          },
        });
        return c;
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: `Complaint -> ${finalStatus}`,
        module: 'Complaints',
        entity: complaint.code,
        previousValue: complaint.status,
        updatedValue: finalStatus,
      });

      res.json({ success: true, data: { complaint: updated } });
    })
  );

  router.get(
    '/subscription-plans',
    asyncHandler(async (_req, res) => {
      const plans = await prisma.subscriptionPlan.findMany({ orderBy: [{ ownerType: 'asc' }, { priceInr: 'asc' }] });
      res.json({ success: true, data: { plans } });
    })
  );

  router.patch(
    '/subscription-plans/:id',
    validateRequest({ body: UpdatePlanSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const existing = await prisma.subscriptionPlan.findUnique({ where: { id: req.params.id } });
      if (!existing) throw new AppError(404, 'PLAN_NOT_FOUND', 'Subscription plan not found.');

      const updated = await prisma.subscriptionPlan.update({
        where: { id: existing.id },
        data: {
          priceInr: req.body.priceInr,
          isActive: req.body.isActive,
          description: req.body.description,
        },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Subscription Plan Updated',
        module: 'Subscriptions',
        entity: existing.code,
        previousValue: `${existing.priceInr} INR (${existing.isActive})`,
        updatedValue: `${updated.priceInr} INR (${updated.isActive})`,
      });

      res.json({ success: true, data: { plan: updated } });
    })
  );

  router.patch(
    '/settings',
    validateRequest({ body: UpsertSettingSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const prev = await prisma.systemSetting.findUnique({ where: { key: req.body.key } });
      const setting = await prisma.systemSetting.upsert({
        where: { key: req.body.key },
        update: { value: req.body.value, description: req.body.description },
        create: { key: req.body.key, value: req.body.value, description: req.body.description },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'System Setting Updated',
        module: 'Settings',
        entity: req.body.key,
        previousValue: prev?.value,
        updatedValue: req.body.value,
      });

      res.json({ success: true, data: { setting } });
    })
  );

  router.post(
    '/users/:userId/roles',
    validateRequest({ body: AssignRoleSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = await prisma.user.findUnique({ where: { id: req.params.userId } });
      if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'Target user not found.');
      const role = await prisma.role.findUnique({ where: { code: req.body.role } });
      if (!role) throw new AppError(404, 'ROLE_NOT_FOUND', 'Role definition missing.');

      const assigned = await prisma.userRole.create({
        data: {
          userId: user.id,
          roleId: role.id,
          garageBranchId: req.body.garageBranchId,
          showroomBranchId: req.body.showroomBranchId,
          assignedBy: req.auth!.sub,
        },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: `Assigned Role ${req.body.role}`,
        module: 'RBAC',
        entity: user.phone,
        updatedValue: req.body.role,
      });

      res.status(201).json({ success: true, data: { userRole: assigned } });
    })
  );

  router.post(
    '/staff/create',
    validateRequest({ body: CreateStaffSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const norm = normalizeIndianPhone(req.body.countryCode || '+91', req.body.phone);
      const existing = await prisma.user.findUnique({ where: { phone: norm.full } });
      if (existing) {
        throw new AppError(409, 'USER_EXISTS', 'An account with this mobile number already exists.');
      }

      const passwordHash = await hashPassword(req.body.password);
      const initials = String(req.body.fullName)
        .split(' ')
        .filter(Boolean)
        .map((p) => p[0])
        .join('')
        .slice(0, 2)
        .toUpperCase();

      const created = await prisma.$transaction(async (tx) => {
        const role = await tx.role.findUniqueOrThrow({ where: { code: req.body.role } });
        return tx.user.create({
          data: {
            countryCode: norm.cc,
            phone: norm.full,
            passwordHash,
            profile: { create: { fullName: req.body.fullName, avatarInitials: initials || 'AD' } },
            userRoles: { create: { roleId: role.id, assignedBy: req.auth!.sub } },
          },
          select: { id: true, phone: true, profile: { select: { fullName: true } } },
        });
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: `Provisioned ${req.body.role} Account`,
        module: 'RBAC',
        entity: created.phone,
        updatedValue: req.body.fullName,
      });

      res.status(201).json({ success: true, data: { user: created } });
    })
  );

  router.post(
    '/announcements',
    validateRequest({ body: CreateAnnouncementSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const targetRole = req.body.targetRole as AuthRoleType | undefined;
      const recipients = targetRole
        ? await prisma.user.findMany({
            where: {
              isActive: true,
              deletedAt: null,
              userRoles: { some: { role: { code: targetRole } } },
            },
            select: { id: true },
          })
        : [];
      const { announcement, recipientCount } = await prisma.$transaction(async (tx) => {
        const createdAnnouncement = await tx.announcement.create({
          data: {
            title: req.body.title,
            body: req.body.body,
            targetRole,
            active: true,
          },
        });
        let createdNotifications = 0;
        if (targetRole && recipients.length > 0) {
          const notificationRows = recipients.map(({ id }) => ({
            userId: id,
            targetRole,
            title: createdAnnouncement.title,
            message: createdAnnouncement.body,
            type: 'announcement',
          }));
          for (let offset = 0; offset < notificationRows.length; offset += 1000) {
            const result = await tx.notification.createMany({
              data: notificationRows.slice(offset, offset + 1000),
            });
            createdNotifications += result.count;
          }
        }
        return { announcement: createdAnnouncement, recipientCount: createdNotifications };
      });
      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Announcement Broadcast Created',
        module: 'Announcements',
        entity: announcement.id,
        updatedValue: `${announcement.title} (${targetRole || 'ALL'})`,
      });
      if (targetRole) socketGateway.emitToRole(targetRole, 'announcement:created', announcement);
      res.status(201).json({ success: true, data: { announcement, recipientCount } });
    })
  );

  router.get(
    '/audit-logs',
    asyncHandler(async (_req, res) => {
      const logs = await prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
      res.json({ success: true, data: { auditLogs: logs } });
    })
  );

  return router;
}
