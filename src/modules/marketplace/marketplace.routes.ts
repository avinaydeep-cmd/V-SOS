import crypto from 'crypto';
import {
  ListingCondition,
  ListingModerationStatus,
  Prisma,
  PrismaClient,
  SparePartOrderStatus,
} from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import {
  assertBranchAccess,
  AuthedRequest,
  requireAuth,
  requireRole,
} from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { createWithSerial } from '../../common/serial.service';
import { validateRequest } from '../../common/validate';
import { createPresignedReadUrl } from '../../integrations/r2.service';

const CreateListingSchema = z.object({
  categoryName: z.enum(['Motorcycle', 'Scooter', 'Electric']),
  condition: z.nativeEnum(ListingCondition),
  brand: z.string().min(2).max(60),
  model: z.string().min(1).max(80),
  year: z.number().int().min(1990).max(2030),
  kilometres: z.number().int().min(0).max(500000).default(0),
  owners: z.number().int().min(0).max(10).default(1),
  priceInr: z.number().int().positive(),
  area: z.string().min(2).max(80),
  regNumberMasked: z.string().min(4).max(24),
  description: z.string().min(10).max(1000),
  imageKeys: z.array(z.string().min(1).max(300)).max(5).default([]),
});

const CreateMarketplaceEnquirySchema = z.object({
  message: z.string().trim().min(4).max(400),
});

const UpdateMarketplaceEnquirySchema = z.object({
  status: z.enum(['CONTACTED', 'CLOSED']),
});

const SpareBranchSchema = z.object({
  branchId: z.string().uuid(),
  branchType: z.enum(['GARAGE', 'SHOWROOM']),
});

const CreateSparePartSchema = SpareBranchSchema.extend({
  name: z.string().trim().min(2).max(100),
  brand: z.string().trim().min(1).max(60),
  category: z.string().trim().min(2).max(60),
  compatibleModels: z.array(z.string().trim().min(1).max(80)).max(30).default([]),
  priceInr: z.number().int().positive().max(10_000_000),
  stockQuantity: z.number().int().min(0).max(100000),
  imageKey: z.string().min(5).max(500).optional(),
});

const UpdateSparePartSchema = CreateSparePartSchema.omit({
  branchId: true,
  branchType: true,
}).partial().refine((value) => Object.keys(value).length > 0);

const SpareHoldRequestSchema = z.object({
  idempotencyKey: z.string().min(8).max(100),
  items: z
    .array(z.object({ sparePartId: z.string().uuid(), quantity: z.number().int().min(1).max(100) }))
    .min(1)
    .max(30)
    .refine((items) => new Set(items.map((item) => item.sparePartId)).size === items.length),
});

const UpdateSpareOrderSchema = z.object({
  status: z.enum(['CONFIRMED', 'DECLINED', 'FULFILLED']),
});

const sparePartInclude = {
  seller: { select: { name: true, phone: true, sellerType: true } },
  garageBranch: { select: { id: true, name: true, area: true, deletedAt: true } },
  showroomBranch: { select: { id: true, name: true, area: true, deletedAt: true } },
} satisfies Prisma.SparePartInclude;

const marketplaceListingInclude = {
  seller: { select: { name: true, sellerType: true, verified: true } },
  category: true,
  images: { orderBy: { sortOrder: 'asc' as const } },
  moderation: { select: { status: true, note: true, moderatedAt: true } },
} satisfies Prisma.MarketplaceListingInclude;

async function serializeMarketplaceListing(
  listing: Prisma.MarketplaceListingGetPayload<{ include: typeof marketplaceListingInclude }>
) {
  return {
    id: listing.id,
    code: listing.code,
    condition: listing.condition,
    category: listing.category,
    brand: listing.brand,
    model: listing.model,
    year: listing.year,
    kilometres: listing.kilometres,
    owners: listing.owners,
    priceInr: listing.priceInr,
    area: listing.area,
    seller: listing.seller,
    regNumberMasked: listing.regNumberMasked,
    description: listing.description,
    contactMode: listing.contactMode,
    status: listing.status,
    enquiriesCount: listing.enquiriesCount,
    createdAt: listing.createdAt,
    moderation: listing.moderation,
    images: await Promise.all(
      listing.images.map(async (image) => ({
        id: image.id,
        url: await createPresignedReadUrl(image.r2ObjectKey),
        sortOrder: image.sortOrder,
      }))
    ),
  };
}

function assertListingImageOwnership(imageKeys: string[], userId: string): void {
  const imageKeyPattern = new RegExp(
    `^bikesos/marketplace/${userId}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(jpg|png|webp)$`,
    'i'
  );
  if (new Set(imageKeys).size !== imageKeys.length || imageKeys.some((key) => !imageKeyPattern.test(key))) {
    throw new AppError(403, 'MARKETPLACE_IMAGE_NOT_OWNED', 'Each listing image must be uploaded to your own marketplace storage folder.');
  }
}

function stockStatus(quantity: number): string {
  if (quantity <= 0) return 'OUT_OF_STOCK';
  return quantity <= 3 ? 'LOW_STOCK' : 'IN_STOCK';
}

function serializeSparePart(part: Prisma.SparePartGetPayload<{ include: typeof sparePartInclude }>) {
  const branch = part.garageBranch || part.showroomBranch;
  return {
    id: part.id,
    name: part.name,
    brand: part.brand,
    category: part.category,
    compatibleModels: part.compatibleModels,
    priceInr: part.priceInr,
    stockQuantity: part.stockQuantity,
    stockStatus: stockStatus(part.stockQuantity),
    isActive: part.isActive,
    area: branch?.area || part.area,
    imageUrl: part.imageKey?.startsWith('https://') ? part.imageKey : undefined,
    seller: {
      name: branch?.name || part.seller.name,
      sellerType: part.seller.sellerType,
    },
    branchId: part.garageBranchId || part.showroomBranchId,
    branchType: part.garageBranchId ? 'GARAGE' : part.showroomBranchId ? 'SHOWROOM' : null,
  };
}

function assertSpareOrderAccess(
  auth: NonNullable<AuthedRequest['auth']>,
  order: { garageBranchId: string | null; showroomBranchId: string | null }
): void {
  if (order.garageBranchId) assertBranchAccess(auth, 'GARAGE', order.garageBranchId);
  else if (order.showroomBranchId) assertBranchAccess(auth, 'SHOWROOM', order.showroomBranchId);
  else throw new AppError(409, 'SPARE_ORDER_BRANCH_MISSING', 'This order is not linked to an active partner branch.');
}

async function validateSpareBranch(
  prisma: PrismaClient,
  auth: NonNullable<AuthedRequest['auth']>,
  branchType: 'GARAGE' | 'SHOWROOM',
  branchId: string
) {
  assertBranchAccess(auth, branchType, branchId);
  const branch =
    branchType === 'GARAGE'
      ? await prisma.garageBranch.findFirst({
          where: { id: branchId, deletedAt: null },
          select: { id: true, name: true, area: true, phone: true },
        })
      : await prisma.showroomBranch.findFirst({
          where: { id: branchId, deletedAt: null },
          select: { id: true, name: true, area: true, phone: true },
        });
  if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'The selected partner branch was not found.');
  return branch;
}

export function createMarketplaceRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.get(
    '/listings',
    asyncHandler(async (req, res) => {
      const condition = req.query.condition as ListingCondition | undefined;
      const area = typeof req.query.area === 'string' ? req.query.area : undefined;
      const listings = await prisma.marketplaceListing.findMany({
        where: {
          deletedAt: null,
          status: ListingModerationStatus.APPROVED,
          ...(condition ? { condition } : {}),
          ...(area ? { area: { contains: area, mode: 'insensitive' } } : {}),
        },
        include: marketplaceListingInclude,
        orderBy: { createdAt: 'desc' },
      });
      res.json({
        success: true,
        data: { listings: await Promise.all(listings.map(serializeMarketplaceListing)) },
      });
    })
  );

  router.get(
    '/listings/mine',
    requireAuth,
    requireRole('RIDER'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const listings = await prisma.marketplaceListing.findMany({
        where: { seller: { userId: req.auth!.sub }, deletedAt: null },
        include: marketplaceListingInclude,
        orderBy: { createdAt: 'desc' },
      });
      res.json({
        success: true,
        data: { listings: await Promise.all(listings.map(serializeMarketplaceListing)) },
      });
    })
  );

  router.post(
    '/listings',
    requireAuth,
    validateRequest({ body: CreateListingSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const b = req.body as z.infer<typeof CreateListingSchema>;
      assertListingImageOwnership(b.imageKeys, req.auth!.sub);
      const category = await prisma.marketplaceCategory.upsert({
        where: { name: b.categoryName },
        update: {},
        create: { name: b.categoryName },
      });

      const seller = await prisma.sellerProfile.upsert({
        where: { userId: req.auth!.sub },
        update: {},
        create: {
          userId: req.auth!.sub,
          name: req.auth!.name,
          phone: req.auth!.phone,
          sellerType: 'Individual Rider',
        },
      });

      const listing = await prisma.marketplaceListing.create({
        data: {
          code: `MKT-${Math.floor(1000 + Math.random() * 8999)}`,
          sellerProfileId: seller.id,
          categoryId: category.id,
          condition: b.condition,
          brand: b.brand,
          model: b.model,
          year: b.year,
          kilometres: b.kilometres,
          owners: b.owners,
          priceInr: b.priceInr,
          area: b.area,
          regNumberMasked: b.regNumberMasked,
          description: b.description,
          contactMode: 'CALL_ONLY', // Business invariant: Call-only contact
          status: ListingModerationStatus.PENDING_REVIEW,
          images: {
            create: b.imageKeys.map((r2ObjectKey, idx) => ({ r2ObjectKey, sortOrder: idx })),
          },
        },
        include: marketplaceListingInclude,
      });

      res.status(201).json({
        success: true,
        data: { listing: await serializeMarketplaceListing(listing) },
      });
    })
  );

  router.post(
    '/listings/:listingId/enquiries',
    requireAuth,
    requireRole('RIDER'),
    validateRequest({ body: CreateMarketplaceEnquirySchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const enquiry = await prisma.$transaction(async (tx) => {
        const listing = await tx.marketplaceListing.findFirst({
          where: {
            id: req.params.listingId,
            deletedAt: null,
            status: ListingModerationStatus.APPROVED,
          },
          include: { seller: { select: { userId: true } } },
        });
        if (!listing) throw new AppError(404, 'LISTING_NOT_FOUND', 'This marketplace listing is no longer available.');
        if (listing.seller.userId === req.auth!.sub) {
          throw new AppError(409, 'SELF_ENQUIRY_NOT_ALLOWED', 'You cannot request a callback for your own listing.');
        }

        const existing = await tx.marketplaceEnquiry.findUnique({
          where: {
            listingId_riderUserId: { listingId: listing.id, riderUserId: req.auth!.sub },
          },
        });
        if (existing && existing.status !== 'CLOSED') return existing;

        const saved = await tx.marketplaceEnquiry.upsert({
          where: {
            listingId_riderUserId: { listingId: listing.id, riderUserId: req.auth!.sub },
          },
          update: { message: req.body.message, status: 'NEW' },
          create: {
            listingId: listing.id,
            riderUserId: req.auth!.sub,
            message: req.body.message,
          },
        });
        await tx.marketplaceListing.update({
          where: { id: listing.id },
          data: { enquiriesCount: { increment: 1 } },
        });
        return saved;
      });
      res.status(201).json({ success: true, data: { enquiry } });
    })
  );

  router.get(
    '/listings/my-enquiries',
    requireAuth,
    requireRole('RIDER', 'GARAGE', 'MANAGER'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const enquiries = await prisma.marketplaceEnquiry.findMany({
        where: { listing: { seller: { userId: req.auth!.sub }, deletedAt: null } },
        include: {
          listing: { select: { id: true, code: true, brand: true, model: true, year: true } },
          rider: { select: { phone: true, profile: { select: { fullName: true } } } },
        },
        orderBy: { createdAt: 'desc' },
      });
      res.json({
        success: true,
        data: {
          enquiries: enquiries.map((enquiry) => ({
            id: enquiry.id,
            listingId: enquiry.listingId,
            listingCode: enquiry.listing.code,
            listingLabel: `${enquiry.listing.brand} ${enquiry.listing.model} (${enquiry.listing.year})`,
            riderName: enquiry.rider.profile?.fullName || 'Rider',
            riderPhone: enquiry.rider.phone,
            message: enquiry.message,
            status: enquiry.status,
            createdAt: enquiry.createdAt,
            updatedAt: enquiry.updatedAt,
          })),
        },
      });
    })
  );

  router.patch(
    '/listings/enquiries/:enquiryId',
    requireAuth,
    requireRole('RIDER', 'GARAGE', 'MANAGER'),
    validateRequest({ body: UpdateMarketplaceEnquirySchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const existing = await prisma.marketplaceEnquiry.findFirst({
        where: {
          id: req.params.enquiryId,
          listing: { seller: { userId: req.auth!.sub } },
        },
      });
      if (!existing) throw new AppError(404, 'MARKETPLACE_ENQUIRY_NOT_FOUND', 'Marketplace enquiry not found.');
      const allowed =
        (existing.status === 'NEW' && (req.body.status === 'CONTACTED' || req.body.status === 'CLOSED')) ||
        (existing.status === 'CONTACTED' && req.body.status === 'CLOSED');
      if (!allowed && existing.status !== req.body.status) {
        throw new AppError(409, 'INVALID_MARKETPLACE_ENQUIRY_TRANSITION', 'This enquiry cannot move to that status.');
      }
      const enquiry = existing.status === req.body.status
        ? existing
        : await prisma.marketplaceEnquiry.update({
            where: { id: existing.id },
            data: { status: req.body.status },
          });
      res.json({ success: true, data: { enquiry } });
    })
  );

  router.get(
    '/spares',
    asyncHandler(async (req, res) => {
      const brand = typeof req.query.brand === 'string' ? req.query.brand : undefined;
      const spares = await prisma.sparePart.findMany({
        where: {
          isActive: true,
          stockQuantity: { gt: 0 },
          ...(brand ? { brand: { equals: brand, mode: 'insensitive' as const } } : {}),
        },
        include: sparePartInclude,
        orderBy: { createdAt: 'desc' },
      });
      res.json({ success: true, data: { spares: spares.map(serializeSparePart) } });
    })
  );

  router.get(
    '/spares/mine',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : undefined;
      const branchType = req.query.branchType === 'SHOWROOM' ? 'SHOWROOM' : 'GARAGE';
      if (branchId) await validateSpareBranch(prisma, req.auth!, branchType, branchId);

      const where: Prisma.SparePartWhereInput = branchId
        ? branchType === 'GARAGE'
          ? { garageBranchId: branchId }
          : { showroomBranchId: branchId }
        : req.auth!.role === 'ADMIN'
          ? {}
          : {
              OR: [
                { garageBranchId: { in: req.auth!.garageBranchIds } },
                { showroomBranchId: { in: req.auth!.showroomBranchIds } },
              ],
            };
      const spares = await prisma.sparePart.findMany({
        where,
        include: sparePartInclude,
        orderBy: { updatedAt: 'desc' },
      });
      res.json({ success: true, data: { spares: spares.map(serializeSparePart) } });
    })
  );

  router.post(
    '/spares',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'ADMIN'),
    validateRequest({ body: CreateSparePartSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const body = req.body as z.infer<typeof CreateSparePartSchema>;
      const branch = await validateSpareBranch(prisma, req.auth!, body.branchType, body.branchId);
      const seller = await prisma.sellerProfile.upsert({
        where: { userId: req.auth!.sub },
        update: {
          name: branch.name,
          phone: branch.phone,
          sellerType: body.branchType === 'GARAGE' ? 'Garage Partner' : 'Showroom Partner',
        },
        create: {
          userId: req.auth!.sub,
          name: branch.name,
          phone: branch.phone,
          sellerType: body.branchType === 'GARAGE' ? 'Garage Partner' : 'Showroom Partner',
        },
      });
      const spare = await createWithSerial(
        'SPR',
        async () => {
          const latest = await prisma.sparePart.findFirst?.({
            where: { code: { not: null } },
            orderBy: { code: 'desc' },
            select: { code: true },
          });
          const count = (await prisma.sparePart.count?.()) ?? 0;
          return { code: latest?.code, count };
        },
        (code) =>
          prisma.sparePart.create({
            data: {
              code,
              sellerProfileId: seller.id,
              garageBranchId: body.branchType === 'GARAGE' ? branch.id : null,
              showroomBranchId: body.branchType === 'SHOWROOM' ? branch.id : null,
              name: body.name,
              brand: body.brand,
              category: body.category,
              compatibleModels: body.compatibleModels,
              priceInr: body.priceInr,
              stockQuantity: body.stockQuantity,
              stockStatus: stockStatus(body.stockQuantity),
              isActive: true,
              area: branch.area,
              imageKey: body.imageKey,
            },
            include: sparePartInclude,
          })
      );
      res.status(201).json({ success: true, data: { spare: serializeSparePart(spare) } });
    })
  );

  router.patch(
    '/spares/:id',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'ADMIN'),
    validateRequest({ body: UpdateSparePartSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const existing = await prisma.sparePart.findUnique({
        where: { id: req.params.id },
        include: sparePartInclude,
      });
      if (!existing) throw new AppError(404, 'SPARE_NOT_FOUND', 'Spare part not found.');
      if (existing.garageBranchId) assertBranchAccess(req.auth!, 'GARAGE', existing.garageBranchId);
      else if (existing.showroomBranchId) assertBranchAccess(req.auth!, 'SHOWROOM', existing.showroomBranchId);
      else throw new AppError(403, 'SPARE_OWNER_REQUIRED', 'This listing is not managed by a partner branch.');

      const patch = req.body as z.infer<typeof UpdateSparePartSchema>;
      const updated = await prisma.sparePart.update({
        where: { id: existing.id },
        data: {
          ...patch,
          ...(patch.stockQuantity !== undefined ? { stockStatus: stockStatus(patch.stockQuantity) } : {}),
        },
        include: sparePartInclude,
      });
      res.json({ success: true, data: { spare: serializeSparePart(updated) } });
    })
  );

  router.post(
    '/spares/orders',
    requireAuth,
    requireRole('RIDER'),
    validateRequest({ body: SpareHoldRequestSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const body = req.body as z.infer<typeof SpareHoldRequestSchema>;
      const fingerprint = body.items
        .map((item) => `${item.sparePartId}:${item.quantity}`)
        .sort()
        .join('|');

      const checkout = await prisma.$transaction(async (tx) => {
        const existing = await tx.sparePartCheckout.findUnique({
          where: { idempotencyKey: body.idempotencyKey },
          include: { orders: { include: { items: true } } },
        });
        if (existing) {
          if (existing.riderUserId !== req.auth!.sub || existing.fingerprint !== fingerprint) {
            throw new AppError(409, 'SPARE_CHECKOUT_KEY_REUSED', 'This checkout key belongs to a different request.');
          }
          return existing;
        }

        const parts = await tx.sparePart.findMany({
          where: {
            id: { in: body.items.map((item) => item.sparePartId) },
            isActive: true,
          },
          include: sparePartInclude,
        });
        if (parts.length !== body.items.length) {
          throw new AppError(404, 'SPARE_UNAVAILABLE', 'One or more selected parts are no longer available.');
        }
        const requested = new Map(body.items.map((item) => [item.sparePartId, item.quantity]));
        for (const part of parts) {
          const quantity = requested.get(part.id)!;
          if (part.stockQuantity < quantity) {
            throw new AppError(409, 'SPARE_STOCK_CHANGED', `${part.name} has insufficient stock for that quantity.`);
          }
          if (
            (part.garageBranchId && part.showroomBranchId) ||
            (!part.garageBranchId && !part.showroomBranchId)
          ) {
            throw new AppError(409, 'SPARE_BRANCH_MISSING', `${part.name} is not linked to a purchasable partner branch.`);
          }
          const branch = part.garageBranch || part.showroomBranch;
          if (!branch || branch.deletedAt) {
            throw new AppError(409, 'SPARE_BRANCH_UNAVAILABLE', `${part.name} is no longer sold by an active branch.`);
          }
        }

        const createdCheckout = await tx.sparePartCheckout.create({
          data: {
            riderUserId: req.auth!.sub,
            idempotencyKey: body.idempotencyKey,
            fingerprint,
          },
        });
        const grouped = new Map<string, typeof parts>();
        for (const part of parts) {
          const groupId = `${part.garageBranchId || part.showroomBranchId}`;
          grouped.set(groupId, [...(grouped.get(groupId) || []), part]);
        }

        const orders = [];
        for (const groupParts of grouped.values()) {
          const totalInr = groupParts.reduce(
            (sum, part) => sum + part.priceInr * requested.get(part.id)!,
            0
          );
          if (!Number.isSafeInteger(totalInr) || totalInr > 2_147_483_647) {
            throw new AppError(422, 'SPARE_ORDER_TOTAL_TOO_LARGE', 'The stock-hold total exceeds the supported order limit.');
          }
          const order = await tx.sparePartOrder.create({
            data: {
              code: `SP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
              checkoutId: createdCheckout.id,
              sellerProfileId: groupParts[0].sellerProfileId,
              garageBranchId: groupParts[0].garageBranchId,
              showroomBranchId: groupParts[0].showroomBranchId,
              totalInr,
              items: {
                create: groupParts.map((part) => ({
                  sparePartId: part.id,
                  partName: part.name,
                  quantity: requested.get(part.id)!,
                  unitPriceInr: part.priceInr,
                })),
              },
            },
            include: { items: true },
          });
          for (const part of groupParts) {
            const quantity = requested.get(part.id)!;
            const reserved = await tx.sparePart.updateMany({
              where: { id: part.id, isActive: true, stockQuantity: { gte: quantity } },
              data: { stockQuantity: { decrement: quantity } },
            });
            if (reserved.count !== 1) {
              throw new AppError(409, 'SPARE_STOCK_CHANGED', `${part.name} stock changed during checkout.`);
            }
          }
          orders.push(order);
        }
        return { ...createdCheckout, orders };
      });

      res.status(201).json({
        success: true,
        data: {
          checkout: {
            id: checkout.id,
            createdAt: checkout.createdAt,
            orders: checkout.orders.map((order) => ({
              id: order.id,
              code: order.code,
              status: order.status,
              totalInr: order.totalInr,
              items: order.items.map((item) => ({
                partName: item.partName,
                quantity: item.quantity,
                unitPriceInr: item.unitPriceInr,
              })),
            })),
          },
        },
      });
    })
  );

  router.get(
    '/spares/orders/mine',
    requireAuth,
    requireRole('RIDER'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const checkouts = await prisma.sparePartCheckout.findMany({
        where: { riderUserId: req.auth!.sub },
        include: {
          orders: {
            include: {
              items: { include: { sparePart: { select: { name: true, brand: true, category: true } } } },
              garageBranch: { select: { name: true, area: true } },
              showroomBranch: { select: { name: true, area: true } },
            },
            orderBy: { createdAt: 'desc' },
          },
        },
        orderBy: { createdAt: 'desc' },
      });
      res.json({
        success: true,
        data: {
          checkouts: checkouts.map((checkout) => ({
            id: checkout.id,
            createdAt: checkout.createdAt,
            orders: checkout.orders.map((order) => ({
              id: order.id,
              code: order.code,
              status: order.status,
              totalInr: order.totalInr,
              createdAt: order.createdAt,
              outletId: order.garageBranchId || order.showroomBranchId || undefined,
              outletName: order.garageBranch?.name || order.showroomBranch?.name || 'Partner shop',
              items: order.items.map((item) => ({
                id: item.id,
                sparePartId: item.sparePartId,
                partName: item.partName,
                quantity: item.quantity,
                unitPriceInr: item.unitPriceInr,
              })),
            })),
          })),
        },
      });
    })
  );

  router.get(
    '/spares/orders',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'ADMIN'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const where: Prisma.SparePartOrderWhereInput =
        req.auth!.role === 'ADMIN'
          ? {}
          : {
              OR: [
                { garageBranchId: { in: req.auth!.garageBranchIds } },
                { showroomBranchId: { in: req.auth!.showroomBranchIds } },
              ],
            };
      const orders = await prisma.sparePartOrder.findMany({
        where,
        include: {
          checkout: {
            select: {
              createdAt: true,
              rider: { select: { phone: true, profile: { select: { fullName: true } } } },
            },
          },
          items: {
            include: {
              sparePart: { select: { name: true, brand: true, category: true, stockQuantity: true } },
            },
          },
          garageBranch: { select: { id: true, name: true } },
          showroomBranch: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
      res.json({
        success: true,
        data: {
          orders: orders.map((order) => ({
            id: order.id,
            code: order.code,
            status: order.status,
            totalInr: order.totalInr,
            createdAt: order.checkout.createdAt,
            outletId: order.garageBranchId || order.showroomBranchId || undefined,
            outletName: order.garageBranch?.name || order.showroomBranch?.name || 'Partner shop',
            riderName: order.checkout.rider.profile?.fullName || 'Rider',
            riderPhone: order.checkout.rider.phone,
            items: order.items.map((item) => ({
              id: item.id,
              sparePartId: item.sparePartId,
              partName: item.partName,
              quantity: item.quantity,
              unitPriceInr: item.unitPriceInr,
              sparePart: item.sparePart,
            })),
          })),
        },
      });
    })
  );

  router.patch(
    '/spares/orders/:id',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'ADMIN'),
    validateRequest({ body: UpdateSpareOrderSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const nextStatus = req.body.status as 'CONFIRMED' | 'DECLINED' | 'FULFILLED';
      const updated = await prisma.$transaction(async (tx) => {
        const order = await tx.sparePartOrder.findUnique({
          where: { id: req.params.id },
          include: { items: true },
        });
        if (!order) throw new AppError(404, 'SPARE_ORDER_NOT_FOUND', 'Stock-hold request not found.');
        assertSpareOrderAccess(req.auth!, order);

        if (order.status === nextStatus) return order;
        const allowed =
          (order.status === SparePartOrderStatus.HOLD_REQUESTED &&
            (nextStatus === 'CONFIRMED' || nextStatus === 'DECLINED')) ||
          (order.status === SparePartOrderStatus.CONFIRMED && nextStatus === 'FULFILLED');
        if (!allowed) {
          throw new AppError(409, 'INVALID_SPARE_ORDER_TRANSITION', 'This stock-hold request cannot move to that status.');
        }
        const changed = await tx.sparePartOrder.updateMany({
          where: { id: order.id, status: order.status },
          data: { status: nextStatus },
        });
        if (changed.count !== 1) {
          throw new AppError(409, 'SPARE_ORDER_CHANGED', 'This request changed in another session; refresh and try again.');
        }
        if (nextStatus === 'DECLINED') {
          for (const item of order.items) {
            await tx.sparePart.update({
              where: { id: item.sparePartId },
              data: { stockQuantity: { increment: item.quantity } },
            });
          }
        }
        return tx.sparePartOrder.findUniqueOrThrow({
          where: { id: order.id },
          include: { items: true },
        });
      });
      res.json({ success: true, data: { order: updated } });
    })
  );

  router.post(
    '/spares/:id/questions',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const question = z.string().min(4).max(300).parse(req.body.question);
      const part = await prisma.sparePart.findFirst({
        where: { id: req.params.id, isActive: true, stockQuantity: { gt: 0 } },
      });
      if (!part) throw new AppError(404, 'SPARE_NOT_FOUND', 'Spare part not found.');

      const q = await prisma.sparePartQuestion.create({
        data: { sparePartId: part.id, userId: req.auth!.sub, question },
      });
      res.status(201).json({ success: true, data: { question: q } });
    })
  );

  return router;
}
