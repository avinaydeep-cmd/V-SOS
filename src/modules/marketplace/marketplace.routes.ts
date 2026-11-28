import { ListingCondition, ListingModerationStatus, PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';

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
  imageKeys: z.array(z.string()).default([]),
});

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
        include: { seller: true, category: true, images: true },
        orderBy: { createdAt: 'desc' },
      });
      res.json({ success: true, data: { listings } });
    })
  );

  router.post(
    '/listings',
    requireAuth,
    validateRequest({ body: CreateListingSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const b = req.body as z.infer<typeof CreateListingSchema>;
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
        include: { images: true, category: true },
      });

      res.status(201).json({ success: true, data: { listing } });
    })
  );

  router.get(
    '/spares',
    asyncHandler(async (req, res) => {
      const brand = typeof req.query.brand === 'string' ? req.query.brand : undefined;
      const spares = await prisma.sparePart.findMany({
        where: brand ? { brand: { equals: brand, mode: 'insensitive' } } : {},
        include: { seller: true, questions: { include: { answers: true } } },
        orderBy: { createdAt: 'desc' },
      });
      res.json({ success: true, data: { spares } });
    })
  );

  router.post(
    '/spares/:id/questions',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const question = z.string().min(4).max(300).parse(req.body.question);
      const part = await prisma.sparePart.findUnique({ where: { id: req.params.id } });
      if (!part) throw new AppError(404, 'SPARE_NOT_FOUND', 'Spare part not found.');

      const q = await prisma.sparePartQuestion.create({
        data: { sparePartId: part.id, userId: req.auth!.sub, question },
      });
      res.status(201).json({ success: true, data: { question: q } });
    })
  );

  return router;
}
