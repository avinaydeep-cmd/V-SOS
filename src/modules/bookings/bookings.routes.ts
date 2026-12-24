import { ApprovalStatus, BookingStatus, Prisma, PrismaClient, StaffStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import {
  AccessTokenClaims,
  assertBranchAccess,
  AuthedRequest,
  requireAuth,
  requireRole,
} from '../../common/auth.middleware';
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
type BookingSpareResponse = {
  partName: string;
  response: 'pending' | 'in_stock' | 'ordered' | 'not_available';
  expectedDate?: string;
  price?: number;
};

function assertBookingBranchAccess(
  auth: AccessTokenClaims,
  booking: { garageBranchId: string | null; showroomBranchId: string | null; supervisorId?: string | null }
): void {
  if (booking.garageBranchId) {
    assertBranchAccess(auth, 'GARAGE', booking.garageBranchId);
  } else if (booking.showroomBranchId) {
    assertBranchAccess(auth, 'SHOWROOM', booking.showroomBranchId);
    if (auth.role === 'SUPERVISOR' && booking.supervisorId !== auth.supervisorId) {
      throw new AppError(403, 'FORBIDDEN_BOOKING_SCOPE', 'This booking is not assigned to you.');
    }
  } else {
    throw new AppError(409, 'BOOKING_BRANCH_MISSING', 'This booking is not linked to an outlet branch.');
  }
}

const BOOKING_STATUS_TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  PENDING: [BookingStatus.CONFIRMED, BookingStatus.DECLINED],
  CONFIRMED: [BookingStatus.NOT_STARTED, BookingStatus.INSPECTION, BookingStatus.IN_PROGRESS, BookingStatus.CANCELLED],
  NOT_STARTED: [BookingStatus.INSPECTION, BookingStatus.IN_PROGRESS, BookingStatus.CANCELLED],
  INSPECTION: [BookingStatus.IN_PROGRESS, BookingStatus.WAITING_FOR_PARTS, BookingStatus.QUALITY_CHECK],
  IN_PROGRESS: [BookingStatus.WAITING_FOR_PARTS, BookingStatus.QUALITY_CHECK],
  WAITING_FOR_PARTS: [BookingStatus.IN_PROGRESS, BookingStatus.CANCELLED],
  WAITING_FOR_APPROVAL: [],
  QUALITY_CHECK: [BookingStatus.READY, BookingStatus.IN_PROGRESS],
  READY: [BookingStatus.COMPLETED, BookingStatus.IN_PROGRESS],
  COMPLETED: [],
  DECLINED: [],
  CANCELLED: [],
};

const BookingStatusUpdateSchema = z.object({
  status: z.nativeEnum(BookingStatus),
  notes: z.string().max(1000).optional(),
});
const SpareResponseSchema = z.object({
  index: z.number().int().min(0),
  response: z.enum(['in_stock', 'ordered', 'not_available']),
  expectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
const BookingRatingSchema = z.object({ score: z.number().int().min(1).max(5) });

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
    mechanicId: z.string().uuid().optional(),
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
    if (!booking.serviceId) {
      context.addIssue({ code: 'custom', path: ['serviceId'], message: 'Select an active outlet service.' });
    }
    if (booking.mechanicId && !booking.isWalkIn) {
      context.addIssue({ code: 'custom', path: ['mechanicId'], message: 'Mechanics can only be assigned while creating a walk-in job.' });
    }
    if (booking.isWalkIn && (!booking.walkInRiderName?.trim() || !booking.walkInVehicleLabel?.trim())) {
      context.addIssue({
        code: 'custom',
        path: ['walkInRiderName'],
        message: 'Walk-in customer and vehicle details are required.',
      });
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
          serviceJob: {
            include: {
              approvals: { orderBy: { createdAt: 'desc' } },
              assignments: {
                orderBy: { assignedAt: 'desc' },
                take: 1,
                include: {
                  garageMechanic: { select: { id: true, name: true, status: true } },
                  showroomMechanic: { select: { id: true, name: true, status: true } },
                },
              },
            },
          },
          invoice: true,
        },
        orderBy: { createdAt: 'desc' },
      });
      const ratings =
        bookings.length > 0
          ? await prisma.rating.findMany({
              where: { sourceType: 'BOOKING', sourceId: { in: bookings.map((booking) => booking.id) } },
              select: { sourceId: true, score: true },
            })
          : [];
      const ratingsByBookingId = new Map(ratings.map((rating) => [rating.sourceId, rating.score]));
      res.json({
        success: true,
        data: { bookings: bookings.map((booking) => ({ ...booking, rating: ratingsByBookingId.get(booking.id) })) },
      });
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
      if (b.isWalkIn) {
        if (b.outletType !== 'SHOWROOM' || req.auth!.role === 'RIDER') {
          throw new AppError(403, 'WALK_IN_NOT_ALLOWED', 'Only showroom staff can register a showroom walk-in.');
        }
        assertBranchAccess(req.auth!, 'SHOWROOM', b.outletId);
      } else if (req.auth!.role !== 'RIDER') {
        throw new AppError(403, 'RIDER_BOOKING_REQUIRED', 'Partner staff can only create showroom walk-in jobs.');
      }

      const booking = await prisma.$transaction(async (tx) => {
        const service =
          b.outletType === 'GARAGE'
            ? await tx.garageService.findFirst({
                where: { id: b.serviceId!, garageBranchId: b.outletId, isActive: true },
                select: { name: true, basePriceInr: true, durationMins: true },
              })
            : await tx.showroomService.findFirst({
                where: { id: b.serviceId!, showroomBranchId: b.outletId, isActive: true },
                select: { name: true, basePriceInr: true, durationMins: true },
              });
        if (!service) throw new AppError(404, 'SERVICE_NOT_FOUND', 'Selected service is not available at this outlet.');
        const serviceType = service.name;
        const estimatedCostInr = service.basePriceInr;
        const serviceDurationMins = service.durationMins;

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

        const schedule = await getBookingSchedule(tx, b.outletType, b.outletId, slotDate);
        if (!schedule.found) {
          throw new AppError(404, 'OUTLET_NOT_FOUND', 'Outlet is not available for bookings.');
        }
        const availabilityMessage = getAvailabilityMessage(schedule);
        if (availabilityMessage) {
          throw new AppError(409, 'OUTLET_CLOSED', availabilityMessage);
        }
        if (!b.isWalkIn) {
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
          if (b.vehicleId) {
            const vehicle = await tx.vehicle.findFirst({
              where: { id: b.vehicleId, riderId: rider.id, deletedAt: null },
              select: { id: true },
            });
            if (!vehicle) throw new AppError(403, 'FORBIDDEN_VEHICLE', 'Select a vehicle registered to your account.');
          }
        }

        if (b.mechanicId) {
          const claimedMechanic = await tx.showroomMechanic.updateMany({
            where: {
              id: b.mechanicId,
              showroomBranchId: b.outletId,
              deletedAt: null,
              status: StaffStatus.AVAILABLE,
              activeJobs: 0,
            },
            data: { activeJobs: { increment: 1 }, status: StaffStatus.BUSY },
          });
          if (claimedMechanic.count === 0) {
            throw new AppError(409, 'MECHANIC_NOT_AVAILABLE', 'Select an available mechanic from this showroom.');
          }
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
            sparesRequested: b.sparesRequested.map((partName) => ({ partName, response: 'pending' })),
            statusHistory: {
              create: {
                status: b.isWalkIn ? BookingStatus.IN_PROGRESS : BookingStatus.PENDING,
                note: b.isWalkIn ? 'Walk-in intake registered' : 'Booking created',
                actorUserId: req.auth!.sub,
              },
            },
            serviceJob: {
              create: {
                status: b.isWalkIn ? BookingStatus.IN_PROGRESS : BookingStatus.NOT_STARTED,
                ...(b.mechanicId
                  ? { assignments: { create: { showroomMechanicId: b.mechanicId } } }
                  : {}),
              },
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
      if (req.auth!.role !== 'ADMIN' && !req.auth!.showroomBranchIds.includes(bk.showroomBranchId)) {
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
      if (bk.status !== BookingStatus.PENDING && bk.status !== BookingStatus.CONFIRMED) {
        throw new AppError(409, 'INVALID_SUPERVISOR_ASSIGNMENT_STATUS', 'A supervisor can only be assigned before work starts.');
      }

      const updated = await prisma.$transaction(async (tx) => {
        const booking = await tx.serviceBooking.update({
          where: { id: bk.id },
          data: { supervisorId, status: BookingStatus.NOT_STARTED },
        });
        await tx.serviceJob.updateMany({ where: { bookingId: bk.id }, data: { status: BookingStatus.NOT_STARTED } });
        await tx.bookingStatusHistory.create({
          data: {
            bookingId: bk.id,
            status: BookingStatus.NOT_STARTED,
            note: 'Supervisor assigned',
            actorUserId: req.auth!.sub,
          },
        });
        const job = await tx.serviceJob.findUnique({ where: { bookingId: bk.id }, select: { id: true } });
        if (job) {
          await tx.jobStatusHistory.create({
            data: { serviceJobId: job.id, status: BookingStatus.NOT_STARTED, note: 'Supervisor assigned' },
          });
        }
        return booking;
      });
      res.json({ success: true, data: { booking: updated } });
    })
  );

  router.patch(
    '/:id/assign-mechanic',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'SUPERVISOR', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const mechanicId = z.string().uuid().parse(req.body.mechanicId);
      const job = await prisma.serviceJob.findUnique({
        where: { bookingId: req.params.id },
        include: { booking: true },
      });
      if (!job) throw new AppError(404, 'JOB_NOT_FOUND', 'Service job not found.');
      const booking = job.booking;
      assertBookingBranchAccess(req.auth!, booking);
      if (
        booking.status === BookingStatus.COMPLETED ||
        booking.status === BookingStatus.DECLINED ||
        booking.status === BookingStatus.CANCELLED
      ) {
        throw new AppError(409, 'JOB_ALREADY_CLOSED', 'A mechanic cannot be assigned to a closed job.');
      }

      const currentAssignment = await prisma.jobAssignment.findFirst({
        where: { serviceJobId: job.id },
        include: { garageMechanic: true, showroomMechanic: true },
      });
      const currentMechanicId = currentAssignment?.garageMechanicId || currentAssignment?.showroomMechanicId;
      if (currentMechanicId === mechanicId) {
        res.json({ success: true, data: { assignment: currentAssignment } });
        return;
      }

      const savedAssignment = await prisma.$transaction(async (tx) => {
        if (currentAssignment?.garageMechanic && booking.garageBranchId) {
          await tx.garageMechanic.updateMany({
            where: { id: currentAssignment.garageMechanic.id, activeJobs: { gt: 0 } },
            data: {
              activeJobs: { decrement: 1 },
              status:
                currentAssignment.garageMechanic.status === StaffStatus.BUSY &&
                currentAssignment.garageMechanic.activeJobs <= 1
                  ? StaffStatus.AVAILABLE
                  : currentAssignment.garageMechanic.status,
            },
          });
        }
        if (currentAssignment?.showroomMechanic && booking.showroomBranchId) {
          await tx.showroomMechanic.updateMany({
            where: { id: currentAssignment.showroomMechanic.id, activeJobs: { gt: 0 } },
            data: {
              activeJobs: { decrement: 1 },
              status:
                currentAssignment.showroomMechanic.status === StaffStatus.BUSY &&
                currentAssignment.showroomMechanic.activeJobs <= 1
                  ? StaffStatus.AVAILABLE
                  : currentAssignment.showroomMechanic.status,
            },
          });
        }
        const claimedMechanic = booking.garageBranchId
          ? await tx.garageMechanic.updateMany({
              where: {
                id: mechanicId,
                garageBranchId: booking.garageBranchId,
                deletedAt: null,
                status: StaffStatus.AVAILABLE,
                activeJobs: 0,
              },
              data: { activeJobs: { increment: 1 }, status: StaffStatus.BUSY },
            })
          : await tx.showroomMechanic.updateMany({
              where: {
                id: mechanicId,
                showroomBranchId: booking.showroomBranchId!,
                deletedAt: null,
                status: StaffStatus.AVAILABLE,
                activeJobs: 0,
              },
              data: { activeJobs: { increment: 1 }, status: StaffStatus.BUSY },
            });
        if (claimedMechanic.count === 0) {
          throw new AppError(409, 'MECHANIC_NOT_AVAILABLE', 'Select an available mechanic from this booking branch.');
        }
        await tx.jobAssignment.deleteMany({ where: { serviceJobId: job.id } });
        const newAssignment = await tx.jobAssignment.create({
          data: {
            serviceJobId: job.id,
            garageMechanicId: booking.garageBranchId ? mechanicId : undefined,
            showroomMechanicId: booking.showroomBranchId ? mechanicId : undefined,
          },
        });
        return newAssignment;
      });
      res.json({ success: true, data: { assignment: savedAssignment } });
    })
  );

  router.post(
    '/:id/spares/respond',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'SUPERVISOR', 'ADMIN'),
    validateRequest({ body: SpareResponseSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const booking = await prisma.serviceBooking.findUnique({ where: { id: req.params.id } });
      if (!booking) throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      assertBookingBranchAccess(req.auth!, booking);
      if (
        booking.status === BookingStatus.WAITING_FOR_APPROVAL ||
        booking.status === BookingStatus.QUALITY_CHECK ||
        booking.status === BookingStatus.READY ||
        booking.status === BookingStatus.COMPLETED ||
        booking.status === BookingStatus.DECLINED ||
        booking.status === BookingStatus.CANCELLED
      ) {
        throw new AppError(409, 'SPARE_RESPONSE_CLOSED', 'Spare availability can no longer be changed at this job stage.');
      }

      const spareSchema = z.object({
        partName: z.string().min(1).max(120),
        response: z
          .enum([
            'pending',
            'in_stock',
            'ordered',
            'not_available',
            'PENDING',
            'IN_STOCK',
            'ORDERED',
            'NOT_AVAILABLE',
          ])
          .optional(),
        expectedDate: z.string().optional(),
        price: z.number().int().nonnegative().optional(),
      });
      const spares = z.array(spareSchema).parse(booking.sparesRequested);
      const requestedSpare = spares[req.body.index];
      if (!requestedSpare) throw new AppError(404, 'SPARE_REQUEST_NOT_FOUND', 'Spare request not found.');

      let price: number | undefined;
      if (req.body.response === 'in_stock') {
        const inventory = await prisma.sparePart.findFirst({
          where: {
            name: { equals: requestedSpare.partName, mode: 'insensitive' },
            isActive: true,
            stockQuantity: { gt: 0 },
            garageBranchId: booking.garageBranchId,
            showroomBranchId: booking.showroomBranchId,
          },
          select: { priceInr: true },
        });
        if (!inventory) {
          throw new AppError(
            409,
            'SPARE_NOT_IN_STOCK',
            'This part is not available in the branch inventory. Update inventory before confirming availability.'
          );
        }
        price = inventory.priceInr;
      }

      if (req.body.expectedDate) {
        const expectedDate = parseDate(req.body.expectedDate);
        const today = new Date();
        today.setUTCHours(0, 0, 0, 0);
        if (expectedDate < today) {
          throw new AppError(400, 'INVALID_SPARE_ETA', 'Expected delivery date must be today or later.');
        }
      }
      if (req.body.expectedDate && req.body.response !== 'ordered') {
        throw new AppError(400, 'INVALID_SPARE_ETA', 'An expected delivery date is only valid for an ordered part.');
      }

      const updatedSpares: BookingSpareResponse[] = spares.map((spare, index) => {
        if (index !== req.body.index) {
          return {
            partName: spare.partName,
            response: (spare.response?.toLowerCase() as BookingSpareResponse['response']) || 'pending',
            ...(spare.expectedDate ? { expectedDate: spare.expectedDate } : {}),
            ...(typeof spare.price === 'number' ? { price: spare.price } : {}),
          };
        }
        return {
          partName: spare.partName,
          response: req.body.response,
          ...(req.body.response === 'ordered' && req.body.expectedDate
            ? { expectedDate: req.body.expectedDate }
            : {}),
          ...(req.body.response === 'in_stock' && typeof price === 'number' ? { price } : {}),
        };
      });
      const updatedBooking = await prisma.serviceBooking.update({
        where: { id: booking.id },
        data: { sparesRequested: updatedSpares as Prisma.InputJsonValue },
      });
      res.json({ success: true, data: { booking: updatedBooking } });
    })
  );

  router.post(
    '/:id/rating',
    requireAuth,
    requireRole('RIDER'),
    validateRequest({ body: BookingRatingSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const booking = await prisma.serviceBooking.findUnique({
        where: { id: req.params.id },
        include: { rider: true },
      });
      if (!booking || booking.rider?.userId !== req.auth!.sub) {
        throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      }
      if (booking.status !== BookingStatus.COMPLETED) {
        throw new AppError(409, 'BOOKING_NOT_COMPLETED', 'Only completed service bookings can be rated.');
      }
      const existingRating = await prisma.rating.findUnique({
        where: { sourceType_sourceId: { sourceType: 'BOOKING', sourceId: booking.id } },
      });
      if (existingRating) throw new AppError(409, 'BOOKING_ALREADY_RATED', 'This service booking has already been rated.');

      const rating = await prisma.rating.create({
        data: {
          riderId: booking.riderId!,
          garageBranchId: booking.garageBranchId,
          showroomBranchId: booking.showroomBranchId,
          sourceType: 'BOOKING',
          sourceId: booking.id,
          score: req.body.score,
        },
      });
      res.status(201).json({ success: true, data: { rating } });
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
        include: {
          booking: { include: { rider: true } },
          approvals: { where: { status: ApprovalStatus.PENDING } },
        },
      });
      if (!job) throw new AppError(404, 'JOB_NOT_FOUND', 'Service job not found.');
      assertBookingBranchAccess(req.auth!, job.booking);
      if (
        job.booking.status !== BookingStatus.INSPECTION &&
        job.booking.status !== BookingStatus.IN_PROGRESS
      ) {
        throw new AppError(409, 'INVALID_ADDITIONAL_WORK_STATUS', 'Additional work can only be requested during inspection or repair.');
      }
      if (job.approvals.some((approval) => approval.status === ApprovalStatus.PENDING)) {
        throw new AppError(409, 'APPROVAL_ALREADY_PENDING', 'Resolve the current additional-work request first.');
      }

      const approval = await prisma.$transaction(async (tx) => {
        await tx.serviceBooking.update({
          where: { id: job.bookingId },
          data: { status: BookingStatus.WAITING_FOR_APPROVAL },
        });
        await tx.serviceJob.update({
          where: { id: job.id },
          data: { status: BookingStatus.WAITING_FOR_APPROVAL },
        });
        const createdApproval = await tx.customerApproval.create({
          data: {
            serviceJobId: job.id,
            description: req.body.description,
            costInr: req.body.costInr,
            status: ApprovalStatus.PENDING,
          },
        });
        await tx.bookingStatusHistory.create({
          data: {
            bookingId: job.bookingId,
            status: BookingStatus.WAITING_FOR_APPROVAL,
            note: 'Additional work approval requested',
            actorUserId: req.auth!.sub,
          },
        });
        await tx.jobStatusHistory.create({
          data: {
            serviceJobId: job.id,
            status: BookingStatus.WAITING_FOR_APPROVAL,
            note: 'Additional work approval requested',
          },
        });
        return createdApproval;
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
      if (job.booking.status !== BookingStatus.WAITING_FOR_APPROVAL) {
        throw new AppError(409, 'APPROVAL_NOT_PENDING', 'This booking is not waiting for an additional-work response.');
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
        await tx.serviceBooking.update({
          where: { id: job.bookingId },
          data: {
            status: nextStatus,
            ...(approved ? { estimatedCostInr: { increment: pending.costInr } } : {}),
          },
        });
        if (approved) {
          await tx.serviceJobItem.create({
            data: {
              serviceJobId: job.id,
              itemType: 'ADDITIONAL_WORK',
              description: pending.description,
              qty: 1,
              unitPriceInr: pending.costInr,
              approved: true,
            },
          });
        }
        await tx.bookingStatusHistory.create({
          data: {
            bookingId: job.bookingId,
            status: nextStatus,
            note: approved ? 'Rider approved additional work' : 'Rider declined additional work',
            actorUserId: req.auth!.sub,
          },
        });
        await tx.jobStatusHistory.create({
          data: {
            serviceJobId: job.id,
            status: nextStatus,
            note: approved ? 'Rider approved additional work' : 'Rider declined additional work',
          },
        });
      });

      res.json({ success: true, data: { approved, status: nextStatus } });
    })
  );

  router.patch(
    '/:id/status',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'SUPERVISOR', 'ADMIN'),
    validateRequest({ body: BookingStatusUpdateSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const { status: nextStatus, notes } = req.body as z.infer<typeof BookingStatusUpdateSchema>;
      const bk = await prisma.serviceBooking.findUnique({
        where: { id: req.params.id },
        include: { garageBranch: true, showroomBranch: true, serviceJob: true, vehicle: true },
      });
      if (!bk) throw new AppError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      assertBookingBranchAccess(req.auth!, bk);
      if (nextStatus !== bk.status && !BOOKING_STATUS_TRANSITIONS[bk.status].includes(nextStatus)) {
        throw new AppError(
          409,
          'INVALID_BOOKING_STATUS_TRANSITION',
          `A booking cannot move from ${bk.status} to ${nextStatus}.`
        );
      }

      await prisma.$transaction(async (tx) => {
        if (nextStatus !== bk.status) {
          if (
            bk.serviceJob &&
            (nextStatus === BookingStatus.COMPLETED ||
              nextStatus === BookingStatus.DECLINED ||
              nextStatus === BookingStatus.CANCELLED)
          ) {
            const assignments = await tx.jobAssignment.findMany({
              where: { serviceJobId: bk.serviceJob.id },
              include: { garageMechanic: true, showroomMechanic: true },
            });
            for (const assignment of assignments) {
              const garageMechanic = assignment.garageMechanic;
              const showroomMechanic = assignment.showroomMechanic;
              const mechanic = garageMechanic || showroomMechanic;
              if (!mechanic) continue;
              const data = {
                activeJobs: { decrement: 1 },
                status:
                  mechanic.status === StaffStatus.BUSY && mechanic.activeJobs <= 1
                    ? StaffStatus.AVAILABLE
                    : mechanic.status,
                ...(nextStatus === BookingStatus.COMPLETED ? { completedJobs: { increment: 1 } } : {}),
              };
              if (garageMechanic) {
                await tx.garageMechanic.updateMany({
                  where: { id: garageMechanic.id, activeJobs: { gt: 0 } },
                  data,
                });
              } else if (showroomMechanic) {
                await tx.showroomMechanic.updateMany({
                  where: { id: showroomMechanic.id, activeJobs: { gt: 0 } },
                  data,
                });
              }
            }
          }
          const transitioned = await tx.serviceBooking.updateMany({
            where: { id: bk.id, status: bk.status },
            data: { status: nextStatus },
          });
          if (transitioned.count === 0) {
            throw new AppError(409, 'BOOKING_STATUS_CHANGED', 'This booking changed. Refresh and try again.');
          }
          await tx.serviceJob.updateMany({
            where: { bookingId: bk.id },
            data: { status: nextStatus, technicianNotes: notes },
          });
          await tx.bookingStatusHistory.create({
            data: {
              bookingId: bk.id,
              status: nextStatus,
              note: notes,
              actorUserId: req.auth!.sub,
            },
          });
          if (bk.serviceJob) {
            await tx.jobStatusHistory.create({
              data: { serviceJobId: bk.serviceJob.id, status: nextStatus, note: notes },
            });
          }
        } else if (notes !== undefined && bk.serviceJob) {
          await tx.serviceJob.update({
            where: { id: bk.serviceJob.id },
            data: { technicianNotes: notes },
          });
        }

        if (nextStatus === BookingStatus.COMPLETED && nextStatus !== bk.status) {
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
            const servicedAt = new Date();
            await tx.vehicleServiceHistory.create({
              data: {
                vehicleId: bk.vehicleId,
                outletName: bk.garageBranch?.name || bk.showroomBranch?.name || 'BIKE SOS Partner',
                serviceCategory: bk.serviceType,
                partsReplaced: [],
                labourDetails: bk.problemDescription,
                costInr: bk.estimatedCostInr,
                odometerKm: bk.vehicle?.odometerKm ?? 0,
                invoiceCode,
                technicianNotes: notes,
                source: bk.isWalkIn ? 'WALK_IN' : 'BOOKING',
              },
            });
            if (bk.vehicle) {
              const serviceOdometerKm = bk.vehicle.odometerKm;
              const dueDate = new Date(
                servicedAt.getTime() + bk.vehicle.reminderDaysInterval * 24 * 60 * 60 * 1000
              );
              const dueOdo = serviceOdometerKm + bk.vehicle.reminderKmInterval;

              await tx.vehicle.update({
                where: { id: bk.vehicleId },
                data: { lastServiceDate: servicedAt, lastServiceOdo: serviceOdometerKm },
              });
              await tx.maintenanceReminder.deleteMany({
                where: {
                  vehicleId: bk.vehicleId,
                  notifiedAt: null,
                  acknowledged: false,
                },
              });
              await tx.maintenanceReminder.createMany({
                data: [
                  {
                    vehicleId: bk.vehicleId,
                    ruleType: 'DAYS_90',
                    dueCycleKey: dueDate.toISOString().slice(0, 10),
                    dueDate,
                  },
                  {
                    vehicleId: bk.vehicleId,
                    ruleType: 'KM_3000',
                    dueCycleKey: String(dueOdo),
                    dueOdoKm: dueOdo,
                  },
                ],
                skipDuplicates: true,
              });
            }
          }
        }
      });

      res.json({ success: true, data: { status: nextStatus } });
    })
  );

  return router;
}
