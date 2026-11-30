import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';
import { signAccessToken } from '../src/common/auth.middleware';

const garageBranchId = '11111111-1111-4111-8111-111111111111';
const riderToken = signAccessToken({
  sub: '00000000-0000-4000-8000-000000000001',
  sessionId: 'booking-hours-test',
  role: 'RIDER',
  phone: '+919000000000',
  name: 'Rider User',
  garageBranchIds: [],
  showroomBranchIds: [],
});

describe('booking slot availability', () => {
  it('generates service-duration slots from the outlet hours and configured interval', async () => {
    const findMany = vi.fn().mockResolvedValue([
      { slotLabel: '11:30 AM', maxCapacity: 4, bookedCount: 3 },
    ]);
    const findUnique = vi.fn().mockResolvedValue({ slotsPerWindow: 4, slotIntervalMins: 45 });
    const findFirst = vi.fn().mockResolvedValue({
      temporaryPause: false,
      workingHours: [{ openTime: '10:00', closeTime: '16:30', isClosed: false }],
      holidays: [],
    });
    const findService = vi.fn().mockResolvedValue({ durationMins: 90 });
    const app = createBackendApp({
      bookingCapacity: { findMany },
      garageCapacity: { findUnique },
      garageBranch: { findFirst },
      garageService: { findFirst: findService },
    } as unknown as PrismaClient);

    const response = await request(app).get(
      `/api/v1/bookings/slots?outletId=${garageBranchId}&outletType=GARAGE&date=2026-11-30&serviceId=22222222-2222-4222-8222-222222222222`
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      date: '2026-11-30',
      defaultCapacity: 4,
      slotIntervalMins: 45,
      slots: [
        { slotLabel: '10:00 AM', maxCapacity: 4, bookedCount: 0 },
        { slotLabel: '10:45 AM', maxCapacity: 4, bookedCount: 0 },
        { slotLabel: '11:30 AM', maxCapacity: 4, bookedCount: 3 },
        { slotLabel: '12:15 PM', maxCapacity: 4, bookedCount: 0 },
        { slotLabel: '01:00 PM', maxCapacity: 4, bookedCount: 0 },
        { slotLabel: '01:45 PM', maxCapacity: 4, bookedCount: 0 },
        { slotLabel: '02:30 PM', maxCapacity: 4, bookedCount: 0 },
      ],
      availabilityMessage: null,
    });
    expect(findMany).toHaveBeenCalledWith({
      where: {
        outletId: garageBranchId,
        slotDate: new Date('2026-11-30T00:00:00.000Z'),
        outletType: 'GARAGE',
      },
    });
    expect(findUnique).toHaveBeenCalledWith({ where: { garageBranchId } });
    expect(findService).toHaveBeenCalledWith({
      where: {
        id: '22222222-2222-4222-8222-222222222222',
        garageBranchId,
        isActive: true,
      },
      select: { durationMins: true },
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: garageBranchId,
        deletedAt: null,
        isVerified: true,
        verificationStatus: 'APPROVED',
      },
      select: {
        temporaryPause: true,
        workingHours: {
          where: { dayOfWeek: 1 },
          select: { openTime: true, closeTime: true, isClosed: true },
        },
        holidays: {
          where: { holidayDate: new Date('2026-11-30T00:00:00.000Z') },
          select: { id: true },
        },
      },
    });
  });

  it('returns no slots when the outlet is closed for a holiday', async () => {
    const app = createBackendApp({
      bookingCapacity: { findMany: vi.fn().mockResolvedValue([]) },
      garageCapacity: { findUnique: vi.fn().mockResolvedValue({ slotsPerWindow: 4, slotIntervalMins: 90 }) },
      garageService: { findFirst: vi.fn().mockResolvedValue({ durationMins: 45 }) },
      garageBranch: {
        findFirst: vi.fn().mockResolvedValue({
          temporaryPause: false,
          workingHours: [{ openTime: '09:00', closeTime: '18:00', isClosed: false }],
          holidays: [{ id: 'holiday-1' }],
        }),
      },
    } as unknown as PrismaClient);

    const response = await request(app).get(
      `/api/v1/bookings/slots?outletId=${garageBranchId}&outletType=GARAGE&date=2026-11-30&serviceId=22222222-2222-4222-8222-222222222222`
    );

    expect(response.status).toBe(200);
    expect(response.body.data.slots).toEqual([]);
    expect(response.body.data.availabilityMessage).toBe('This outlet is closed for a holiday.');
  });

  it('rejects a service that would finish after the outlet closes', async () => {
    const tx = {
      garageBranch: {
        findFirst: vi.fn().mockResolvedValue({
          temporaryPause: false,
          workingHours: [{ openTime: '09:00', closeTime: '17:00', isClosed: false }],
          holidays: [],
        }),
      },
      garageService: {
        findFirst: vi.fn().mockResolvedValue({ name: 'Long Service', basePriceInr: 750, durationMins: 120 }),
      },
      garageCapacity: {
        findUnique: vi.fn().mockResolvedValue({ slotsPerWindow: 2, slotIntervalMins: 90 }),
      },
    };
    const app = createBackendApp({
      $transaction: vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/bookings')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({
        outletType: 'GARAGE',
        outletId: garageBranchId,
        serviceId: '22222222-2222-4222-8222-222222222222',
        serviceType: 'Oil Change',
        problemDescription: 'Oil service needed',
        scheduledDate: '2026-11-30',
        timeSlot: '04:00 PM',
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_BOOKING_SLOT');
  });
});
