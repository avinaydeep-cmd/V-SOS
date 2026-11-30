import { ApprovalStatus, BookingStatus, PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';
import { socketGateway } from '../../realtime/socket.gateway';

const DEFAULT_SLOT_INTERVAL_MINS = 90;

type BookingOutletType = 'GARAGE' | 'SHOWROOM';
type WorkingHour = { openTime: string; closeTime: string; isClosed: boolean };
type BookingSchedule = {
  found: boolean;
  temporaryPause: boolean;
  holiday: boolean;
  workingHour: WorkingHour | null;
};

function parseDate(dateStr: string): Date {
  const date = new Date(`${dateStr}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== dateStr) {
    throw new AppError(400, 'INVALID_BOOKING_DATE', 'Select a valid booking date.');
  }
  return date;
}

function timeToMinutes(value: string): number | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

function formatSlotLabel(minutes: number): string {
  const normalizedMinutes = ((minutes % (24 * 60)) + 24 * 60) % (24 * 60);
  const hour24 = Math.floor(normalizedMinutes / 60);
  const minute = normalizedMinutes % 60;
  const hour12 = hour24 % 12 || 12;
  return `${String(hour12).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${hour24 < 12 ? 'AM' : 'PM'}`;
}

function getBookableSlotLabels(
  workingHour: WorkingHour,
  durationMins: number,
  slotIntervalMins: number
): string[] {
  const open = timeToMinutes(workingHour.openTime);
  const close = timeToMinutes(workingHour.closeTime);
  if (
    open === undefined ||
    close === undefined ||
    open === close ||
    !Number.isInteger(durationMins) ||
    durationMins <= 0 ||
    !Number.isInteger(slotIntervalMins) ||
    slotIntervalMins < 15 ||
    slotIntervalMins > 120
  ) {
    return [];
  }
  const closeLimit = close > open ? close : close + 24 * 60;
  const labels: string[] = [];
  for (let start = open; start + durationMins <= closeLimit; start += slotIntervalMins) {
    labels.push(formatSlotLabel(start));
  }
  return labels;
}

function getAvailabilityMessage(schedule: BookingSchedule): string | null {
  if (!schedule.found) return 'Outlet is not accepting bookings.';
  if (schedule.temporaryPause) return 'This outlet is temporarily paused.';
  if (schedule.holiday) return 'This outlet is closed for a holiday.';
  if (!schedule.workingHour) return 'Working hours are not configured for this date.';
  if (schedule.workingHour.isClosed) return 'This outlet is closed on the selected day.';
  return null;
}

async function getBookingSchedule(
  db: Pick<PrismaClient, 'garageBranch' | 'showroomBranch'>,
  outletType: BookingOutletType,
  outletId: string,
  date: Date
): Promise<BookingSchedule> {
  const dayOfWeek = date.getUTCDay();
  if (outletType === 'GARAGE') {
    const branch = await db.garageBranch.findFirst({
      where: { id: outletId, deletedAt: null, isVerified: true, verificationStatus: 'APPROVED' },
      select: {
        temporaryPause: true,
        workingHours: {
          where: { dayOfWeek },
          select: { openTime: true, closeTime: true, isClosed: true },
        },
        holidays: { where: { holidayDate: date }, select: { id: true } },
      },
    });
    return {
      found: Boolean(branch),
      temporaryPause: branch?.temporaryPause ?? false,
      holiday: Boolean(branch?.holidays.length),
      workingHour: branch?.workingHours[0] ?? null,
    };
  }

  const branch = await db.showroomBranch.findFirst({
    where: { id: outletId, deletedAt: null, isVerified: true, verificationStatus: 'APPROVED' },
    select: {
      workingHours: {
        where: { dayOfWeek },
        select: { openTime: true, closeTime: true, isClosed: true },
      },
    },
  });
  return {
    found: Boolean(branch),
    temporaryPause: false,
    holiday: false,
    workingHour: branch?.workingHours[0] ?? null,
  };
}

async function getServiceDuration(
  db: Pick<PrismaClient, 'garageService' | 'showroomService'>,
  outletType: BookingOutletType,
  outletId: string,
  serviceId: string
): Promise<number | null> {
  const service =
    outletType === 'GARAGE'
      ? await db.garageService.findFirst({
          where: { id: serviceId, garageBranchId: outletId, isActive: true },
          select: { durationMins: true },
        })
      : await db.showroomService.findFirst({
          where: { id: serviceId, showroomBranchId: outletId, isActive: true },
          select: { durationMins: true },
        });
  return service?.durationMins ?? null;
}

const CreateBookingSchema = z
  .object({
    outletType: z.enum(['GARAGE', 'SHOWROOM']),
    outletId: z.string().uuid(),
    serviceId: z.string().uuid().optional(),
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
  })
  .superRefine((booking, context) => {
    if (!booking.isWalkIn && !booking.serviceId) {
      context.addIssue({ code: 'custom', path: ['serviceId'], message: 'Select an active outlet service.' });
    }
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
      const outletType = z.enum(['GARAGE', 'SHOWROOM']).parse(req.query.outletType);
      const serviceId = z.string().uuid().parse(req.query.serviceId);
      const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse(req.query.date);
      const slotDate = parseDate(dateStr);
      const [capacities, capacity, schedule, serviceDurationMins] = await Promise.all([
        prisma.bookingCapacity.findMany({
          where: { outletId, slotDate, outletType },
        }),
        outletType === 'GARAGE'
          ? prisma.garageCapacity.findUnique({ where: { garageBranchId: outletId } })
          : prisma.showroomCapacity.findUnique({ where: { showroomBranchId: outletId } }),
        getBookingSchedule(prisma, outletType, outletId, slotDate),
        getServiceDuration(prisma, outletType, outletId, serviceId),
      ]);
      if (!schedule.found) {
        throw new AppError(404, 'OUTLET_NOT_FOUND', 'Outlet is not available for bookings.');
      }
      if (serviceDurationMins === null) {
        throw new AppError(404, 'SERVICE_NOT_FOUND', 'Selected service is not available at this outlet.');
      }
      const defaultCapacity = capacity?.slotsPerWindow ?? (outletType === 'GARAGE' ? 2 : 3);
      const slotIntervalMins = capacity?.slotIntervalMins ?? DEFAULT_SLOT_INTERVAL_MINS;
      const capacitiesBySlot = new Map(capacities.map((slot) => [slot.slotLabel, slot]));
      const availabilityMessage = getAvailabilityMessage(schedule);
      const workingHour = schedule.workingHour;
      const slotLabels =
        availabilityMessage || !workingHour
          ? []
          : getBookableSlotLabels(workingHour, serviceDurationMins, slotIntervalMins);
      const slots = slotLabels.map((slotLabel) => {
        const capacityForSlot = capacitiesBySlot.get(slotLabel);
        return {
          slotLabel,
          maxCapacity: capacityForSlot?.maxCapacity ?? defaultCapacity,
          bookedCount: capacityForSlot?.bookedCount ?? 0,
        };
      });
      res.json({
        success: true,
        data: {
          date: dateStr,
          defaultCapacity,
          slotIntervalMins,
          slots,
          availabilityMessage:
            availabilityMessage ||
            (slots.length === 0
              ? "No start times fit this service within the outlet's hours."
              : null),
        },
      });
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
      const slotDate = parseDate(b.scheduledDate);

      const booking = await prisma.$transaction(async (tx) => {
        let serviceType = b.serviceType;
        let estimatedCostInr = b.estimatedCostInr;
        let serviceDurationMins = 0;
        if (!b.isWalkIn) {
          if (!b.serviceId) throw new AppError(400, 'SERVICE_REQUIRED', 'Select an active outlet service.');
          const service =
            b.outletType === 'GARAGE'
              ? await tx.garageService.findFirst({
                  where: { id: b.serviceId, garageBranchId: b.outletId, isActive: true },
                  select: { name: true, basePriceInr: true, durationMins: true },
                })
              : await tx.showroomService.findFirst({
                  where: { id: b.serviceId, showroomBranchId: b.outletId, isActive: true },
                  select: { name: true, basePriceInr: true, durationMins: true },
                });
          if (!service) throw new AppError(404, 'SERVICE_NOT_FOUND', 'Selected service is not available at this outlet.');
          serviceType = service.name;
          estimatedCostInr = service.basePriceInr;
          serviceDurationMins = service.durationMins;
        }

        let defaultCap = b.outletType === 'GARAGE' ? 2 : 3;
        let slotIntervalMins = DEFAULT_SLOT_INTERVAL_MINS;
        if (b.outletType === 'GARAGE') {
          const capacity = await tx.garageCapacity.findUnique({ where: { garageBranchId: b.outletId } });
          defaultCap = capacity?.slotsPerWindow ?? defaultCap;
          slotIntervalMins = capacity?.slotIntervalMins ?? slotIntervalMins;
        } else {
          const capacity = await tx.showroomCapacity.findUnique({ where: { showroomBranchId: b.outletId } });
          defaultCap = capacity?.slotsPerWindow ?? defaultCap;
          slotIntervalMins = capacity?.slotIntervalMins ?? slotIntervalMins;
        }

        if (!b.isWalkIn) {
          const schedule = await getBookingSchedule(tx, b.outletType, b.outletId, slotDate);
          if (!schedule.found) {
            throw new AppError(404, 'OUTLET_NOT_FOUND', 'Outlet is not available for bookings.');
          }
          const availabilityMessage = getAvailabilityMessage(schedule);
          if (availabilityMessage) {
            throw new AppError(409, 'OUTLET_CLOSED', availabilityMessage);
          }
          const workingHour = schedule.workingHour;
          const isOfferedSlot =
            workingHour &&
            getBookableSlotLabels(workingHour, serviceDurationMins, slotIntervalMins).includes(b.timeSlot);
          if (!isOfferedSlot) {
            throw new AppError(
              400,
              'INVALID_BOOKING_SLOT',
              "Select a time slot that fits the service within the outlet's working hours."
            );
          }
        }

        let riderId: string | undefined;
        if (!b.isWalkIn) {
          const rider = await tx.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
          if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile required.');
          riderId = rider.id;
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
            serviceType,
            problemDescription: b.problemDescription,
            scheduledDate: slotDate,
            timeSlot: b.timeSlot,
            status: b.isWalkIn ? BookingStatus.IN_PROGRESS : BookingStatus.PENDING,
            estimatedCostInr,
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
      if (!bk.showroomBranchId) {
        throw new AppError(400, 'SHOWROOM_BOOKING_REQUIRED', 'A showroom booking is required for supervisor assignment.');
      }
      if (req.auth!.role !== 'ADMIN' && (!bk.showroomBranchId || !req.auth!.showroomBranchIds.includes(bk.showroomBranchId))) {
        throw new AppError(403, 'FORBIDDEN_BRANCH', 'Unauthorized branch access.');
      }
      const supervisor = await prisma.showroomSupervisor.findFirst({
        where: {
          id: supervisorId,
          showroomBranchId: bk.showroomBranchId,
          active: true,
          deletedAt: null,
        },
        select: { id: true },
      });
      if (!supervisor) {
        throw new AppError(409, 'SUPERVISOR_NOT_AVAILABLE', 'Select an active supervisor assigned to this branch.');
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
