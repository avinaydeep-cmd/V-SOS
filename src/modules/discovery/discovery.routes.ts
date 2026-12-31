import { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';
import { haversineDistanceKm } from '../sos/pricing.service';

const HYDERABAD_TIME_ZONE = 'Asia/Kolkata';

function getHyderabadDateAndTime(now: Date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: HYDERABAD_TIME_ZONE,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || '';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(value('weekday'));
  const hour = Number(value('hour'));
  const minute = Number(value('minute'));
  return {
    dayOfWeek: weekday,
    date: `${value('year')}-${value('month')}-${value('day')}`,
    minutes: hour * 60 + minute,
  };
}

function timeToMinutes(time: string): number | undefined {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) return undefined;
  return Number(match[1]) * 60 + Number(match[2]);
}

function dateKey(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function getOutletHoursStatus(
  workingHours: Array<{ dayOfWeek: number; openTime: string; closeTime: string; isClosed: boolean }>,
  holidayDates: Array<Date | string>,
  temporaryPause = false,
  now = new Date()
) {
  const local = getHyderabadDateAndTime(now);
  const today = workingHours.find((hours) => hours.dayOfWeek === local.dayOfWeek);
  if (!today) return { operatingHours: 'Hours not configured', isOpenNow: false };
  if (today.isClosed) return { operatingHours: 'Closed today', isOpenNow: false };
  if (holidayDates.some((date) => dateKey(date) === local.date)) {
    return { operatingHours: 'Closed for holiday', isOpenNow: false };
  }
  if (temporaryPause) return { operatingHours: 'Temporarily paused', isOpenNow: false };

  const open = timeToMinutes(today.openTime);
  const close = timeToMinutes(today.closeTime);
  if (open === undefined || close === undefined || open === close) {
    return { operatingHours: 'Hours unavailable', isOpenNow: false };
  }
  const isOpenNow =
    close > open
      ? local.minutes >= open && local.minutes < close
      : local.minutes >= open || local.minutes < close;
  return {
    operatingHours: `${today.openTime} - ${today.closeTime}`,
    isOpenNow,
  };
}

const DiscoveryQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90).default(17.4486),
  lng: z.coerce.number().min(-180).max(180).default(78.3908),
  radiusKm: z.coerce.number().min(1).max(50).default(50),
  onlineOnly: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  brand: z.string().max(60).optional(),
  type: z
    .string()
    .optional()
    .default('all')
    .transform((v) => v.toLowerCase())
    .pipe(z.enum(['all', 'garage', 'showroom'])),
  service: z.string().max(80).optional(),
});

export function createDiscoveryRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.get(
    '/outlets',
    validateRequest({ query: DiscoveryQuerySchema }),
    asyncHandler(async (req, res) => {
      const q = req.query as unknown as z.infer<typeof DiscoveryQuerySchema>;

      const [garages, showrooms] = await Promise.all([
        q.type === 'showroom'
          ? []
          : prisma.garageBranch.findMany({
              where: { deletedAt: null, isVerified: true, verificationStatus: 'APPROVED' },
              include: {
                services: true,
                brandCompatibility: { include: { brand: true } },
                capacities: true,
                workingHours: true,
                holidays: true,
              },
            }),
        q.type === 'garage'
          ? []
          : prisma.showroomBranch.findMany({
              where: { deletedAt: null, isVerified: true, verificationStatus: 'APPROVED' },
              include: {
                showroom: { include: { brand: true } },
                services: true,
                capacity: true,
                workingHours: true,
              },
            }),
      ]);

      const brandLower = q.brand?.trim().toLowerCase();
      const serviceLower = q.service?.trim().toLowerCase();

      const normalizedGarages = garages
        .map((g) => {
          const distanceKm = haversineDistanceKm(q.lat, q.lng, g.lat, g.lng);
          const supportedBrands = g.brandCompatibility.map((b) => b.brand.name);
          const holidayDates = g.holidays.map((holiday) => dateKey(holiday.holidayDate));
          const hoursStatus = getOutletHoursStatus(
            g.workingHours,
            g.holidays.map((holiday) => holiday.holidayDate),
            g.temporaryPause
          );
          const activeServices = g.services.filter((service) => service.isActive);
          const brandMatch = !brandLower || supportedBrands.some((b) => b.toLowerCase() === brandLower);
          const serviceMatch =
            !serviceLower ||
            activeServices.some((service) => service.name.toLowerCase().includes(serviceLower));
          return {
            id: g.id,
            type: 'garage' as const,
            name: g.name,
            brand: 'All Brands',
            supportedBrands,
            area: g.area,
            address: g.address,
            phone: g.phone,
            lat: g.lat,
            lng: g.lng,
            services: activeServices.map((service) => ({
              id: service.id,
              name: service.name,
              category: service.category,
              basePriceInr: service.basePriceInr,
              durationMins: service.durationMins,
            })),
            capacityPerSlot: g.capacities[0]?.slotsPerWindow ?? 2,
            slotIntervalMins: g.capacities[0]?.slotIntervalMins ?? 90,
            workingHours: g.workingHours.map(({ dayOfWeek, openTime, closeTime, isClosed }) => ({
              dayOfWeek,
              openTime,
              closeTime,
              isClosed,
            })),
            holidayDates,
            temporaryPause: g.temporaryPause,
            ...hoursStatus,
            distanceKm,
            ratingAvg: g.ratingAvg,
            reviewCount: g.reviewCount,
            sosEnabled: g.sosEnabled,
            isCallOnly: g.isCallOnly,
            brandMatch,
            serviceMatch,
            priorityScore: (brandMatch ? 20 : 0) - distanceKm,
          };
        })
        .filter(
          (g) =>
            g.distanceKm <= q.radiusKm &&
            g.serviceMatch &&
            (!q.onlineOnly || (g.sosEnabled && !g.temporaryPause))
        );

      const normalizedShowrooms = showrooms
        .map((s) => {
          const distanceKm = haversineDistanceKm(q.lat, q.lng, s.lat, s.lng);
          const brandName = s.showroom.brand.name;
          const hoursStatus = getOutletHoursStatus(s.workingHours, []);
          const activeServices = s.services.filter((service) => service.isActive);
          const brandMatch = Boolean(brandLower && brandName.toLowerCase() === brandLower);
          const serviceMatch =
            !serviceLower ||
            activeServices.some((service) => service.name.toLowerCase().includes(serviceLower));
          return {
            id: s.id,
            type: 'showroom' as const,
            name: s.name,
            brand: brandName,
            supportedBrands: [brandName],
            area: s.area,
            address: s.address,
            phone: s.phone,
            lat: s.lat,
            lng: s.lng,
            services: activeServices.map((service) => ({
              id: service.id,
              name: service.name,
              category: service.category,
              basePriceInr: service.basePriceInr,
              durationMins: service.durationMins,
            })),
            capacityPerSlot: s.capacity?.slotsPerWindow ?? 3,
            slotIntervalMins: s.capacity?.slotIntervalMins ?? 90,
            workingHours: s.workingHours.map(({ dayOfWeek, openTime, closeTime, isClosed }) => ({
              dayOfWeek,
              openTime,
              closeTime,
              isClosed,
            })),
            holidayDates: [],
            ...hoursStatus,
            distanceKm,
            ratingAvg: s.ratingAvg,
            reviewCount: s.reviewCount,
            sosEnabled: false,
            isCallOnly: s.isCallOnly,
            brandMatch,
            serviceMatch,
            // Brand-specific showroom priority boost
            priorityScore: (brandMatch ? 100 : 0) - distanceKm,
          };
        })
        .filter((s) => s.distanceKm <= q.radiusKm && s.serviceMatch && (!q.onlineOnly || s.isOpenNow));

      const results = [...normalizedShowrooms, ...normalizedGarages].sort(
        (a, b) => b.priorityScore - a.priorityScore
      );

      res.json({
        success: true,
        data: {
          radiusKm: q.radiusKm,
          count: results.length,
          outlets: results,
        },
      });
    })
  );

  return router;
}
