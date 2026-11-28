import { PrismaClient, SosStatus, StaffStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { assertBranchAccess, AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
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
      const branches = await prisma.garageBranch.findMany({
        where: { id: { in: req.auth!.garageBranchIds }, deletedAt: null },
        include: {
          mechanics: { where: { deletedAt: null } },
          services: true,
          brands: { include: { brand: true } },
          subscriptions: { include: { plan: true }, orderBy: { createdAt: 'desc' }, take: 3 },
        },
      });
      res.json({ success: true, data: { branches } });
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
      const mech = await prisma.garageMechanic.create({
        data: {
          garageBranchId: req.body.garageBranchId,
          name: req.body.name,
          phone: req.body.phone,
          status: StaffStatus.AVAILABLE,
          skills: {
            create: (req.body.skills as string[]).map((skillName) => ({ skillName })),
          },
        },
        include: { skills: true },
      });
      res.status(201).json({ success: true, data: { mechanic: mech } });
    })
  );

  return router;
}
