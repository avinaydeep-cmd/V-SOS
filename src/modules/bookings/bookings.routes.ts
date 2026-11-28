import { ApprovalStatus, BookingStatus, PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';
import { socketGateway } from '../../realtime/socket.gateway';

const CreateBookingSchema = z.object({
  outletType: z.enum(['GARAGE', 'SHOWROOM']),
  outletId: z.string().uuid(),
  vehicleId: z.string().uuid().optional(),
  serviceType: z.string().min(2).max(100),
  problemDescription: z.string().min(3).max(500),
  scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  timeSlot: z.string().min(3).max(40),
  sparesRequested: z.array(z.string()).default([]),
  estimatedCostInr: z.number().int().min(0).default(650),
  isWalkIn: z.boolean().default(false),
  walkInRiderName: z.string().optional(),
  walkInVehicleLabel: z.string().optional(),
});

const AdditionalWorkSchema = z.object({
  description: z.string().min(4).max(400),
  costInr: z.number().int().positive(),
});

export function createBookingsRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.get(
    '/slots',
    asyncHandler(async (req, res) => {
      const outletId = z.string().uuid().parse(req.query.outletId);
      const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(req.query.date);
      const capacities = await prisma.bookingCapacity.findMany({
        where: { outletId, slotDate: new Date(dateStr) },
      });
      res.json({ success: true, data: { date: dateStr, capacities } });
    })
  );

  router.get(
    '/',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const auth = req.auth!;
      const bookings = await prisma.serviceBooking.findMany({
        where:
          auth.role === 'ADMIN'
            ? {}
            : auth.role === 'RIDER'
              ? { rider: { userId: auth.sub } }
              : auth.role === 'GARAGE'
                ? { garageBranchId: { in: auth.garageBranchIds } }
                : auth.role === 'MANAGER'
                  ? { showroomBranchId: { in: auth.showroomBranchIds } }
                  : {
                      showroomBranchId: { in: auth.showroomBranchIds },
                      ...(auth.supervisorId ? { supervisorId: auth.supervisorId } : {}),
                    },
        include: {
          serviceJob: { include: { approvals: true, assignments: true } },
          invoice: true,
        },
        orderBy: { createdAt: 'desc' },
      });
      res.json({ success: true, data: { bookings } });
    })
  );

  router.post(
    '/',
    requireAuth,
    requireRole('RIDER', 'SUPERVISOR', 'MANAGER'),
    validateRequest({ body: CreateBookingSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const b = req.body as z.infer<typeof CreateBookingSchema>;
      const slotDate = new Date(b.scheduledDate);

      const booking = await prisma.$transaction(async (tx) => {
        let riderId: string | undefined;
        if (!b.isWalkIn) {
          const rider = await tx.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
          if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile required.');
          riderId = rider.id;
        }

        // Default capacity lookup
        let defaultCap = 2;
        if (b.outletType === 'GARAGE') {
          const gCap = await tx.garageCapacity.findUnique({ where: { garageBranchId: b.outletId } });
          defaultCap = gCap?.slotsPerWindow ?? 2;
        } else {
          const sCap = await tx.showroomCapacity.findUnique({ where: { showroomBranchId: b.outletId } });
          defaultCap = sCap?.slotsPerWindow ?? 3;
        }

        const cap = await tx.bookingCapacity.upsert({
          where: { outletId_slotDate_slotLabel: { outletId: b.outletId, slotDate, slotLabel: b.timeSlot } },
          update: {},
          create: {
            outletType: b.outletType,
            outletId: b.outletId,
            slotDate,
            slotLabel: b.timeSlot,
            maxCapacity: defaultCap,
            bookedCount: 0,
          },
        });

        // Atomic capacity check preventing concurrent oversell
        if (!b.isWalkIn) {
          const updatedCap = await tx.bookingCapacity.updateMany({
            where: { id: cap.id, bookedCount: { lt: cap.maxCapacity } },
            data: { bookedCount: { increment: 1 } },
          });
          if (updatedCap.count === 0) {
            throw new AppError(409, 'SLOT_FULL', `Slot ${b.timeSlot} on ${b.scheduledDate} is full.`);
          }
        }

        const slot = await tx.bookingSlot.create({
          data: {
            capacityId: cap.id,
            garageBranchId: b.outletType === 'GARAGE' ? b.outletId : undefined,
            showroomBranchId: b.outletType === 'SHOWROOM' ? b.outletId : undefined,
            slotDate,
            slotLabel: b.timeSlot,
          },
        });

        const code = `BK-${Math.floor(10000 + Math.random() * 89999)}`;
        const created = await tx.serviceBooking.create({
          data: {
            code,
            riderId,
            vehicleId: b.vehicleId,
            garageBranchId: b.outletType === 'GARAGE' ? b.outletId : undefined,
            showroomBranchId: b.outletType === 'SHOWROOM' ? b.outletId : undefined,
            bookingSlotId: slot.id,
            supervisorId: b.isWalkIn ? req.auth!.supervisorId : undefined,
            serviceType: b.serviceType,
            problemDescription: b.problemDescription,
            scheduledDate: slotDate,
            timeSlot: b.timeSlot,
            status: b.isWalkIn ? BookingStatus.IN_PROGRESS : BookingStatus.PENDING,
            estimatedCostInr: b.estimatedCostInr,
            isWalkIn: b.isWalkIn,
            walkInRiderName: b.walkInRiderName,
            walkInVehicleLabel: b.walkInVehicleLabel,
            sparesRequested: b.sparesRequested.map((partName) => ({ partName, response: 'PENDING' })),
            statusHistory: {
              create: {
                status: b.isWalkIn ? BookingStatus.IN_PROGRESS : BookingStatus.PENDING,
                note: b.isWalkIn ? 'Walk-in intake registered' : 'Booking created',
                actorUserId: req.auth!.sub,
              },
            },
            serviceJob: {
              create: { status: b.isWalkIn ? BookingStatus.IN_PROGRESS : BookingStatus.NOT_STARTED },
            },
          },
        });

        return created;
      });

      if (b.outletType === 'GARAGE') {
        socketGateway.emitToGarage(b.outletId, 'booking:created', { bookingId: booking.id, code: booking.code });
      } else {
        socketGateway.emitToShowroom(b.outletId, 'booking:created', { bookingId: booking.id, code: booking.code });
      }

      res.status(201).json({ success: true, data: { booking } });
    })
  );

  router.patch(
    '/:id/assign-supervisor',
    requireAuth,
    requireRole('MANAGER', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const supervisorId = z.string().uuid().parse(req.body.supervisorId);
      const bk = await prisma.serviceBooking.findUnique({ where: { id: req.params.id } });
      if (!bk) throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      if (req.auth!.role !== 'ADMIN' && (!bk.showroomBranchId || !req.auth!.showroomBranchIds.includes(bk.showroomBranchId))) {
        throw new AppError(403, 'FORBIDDEN_BRANCH', 'Unauthorized branch access.');
      }

      const updated = await prisma.serviceBooking.update({
        where: { id: bk.id },
        data: { supervisorId, status: BookingStatus.NOT_STARTED },
      });
      res.json({ success: true, data: { booking: updated } });
    })
  );

  router.post(
    '/:id/additional-work',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'SUPERVISOR'),
    validateRequest({ body: AdditionalWorkSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const job = await prisma.serviceJob.findUnique({
        where: { bookingId: req.params.id },
        include: { booking: { include: { rider: true } } },
      });
      if (!job) throw new AppError(404, 'JOB_NOT_FOUND', 'Service job not found.');

      const approval = await prisma.$transaction(async (tx) => {
        await tx.serviceBooking.update({
          where: { id: job.bookingId },
          data: { status: BookingStatus.WAITING_FOR_APPROVAL },
        });
        await tx.serviceJob.update({
          where: { id: job.id },
          data: { status: BookingStatus.WAITING_FOR_APPROVAL },
        });
        return tx.customerApproval.create({
          data: {
            serviceJobId: job.id,
            description: req.body.description,
            costInr: req.body.costInr,
            status: ApprovalStatus.PENDING,
          },
        });
      });

      if (job.booking.rider?.userId) {
        socketGateway.emitToUser(job.booking.rider.userId, 'approval:requested', {
          bookingId: job.bookingId,
          approvalId: approval.id,
          costInr: approval.costInr,
          description: approval.description,
        });
      }

      res.status(201).json({ success: true, data: { approval } });
    })
  );

  router.post(
    '/:id/additional-work/respond',
    requireAuth,
    requireRole('RIDER'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const approved = z.boolean().parse(req.body.approved);
      const job = await prisma.serviceJob.findUnique({
        where: { bookingId: req.params.id },
        include: {
          booking: { include: { rider: true } },
          approvals: { where: { status: ApprovalStatus.PENDING }, orderBy: { createdAt: 'desc' }, take: 1 },
        },
      });
      if (!job || job.booking.rider?.userId !== req.auth!.sub) {
        throw new AppError(403, 'FORBIDDEN_APPROVAL', 'Only the vehicle owner may approve extra work.');
      }
      const pending = job.approvals[0];
      if (!pending) throw new AppError(404, 'NO_PENDING_APPROVAL', 'No pending approval found.');

      const nextStatus = approved ? BookingStatus.IN_PROGRESS : BookingStatus.QUALITY_CHECK;
      await prisma.$transaction(async (tx) => {
        await tx.customerApproval.update({
          where: { id: pending.id },
          data: { status: approved ? ApprovalStatus.APPROVED : ApprovalStatus.REJECTED, respondedAt: new Date() },
        });
        await tx.serviceJob.update({ where: { id: job.id }, data: { status: nextStatus } });
        await tx.serviceBooking.update({ where: { id: job.bookingId }, data: { status: nextStatus } });
      });

      res.json({ success: true, data: { approved, status: nextStatus } });
    })
  );

  router.patch(
    '/:id/status',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'SUPERVISOR', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const nextStatus = z.nativeEnum(BookingStatus).parse(req.body.status);
      const bk = await prisma.serviceBooking.findUnique({
        where: { id: req.params.id },
        include: { garageBranch: true, showroomBranch: true },
      });
      if (!bk) throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');

      await prisma.$transaction(async (tx) => {
        await tx.serviceBooking.update({ where: { id: bk.id }, data: { status: nextStatus } });
        await tx.serviceJob.updateMany({ where: { bookingId: bk.id }, data: { status: nextStatus } });
        await tx.bookingStatusHistory.create({
          data: {
            bookingId: bk.id,
            status: nextStatus,
            note: req.body.notes,
            actorUserId: req.auth!.sub,
          },
        });

        if (nextStatus === BookingStatus.COMPLETED) {
          const invoiceCode = `INV-${Date.now().toString().slice(-6)}`;
          await tx.serviceInvoice.upsert({
            where: { bookingId: bk.id },
            update: {},
            create: {
              bookingId: bk.id,
              invoiceCode,
              subtotalInr: bk.estimatedCostInr,
              totalInr: bk.estimatedCostInr,
            },
          });
          if (bk.vehicleId) {
            await tx.vehicleServiceHistory.create({
              data: {
                vehicleId: bk.vehicleId,
                outletName: bk.garageBranch?.name || bk.showroomBranch?.name || 'BIKE SOS Partner',
                serviceCategory: bk.serviceType,
                partsReplaced: [],
                labourDetails: bk.problemDescription,
                costInr: bk.estimatedCostInr,
                odometerKm: 0,
                invoiceCode,
                technicianNotes: req.body.notes,
                source: bk.isWalkIn ? 'WALK_IN' : 'BOOKING',
              },
            });
          }
        }
      });

      res.json({ success: true, data: { status: nextStatus } });
    })
  );

  return router;
}
