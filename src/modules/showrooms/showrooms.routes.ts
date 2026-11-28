import { PrismaClient, StaffStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { assertBranchAccess, AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';
import { hashPassword, normalizeIndianPhone } from '../auth/auth.service';

const CreateSupervisorSchema = z.object({
  userId: z.string().uuid().optional(),
  name: z.string().min(2).max(80),
  countryCode: z.string().min(2).max(5).default('+91'),
  phone: z.string().min(7).max(20),
  password: z.string().min(6).max(128).optional(),
  isExtraSeat: z.boolean().default(false),
});

const CreateMechanicSchema = z.object({
  name: z.string().min(2).max(80),
  phone: z.string().min(8).max(20),
  specialty: z.string().min(2).max(80).default('General Service'),
});

export function createShowroomsRouter(prisma: PrismaClient): Router {
  const router = Router();
  router.use(requireAuth, requireRole('MANAGER', 'SUPERVISOR', 'ADMIN'));

  router.get(
    '/branches/me',
    asyncHandler(async (req: AuthedRequest, res) => {
      const auth = req.auth!;
      const branches = await prisma.showroomBranch.findMany({
        where: {
          deletedAt: null,
          ...(auth.role === 'ADMIN' ? {} : { id: { in: auth.showroomBranchIds } }),
        },
        include: {
          showroom: { include: { brand: true } },
          supervisors: { where: { deletedAt: null } },
          mechanics: { where: { deletedAt: null } },
          capacity: true,
          subscriptions: { include: { plan: true }, orderBy: { createdAt: 'desc' }, take: 3 },
        },
      });
      res.json({ success: true, data: { branches } });
    })
  );

  router.patch(
    '/branches/:branchId/capacity',
    requireRole('MANAGER', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'SHOWROOM', req.params.branchId);
      const slotsPerWindow = z.number().int().min(1).max(20).parse(req.body.slotsPerWindow);
      const bayCount = z.number().int().min(1).max(30).parse(req.body.bayCount || 4);

      const cap = await prisma.showroomCapacity.upsert({
        where: { showroomBranchId: req.params.branchId },
        update: { slotsPerWindow, bayCount },
        create: { showroomBranchId: req.params.branchId, slotsPerWindow, bayCount },
      });
      res.json({ success: true, data: { capacity: cap } });
    })
  );

  router.post(
    '/branches/:branchId/supervisors',
    requireRole('MANAGER', 'ADMIN'),
    validateRequest({ body: CreateSupervisorSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'SHOWROOM', req.params.branchId);
      const norm = normalizeIndianPhone(req.body.countryCode || '+91', req.body.phone);
      const passwordHash = req.body.password ? await hashPassword(req.body.password) : undefined;

      const sup = await prisma.$transaction(async (tx) => {
        let targetUserId: string | undefined = req.body.userId;

        if (!targetUserId) {
          const existingUser = await tx.user.findUnique({
            where: { phone: norm.full },
            include: { showroomSupervisor: true },
          });
          if (existingUser) {
            if (existingUser.showroomSupervisor) {
              throw new AppError(409, 'SUPERVISOR_EXISTS', 'This mobile number is already assigned as a supervisor.');
            }
            targetUserId = existingUser.id;
            if (passwordHash && !existingUser.passwordHash) {
              await tx.user.update({ where: { id: existingUser.id }, data: { passwordHash } });
            }
          } else {
            const initials = String(req.body.name)
              .split(' ')
              .filter(Boolean)
              .map((p) => p[0])
              .join('')
              .slice(0, 2)
              .toUpperCase();
            const createdUser = await tx.user.create({
              data: {
                countryCode: norm.cc,
                phone: norm.full,
                passwordHash,
                profile: { create: { fullName: req.body.name, avatarInitials: initials || 'SV' } },
              },
            });
            targetUserId = createdUser.id;
          }
        }

        const created = await tx.showroomSupervisor.create({
          data: {
            userId: targetUserId,
            showroomBranchId: req.params.branchId,
            name: req.body.name,
            phone: norm.full,
            isExtraSeat: req.body.isExtraSeat,
          },
        });
        const supRole = await tx.role.findUnique({ where: { code: 'SUPERVISOR' } });
        if (supRole) {
          await tx.userRole.create({
            data: {
              userId: targetUserId,
              roleId: supRole.id,
              showroomBranchId: req.params.branchId,
              assignedBy: req.auth!.sub,
            },
          }).catch(() => {});
        }
        return created;
      });
      res.status(201).json({ success: true, data: { supervisor: sup } });
    })
  );

  router.post(
    '/branches/:branchId/mechanics',
    requireRole('MANAGER', 'SUPERVISOR', 'ADMIN'),
    validateRequest({ body: CreateMechanicSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'SHOWROOM', req.params.branchId);
      const mech = await prisma.showroomMechanic.create({
        data: {
          showroomBranchId: req.params.branchId,
          name: req.body.name,
          phone: req.body.phone,
          specialty: req.body.specialty,
          status: StaffStatus.AVAILABLE,
        },
      });
      res.status(201).json({ success: true, data: { mechanic: mech } });
    })
  );

  router.get(
    '/branches/:branchId/reports',
    requireRole('MANAGER', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'SHOWROOM', req.params.branchId);
      const [totalBookings, completedBookings, waitingApproval] = await Promise.all([
        prisma.serviceBooking.count({ where: { showroomBranchId: req.params.branchId } }),
        prisma.serviceBooking.count({ where: { showroomBranchId: req.params.branchId, status: 'COMPLETED' } }),
        prisma.serviceBooking.count({ where: { showroomBranchId: req.params.branchId, status: 'WAITING_FOR_APPROVAL' } }),
      ]);
      res.json({
        success: true,
        data: { branchId: req.params.branchId, totalBookings, completedBookings, waitingApproval },
      });
    })
  );

  return router;
}
