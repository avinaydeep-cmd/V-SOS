import { PrismaClient, StaffStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { assertBranchAccess, AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { BranchScheduleSchema } from '../../common/branchSchedule';
import { AppError, asyncHandler } from '../../common/errors';
import { CreateOutletServiceSchema, UpdateOutletServiceSchema } from '../../common/outletService';
import { createWithSerial } from '../../common/serial.service';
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

const UpdateSupervisorSchema = z.object({
  active: z.boolean(),
});

const CreateMechanicSchema = z.object({
  name: z.string().min(2).max(80),
  phone: z.string().min(8).max(20),
  specialty: z.string().min(2).max(80).default('General Service'),
});

const UpdateMechanicSchema = z
  .object({
    name: z.string().min(2).max(80).optional(),
    phone: z.string().min(8).max(20).optional(),
    specialty: z.string().min(2).max(80).optional(),
    status: z.nativeEnum(StaffStatus).optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

const CapacitySchema = z.object({
  slotsPerWindow: z.number().int().min(1).max(20),
  bayCount: z.number().int().min(1).max(30).optional(),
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
          supervisors: {
            where: { deletedAt: null },
            include: {
              subscriptions: {
                include: { plan: true, transactions: { orderBy: { createdAt: 'desc' } } },
                orderBy: { createdAt: 'desc' },
              },
            },
          },
          mechanics: { where: { deletedAt: null } },
          services: true,
          workingHours: true,
          capacity: true,
          subscriptions: {
            include: { plan: true, transactions: { orderBy: { createdAt: 'desc' } } },
            orderBy: { createdAt: 'desc' },
          },
        },
      });
      res.json({ success: true, data: { branches } });
    })
  );

  router.put(
    '/branches/:branchId/schedule',
    requireRole('MANAGER', 'ADMIN'),
    validateRequest({ body: BranchScheduleSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'SHOWROOM', req.params.branchId);
      const schedule = req.body as z.infer<typeof BranchScheduleSchema>;
      const saved = await prisma.$transaction(async (tx) => {
        const branch = await tx.showroomBranch.findFirst({
          where: { id: req.params.branchId, deletedAt: null },
          select: { id: true },
        });
        if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Showroom branch not found.');

        for (const hours of schedule.workingHours) {
          await tx.showroomWorkingHour.upsert({
            where: {
              showroomBranchId_dayOfWeek: {
                showroomBranchId: branch.id,
                dayOfWeek: hours.dayOfWeek,
              },
            },
            update: {
              openTime: hours.openTime,
              closeTime: hours.closeTime,
              isClosed: hours.isClosed,
            },
            create: { showroomBranchId: branch.id, ...hours },
          });
        }
        const capacity = await tx.showroomCapacity.upsert({
          where: { showroomBranchId: branch.id },
          update: { slotIntervalMins: schedule.slotIntervalMins },
          create: { showroomBranchId: branch.id, slotIntervalMins: schedule.slotIntervalMins },
        });
        const workingHours = await tx.showroomWorkingHour.findMany({
          where: { showroomBranchId: branch.id },
          orderBy: { dayOfWeek: 'asc' },
        });
        return { workingHours, slotIntervalMins: capacity.slotIntervalMins };
      });

      res.json({ success: true, data: saved });
    })
  );

  router.post(
    '/branches/:branchId/services',
    requireRole('MANAGER', 'ADMIN'),
    validateRequest({ body: CreateOutletServiceSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      assertBranchAccess(req.auth!, 'SHOWROOM', branchId);
      const branch = await prisma.showroomBranch.findFirst({
        where: { id: branchId, deletedAt: null },
        select: { id: true },
      });
      if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Showroom branch not found.');

      const service = await prisma.showroomService.create({
        data: {
          showroomBranchId: branch.id,
          ...(req.body as z.infer<typeof CreateOutletServiceSchema>),
        },
      });
      res.status(201).json({ success: true, data: { service } });
    })
  );

  router.patch(
    '/branches/:branchId/services/:serviceId',
    requireRole('MANAGER', 'ADMIN'),
    validateRequest({ body: UpdateOutletServiceSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const serviceId = z.string().uuid().parse(req.params.serviceId);
      assertBranchAccess(req.auth!, 'SHOWROOM', branchId);

      const updated = await prisma.showroomService.updateMany({
        where: { id: serviceId, showroomBranchId: branchId },
        data: req.body as z.infer<typeof UpdateOutletServiceSchema>,
      });
      if (updated.count === 0) throw new AppError(404, 'SERVICE_NOT_FOUND', 'Service not found for this branch.');

      const service = await prisma.showroomService.findFirst({
        where: { id: serviceId, showroomBranchId: branchId },
      });
      if (!service) throw new AppError(404, 'SERVICE_NOT_FOUND', 'Service not found for this branch.');
      res.json({ success: true, data: { service } });
    })
  );

  router.patch(
    '/branches/:branchId/capacity',
    requireRole('MANAGER', 'ADMIN'),
    validateRequest({ body: CapacitySchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'SHOWROOM', req.params.branchId);
      const branch = await prisma.showroomBranch.findFirst({
        where: { id: req.params.branchId, deletedAt: null },
        select: { id: true },
      });
      if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Showroom branch not found.');
      const { slotsPerWindow, bayCount } = req.body as z.infer<typeof CapacitySchema>;

      const cap = await prisma.showroomCapacity.upsert({
        where: { showroomBranchId: branch.id },
        update: { slotsPerWindow, ...(bayCount !== undefined ? { bayCount } : {}) },
        create: { showroomBranchId: branch.id, slotsPerWindow, ...(bayCount !== undefined ? { bayCount } : {}) },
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

        const created = await createWithSerial(
          'SUP',
          async () => {
            const latest = await tx.showroomSupervisor.findFirst?.({
              where: { code: { not: null } },
              orderBy: { code: 'desc' },
              select: { code: true },
            });
            const count = (await tx.showroomSupervisor.count?.()) ?? 0;
            return { code: latest?.code, count };
          },
          (code) =>
            tx.showroomSupervisor.create({
              data: {
                code,
                userId: targetUserId,
                showroomBranchId: req.params.branchId,
                name: req.body.name,
                phone: norm.full,
                isExtraSeat: req.body.isExtraSeat,
              },
            })
        );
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

  router.patch(
    '/branches/:branchId/supervisors/:supervisorId',
    requireRole('MANAGER', 'ADMIN'),
    validateRequest({ body: UpdateSupervisorSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const supervisorId = z.string().uuid().parse(req.params.supervisorId);
      assertBranchAccess(req.auth!, 'SHOWROOM', branchId);
      const branch = await prisma.showroomBranch.findFirst({
        where: { id: branchId, deletedAt: null },
        select: { id: true },
      });
      if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Showroom branch not found.');

      const updated = await prisma.showroomSupervisor.updateMany({
        where: { id: supervisorId, showroomBranchId: branch.id, deletedAt: null },
        data: { active: req.body.active },
      });
      if (updated.count === 0) {
        throw new AppError(404, 'SUPERVISOR_NOT_FOUND', 'Supervisor not found for this branch.');
      }

      const supervisor = await prisma.showroomSupervisor.findFirst({
        where: { id: supervisorId, showroomBranchId: branch.id, deletedAt: null },
      });
      if (!supervisor) {
        throw new AppError(404, 'SUPERVISOR_NOT_FOUND', 'Supervisor not found for this branch.');
      }
      res.json({ success: true, data: { supervisor } });
    })
  );

  router.post(
    '/branches/:branchId/mechanics',
    requireRole('MANAGER', 'SUPERVISOR', 'ADMIN'),
    validateRequest({ body: CreateMechanicSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      assertBranchAccess(req.auth!, 'SHOWROOM', req.params.branchId);
      const branch = await prisma.showroomBranch.findFirst({
        where: { id: req.params.branchId, deletedAt: null },
        select: { id: true },
      });
      if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Showroom branch not found.');
      const mech = await createWithSerial(
        'MEC',
        async () => {
          const latest = await prisma.showroomMechanic.findFirst?.({
            where: { code: { not: null } },
            orderBy: { code: 'desc' },
            select: { code: true },
          });
          const count = (await prisma.showroomMechanic.count?.()) ?? 0;
          return { code: latest?.code, count };
        },
        (code) =>
          prisma.showroomMechanic.create({
            data: {
              code,
              showroomBranchId: branch.id,
              name: req.body.name,
              phone: req.body.phone,
              specialty: req.body.specialty,
              status: StaffStatus.AVAILABLE,
            },
          })
      );
      res.status(201).json({ success: true, data: { mechanic: mech } });
    })
  );

  router.patch(
    '/branches/:branchId/mechanics/:mechanicId',
    requireRole('MANAGER', 'SUPERVISOR', 'ADMIN'),
    validateRequest({ body: UpdateMechanicSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = z.string().uuid().parse(req.params.branchId);
      const mechanicId = z.string().uuid().parse(req.params.mechanicId);
      assertBranchAccess(req.auth!, 'SHOWROOM', branchId);

      const updated = await prisma.showroomMechanic.updateMany({
        where: { id: mechanicId, showroomBranchId: branchId, deletedAt: null },
        data: req.body,
      });
      if (updated.count === 0) {
        throw new AppError(404, 'MECHANIC_NOT_FOUND', 'Mechanic not found for this branch.');
      }

      const mechanic = await prisma.showroomMechanic.findFirst({
        where: { id: mechanicId, showroomBranchId: branchId, deletedAt: null },
      });
      if (!mechanic) {
        throw new AppError(404, 'MECHANIC_NOT_FOUND', 'Mechanic not found for this branch.');
      }
      res.json({ success: true, data: { mechanic } });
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
