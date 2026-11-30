import {
  AuthRoleType,
  ComplaintStatus,
  ListingModerationStatus,
  PrismaClient,
  RefundStatus,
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

export function createAdminRouter(prisma: PrismaClient): Router {
  const router = Router();
  router.use(requireAuth, requireRole('ADMIN'));

  router.get(
    '/overview',
    asyncHandler(async (_req, res) => {
      const [
        ridersCount,
        garages,
        showrooms,
        sosRequests,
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
          include: { seller: true, category: true, moderation: true },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
      ]);

      res.json({
        success: true,
        data: {
          kpis: {
            ridersCount,
            garagesCount: garages.length,
            showroomsCount: showrooms.length,
            bookingsCount,
            activeSosCount: sosRequests.filter((s) =>
              ['SEARCHING', 'OFFERED', 'ACCEPTED', 'EN_ROUTE', 'ARRIVED', 'INSPECTING'].includes(s.status)
            ).length,
            pendingRefundsCount: refunds.filter((r) => r.status === RefundStatus.INITIATED).length,
            openComplaintsCount: complaints.filter((c) => c.status !== ComplaintStatus.RESOLVED).length,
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
          listings,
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
      const announcement = await prisma.announcement.create({
        data: {
          title: req.body.title,
          body: req.body.body,
          targetRole: req.body.targetRole,
          active: true,
        },
      });
      if (req.body.targetRole) {
        socketGateway.emitToRole(req.body.targetRole, 'announcement:created', announcement);
      }
      res.status(201).json({ success: true, data: { announcement } });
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
