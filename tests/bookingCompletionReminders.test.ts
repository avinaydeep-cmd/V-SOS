import { BookingStatus, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';
import { signAccessToken } from '../src/common/auth.middleware';

const bookingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const branchId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const vehicleId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const supervisorToken = signAccessToken({
  sub: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  sessionId: 'booking-completion-reminder-test',
  role: 'SUPERVISOR',
  phone: '+919000000000',
  name: 'Workshop Supervisor',
  garageBranchIds: [],
  showroomBranchIds: [branchId],
  supervisorId: 'supervisor-1',
});

describe('booking completion maintenance reminders', () => {
  it('resets the service baseline and schedules the next reminders on completion', async () => {
    const vehicle = {
      id: vehicleId,
      odometerKm: 12500,
      reminderDaysInterval: 120,
      reminderKmInterval: 5000,
    };
    const booking = {
      id: bookingId,
      status: BookingStatus.READY,
      garageBranchId: null,
      showroomBranchId: branchId,
      supervisorId: 'supervisor-1',
      isWalkIn: false,
      estimatedCostInr: 1000,
      serviceType: 'General Service',
      problemDescription: 'Routine maintenance',
      vehicleId,
      vehicle,
      garageBranch: null,
      showroomBranch: { name: 'Test Showroom' },
      serviceJob: { id: 'job-1' },
    };
    const tx = {
      jobAssignment: { findMany: vi.fn().mockResolvedValue([]) },
      serviceBooking: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      serviceJob: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
      jobStatusHistory: { create: vi.fn().mockResolvedValue({}) },
      serviceInvoice: { upsert: vi.fn().mockResolvedValue({}) },
      vehicleServiceHistory: { create: vi.fn().mockResolvedValue({}) },
      vehicle: { update: vi.fn().mockResolvedValue({}) },
      maintenanceReminder: {
        deleteMany: vi.fn().mockResolvedValue({ count: 2 }),
        createMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
    };
    const prisma = {
      serviceBooking: { findUnique: vi.fn().mockResolvedValue(booking) },
      $transaction: vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient;
    const app = createBackendApp(prisma);

    const response = await request(app)
      .patch(`/api/v1/bookings/${bookingId}/status`)
      .set('Authorization', `Bearer ${supervisorToken}`)
      .send({ status: BookingStatus.COMPLETED });

    expect(response.status).toBe(200);
    const vehicleUpdate = tx.vehicle.update.mock.calls[0][0] as {
      where: { id: string };
      data: { lastServiceDate: Date; lastServiceOdo: number };
    };
    expect(vehicleUpdate.where).toEqual({ id: vehicleId });
    expect(vehicleUpdate.data.lastServiceOdo).toBe(vehicle.odometerKm);

    const reminderCreate = tx.maintenanceReminder.createMany.mock.calls[0][0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(reminderCreate.data[0]).toMatchObject({
      vehicleId,
      ruleType: 'DAYS_90',
      dueCycleKey: (reminderCreate.data[0].dueDate as Date).toISOString().slice(0, 10),
    });
    expect(
      (reminderCreate.data[0].dueDate as Date).getTime() - vehicleUpdate.data.lastServiceDate.getTime()
    ).toBe(120 * 24 * 60 * 60 * 1000);
    expect(reminderCreate.data[1]).toMatchObject({
      vehicleId,
      ruleType: 'KM_3000',
      dueCycleKey: '17500',
      dueOdoKm: 17500,
    });
  });
});
