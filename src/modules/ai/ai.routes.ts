import { ComplaintStatus, PrismaClient, RefundStatus, SosStatus } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';
import { runAdminAssistantSummary, runBikeDoctorDiagnosis } from '../../integrations/ai.service';
import {
  createPresignedReadUrl,
  createPresignedUploadUrl,
  deleteOwnedMarketplaceUpload,
} from '../../integrations/r2.service';

const PresignUploadSchema = z.object({
  folder: z.string().min(2).max(40),
  mimeType: z.string().min(3).max(60),
  sizeBytes: z.number().int().positive(),
});

const DeleteMarketplaceUploadSchema = z.object({
  objectKey: z.string().min(8).max(300),
});

const BikeDoctorSchema = z.object({
  vehicleBrand: z.string().min(1).max(60).default('Two-Wheeler'),
  vehicleModel: z.string().min(1).max(60).default('Scooter / Bike'),
  odometerKm: z.number().int().min(0).default(10000),
  symptomText: z.string().min(3).max(1200),
  imageBase64: z.string().max(7_000_000).optional(),
  imageMimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']).optional(),
});

const AdminAssistantSchema = z.object({
  question: z.string().min(3).max(800),
});

export function createAiAndUploadsRouter(prisma: PrismaClient): {
  uploadsRouter: Router;
  aiRouter: Router;
} {
  const uploadsRouter = Router();
  const aiRouter = Router();

  uploadsRouter.post(
    '/presign',
    requireAuth,
    validateRequest({ body: PresignUploadSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const result = await createPresignedUploadUrl({
        folder: req.body.folder,
        mimeType: req.body.mimeType,
        sizeBytes: req.body.sizeBytes,
        ownerId: req.auth!.sub,
      });
      res.json({ success: true, data: result });
    })
  );

  uploadsRouter.get(
    '/read-url',
    requireAuth,
    asyncHandler(async (req, res) => {
      const key = z.string().min(8).parse(req.query.key);
      const url = await createPresignedReadUrl(key);
      res.json({ success: true, data: { url } });
    })
  );

  uploadsRouter.delete(
    '/marketplace-object',
    requireAuth,
    validateRequest({ body: DeleteMarketplaceUploadSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      await deleteOwnedMarketplaceUpload(req.body.objectKey, req.auth!.sub);
      res.json({ success: true, data: { deleted: true } });
    })
  );

  aiRouter.post(
    '/bike-doctor/diagnose',
    requireAuth,
    requireRole('RIDER', 'ADMIN'),
    validateRequest({ body: BikeDoctorSchema }),
    asyncHandler(async (req, res) => {
      const b = req.body as z.infer<typeof BikeDoctorSchema>;
      if ((b.imageBase64 && !b.imageMimeType) || (!b.imageBase64 && b.imageMimeType)) {
        throw new AppError(400, 'INVALID_IMAGE_PAYLOAD', 'Provide both imageBase64 and imageMimeType.');
      }
      const diagnosis = await runBikeDoctorDiagnosis(b);
      res.json({ success: true, data: { diagnosis } });
    })
  );

  aiRouter.post(
    '/admin-assistant/query',
    requireAuth,
    requireRole('ADMIN'),
    validateRequest({ body: AdminAssistantSchema }),
    asyncHandler(async (req, res) => {
      const [
        totalRiders,
        verifiedGarages,
        pendingGarages,
        verifiedShowrooms,
        activeSosCount,
        failedSosCount,
        pendingRefunds,
        openComplaints,
        activeBookings,
      ] = await Promise.all([
        prisma.riderProfile.count(),
        prisma.garageBranch.count({ where: { isVerified: true, deletedAt: null } }),
        prisma.garageBranch.count({ where: { verificationStatus: 'PENDING', deletedAt: null } }),
        prisma.showroomBranch.count({ where: { isVerified: true, deletedAt: null } }),
        prisma.sosRequest.count({
          where: { status: { notIn: [SosStatus.REPAIR_COMPLETED, SosStatus.FAILED_NO_GARAGE, SosStatus.CANCELLED] } },
        }),
        prisma.sosRequest.count({ where: { status: SosStatus.FAILED_NO_GARAGE } }),
        prisma.refund.count({ where: { status: RefundStatus.INITIATED } }),
        prisma.complaint.count({ where: { status: { in: [ComplaintStatus.NEW, ComplaintStatus.OPEN, ComplaintStatus.INVESTIGATING] } } }),
        prisma.serviceBooking.count({ where: { status: { notIn: ['COMPLETED', 'CANCELLED', 'DECLINED'] } } }),
      ]);

      const result = await runAdminAssistantSummary({
        question: req.body.question,
        operationalSnapshot: {
          city: 'Hyderabad',
          totalRiders,
          verifiedGarages,
          pendingGarages,
          verifiedShowrooms,
          activeSosCount,
          failedSosCount,
          pendingRefunds,
          openComplaints,
          activeBookings,
        },
      });
      res.json({ success: true, data: { assistant: result } });
    })
  );

  return { uploadsRouter, aiRouter };
}
