import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';
import { signAccessToken } from '../src/common/auth.middleware';

const userId = '00000000-0000-4000-8000-000000000001';
const riderId = '11111111-1111-4111-8111-111111111111';
const outletId = '22222222-2222-4222-8222-222222222222';
const serviceId = '33333333-3333-4333-8333-333333333333';
const createdBookingId = '44444444-4444-4444-8444-444444444444';

const riderToken = signAccessToken({
  sub: userId,
  sessionId: 'booking-price-test',
  role: 'RIDER',
  phone: '+919000000000',
  name: 'Rider User',
  garageBranchIds: [],
  showroomBranchIds: [],
});

describe('booking price validation', () => {
  it('uses the selected active outlet service price instead of the client estimate', async () => {
    const tx = {
      garageBranch: {
        findFirst: vi.fn().mockResolvedValue({
          temporaryPause: false,
          workingHours: [{ openTime: '09:00', closeTime: '17:00', isClosed: false }],
          holidays: [],
        }),
      },
      riderProfile: { findUnique: vi.fn().mockResolvedValue({ id: riderId }) },
      garageService: {
        findFirst: vi.fn().mockResolvedValue({
          name: 'Oil Change',
          basePriceInr: 750,
          durationMins: 45,
        }),
      },
      garageCapacity: { findUnique: vi.fn().mockResolvedValue({ slotsPerWindow: 2 }) },
      bookingCapacity: {
        upsert: vi.fn().mockResolvedValue({ id: '55555555-5555-4555-8555-555555555555', maxCapacity: 2 }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      bookingSlot: { create: vi.fn().mockResolvedValue({ id: '66666666-6666-4666-8666-666666666666' }) },
      serviceBooking: {
        create: vi.fn().mockResolvedValue({ id: createdBookingId, code: 'BK-12345' }),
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
        outletId,
        serviceId,
        serviceType: 'Client supplied name',
        problemDescription: 'Oil service needed',
        scheduledDate: '2026-11-30',
        timeSlot: '09:00 AM',
        estimatedCostInr: 9999,
      });

    expect(response.status).toBe(201);
    expect(tx.serviceBooking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          serviceType: 'Oil Change',
          estimatedCostInr: 750,
        }),
      })
    );
    expect(tx.garageService.findFirst).toHaveBeenCalledWith({
      where: { id: serviceId, garageBranchId: outletId, isActive: true },
      select: { name: true, basePriceInr: true, durationMins: true },
    });
  });
});
