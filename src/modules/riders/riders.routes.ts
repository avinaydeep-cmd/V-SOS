import crypto from 'crypto';
import {
  PaymentPurpose,
  PaymentStatus,
  PrismaClient,
  Refund,
  RefundStatus,
  SosStatus,
  VehicleCategory,
} from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import {
  AuthedRequest,
  constantTimeHexEquals,
  hashSecret,
  requireAuth,
  requireRole,
} from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { otpRequestLimiter, otpVerifyLimiter } from '../../common/rateLimit.middleware';
import { createWithSerial } from '../../common/serial.service';
import { validateRequest } from '../../common/validate';
import { env } from '../../config/env';
import { sendOtpViaFast2SMS } from '../../integrations/fast2sms.service';
import { normalizeIndianPhone } from '../auth/auth.service';

const UpdateProfileSchema = z.object({
  fullName: z.string().min(2).max(80).optional(),
  email: z.string().email().nullable().optional(),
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

const PhoneChangeRequestSchema = z.object({
  countryCode: z.string().min(1).max(5).default('+91'),
  phone: z.string().min(7).max(20),
});

const PhoneChangeVerifySchema = PhoneChangeRequestSchema.extend({
  otp: z.string().regex(/^\d{6}$/),
});

const RefundRequestSchema = z.object({
  requestNote: z.string().trim().max(400).optional(),
});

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
    brandName: z.string().min(2).max(60).optional(),
    modelName: z.string().min(1).max(80).optional(),
    category: z.nativeEnum(VehicleCategory).optional(),
    regNumber: z.string().min(4).max(24).optional(),
    year: z.number().int().min(1980).max(2030).optional(),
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

  router.post(
    '/me/phone-change/request',
    requireRole('RIDER'),
    otpRequestLimiter,
    validateRequest({ body: PhoneChangeRequestSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const { countryCode, phone } = req.body as z.infer<typeof PhoneChangeRequestSchema>;
      const normalized = normalizeIndianPhone(countryCode, phone);
      const [currentUser, existingUser, recentOtp] = await Promise.all([
        prisma.user.findUnique({ where: { id: req.auth!.sub }, select: { phone: true } }),
        prisma.user.findUnique({ where: { phone: normalized.full }, select: { id: true } }),
        prisma.otpVerification.findFirst({
          where: {
            countryCode: normalized.cc,
            phone: normalized.local,
            createdAt: { gte: new Date(Date.now() - env.OTP_RESEND_COOLDOWN_SECONDS * 1000) },
          },
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      if (!currentUser) throw new AppError(404, 'USER_NOT_FOUND', 'Account not found.');
      if (currentUser.phone === normalized.full) {
        throw new AppError(400, 'PHONE_UNCHANGED', 'That is already the phone number on your account.');
      }
      if (existingUser && existingUser.id !== req.auth!.sub) {
        throw new AppError(409, 'PHONE_IN_USE', 'That phone number is already linked to another account.');
      }
      if (recentOtp) {
        throw new AppError(
          429,
          'OTP_COOLDOWN',
          `Please wait ${env.OTP_RESEND_COOLDOWN_SECONDS} seconds before requesting a new OTP.`
        );
      }

      const otp = String(crypto.randomInt(100000, 999999));
      await prisma.otpVerification.create({
        data: {
          userId: req.auth!.sub,
          countryCode: normalized.cc,
          phone: normalized.local,
          otpHash: hashSecret(`${normalized.cc}:${normalized.local}:${otp}`),
          maxAttempts: env.OTP_MAX_ATTEMPTS,
          expiresAt: new Date(Date.now() + env.OTP_EXPIRY_MINUTES * 60 * 1000),
          ipAddress: req.ip,
        },
      });
      const sms = await sendOtpViaFast2SMS(normalized.local, otp);
      res.json({
        success: true,
        data: {
          sent: sms.delivered,
          maskedPhone: `${normalized.cc} ******${normalized.local.slice(-4)}`,
          expiresInSeconds: env.OTP_EXPIRY_MINUTES * 60,
          resendCooldownSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
          devOtpHint:
            env.OTP_DEV_FALLBACK_ENABLED && sms.provider === 'dev_fallback' ? otp : undefined,
        },
      });
    })
  );

  router.post(
    '/me/phone-change/confirm',
    requireRole('RIDER'),
    otpVerifyLimiter,
    validateRequest({ body: PhoneChangeVerifySchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const { countryCode, phone, otp } = req.body as z.infer<typeof PhoneChangeVerifySchema>;
      const normalized = normalizeIndianPhone(countryCode, phone);
      const [existingUser, record] = await Promise.all([
        prisma.user.findUnique({ where: { phone: normalized.full }, select: { id: true } }),
        prisma.otpVerification.findFirst({
          where: {
            userId: req.auth!.sub,
            countryCode: normalized.cc,
            phone: normalized.local,
            usedAt: null,
          },
          orderBy: { createdAt: 'desc' },
        }),
      ]);
      if (existingUser && existingUser.id !== req.auth!.sub) {
        throw new AppError(409, 'PHONE_IN_USE', 'That phone number is already linked to another account.');
      }
      if (!record || record.expiresAt < new Date() || record.attempts >= record.maxAttempts) {
        throw new AppError(400, 'OTP_INVALID', 'The verification code is invalid or expired.');
      }
      if (!constantTimeHexEquals(hashSecret(`${normalized.cc}:${normalized.local}:${otp}`), record.otpHash)) {
        await prisma.otpVerification.update({
          where: { id: record.id },
          data: { attempts: { increment: 1 } },
        });
        throw new AppError(400, 'OTP_INVALID', 'The verification code is invalid or expired.');
      }

      const user = await prisma.$transaction(async (tx) => {
        const claimed = await tx.otpVerification.updateMany({
          where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
          data: { usedAt: new Date() },
        });
        if (claimed.count !== 1) {
          throw new AppError(400, 'OTP_INVALID', 'The verification code has already been used.');
        }
        return tx.user.update({
          where: { id: req.auth!.sub },
          data: { countryCode: normalized.cc, phone: normalized.full },
          select: { phone: true },
        });
      });
      res.json({ success: true, data: { phone: user.phone } });
    })
  );

  router.get(
    '/me/refunds',
    requireRole('RIDER'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({
        where: { userId: req.auth!.sub },
        include: { user: { include: { profile: true } } },
      });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      const refundEligibilityRecords = await prisma.sosRefund.findMany({
        where: { sosRequest: { riderId: rider.id } },
        include: {
          sosRequest: { select: { id: true, code: true, status: true } },
          refund: {
            include: {
              payment: true,
              requestedBy: { include: { profile: true } },
              reviewedBy: { include: { profile: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      const eligibilityReasons: Record<string, string> = {
        ELIGIBLE_NO_GARAGE_ACCEPTED: 'No eligible garage accepted the SOS request.',
        ELIGIBLE_UNABLE_TO_SERVICE_ONSITE: 'The mechanic could not service the bike on-site.',
        ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE: 'You cancelled before a garage accepted the SOS request.',
      };

      res.json({
        success: true,
        data: {
          refunds: refundEligibilityRecords.map((record) => ({
            id: record.refund?.id || record.id,
            refundId: record.refund?.id || null,
            code: record.refund?.code || null,
            sosRequestId: record.sosRequest.id,
            sosCode: record.sosRequest.code,
            riderId: rider.id,
            riderName: rider.user.profile?.fullName || req.auth!.name,
            amountInr: record.refund?.amountInr ?? record.amountInr,
            reason: record.refund?.reason || eligibilityReasons[record.eligibility] || record.eligibility,
            eligibility: record.eligibility,
            status: record.refund?.status || record.status,
            paymentRef: record.refund?.code || '',
            createdAt: record.refund?.createdAt || record.createdAt,
            requestedAt: record.refund?.requestedAt || null,
            requestNote: record.refund?.requestNote || null,
            reviewedAt: record.refund?.reviewedAt || null,
            reviewerName: record.refund?.reviewedBy?.profile?.fullName || null,
            reviewNote: record.refund?.reviewNote || null,
            failureReason: record.refund?.failureReason || null,
          })),
        },
      });
    })
  );

  router.post(
    '/me/refunds/:sosRequestId/request',
    requireRole('RIDER'),
    validateRequest({ body: RefundRequestSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const sosRequestId = z.string().uuid().parse(req.params.sosRequestId);
      const result = await prisma.$transaction(async (tx) => {
        const rider = await tx.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
        if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

        const sos = await tx.sosRequest.findFirst({
          where: { id: sosRequestId, riderId: rider.id },
          include: { sosRefund: { include: { refund: true } }, assignment: true },
        });
        if (!sos) throw new AppError(404, 'SOS_NOT_FOUND', 'Eligible SOS request not found.');
        let sosRefund = sos.sosRefund;
        if (sos.status === SosStatus.CANCELLED && sos.bikeSosFeePaid && !sos.assignment && !sosRefund) {
          sosRefund = await tx.sosRefund.upsert({
            where: { sosRequestId: sos.id },
            update: {},
            create: {
              sosRequestId: sos.id,
              eligibility: 'ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE',
              amountInr: sos.bikeSosFeeInr,
              status: RefundStatus.NONE,
            },
            include: { refund: true },
          });
        }
        const refundEligibility = sosRefund?.eligibility;
        const eligibleByStatus =
          (sos.status === SosStatus.FAILED_NO_GARAGE && refundEligibility === 'ELIGIBLE_NO_GARAGE_ACCEPTED') ||
          (sos.status === SosStatus.UNABLE_TO_SERVICE &&
            refundEligibility === 'ELIGIBLE_UNABLE_TO_SERVICE_ONSITE') ||
          (sos.status === SosStatus.CANCELLED &&
            refundEligibility === 'ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE' &&
            !sos.assignment);
        if (
          !eligibleByStatus ||
          !sos.bikeSosFeePaid ||
          !sosRefund
        ) {
          throw new AppError(409, 'REFUND_NOT_ELIGIBLE', 'This SOS request is not eligible for a refund.');
        }

        const existingRefund = sosRefund.refund;
        if (existingRefund?.requestedAt) {
          return { refund: existingRefund, alreadyRequested: true };
        }
        if (sosRefund.status !== RefundStatus.NONE) {
          throw new AppError(409, 'REFUND_NOT_REQUESTABLE', 'This SOS refund is already being reviewed or resolved.');
        }

        const capturedPayment = await tx.payment.findFirst({
          where: {
            purpose: PaymentPurpose.SOS_FEE,
            referenceId: sos.idempotencyKey,
            status: PaymentStatus.CAPTURED,
          },
          select: { id: true, userId: true, amountInr: true },
        });
        if (
          !capturedPayment ||
          capturedPayment.userId !== req.auth!.sub ||
          capturedPayment.amountInr !== sosRefund.amountInr
        ) {
          throw new AppError(409, 'REFUND_PAYMENT_NOT_FOUND', 'The captured SOS fee could not be verified.');
        }

        const claim = await tx.sosRefund.updateMany({
          where: { id: sosRefund.id, status: RefundStatus.NONE },
          data: { status: RefundStatus.INITIATED },
        });
        if (claim.count !== 1) {
          const current = await tx.sosRefund.findUnique({
            where: { id: sosRefund.id },
            include: { refund: true },
          });
          if (current?.refund?.requestedAt) {
            return { refund: current.refund, alreadyRequested: true };
          }
          throw new AppError(409, 'REFUND_ALREADY_REQUESTED', 'This SOS refund request has already been submitted.');
        }

        let refund: Refund;
        if (existingRefund) {
          const updated = await tx.refund.updateMany({
            where: {
              id: existingRefund.id,
              status: RefundStatus.NONE,
              requestedAt: null,
            },
            data: {
              status: RefundStatus.INITIATED,
              requestedAt: new Date(),
              requestedByUserId: req.auth!.sub,
              requestNote: req.body.requestNote || null,
              failureReason: null,
            },
          });
          if (updated.count !== 1) {
            throw new AppError(409, 'REFUND_ALREADY_REQUESTED', 'This SOS refund request has already been submitted.');
          }
          refund = await tx.refund.findUniqueOrThrow({ where: { id: existingRefund.id } });
        } else {
          const reason =
            sosRefund.eligibility === 'ELIGIBLE_NO_GARAGE_ACCEPTED'
              ? 'No eligible garage accepted the SOS request.'
              : sosRefund.eligibility === 'ELIGIBLE_RIDER_CANCELLED_PRE_ACCEPTANCE'
                ? 'The rider cancelled before a garage accepted the SOS request.'
                : 'The mechanic could not service the bike on-site.';
          refund = await createWithSerial(
            'REF',
            async () => {
              const [latest, count] = await Promise.all([
                tx.refund.findFirst({
                  where: { code: { not: null } },
                  orderBy: { code: 'desc' },
                  select: { code: true },
                }),
                tx.refund.count(),
              ]);
              return { code: latest?.code, count };
            },
            (code) =>
              tx.refund.create({
                data: {
                  code,
                  paymentId: capturedPayment.id,
                  riderId: rider.id,
                  amountInr: sosRefund.amountInr,
                  reason,
                  status: RefundStatus.INITIATED,
                  requestedAt: new Date(),
                  requestedByUserId: req.auth!.sub,
                  requestNote: req.body.requestNote || null,
                },
              })
          );
        }

        await tx.sosRefund.update({
          where: { id: sosRefund.id },
          data: { refundId: refund.id, status: RefundStatus.INITIATED },
        });

        return { refund, alreadyRequested: false };
      });

      res.status(result.alreadyRequested ? 200 : 201).json({
        success: true,
        data: { refund: result.refund, alreadyRequested: result.alreadyRequested },
      });
    })
  );

  router.patch(
    '/me',
    validateRequest({ body: UpdateProfileSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');

      await prisma.$transaction(async (tx) => {
        if (req.body.fullName !== undefined || req.body.email !== undefined) {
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
      const brand = req.body.brandName
        ? await prisma.vehicleBrand.upsert({
            where: { name: req.body.brandName },
            update: {},
            create: { name: req.body.brandName },
          })
        : undefined;
      const modelIdentityChanged = Boolean(brand || req.body.modelName !== undefined);
      const model = modelIdentityChanged
        ? await prisma.vehicleModel.findFirst({
            where: {
              brandId: brand?.id ?? existing.brandId,
              name: req.body.modelName ?? existing.modelName,
            },
            select: { id: true },
          })
        : undefined;

      const updated = await prisma.$transaction(async (tx) => {
        if (req.body.isPrimary === true) {
          await tx.vehicle.updateMany({ where: { riderId: rider.id }, data: { isPrimary: false } });
        }
        const updatedVehicle = await tx.vehicle.update({
          where: { id: existing.id },
          data: {
            brandId: brand?.id,
            modelId: modelIdentityChanged ? model?.id ?? null : undefined,
            modelName: req.body.modelName,
            category: req.body.category,
            regNumber: req.body.regNumber?.toUpperCase(),
            year: req.body.year,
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

      await prisma.$transaction(async (tx) => {
        await tx.vehicle.update({
          where: { id: target.id },
          data: { deletedAt: new Date(), isPrimary: false },
        });
        if (target.isPrimary) {
          const replacement = await tx.vehicle.findFirst({
            where: { riderId: rider.id, deletedAt: null, id: { not: target.id } },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          });
          if (replacement) {
            await tx.vehicle.update({
              where: { id: replacement.id },
              data: { isPrimary: true },
            });
          }
        }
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
