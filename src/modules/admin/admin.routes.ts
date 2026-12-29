import {
  AuthRoleType,
  BillingCadence,
  ComplaintStatus,
  ListingModerationStatus,
  PaymentStatus,
  PrismaClient,
  RefundStatus,
  SosStatus,
  SubscriptionOwnerType,
  VerificationStatus,
} from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { recordAuditLog } from '../../common/audit.service';
import { createWithSerial } from '../../common/serial.service';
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

const UpdateRefundSchema = z
  .object({
    status: z.enum([RefundStatus.APPROVED, RefundStatus.REJECTED]),
    note: z.string().trim().min(3).max(400).optional(),
  })
  .superRefine((value, context) => {
    if (value.status === RefundStatus.REJECTED && !value.note) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['note'],
        message: 'A reason is required when rejecting a refund request.',
      });
    }
  });

const ResolveComplaintSchema = z.object({
  finalStatus: z.nativeEnum(ComplaintStatus),
  adminNote: z.string().min(3).max(600),
});

const UpdatePlanSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  priceInr: z.number().int().positive().optional(),
  isActive: z.boolean().optional(),
  description: z.string().max(300).optional(),
});

const CreatePlanSchema = z.object({
  code: z.string().trim().min(3).max(60).regex(/^[A-Z0-9_]+$/),
  name: z.string().trim().min(2).max(120),
  ownerType: z.nativeEnum(SubscriptionOwnerType),
  cadence: z.nativeEnum(BillingCadence),
  priceInr: z.number().int().positive(),
  isLaunch: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
  description: z.string().max(300).optional(),
});

const CreateGarageBranchSchema = z.object({
  legalName: z.string().trim().min(2).max(120),
  ownerName: z.string().trim().min(2).max(100),
  branchName: z.string().trim().min(2).max(120),
  area: z.string().trim().min(2).max(80),
  address: z.string().trim().min(4).max(240),
  phone: z.string().trim().min(7).max(20),
  countryCode: z.string().min(2).max(5).optional().default('+91'),
  lat: z.number().min(-90).max(90).optional().default(17.4486),
  lng: z.number().min(-180).max(180).optional().default(78.3908),
  sosEnabled: z.boolean().optional().default(false),
  isCallOnly: z.boolean().optional().default(false),
  verificationStatus: z.nativeEnum(VerificationStatus).optional().default(VerificationStatus.APPROVED),
});

const UpdateGarageBranchSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  ownerName: z.string().trim().min(2).max(100).optional(),
  area: z.string().trim().min(2).max(80).optional(),
  address: z.string().trim().min(4).max(240).optional(),
  phone: z.string().trim().min(7).max(20).optional(),
  sosEnabled: z.boolean().optional(),
  isCallOnly: z.boolean().optional(),
  temporaryPause: z.boolean().optional(),
  verificationStatus: z.nativeEnum(VerificationStatus).optional(),
});

const CreateShowroomBranchSchema = z.object({
  brandName: z.string().trim().min(2).max(60),
  showroomName: z.string().trim().min(2).max(120),
  branchName: z.string().trim().min(2).max(120),
  area: z.string().trim().min(2).max(80),
  address: z.string().trim().min(4).max(240),
  phone: z.string().trim().min(7).max(20),
  lat: z.number().min(-90).max(90).optional().default(17.4486),
  lng: z.number().min(-180).max(180).optional().default(78.3908),
  isCallOnly: z.boolean().optional().default(false),
  verificationStatus: z.nativeEnum(VerificationStatus).optional().default(VerificationStatus.APPROVED),
});

const UpdateShowroomBranchSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  area: z.string().trim().min(2).max(80).optional(),
  address: z.string().trim().min(4).max(240).optional(),
  phone: z.string().trim().min(7).max(20).optional(),
  isCallOnly: z.boolean().optional(),
  verificationStatus: z.nativeEnum(VerificationStatus).optional(),
});

const UpdateStaffSchema = z.object({
  fullName: z.string().trim().min(2).max(80).optional(),
  email: z.string().trim().email().or(z.literal('')).optional(),
  active: z.boolean().optional(),
});

const UpdateAnnouncementSchema = z.object({
  title: z.string().trim().min(3).max(120).optional(),
  body: z.string().trim().min(5).max(800).optional(),
  active: z.boolean().optional(),
});

const UpdateAdminRiderSchema = z.object({
  fullName: z.string().trim().min(2).max(80).optional(),
  isActive: z.boolean().optional(),
});

const UpdateAdminSpareSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  brand: z.string().trim().min(1).max(60).optional(),
  category: z.string().trim().min(2).max(60).optional(),
  priceInr: z.number().int().positive().optional(),
  stockQuantity: z.number().int().min(0).optional(),
  isActive: z.boolean().optional(),
  area: z.string().trim().min(2).max(80).optional(),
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
            requestedBy: { include: { profile: true } },
            reviewedBy: { include: { profile: true } },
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
            user: { select: { phone: true, isActive: true, profile: { select: { fullName: true } } } },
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
            isActive: rider.user.isActive,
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

  router.patch(
    '/riders/:riderId',
    validateRequest({ body: UpdateAdminRiderSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const riderId = z.string().uuid().parse(req.params.riderId);
      const rider = await prisma.riderProfile.findUnique({
        where: { id: riderId },
        include: { user: { include: { profile: true } } },
      });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      await prisma.$transaction(async (tx) => {
        if (typeof req.body.isActive === 'boolean') {
          await tx.user.update({ where: { id: rider.userId }, data: { isActive: req.body.isActive } });
        }
        if (req.body.fullName) {
          await tx.userProfile.updateMany({
            where: { userId: rider.userId },
            data: { fullName: req.body.fullName },
          });
        }
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Rider Account Updated',
        module: 'Riders',
        entity: rider.user.phone,
        previousValue: `${rider.user.profile?.fullName || 'Rider'} (${rider.user.isActive ? 'ACTIVE' : 'SUSPENDED'})`,
        updatedValue: `${req.body.fullName || rider.user.profile?.fullName || 'Rider'} (${
          (req.body.isActive ?? rider.user.isActive) ? 'ACTIVE' : 'SUSPENDED'
        })`,
      });

      res.json({ success: true, data: { updated: true } });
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

  router.post(
    '/garages',
    validateRequest({ body: CreateGarageBranchSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const norm = normalizeIndianPhone(req.body.countryCode || '+91', req.body.phone);
      const isApproved = req.body.verificationStatus === VerificationStatus.APPROVED;

      const branch = await prisma.$transaction(async (tx) => {
        const garageRole = await tx.role.findUniqueOrThrow({ where: { code: AuthRoleType.GARAGE } });
        let owner = await tx.user.findUnique({ where: { phone: norm.full } });
        if (!owner) {
          const initials = req.body.ownerName
            .split(' ')
            .filter(Boolean)
            .map((p: string) => p[0])
            .join('')
            .slice(0, 2)
            .toUpperCase();
          owner = await tx.user.create({
            data: {
              countryCode: norm.cc,
              phone: norm.full,
              profile: { create: { fullName: req.body.ownerName, avatarInitials: initials || 'GP' } },
            },
          });
        }

        const garage = await tx.garage.create({
          data: {
            ownerUserId: owner.id,
            legalName: req.body.legalName,
            ownerName: req.body.ownerName,
            verificationStatus: req.body.verificationStatus,
            branches: {
              create: {
                name: req.body.branchName,
                area: req.body.area,
                address: req.body.address,
                phone: norm.full,
                lat: req.body.lat,
                lng: req.body.lng,
                sosEnabled: isApproved ? Boolean(req.body.sosEnabled) : false,
                isCallOnly: Boolean(req.body.isCallOnly),
                isVerified: isApproved,
                verificationStatus: req.body.verificationStatus,
              },
            },
          },
          include: {
            branches: {
              include: {
                garage: {
                  select: { ownerUserId: true, legalName: true, ownerName: true, complaintsCount: true, qualityFlagged: true },
                },
                documents: true,
                subscriptions: { include: { plan: true, transactions: true } },
              },
            },
          },
        });

        const createdBranch = garage.branches[0];
        await tx.userRole.create({
          data: {
            userId: owner.id,
            roleId: garageRole.id,
            garageBranchId: createdBranch.id,
            assignedBy: req.auth!.sub,
          },
        });
        return createdBranch;
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Garage Branch Created',
        module: 'Garages',
        entity: branch.name,
        updatedValue: `${branch.area} (${branch.verificationStatus})`,
      });

      res.status(201).json({ success: true, data: { branch } });
    })
  );

  router.patch(
    '/garages/:branchId',
    validateRequest({ body: UpdateGarageBranchSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const existing = await prisma.garageBranch.findFirst({
        where: { id: branchId, deletedAt: null },
        include: { garage: true },
      });
      if (!existing) throw new AppError(404, 'GARAGE_BRANCH_NOT_FOUND', 'Garage branch not found.');

      const nextStatus = req.body.verificationStatus as VerificationStatus | undefined;
      const isVerified = nextStatus ? nextStatus === VerificationStatus.APPROVED : existing.isVerified;

      const updated = await prisma.$transaction(async (tx) => {
        if (req.body.ownerName) {
          await tx.garage.update({
            where: { id: existing.garageId },
            data: { ownerName: req.body.ownerName },
          });
        }
        return tx.garageBranch.update({
          where: { id: branchId },
          data: {
            name: req.body.name,
            area: req.body.area,
            address: req.body.address,
            phone: req.body.phone,
            isCallOnly: req.body.isCallOnly,
            temporaryPause: req.body.temporaryPause,
            verificationStatus: nextStatus,
            isVerified: nextStatus ? isVerified : undefined,
            sosEnabled: nextStatus && !isVerified ? false : req.body.sosEnabled,
          },
        });
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Garage Branch Updated',
        module: 'Garages',
        entity: updated.name,
        previousValue: `${existing.name} (${existing.area})`,
        updatedValue: `${updated.name} (${updated.area})`,
      });

      res.json({ success: true, data: { branch: updated } });
    })
  );

  router.delete(
    '/garages/:branchId',
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const existing = await prisma.garageBranch.findFirst({ where: { id: branchId, deletedAt: null } });
      if (!existing) throw new AppError(404, 'GARAGE_BRANCH_NOT_FOUND', 'Garage branch not found.');

      await prisma.garageBranch.update({
        where: { id: branchId },
        data: { deletedAt: new Date(), sosEnabled: false, isVerified: false },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Garage Branch Deleted',
        module: 'Garages',
        entity: existing.name,
        previousValue: existing.verificationStatus,
        updatedValue: 'DELETED',
      });

      res.json({ success: true, data: { deleted: true } });
    })
  );

  router.post(
    '/showrooms',
    validateRequest({ body: CreateShowroomBranchSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const isApproved = req.body.verificationStatus === VerificationStatus.APPROVED;
      const branch = await prisma.$transaction(async (tx) => {
        const brand = await tx.vehicleBrand.upsert({
          where: { name: req.body.brandName },
          update: {},
          create: { name: req.body.brandName },
        });
        const showroom = await tx.showroom.create({
          data: {
            brandId: brand.id,
            name: req.body.showroomName,
            verificationStatus: req.body.verificationStatus,
            branches: {
              create: {
                name: req.body.branchName,
                area: req.body.area,
                address: req.body.address,
                phone: req.body.phone,
                lat: req.body.lat,
                lng: req.body.lng,
                isCallOnly: Boolean(req.body.isCallOnly),
                isVerified: isApproved,
                verificationStatus: req.body.verificationStatus,
              },
            },
          },
          include: {
            branches: {
              include: {
                showroom: { include: { brand: true } },
                supervisors: { include: { subscriptions: { include: { plan: true, transactions: true } } } },
                subscriptions: { include: { plan: true, transactions: true } },
              },
            },
          },
        });
        return showroom.branches[0];
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Showroom Branch Created',
        module: 'Showrooms',
        entity: branch.name,
        updatedValue: `${branch.area} (${branch.verificationStatus})`,
      });

      res.status(201).json({ success: true, data: { branch } });
    })
  );

  router.patch(
    '/showrooms/:branchId',
    validateRequest({ body: UpdateShowroomBranchSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const existing = await prisma.showroomBranch.findFirst({ where: { id: branchId, deletedAt: null } });
      if (!existing) throw new AppError(404, 'SHOWROOM_BRANCH_NOT_FOUND', 'Showroom branch not found.');

      const nextStatus = req.body.verificationStatus as VerificationStatus | undefined;
      const updated = await prisma.showroomBranch.update({
        where: { id: branchId },
        data: {
          name: req.body.name,
          area: req.body.area,
          address: req.body.address,
          phone: req.body.phone,
          isCallOnly: req.body.isCallOnly,
          verificationStatus: nextStatus,
          isVerified: nextStatus ? nextStatus === VerificationStatus.APPROVED : undefined,
        },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Showroom Branch Updated',
        module: 'Showrooms',
        entity: updated.name,
        previousValue: `${existing.name} (${existing.area})`,
        updatedValue: `${updated.name} (${updated.area})`,
      });

      res.json({ success: true, data: { branch: updated } });
    })
  );

  router.delete(
    '/showrooms/:branchId',
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const existing = await prisma.showroomBranch.findFirst({ where: { id: branchId, deletedAt: null } });
      if (!existing) throw new AppError(404, 'SHOWROOM_BRANCH_NOT_FOUND', 'Showroom branch not found.');

      await prisma.showroomBranch.update({
        where: { id: branchId },
        data: { deletedAt: new Date(), isVerified: false },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Showroom Branch Deleted',
        module: 'Showrooms',
        entity: existing.name,
        previousValue: existing.verificationStatus,
        updatedValue: 'DELETED',
      });

      res.json({ success: true, data: { deleted: true } });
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

  router.delete(
    '/marketplace/:listingId',
    asyncHandler(async (req: AuthedRequest, res) => {
      const listingId = z.string().uuid().parse(req.params.listingId);
      const listing = await prisma.marketplaceListing.findFirst({ where: { id: listingId, deletedAt: null } });
      if (!listing) throw new AppError(404, 'LISTING_NOT_FOUND', 'Marketplace listing not found.');

      await prisma.marketplaceListing.update({
        where: { id: listing.id },
        data: { deletedAt: new Date(), status: ListingModerationStatus.INACTIVE },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Marketplace Listing Deleted',
        module: 'Marketplace',
        entity: `${listing.code} (${listing.brand} ${listing.model})`,
        previousValue: listing.status,
        updatedValue: 'DELETED',
      });

      res.json({ success: true, data: { deleted: true } });
    })
  );

  router.patch(
    '/spares/:spareId',
    validateRequest({ body: UpdateAdminSpareSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const spareId = z.string().uuid().parse(req.params.spareId);
      const existing = await prisma.sparePart.findUnique({ where: { id: spareId } });
      if (!existing) throw new AppError(404, 'SPARE_NOT_FOUND', 'Spare part listing not found.');

      const nextQty = req.body.stockQuantity ?? existing.stockQuantity;
      const updated = await prisma.sparePart.update({
        where: { id: spareId },
        data: {
          name: req.body.name,
          brand: req.body.brand,
          category: req.body.category,
          priceInr: req.body.priceInr,
          stockQuantity: req.body.stockQuantity,
          stockStatus: typeof req.body.stockQuantity === 'number' ? (nextQty > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK') : undefined,
          isActive: req.body.isActive,
          area: req.body.area,
        },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Spare Part Updated',
        module: 'Spares',
        entity: updated.name,
        previousValue: `₹${existing.priceInr} · qty ${existing.stockQuantity}`,
        updatedValue: `₹${updated.priceInr} · qty ${updated.stockQuantity}`,
      });

      res.json({ success: true, data: { spare: updated } });
    })
  );

  router.delete(
    '/spares/:spareId',
    asyncHandler(async (req: AuthedRequest, res) => {
      const spareId = z.string().uuid().parse(req.params.spareId);
      const existing = await prisma.sparePart.findUnique({ where: { id: spareId } });
      if (!existing) throw new AppError(404, 'SPARE_NOT_FOUND', 'Spare part listing not found.');

      await prisma.sparePart.update({
        where: { id: spareId },
        data: { isActive: false, stockQuantity: 0, stockStatus: 'OUT_OF_STOCK' },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Spare Part Deactivated',
        module: 'Spares',
        entity: existing.name,
        previousValue: String(existing.isActive),
        updatedValue: 'INACTIVE',
      });

      res.json({ success: true, data: { deleted: true } });
    })
  );

  router.get(
    '/refunds',
    asyncHandler(async (_req, res) => {
      const refunds = await prisma.refund.findMany({
        include: {
          payment: true,
          transactions: true,
          requestedBy: { include: { profile: true } },
          reviewedBy: { include: { profile: true } },
          sosRefund: {
            include: {
              sosRequest: {
                include: { rider: { include: { user: { include: { profile: true } } } } },
              },
            },
          },
        },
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
      if (refund.status !== RefundStatus.INITIATED) {
        throw new AppError(409, 'REFUND_NOT_REVIEWABLE', 'Only a pending rider refund request can be reviewed.');
      }

      if (nextStatus === RefundStatus.REJECTED) {
        const updated = await prisma.$transaction(async (tx) => {
          const claim = await tx.refund.updateMany({
            where: { id: refund.id, status: RefundStatus.INITIATED },
            data: {
              status: RefundStatus.REJECTED,
              reviewedAt: new Date(),
              reviewedByUserId: req.auth!.sub,
              reviewNote: req.body.note,
            },
          });
          if (claim.count !== 1) {
            throw new AppError(409, 'REFUND_NOT_REVIEWABLE', 'This refund request has already been reviewed.');
          }
          await tx.sosRefund.updateMany({
            where: { refundId: refund.id },
            data: { status: RefundStatus.REJECTED },
          });
          return tx.refund.findUniqueOrThrow({
            where: { id: refund.id },
            include: {
              requestedBy: { include: { profile: true } },
              reviewedBy: { include: { profile: true } },
            },
          });
        });

        await recordAuditLog(prisma, {
          actorUserId: req.auth!.sub,
          actorName: req.auth!.name,
          actorRole: 'ADMIN',
          action: 'Refund Request Rejected',
          module: 'Refunds',
          entity: refund.code,
          previousValue: refund.status,
          updatedValue: RefundStatus.REJECTED,
        });

        res.json({ success: true, data: { refund: updated } });
        return;
      }

      if (
        !refund.payment?.razorpayPaymentId ||
        refund.payment.status !== PaymentStatus.CAPTURED ||
        refund.amountInr !== refund.payment.amountInr
      ) {
        throw new AppError(409, 'REFUND_PAYMENT_NOT_READY', 'A captured Razorpay payment is required to approve this refund.');
      }
      if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
        throw new AppError(503, 'RAZORPAY_UNCONFIGURED', 'Razorpay credentials are not configured.');
      }

      await prisma.$transaction(async (tx) => {
        const claim = await tx.refund.updateMany({
          where: { id: refund.id, status: RefundStatus.INITIATED },
          data: {
            status: RefundStatus.APPROVED,
            reviewedAt: new Date(),
            reviewedByUserId: req.auth!.sub,
            reviewNote: req.body.note || null,
          },
        });
        if (claim.count !== 1) {
          throw new AppError(409, 'REFUND_NOT_REVIEWABLE', 'This refund request has already been reviewed.');
        }
        await tx.sosRefund.updateMany({
          where: { refundId: refund.id },
          data: { status: RefundStatus.APPROVED },
        });
      });

      let gatewayRes;
      try {
        gatewayRes = await issueRazorpayRefund(refund.payment.razorpayPaymentId, refund.amountInr, {
          refundCode: refund.code,
          reason: refund.reason,
        });
      } catch (error) {
        const failureReason = error instanceof Error ? error.message : 'Razorpay refund request failed.';
        await prisma.$transaction(async (tx) => {
          await tx.refund.update({
            where: { id: refund.id },
            data: { status: RefundStatus.FAILED, failureReason },
          });
          await tx.sosRefund.updateMany({
            where: { refundId: refund.id },
            data: { status: RefundStatus.FAILED },
          });
          await tx.refundTransaction.create({
            data: {
              refundId: refund.id,
              status: RefundStatus.FAILED,
              amountInr: refund.amountInr,
            },
          });
        });
        await recordAuditLog(prisma, {
          actorUserId: req.auth!.sub,
          actorName: req.auth!.name,
          actorRole: 'ADMIN',
          action: 'Refund Provider Request Failed',
          module: 'Refunds',
          entity: refund.code,
          previousValue: RefundStatus.APPROVED,
          updatedValue: RefundStatus.FAILED,
        });
        throw new AppError(502, 'REFUND_PROVIDER_FAILED', 'Razorpay could not process the refund request.');
      }

      const updated = await prisma.$transaction(async (tx) => {
        const existingTransaction = await tx.refundTransaction.findUnique({
          where: { razorpayRefundId: gatewayRes.id },
        });
        if (existingTransaction && existingTransaction.refundId !== refund.id) {
          throw new AppError(409, 'REFUND_PROVIDER_REFERENCE_CONFLICT', 'Razorpay refund reference is already linked.');
        }
        if (!existingTransaction) {
          await tx.refundTransaction.create({
            data: {
              refundId: refund.id,
              razorpayRefundId: gatewayRes.id,
              status: RefundStatus.APPROVED,
              amountInr: refund.amountInr,
            },
          });
        }
        return tx.refund.findUniqueOrThrow({
          where: { id: refund.id },
          include: {
            requestedBy: { include: { profile: true } },
            reviewedBy: { include: { profile: true } },
          },
        });
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Refund Request Approved',
        module: 'Refunds',
        entity: refund.code,
        previousValue: refund.status,
        updatedValue: RefundStatus.APPROVED,
      });

      res.json({ success: true, data: { refund: updated, razorpayRefundId: gatewayRes.id } });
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

  router.post(
    '/subscription-plans',
    validateRequest({ body: CreatePlanSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const existing = await prisma.subscriptionPlan.findUnique({ where: { code: req.body.code } });
      if (existing) throw new AppError(409, 'PLAN_EXISTS', 'A subscription plan with this code already exists.');

      const plan = await prisma.subscriptionPlan.create({
        data: {
          code: req.body.code,
          name: req.body.name,
          ownerType: req.body.ownerType,
          cadence: req.body.cadence,
          priceInr: req.body.priceInr,
          isLaunch: req.body.isLaunch,
          isActive: req.body.isActive,
          description: req.body.description,
        },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Subscription Plan Created',
        module: 'Subscriptions',
        entity: plan.code,
        updatedValue: `${plan.name} · ₹${plan.priceInr}`,
      });

      res.status(201).json({ success: true, data: { plan } });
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
          name: req.body.name,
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

  router.delete(
    '/subscription-plans/:id',
    asyncHandler(async (req: AuthedRequest, res) => {
      const existing = await prisma.subscriptionPlan.findUnique({ where: { id: req.params.id } });
      if (!existing) throw new AppError(404, 'PLAN_NOT_FOUND', 'Subscription plan not found.');

      const updated = await prisma.subscriptionPlan.update({
        where: { id: existing.id },
        data: { isActive: false },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Subscription Plan Archived',
        module: 'Subscriptions',
        entity: existing.code,
        previousValue: String(existing.isActive),
        updatedValue: 'false',
      });

      res.json({ success: true, data: { plan: updated } });
    })
  );

  router.delete(
    '/settings/:key',
    asyncHandler(async (req: AuthedRequest, res) => {
      const key = z.string().min(2).max(80).parse(req.params.key);
      const existing = await prisma.systemSetting.findUnique({ where: { key } });
      if (!existing) throw new AppError(404, 'SETTING_NOT_FOUND', 'Setting not found.');

      await prisma.systemSetting.delete({ where: { key } });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'System Setting Deleted',
        module: 'Settings',
        entity: key,
        previousValue: existing.value,
        updatedValue: 'DELETED',
      });

      res.json({ success: true, data: { deleted: true } });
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

  router.patch(
    '/staff/:userId',
    validateRequest({ body: UpdateStaffSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const userId = z.string().uuid().parse(req.params.userId);
      if (userId === req.auth!.sub && req.body.active === false) {
        throw new AppError(400, 'CANNOT_DISABLE_SELF', 'You cannot deactivate your own active Admin account.');
      }
      const user = await prisma.user.findFirst({
        where: { id: userId, deletedAt: null, userRoles: { some: { role: { code: AuthRoleType.ADMIN } } } },
        include: { profile: true },
      });
      if (!user) throw new AppError(404, 'STAFF_NOT_FOUND', 'Admin account not found.');

      await prisma.$transaction(async (tx) => {
        if (typeof req.body.active === 'boolean') {
          await tx.user.update({ where: { id: userId }, data: { isActive: req.body.active } });
        }
        if (req.body.fullName !== undefined || req.body.email !== undefined) {
          await tx.userProfile.updateMany({
            where: { userId },
            data: {
              ...(req.body.fullName !== undefined ? { fullName: req.body.fullName } : {}),
              ...(req.body.email !== undefined ? { email: req.body.email || null } : {}),
            },
          });
        }
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Admin Staff Updated',
        module: 'RBAC',
        entity: user.phone,
        previousValue: `${user.profile?.fullName || 'Admin'} (${user.isActive ? 'ACTIVE' : 'INACTIVE'})`,
        updatedValue: `${req.body.fullName || user.profile?.fullName || 'Admin'} (${
          (req.body.active ?? user.isActive) ? 'ACTIVE' : 'INACTIVE'
        })`,
      });

      res.json({ success: true, data: { updated: true } });
    })
  );

  router.delete(
    '/staff/:userId',
    asyncHandler(async (req: AuthedRequest, res) => {
      const userId = z.string().uuid().parse(req.params.userId);
      if (userId === req.auth!.sub) {
        throw new AppError(400, 'CANNOT_DELETE_SELF', 'You cannot remove your own active Admin account.');
      }
      const user = await prisma.user.findFirst({
        where: { id: userId, deletedAt: null, userRoles: { some: { role: { code: AuthRoleType.ADMIN } } } },
      });
      if (!user) throw new AppError(404, 'STAFF_NOT_FOUND', 'Admin account not found.');

      await prisma.user.update({
        where: { id: userId },
        data: { isActive: false, deletedAt: new Date() },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Admin Staff Removed',
        module: 'RBAC',
        entity: user.phone,
        previousValue: 'ACTIVE',
        updatedValue: 'DELETED',
      });

      res.json({ success: true, data: { deleted: true } });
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
        const createdAnnouncement = await createWithSerial(
          'ANN',
          async () => {
            const latest = await tx.announcement.findFirst?.({
              where: { code: { not: null } },
              orderBy: { code: 'desc' },
              select: { code: true },
            });
            const count = (await tx.announcement.count?.()) ?? 0;
            return { code: latest?.code, count };
          },
          (code) =>
            tx.announcement.create({
              data: {
                code,
                title: req.body.title,
                body: req.body.body,
                targetRole,
                active: true,
              },
            })
        );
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

  router.patch(
    '/announcements/:id',
    validateRequest({ body: UpdateAnnouncementSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const id = z.string().uuid().parse(req.params.id);
      const existing = await prisma.announcement.findUnique({ where: { id } });
      if (!existing) throw new AppError(404, 'ANNOUNCEMENT_NOT_FOUND', 'Announcement not found.');

      const updated = await prisma.announcement.update({
        where: { id },
        data: {
          title: req.body.title,
          body: req.body.body,
          active: req.body.active,
        },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Announcement Updated',
        module: 'Announcements',
        entity: updated.title,
        previousValue: existing.title,
        updatedValue: `${updated.title} (${updated.active ? 'ACTIVE' : 'ARCHIVED'})`,
      });

      res.json({ success: true, data: { announcement: updated } });
    })
  );

  router.delete(
    '/announcements/:id',
    asyncHandler(async (req: AuthedRequest, res) => {
      const id = z.string().uuid().parse(req.params.id);
      const existing = await prisma.announcement.findUnique({ where: { id } });
      if (!existing) throw new AppError(404, 'ANNOUNCEMENT_NOT_FOUND', 'Announcement not found.');

      await prisma.announcement.update({
        where: { id },
        data: { active: false },
      });

      await recordAuditLog(prisma, {
        actorUserId: req.auth!.sub,
        actorName: req.auth!.name,
        actorRole: 'ADMIN',
        action: 'Announcement Archived',
        module: 'Announcements',
        entity: existing.title,
        previousValue: 'ACTIVE',
        updatedValue: 'ARCHIVED',
      });

      res.json({ success: true, data: { deleted: true } });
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
