import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createBackendApp } from '../src/app';
import { ApiRole, signAccessToken } from '../src/common/auth.middleware';

const userId = '00000000-0000-4000-8000-000000000001';
const listingId = '11111111-1111-4111-8111-111111111111';
const enquiryId = '22222222-2222-4222-8222-222222222222';
const listingCode = 'MKT-TEST01';

function tokenFor(role: ApiRole = 'RIDER') {
  return signAccessToken({
    sub: userId,
    sessionId: `marketplace-${role}`,
    role,
    phone: '+919000000000',
    name: `${role} User`,
    garageBranchIds: [],
    showroomBranchIds: [],
  });
}

function listing(status = 'APPROVED') {
  return {
    id: listingId,
    code: listingCode,
    condition: 'USED',
    category: { name: 'Scooter' },
    brand: 'Honda',
    model: 'Activa',
    year: 2023,
    kilometres: 12000,
    owners: 1,
    priceInr: 65000,
    area: 'Madhapur',
    seller: { name: 'Seller Name', sellerType: 'Individual Rider', verified: true },
    regNumberMasked: 'TS09XX',
    description: 'Maintained scooter with service records.',
    contactMode: 'CALL_ONLY',
    status,
    enquiriesCount: 0,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    moderation: { status, note: 'Please upload a clearer photo.', moderatedAt: new Date() },
    images: [],
  };
}

describe('marketplace listings, enquiries, and media ownership', () => {
  it('returns a seller’s own pending listings and moderation feedback', async () => {
    const findMany = vi.fn().mockResolvedValue([listing('REJECTED')]);
    const app = createBackendApp({
      marketplaceListing: { findMany },
    } as unknown as PrismaClient);

    const response = await request(app)
      .get('/api/v1/marketplace/listings/mine')
      .set('Authorization', `Bearer ${tokenFor()}`);

    expect(response.status).toBe(200);
    expect(response.body.data.listings[0]).toMatchObject({
      id: listingId,
      code: listingCode,
      status: 'REJECTED',
      moderation: { note: 'Please upload a clearer photo.' },
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { seller: { userId }, deletedAt: null } })
    );
  });

  it('rejects listing image keys that do not belong to the authenticated seller', async () => {
    const upsertCategory = vi.fn();
    const app = createBackendApp({
      marketplaceCategory: { upsert: upsertCategory },
    } as unknown as PrismaClient);

    const response = await request(app)
      .post('/api/v1/marketplace/listings')
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({
        categoryName: 'Scooter',
        condition: 'USED',
        brand: 'Honda',
        model: 'Activa',
        year: 2023,
        kilometres: 12000,
        owners: 1,
        priceInr: 65000,
        area: 'Madhapur',
        regNumberMasked: 'TS09XX',
        description: 'Maintained scooter with service records.',
        imageKeys: ['bikesos/marketplace/someone-else/image.jpg'],
      });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('MARKETPLACE_IMAGE_NOT_OWNED');
    expect(upsertCategory).not.toHaveBeenCalled();
  });

  it('creates one callback request and increments the public enquiry count once', async () => {
    const savedEnquiry = {
      id: enquiryId,
      listingId,
      riderUserId: userId,
      message: 'Please arrange a test ride this weekend.',
      status: 'NEW',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    };
    const tx = {
      marketplaceListing: {
        findFirst: vi.fn().mockResolvedValue({
          id: listingId,
          seller: { userId: '33333333-3333-4333-8333-333333333333' },
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      marketplaceEnquiry: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn().mockResolvedValue(savedEnquiry),
      },
    };
    const transaction = vi.fn((callback: (client: typeof tx) => unknown) => callback(tx));
    const app = createBackendApp({ $transaction: transaction } as unknown as PrismaClient);

    const response = await request(app)
      .post(`/api/v1/marketplace/listings/${listingId}/enquiries`)
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({ message: 'Please arrange a test ride this weekend.' });

    expect(response.status).toBe(201);
    expect(response.body.data.enquiry).toMatchObject({ id: enquiryId, status: 'NEW' });
    expect(tx.marketplaceListing.update).toHaveBeenCalledWith({
      where: { id: listingId },
      data: { enquiriesCount: { increment: 1 } },
    });
  });

  it('prevents a listing owner from enquiring on their own listing', async () => {
    const upsert = vi.fn();
    const tx = {
      marketplaceListing: {
        findFirst: vi.fn().mockResolvedValue({ id: listingId, seller: { userId } }),
      },
      marketplaceEnquiry: { findUnique: vi.fn(), upsert },
    };
    const transaction = vi.fn((callback: (client: typeof tx) => unknown) => callback(tx));
    const app = createBackendApp({ $transaction: transaction } as unknown as PrismaClient);

    const response = await request(app)
      .post(`/api/v1/marketplace/listings/${listingId}/enquiries`)
      .set('Authorization', `Bearer ${tokenFor()}`)
      .send({ message: 'Please arrange a test ride this weekend.' });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SELF_ENQUIRY_NOT_ALLOWED');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('stores the admin moderation note with the resulting listing status', async () => {
    const updateListing = vi.fn().mockResolvedValue({ id: listingId, status: 'REJECTED' });
    const upsertModeration = vi.fn().mockResolvedValue({});
    const tx = {
      marketplaceListing: { update: updateListing },
      listingModeration: { upsert: upsertModeration },
    };
    const transaction = vi.fn((callback: (client: typeof tx) => unknown) => callback(tx));
    const app = createBackendApp({
      marketplaceListing: { findUnique: vi.fn().mockResolvedValue(listing('PENDING_REVIEW')) },
      $transaction: transaction,
      auditLog: { create: vi.fn().mockResolvedValue({}) },
    } as unknown as PrismaClient);

    const response = await request(app)
      .patch(`/api/v1/admin/marketplace/${listingId}/moderate`)
      .set('Authorization', `Bearer ${tokenFor('ADMIN')}`)
      .send({ status: 'REJECTED', note: 'Please upload a clearer photo.' });

    expect(response.status).toBe(200);
    expect(upsertModeration).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          status: 'REJECTED',
          note: 'Please upload a clearer photo.',
        }),
      })
    );
  });
});
