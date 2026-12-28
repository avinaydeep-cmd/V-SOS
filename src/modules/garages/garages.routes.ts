import { PrismaClient, SosStatus, StaffStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { assertBranchAccess, AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { BranchScheduleSchema } from '../../common/branchSchedule';
import { AppError, asyncHandler } from '../../common/errors';
import { CreateOutletServiceSchema, UpdateOutletServiceSchema } from '../../common/outletService';
import { createWithSerial } from '../../common/serial.service';
import { validateRequest } from '../../common/validate';
import { SosDispatchService } from '../sos/sos.service';

const RegisterGarageSchema = z.object({
  legalName: z.string().min(2).max(100),
  ownerName: z.string().min(2).max(80),
  branchName: z.string().min(2).max(100),
  area: z.string().min(2).max(80),
  address: z.string().min(4).max(240),
  phone: z.string().min(8).max(20),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  supportedBrands: z.array(z.string()).default(['Honda', 'Hero', 'TVS', 'Bajaj']),
  documentKeys: z
    .array(
      z.object({
        docType: z.string(),
        r2ObjectKey: z.string(),
        mimeType: z.string(),
        sizeBytes: z.number().int().positive(),
      })
    )
    .default([]),
});

const MechanicCreateSchema = z.object({
  garageBranchId: z.string().uuid(),
  name: z.string().min(2).max(80),
  phone: z.string().min(8).max(20),
  skills: z.array(z.string()).default(['General Service']),
});

const MechanicUpdateSchema = z
  .object({
    name: z.string().min(2).max(80).optional(),
    phone: z.string().min(8).max(20).optional(),
    status: z.nativeEnum(StaffStatus).optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

const CapacitySchema = z.object({
  slotsPerWindow: z.number().int().min(1).max(20),
});

const TemporaryPauseSchema = z.object({
  temporaryPause: z.boolean(),
});

const SosLocationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().optional(),
  speedKmph: z.number().optional(),
});

export function createGaragesRouter(prisma: PrismaClient): Router {
  const router = Router();
  const sosService = new SosDispatchService(prisma);

  router.post(
    '/register',
    requireAuth,
    validateRequest({ body: RegisterGarageSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const b = req.body as z.infer<typeof RegisterGarageSchema>;

      const created = await prisma.$transaction(async (tx) => {
        const garage = await tx.garage.create({
          data: {
            ownerUserId: req.auth!.sub,
            legalName: b.legalName,
            ownerName: b.ownerName,
            branches: {
              create: {
                name: b.branchName,
                area: b.area,
                address: b.address,
                phone: b.phone,
                lat: b.lat,
                lng: b.lng,
                sosEnabled: false,
                isVerified: false,
              },
            },
          },
          include: { branches: true },
        });

        const branch = garage.branches[0];
        if (b.documentKeys.length > 0) {
          await tx.garageDocument.createMany({
            data: b.documentKeys.map((d) => ({ ...d, garageBranchId: branch.id })),
          });
        }

        for (const brandName of b.supportedBrands) {
          const brand = await tx.vehicleBrand.upsert({
            where: { name: brandName },
            update: {},
            create: { name: brandName },
          });
          await tx.garageBrandCompatibility.create({
            data: { garageBranchId: branch.id, brandId: brand.id },
          });
        }

        const garageRole = await tx.role.findUnique({ where: { code: 'GARAGE' } });
        if (garageRole) {
          await tx.userRole.create({
            data: {
              userId: req.auth!.sub,
              roleId: garageRole.id,
              garageBranchId: branch.id,
            },
          });
        }

        return garage;
      });

      res.status(201).json({ success: true, data: { garage: created } });
    })
  );

  router.get(
    '/me',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchRecords = await prisma.garageBranch.findMany({
        where: { id: { in: req.auth!.garageBranchIds }, deletedAt: null },
        include: {
          mechanics: { where: { deletedAt: null }, include: { skills: true } },
          services: true,
          brandCompatibility: { include: { brand: true } },
          workingHours: true,
          holidays: true,
          capacities: true,
          documents: true,
          subscriptions: {
            include: { plan: true, transactions: { orderBy: { createdAt: 'desc' } } },
            orderBy: { createdAt: 'desc' },
          },
        },
      });
      const branches = branchRecords.map(({ brandCompatibility, ...branch }) => ({
        ...branch,
        brands: brandCompatibility,
      }));
      res.json({ success: true, data: { branches } });
    })
  );

  router.put(
    '/me/:branchId/schedule',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    validateRequest({ body: BranchScheduleSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'GARAGE', req.params.branchId);
      const schedule = req.body as z.infer<typeof BranchScheduleSchema>;
      const saved = await prisma.$transaction(async (tx) => {
        const branch = await tx.garageBranch.findFirst({
          where: { id: req.params.branchId, deletedAt: null },
          select: { id: true },
        });
        if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Garage branch not found.');

        for (const hours of schedule.workingHours) {
          await tx.garageWorkingHour.upsert({
            where: {
              garageBranchId_dayOfWeek: {
                garageBranchId: branch.id,
                dayOfWeek: hours.dayOfWeek,
              },
            },
            update: {
              openTime: hours.openTime,
              closeTime: hours.closeTime,
              isClosed: hours.isClosed,
            },
            create: { garageBranchId: branch.id, ...hours },
          });
        }
        const capacity = await tx.garageCapacity.upsert({
          where: { garageBranchId: branch.id },
          update: { slotIntervalMins: schedule.slotIntervalMins },
          create: { garageBranchId: branch.id, slotIntervalMins: schedule.slotIntervalMins },
        });
        const workingHours = await tx.garageWorkingHour.findMany({
          where: { garageBranchId: branch.id },
          orderBy: { dayOfWeek: 'asc' },
        });
        return { workingHours, slotIntervalMins: capacity.slotIntervalMins };
      });

      res.json({ success: true, data: saved });
    })
  );

  router.patch(
    '/me/:branchId/capacity',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    validateRequest({ body: CapacitySchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      assertBranchAccess(req.auth!, 'GARAGE', branchId);
      const branch = await prisma.garageBranch.findFirst({
        where: { id: branchId, deletedAt: null },
        select: { id: true },
      });
      if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Garage branch not found.');

      const capacity = await prisma.garageCapacity.upsert({
        where: { garageBranchId: branch.id },
        update: { slotsPerWindow: req.body.slotsPerWindow },
        create: { garageBranchId: branch.id, slotsPerWindow: req.body.slotsPerWindow },
      });
      res.json({ success: true, data: { capacity } });
    })
  );

  router.post(
    '/me/:branchId/services',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    validateRequest({ body: CreateOutletServiceSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      assertBranchAccess(req.auth!, 'GARAGE', branchId);
      const branch = await prisma.garageBranch.findFirst({
        where: { id: branchId, deletedAt: null },
        select: { id: true },
      });
      if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Garage branch not found.');

      const service = await prisma.garageService.create({
        data: {
          garageBranchId: branch.id,
          ...(req.body as z.infer<typeof CreateOutletServiceSchema>),
        },
      });
      res.status(201).json({ success: true, data: { service } });
    })
  );

  router.patch(
    '/me/:branchId/services/:serviceId',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    validateRequest({ body: UpdateOutletServiceSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const serviceId = z.string().uuid().parse(req.params.serviceId);
      assertBranchAccess(req.auth!, 'GARAGE', branchId);

      const updated = await prisma.garageService.updateMany({
        where: { id: serviceId, garageBranchId: branchId },
        data: req.body as z.infer<typeof UpdateOutletServiceSchema>,
      });
      if (updated.count === 0) throw new AppError(404, 'SERVICE_NOT_FOUND', 'Service not found for this branch.');

      const service = await prisma.garageService.findFirst({
        where: { id: serviceId, garageBranchId: branchId },
      });
      if (!service) throw new AppError(404, 'SERVICE_NOT_FOUND', 'Service not found for this branch.');
      res.json({ success: true, data: { service } });
    })
  );

  router.patch(
    '/me/:branchId/sos-toggle',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'GARAGE', req.params.branchId);

      const branch = await prisma.garageBranch.findUnique({
        where: { id: req.params.branchId },
        include: {
          subscriptions: {
            where: { status: { in: ['ACTIVE', 'EXPIRING_SOON'] }, renewalDate: { gte: new Date() } },
          },
        },
      });
      if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Garage branch not found.');

      if (!branch.isVerified || branch.verificationStatus !== 'APPROVED') {
        throw new AppError(403, 'GARAGE_UNVERIFIED', 'Garage must be verified by Admin before enabling SOS.');
      }

      if (!branch.sosEnabled && branch.subscriptions.length === 0) {
        throw new AppError(402, 'SUBSCRIPTION_REQUIRED', 'An active garage subscription is required for SOS dispatch.');
      }

      const updated = await prisma.garageBranch.update({
        where: { id: branch.id },
        data: { sosEnabled: !branch.sosEnabled },
      });

      res.json({ success: true, data: { branch: updated } });
    })
  );

  router.patch(
    '/me/:branchId/temporary-pause',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    validateRequest({ body: TemporaryPauseSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      assertBranchAccess(req.auth!, 'GARAGE', branchId);
      const branch = await prisma.garageBranch.findFirst({
        where: { id: branchId, deletedAt: null },
        select: { id: true },
      });
      if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Garage branch not found.');

      const updated = await prisma.garageBranch.update({
        where: { id: branch.id },
        data: { temporaryPause: req.body.temporaryPause },
      });
      res.json({ success: true, data: { branch: updated } });
    })
  );

  router.get(
    '/me/sos-offers',
    requireAuth,
    requireRole('GARAGE'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const offers = await prisma.sosRequest.findMany({
        where: {
          OR: [
            { currentGarageId: { in: req.auth!.garageBranchIds }, status: SosStatus.OFFERED },
            { assignment: { garageBranchId: { in: req.auth!.garageBranchIds } } },
          ],
        },
        include: {
          vehicle: { include: { brand: true } },
          rider: { include: { user: { include: { profile: true } } } },
          assignment: { include: { garageMechanic: true } },
          statusHistory: { orderBy: { createdAt: 'asc' } },
        },
        orderBy: { createdAt: 'desc' },
      });
      res.json({ success: true, data: { offers } });
    })
  );

  router.post(
    '/me/sos/:sosId/accept',
    requireAuth,
    requireRole('GARAGE'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = req.body.garageBranchId || req.auth!.garageBranchIds[0];
      assertBranchAccess(req.auth!, 'GARAGE', branchId);

      const assignment = await sosService.acceptSos({
        sosRequestId: req.params.sosId,
        garageBranchId: branchId,
        actorUserId: req.auth!.sub,
        mechanicId: req.body.mechanicId,
      });
      res.json({ success: true, data: { assignment } });
    })
  );

  router.post(
    '/me/sos/:sosId/reject',
    requireAuth,
    requireRole('GARAGE'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = req.body.garageBranchId || req.auth!.garageBranchIds[0];
      assertBranchAccess(req.auth!, 'GARAGE', branchId);

      const sos = await prisma.sosRequest.findUnique({ where: { id: req.params.sosId } });
      if (!sos) throw new AppError(404, 'SOS_NOT_FOUND', 'SOS not found.');

      const result = await sosService.rejectOrTimeoutSos({
        sosRequestId: sos.id,
        garageBranchId: branchId,
        attemptOrder: sos.attemptNumber,
        outcome: 'REJECTED',
        reason: req.body.reason,
        actorUserId: req.auth!.sub,
      });
      res.json({ success: true, data: result });
    })
  );

  router.patch(
    '/me/sos/:sosId/status',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const status = z.nativeEnum(SosStatus).parse(req.body.status);
      const out = await sosService.updateJobStatus({
        sosRequestId: req.params.sosId,
        nextStatus: status,
        actorUserId: req.auth!.sub,
        actorRole: req.auth!.role,
        garageBranchIds: req.auth!.garageBranchIds,
      });
      res.json({ success: true, data: out });
    })
  );

  router.post(
    '/me/sos/:sosId/location',
    requireAuth,
    requireRole('GARAGE'),
    validateRequest({ body: SosLocationSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const out = await sosService.recordMechanicLocation({
        sosRequestId: req.params.sosId,
        lat: req.body.lat,
        lng: req.body.lng,
        heading: req.body.heading,
        speedKmph: req.body.speedKmph,
        garageBranchIds: req.auth!.garageBranchIds,
      });
      res.json({ success: true, data: out });
    })
  );

  router.post(
    '/me/mechanics',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    validateRequest({ body: MechanicCreateSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'GARAGE', req.body.garageBranchId);
      const branch = await prisma.garageBranch.findFirst({
        where: { id: req.body.garageBranchId, deletedAt: null },
        select: { id: true },
      });
      if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Garage branch not found.');

      const mech = await createWithSerial(
        'MEC',
        async () => {
          const latest = await prisma.garageMechanic.findFirst?.({
            where: { code: { not: null } },
            orderBy: { code: 'desc' },
            select: { code: true },
          });
          const count = (await prisma.garageMechanic.count?.()) ?? 0;
          return { code: latest?.code, count };
        },
        (code) =>
          prisma.garageMechanic.create({
            data: {
              code,
              garageBranchId: branch.id,
              name: req.body.name,
              phone: req.body.phone,
              status: StaffStatus.AVAILABLE,
              skills: {
                create: (req.body.skills as string[]).map((skillName) => ({ skillName })),
              },
            },
            include: { skills: true },
          })
      );
      res.status(201).json({ success: true, data: { mechanic: mech } });
    })
  );

  router.patch(
    '/me/:branchId/mechanics/:mechanicId',
    requireAuth,
    requireRole('GARAGE', 'ADMIN'),
    validateRequest({ body: MechanicUpdateSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const mechanicId = z.string().uuid().parse(req.params.mechanicId);
      assertBranchAccess(req.auth!, 'GARAGE', branchId);

      const updated = await prisma.garageMechanic.updateMany({
        where: { id: mechanicId, garageBranchId: branchId, deletedAt: null },
        data: req.body,
      });
      if (updated.count === 0) {
        throw new AppError(404, 'MECHANIC_NOT_FOUND', 'Mechanic not found for this branch.');
      }

      const mechanic = await prisma.garageMechanic.findFirst({
        where: { id: mechanicId, garageBranchId: branchId, deletedAt: null },
        include: { skills: true },
      });
      if (!mechanic) {
        throw new AppError(404, 'MECHANIC_NOT_FOUND', 'Mechanic not found for this branch.');
      }
      res.json({ success: true, data: { mechanic } });
    })
  );

  return router;
}
