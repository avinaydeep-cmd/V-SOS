import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';
import { ApiRole, signAccessToken } from '../src/common/auth.middleware';

const riderId = '33333333-3333-4333-8333-333333333333';
const userId = '44444444-4444-4444-8444-444444444444';
const addressId = '55555555-5555-4555-8555-555555555555';
const vehicleId = '66666666-6666-4666-8666-666666666666';

function riderToken() {
  return signAccessToken({
    sub: userId,
    sessionId: 'rider-address-test',
    role: 'RIDER' as ApiRole,
    phone: '+919000000000',
    name: 'Rider User',
    garageBranchIds: [],
    showroomBranchIds: [],
  });
}

describe('rider address updates', () => {
  it('updates only an address owned by the authenticated rider', async () => {
    const updatedAddress = {
      id: addressId,
      riderId,
      label: 'Current',
      area: 'Madhapur',
      fullText: 'Near Main Junction, Madhapur, Hyderabad',
      lat: 17.4483,
      lng: 78.3915,
      isDefault: true,
    };
    const tx = {
      riderAddress: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        update: vi.fn().mockResolvedValue(updatedAddress),
      },
    };
    const findFirst = vi.fn().mockResolvedValue({ id: addressId, riderId });
    const app = createBackendApp({
      riderProfile: { findUnique: vi.fn().mockResolvedValue({ id: riderId }) },
      riderAddress: { findFirst },
      $transaction: vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient);

    const response = await request(app)
      .patch(`/api/v1/riders/me/addresses/${addressId}`)
      .set('Authorization', `Bearer ${riderToken()}`)
      .send({ area: 'Madhapur', fullText: updatedAddress.fullText, lat: updatedAddress.lat, lng: updatedAddress.lng });

    expect(response.status).toBe(200);
    expect(response.body.data.address).toEqual(updatedAddress);
    expect(findFirst).toHaveBeenCalledWith({ where: { id: addressId, riderId } });
  });
});

describe('rider vehicle maintenance reminders', () => {
  it('rejects intervals outside the supported bounds', async () => {
    const transaction = vi.fn();
    const app = createBackendApp({ $transaction: transaction } as unknown as PrismaClient);

    const response = await request(app)
      .patch(`/api/v1/riders/vehicles/${vehicleId}`)
      .set('Authorization', `Bearer ${riderToken()}`)
      .send({ reminderDaysInterval: 29 });

    expect(response.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('reschedules pending reminders when reminder intervals change', async () => {
    const lastServiceDate = new Date('2025-01-01T00:00:00.000Z');
    const existingVehicle = {
      id: vehicleId,
      riderId,
      lastServiceDate,
      lastServiceOdo: 12000,
      reminderDaysInterval: 90,
      reminderKmInterval: 3000,
    };
    const tx = {
      vehicle: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        update: vi.fn().mockResolvedValue({
          ...existingVehicle,
          reminderDaysInterval: 120,
          reminderKmInterval: 5000,
        }),
      },
      maintenanceReminder: {
        deleteMany: vi.fn().mockResolvedValue({ count: 2 }),
        createMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
    };
    const app = createBackendApp({
      riderProfile: { findUnique: vi.fn().mockResolvedValue({ id: riderId }) },
      vehicle: { findFirst: vi.fn().mockResolvedValue(existingVehicle) },
      $transaction: vi.fn((callback: (transaction: typeof tx) => unknown) => callback(tx)),
    } as unknown as PrismaClient);

    const response = await request(app)
      .patch(`/api/v1/riders/vehicles/${vehicleId}`)
      .set('Authorization', `Bearer ${riderToken()}`)
      .send({ reminderDaysInterval: 120, reminderKmInterval: 5000 });

    expect(response.status).toBe(200);
    expect(tx.maintenanceReminder.deleteMany).toHaveBeenCalledWith({
      where: { vehicleId, notifiedAt: null, acknowledged: false },
    });
    expect(tx.maintenanceReminder.createMany).toHaveBeenCalledWith({
      data: [
        {
          vehicleId,
          ruleType: 'DAYS_90',
          dueCycleKey: '2025-05-01',
          dueDate: new Date('2025-05-01T00:00:00.000Z'),
        },
        {
          vehicleId,
          ruleType: 'KM_3000',
          dueCycleKey: '17000',
          dueOdoKm: 17000,
        },
      ],
      skipDuplicates: true,
    });
  });
});
