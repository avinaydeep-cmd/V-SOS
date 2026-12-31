import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';

describe('discovery service catalog', () => {
  it('exposes active service price and duration for discovered outlets', async () => {
    const app = createBackendApp({
      garageBranch: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Central Garage',
            area: 'Madhapur',
            address: 'Madhapur, Hyderabad',
            phone: '+919000000000',
            lat: 17.4486,
            lng: 78.3908,
            ratingAvg: 4.5,
            reviewCount: 3,
            sosEnabled: true,
            isCallOnly: false,
            temporaryPause: false,
            brandCompatibility: [],
            capacities: [{ slotsPerWindow: 4 }],
            workingHours: Array.from({ length: 7 }, (_, dayOfWeek) => ({
              dayOfWeek,
              openTime: '09:00',
              closeTime: '17:00',
              isClosed: false,
            })),
            holidays: [],
            services: [
              {
                id: '22222222-2222-4222-8222-222222222222',
                name: 'Oil Change',
                category: 'Maintenance',
                basePriceInr: 750,
                durationMins: 45,
                isActive: true,
              },
              {
                id: '33333333-3333-4333-8333-333333333333',
                name: 'Old Service',
                category: 'Maintenance',
                basePriceInr: 1,
                durationMins: 30,
                isActive: false,
              },
            ],
          },
        ]),
      },
      showroomBranch: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient);

    const response = await request(app).get('/api/v1/discovery/outlets?lat=17.4486&lng=78.3908');

    expect(response.status).toBe(200);
    expect(response.body.data.outlets[0]).toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      capacityPerSlot: 4,
      workingHours: expect.arrayContaining([
        { dayOfWeek: 0, openTime: '09:00', closeTime: '17:00', isClosed: false },
      ]),
      services: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          name: 'Oil Change',
          category: 'Maintenance',
          basePriceInr: 750,
          durationMins: 45,
        },
      ],
    });
    expect(typeof response.body.data.outlets[0].isOpenNow).toBe('boolean');
    expect(response.body.data.outlets[0].operatingHours).toBe('09:00 - 17:00');
  });

  it('filters paused garages from online-only discovery results', async () => {
    const app = createBackendApp({
      garageBranch: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Online Garage',
            area: 'Madhapur',
            address: 'Madhapur, Hyderabad',
            phone: '+919000000000',
            lat: 17.4486,
            lng: 78.3908,
            ratingAvg: 4.5,
            reviewCount: 0,
            sosEnabled: true,
            temporaryPause: false,
            isCallOnly: false,
            brandCompatibility: [],
            capacities: [],
            workingHours: [],
            holidays: [],
            services: [],
          },
          {
            id: '22222222-2222-4222-8222-222222222222',
            name: 'Paused Garage',
            area: 'Madhapur',
            address: 'Madhapur, Hyderabad',
            phone: '+919000000001',
            lat: 17.4487,
            lng: 78.3909,
            ratingAvg: 4.5,
            reviewCount: 0,
            sosEnabled: true,
            temporaryPause: true,
            isCallOnly: false,
            brandCompatibility: [],
            capacities: [],
            workingHours: [],
            holidays: [],
            services: [],
          },
        ]),
      },
      showroomBranch: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient);

    const online = await request(app).get(
      '/api/v1/discovery/outlets?lat=17.4486&lng=78.3908&radiusKm=20&onlineOnly=true'
    );
    expect(online.status).toBe(200);
    expect(online.body.data.outlets.map((outlet: { name: string }) => outlet.name)).toEqual([
      'Online Garage',
    ]);
  });
});
