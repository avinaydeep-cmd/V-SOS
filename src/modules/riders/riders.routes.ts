import { PrismaClient, VehicleCategory } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { createWithSerial } from '../../common/serial.service';
import { validateRequest } from '../../common/validate';

const UpdateProfileSchema = z.object({
  fullName: z.string().min(2).max(80).optional(),
  email: z.string().email().optional(),
  trustedContactName: z.string().max(80).optional(),
  trustedContactPhone: z.string().max(20).optional(),
  pushOptIn: z.boolean().optional(),
  smsOptIn: z.boolean().optional(),
});

const AddressSchema = z.object({
  label: z.string().min(1).max(40).default('Current'),
  area: z.string().min(2).max(80),
  fullText: z.string().min(4).max(240),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  isDefault: z.boolean().optional().default(true),
});

const UpdateAddressSchema = AddressSchema.partial().refine((value) => Object.keys(value).length > 0);

const VehicleCreateSchema = z.object({
  brandName: z.string().min(2).max(60),
  modelName: z.string().min(1).max(80),
  category: z.nativeEnum(VehicleCategory).default(VehicleCategory.SCOOTER),
  regNumber: z.string().min(4).max(24),
  year: z.number().int().min(1980).max(2030),
  purchaseDate: z.string().datetime().optional(),
  odometerKm: z.number().int().min(0).max(500000).default(0),
  reminderDaysInterval: z.number().int().min(30).max(365).default(90),
  reminderKmInterval: z.number().int().min(500).max(15000).default(3000),
  isPrimary: z.boolean().default(false),
});

const VehicleUpdateSchema = z
  .object({
    odometerKm: z.number().int().min(0).max(500000).optional(),
    isPrimary: z.boolean().optional(),
    reminderDaysInterval: z.number().int().min(30).max(365).optional(),
    reminderKmInterval: z.number().int().min(500).max(15000).optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

export function createRidersRouter(prisma: PrismaClient): Router {
  const router = Router();
  router.use(requireAuth, requireRole('RIDER', 'ADMIN'));

  router.get(
    '/me',
    asyncHandler(async (req: AuthedRequest, res) => {
      const profile = await prisma.riderProfile.findUnique({
        where: { userId: req.auth!.sub },
        include: {
          user: { include: { profile: true } },
          addresses: { orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }] },
          vehicles: {
            where: { deletedAt: null },
            include: { brand: true, reminders: true },
            orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
          },
        },
      });
      res.json({ success: true, data: { profile } });
    })
  );

  router.patch(
    '/me',
    validateRequest({ body: UpdateProfileSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      await prisma.$transaction(async (tx) => {
        if (req.body.fullName || req.body.email) {
          await tx.userProfile.update({
            where: { userId: req.auth!.sub },
            data: {
              fullName: req.body.fullName,
              email: req.body.email,
            },
          });
        }
        await tx.riderProfile.update({
          where: { id: rider.id },
          data: {
            trustedContactName: req.body.trustedContactName,
            trustedContactPhone: req.body.trustedContactPhone,
            pushOptIn: req.body.pushOptIn,
            smsOptIn: req.body.smsOptIn,
          },
        });
      });

      res.json({ success: true, data: { updated: true } });
    })
  );

  router.post(
    '/me/addresses',
    validateRequest({ body: AddressSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      const addr = await prisma.$transaction(async (tx) => {
        if (req.body.isDefault) {
          await tx.riderAddress.updateMany({ where: { riderId: rider.id }, data: { isDefault: false } });
        }
        return tx.riderAddress.create({
          data: {
            riderId: rider.id,
            label: req.body.label,
            area: req.body.area,
            fullText: req.body.fullText,
            lat: req.body.lat,
            lng: req.body.lng,
            isDefault: req.body.isDefault,
          },
        });
      });

      res.status(201).json({ success: true, data: { address: addr } });
    })
  );

  router.patch(
    '/me/addresses/:id',
    validateRequest({ body: UpdateAddressSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');
      const addressId = z.string().uuid().parse(req.params.id);
      const address = await prisma.riderAddress.findFirst({
        where: { id: addressId, riderId: rider.id },
      });
      if (!address) throw new AppError(404, 'ADDRESS_NOT_FOUND', 'Rider address not found.');

      const updatedAddress = await prisma.$transaction(async (tx) => {
        if (req.body.isDefault) {
          await tx.riderAddress.updateMany({
            where: { riderId: rider.id, id: { not: address.id } },
            data: { isDefault: false },
          });
        }
        return tx.riderAddress.update({
          where: { id: address.id },
          data: req.body,
        });
      });
      res.json({ success: true, data: { address: updatedAddress } });
    })
  );

  router.get(
    '/vehicles',
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      const vehicles = await prisma.vehicle.findMany({
        where: { riderId: rider.id, deletedAt: null },
        include: { brand: true, reminders: true },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'desc' }],
      });
      res.json({ success: true, data: { vehicles } });
    })
  );

  router.post(
    '/vehicles',
    validateRequest({ body: VehicleCreateSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      const brand = await prisma.vehicleBrand.upsert({
        where: { name: req.body.brandName },
        update: {},
        create: { name: req.body.brandName },
      });

      const vehicle = await prisma.$transaction(async (tx) => {
        if (req.body.isPrimary) {
          await tx.vehicle.updateMany({ where: { riderId: rider.id }, data: { isPrimary: false } });
        }
        const created = await createWithSerial(
          'VEH',
          async () => {
            const latest = await tx.vehicle.findFirst?.({
              where: { code: { not: null } },
              orderBy: { code: 'desc' },
              select: { code: true },
            });
            const count = (await tx.vehicle.count?.()) ?? 0;
            return { code: latest?.code, count };
          },
          (code) =>
            tx.vehicle.create({
              data: {
                code,
                riderId: rider.id,
                brandId: brand.id,
                modelName: req.body.modelName,
                category: req.body.category,
                regNumber: req.body.regNumber.toUpperCase(),
                year: req.body.year,
                purchaseDate: req.body.purchaseDate ? new Date(req.body.purchaseDate) : undefined,
                odometerKm: req.body.odometerKm,
                lastServiceOdo: req.body.odometerKm,
                lastServiceDate: new Date(),
                reminderDaysInterval: req.body.reminderDaysInterval,
                reminderKmInterval: req.body.reminderKmInterval,
                isPrimary: req.body.isPrimary,
              },
              include: { brand: true },
            })
        );

        // Create initial duplicate-safe 90-day & 3,000-km maintenance reminders
        const dueDate = new Date(Date.now() + req.body.reminderDaysInterval * 24 * 60 * 60 * 1000);
        const dueOdo = req.body.odometerKm + req.body.reminderKmInterval;

        await tx.maintenanceReminder.createMany({
          data: [
            {
              vehicleId: created.id,
              ruleType: 'DAYS_90',
              dueCycleKey: dueDate.toISOString().slice(0, 10),
              dueDate,
            },
            {
              vehicleId: created.id,
              ruleType: 'KM_3000',
              dueCycleKey: String(dueOdo),
              dueOdoKm: dueOdo,
            },
          ],
          skipDuplicates: true,
        });

        return created;
      });

      res.status(201).json({ success: true, data: { vehicle } });
    })
  );

  router.patch(
    '/vehicles/:id',
    validateRequest({ body: VehicleUpdateSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      const existing = await prisma.vehicle.findFirst({
        where: { id: req.params.id, riderId: rider.id, deletedAt: null },
      });
      if (!existing) throw new AppError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found in your garage.');

      const updated = await prisma.$transaction(async (tx) => {
        if (req.body.isPrimary === true) {
          await tx.vehicle.updateMany({ where: { riderId: rider.id }, data: { isPrimary: false } });
        }
        const updatedVehicle = await tx.vehicle.update({
          where: { id: existing.id },
          data: {
            odometerKm: req.body.odometerKm,
            isPrimary: req.body.isPrimary,
            reminderDaysInterval: req.body.reminderDaysInterval,
            reminderKmInterval: req.body.reminderKmInterval,
          },
        });

        if (req.body.reminderDaysInterval !== undefined || req.body.reminderKmInterval !== undefined) {
          const reminderDaysInterval = req.body.reminderDaysInterval ?? existing.reminderDaysInterval;
          const reminderKmInterval = req.body.reminderKmInterval ?? existing.reminderKmInterval;
          const dueDate = new Date(
            (existing.lastServiceDate ?? new Date()).getTime() + reminderDaysInterval * 24 * 60 * 60 * 1000
          );
          const dueOdo = existing.lastServiceOdo + reminderKmInterval;

          await tx.maintenanceReminder.deleteMany({
            where: {
              vehicleId: existing.id,
              notifiedAt: null,
              acknowledged: false,
            },
          });
          await tx.maintenanceReminder.createMany({
            data: [
              {
                vehicleId: existing.id,
                ruleType: 'DAYS_90',
                dueCycleKey: dueDate.toISOString().slice(0, 10),
                dueDate,
              },
              {
                vehicleId: existing.id,
                ruleType: 'KM_3000',
                dueCycleKey: String(dueOdo),
                dueOdoKm: dueOdo,
              },
            ],
            skipDuplicates: true,
          });
        }

        return updatedVehicle;
      });

      res.json({ success: true, data: { vehicle: updated } });
    })
  );

  router.delete(
    '/vehicles/:id',
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      const count = await prisma.vehicle.count({ where: { riderId: rider.id, deletedAt: null } });
      if (count <= 1) {
        throw new AppError(400, 'LAST_VEHICLE', 'At least one active two-wheeler must remain registered.');
      }

      const target = await prisma.vehicle.findFirst({
        where: { id: req.params.id, riderId: rider.id, deletedAt: null },
      });
      if (!target) throw new AppError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');

      await prisma.vehicle.update({
        where: { id: target.id },
        data: { deletedAt: new Date(), isPrimary: false },
      });

      res.json({ success: true, data: { removed: true } });
    })
  );

  router.get(
    '/vehicles/:id/history',
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      const vehicle = await prisma.vehicle.findFirst({
        where: { id: req.params.id, riderId: rider.id },
      });
      if (!vehicle) throw new AppError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');

      const history = await prisma.vehicleServiceHistory.findMany({
        where: { vehicleId: vehicle.id },
        orderBy: { serviceDate: 'desc' },
      });
      res.json({ success: true, data: { history } });
    })
  );

  return router;
}
