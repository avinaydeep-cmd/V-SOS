import { ComplaintStatus, PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth, requireRole } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';
import { socketGateway } from '../../realtime/socket.gateway';

const CreateComplaintSchema = z.object({
  garageBranchId: z.string().uuid().optional(),
  showroomBranchId: z.string().uuid().optional(),
  category: z.string().min(2).max(80),
  description: z.string().min(5).max(800),
  evidenceKeys: z
    .array(
      z.object({
        r2ObjectKey: z.string().min(5),
        mimeType: z.string().min(3),
      })
    )
    .default([]),
});

const DeviceTokenSchema = z.object({
  token: z.string().min(10).max(500),
  platform: z.enum(['android', 'web']).default('android'),
});

const CreateTicketSchema = z.object({
  subject: z.string().min(3).max(160),
  body: z.string().min(3).max(1000),
});

const TicketMessageSchema = z.object({
  body: z.string().min(1).max(1000),
});

export function createCxRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.get(
    '/complaints',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const auth = req.auth!;
      const complaints = await prisma.complaint.findMany({
        where:
          auth.role === 'ADMIN'
            ? {}
            : auth.role === 'RIDER'
              ? { rider: { userId: auth.sub } }
              : auth.role === 'GARAGE'
                ? { garageBranchId: { in: auth.garageBranchIds } }
                : { showroomBranchId: { in: auth.showroomBranchIds } },
        include: {
          rider: { include: { user: { include: { profile: true } } } },
          garageBranch: { select: { id: true, name: true, area: true } },
          showroomBranch: { select: { id: true, name: true, area: true } },
          evidence: true,
          resolutions: { orderBy: { createdAt: 'desc' } },
        },
        orderBy: { createdAt: 'desc' },
      });
      res.json({ success: true, data: { complaints } });
    })
  );

  router.post(
    '/complaints',
    requireAuth,
    requireRole('RIDER'),
    validateRequest({ body: CreateComplaintSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const b = req.body as z.infer<typeof CreateComplaintSchema>;
      if (!b.garageBranchId && !b.showroomBranchId) {
        throw new AppError(400, 'OUTLET_REQUIRED', 'Specify garageBranchId or showroomBranchId.');
      }

      const rider = await prisma.riderProfile.findUnique({ where: { userId: req.auth!.sub } });
      if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile required.');

      const complaint = await prisma.$transaction(async (tx) => {
        const created = await tx.complaint.create({
          data: {
            code: `CMP-${Math.floor(10000 + Math.random() * 89999)}`,
            riderId: rider.id,
            garageBranchId: b.garageBranchId,
            showroomBranchId: b.showroomBranchId,
            category: b.category,
            description: b.description,
            status: ComplaintStatus.NEW,
            freeReworkDue: true,
            evidence:
              b.evidenceKeys.length > 0
                ? { createMany: { data: b.evidenceKeys } }
                : undefined,
          },
          include: { evidence: true },
        });

        if (b.garageBranchId) {
          const branch = await tx.garageBranch.findUnique({
            where: { id: b.garageBranchId },
            select: { garageId: true },
          });
          if (branch) {
            const updatedGarage = await tx.garage.update({
              where: { id: branch.garageId },
              data: { complaintsCount: { increment: 1 } },
            });
            if (updatedGarage.complaintsCount >= 3 && !updatedGarage.qualityFlagged) {
              await tx.garage.update({
                where: { id: branch.garageId },
                data: { qualityFlagged: true },
              });
            }
          }
        }

        return created;
      });

      socketGateway.emitToRole('ADMIN', 'complaint:created', {
        complaintId: complaint.id,
        code: complaint.code,
        category: complaint.category,
      });

      res.status(201).json({ success: true, data: { complaint } });
    })
  );

  router.post(
    '/complaints/:id/respond',
    requireAuth,
    requireRole('GARAGE', 'MANAGER', 'SUPERVISOR'),
    asyncHandler(async (req: AuthedRequest, res) => {
      const responseText = z.string().min(3).max(600).parse(req.body.partnerResponse);
      const complaint = await prisma.complaint.findUnique({ where: { id: req.params.id } });
      if (!complaint) throw new AppError(404, 'COMPLAINT_NOT_FOUND', 'Complaint not found.');

      const auth = req.auth!;
      const allowedGarage =
        auth.role === 'GARAGE' &&
        complaint.garageBranchId &&
        auth.garageBranchIds.includes(complaint.garageBranchId);
      const allowedShowroom =
        (auth.role === 'MANAGER' || auth.role === 'SUPERVISOR') &&
        complaint.showroomBranchId &&
        auth.showroomBranchIds.includes(complaint.showroomBranchId);

      if (!allowedGarage && !allowedShowroom) {
        throw new AppError(403, 'FORBIDDEN_COMPLAINT_RESPONSE', 'Not authorized for this outlet complaint.');
      }

      const resolution = await prisma.$transaction(async (tx) => {
        await tx.complaint.update({
          where: { id: complaint.id },
          data: { status: ComplaintStatus.INVESTIGATING },
        });
        return tx.complaintResolution.create({
          data: {
            complaintId: complaint.id,
            partnerResponse: responseText,
            finalStatus: ComplaintStatus.INVESTIGATING,
            resolvedById: auth.sub,
          },
        });
      });

      res.status(201).json({ success: true, data: { resolution } });
    })
  );

  router.get(
    '/notifications',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const notifications = await prisma.notification.findMany({
        where: { userId: req.auth!.sub },
        orderBy: { createdAt: 'desc' },
        take: 60,
      });
      res.json({ success: true, data: { notifications } });
    })
  );

  router.patch(
    '/notifications/:id/read',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await prisma.notification.updateMany({
        where: { id: req.params.id, userId: req.auth!.sub },
        data: { isRead: true },
      });
      res.json({ success: true, data: { read: true } });
    })
  );

  router.post(
    '/notifications/read-all',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await prisma.notification.updateMany({
        where: { userId: req.auth!.sub, isRead: false },
        data: { isRead: true },
      });
      res.json({ success: true, data: { readAll: true } });
    })
  );

  router.post(
    '/device-tokens',
    requireAuth,
    validateRequest({ body: DeviceTokenSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const tokenRecord = await prisma.deviceToken.upsert({
        where: { token: req.body.token },
        update: { userId: req.auth!.sub, platform: req.body.platform, isActive: true },
        create: { userId: req.auth!.sub, token: req.body.token, platform: req.body.platform, isActive: true },
      });
      res.status(201).json({ success: true, data: { deviceTokenId: tokenRecord.id } });
    })
  );

  router.delete(
    '/device-tokens',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const token = z.string().min(10).parse(req.body?.token);
      await prisma.deviceToken.updateMany({
        where: { userId: req.auth!.sub, token },
        data: { isActive: false },
      });
      res.json({ success: true, data: { deactivated: true } });
    })
  );

  router.get(
    '/support-tickets',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const tickets = await prisma.supportTicket.findMany({
        where: req.auth!.role === 'ADMIN' ? {} : { userId: req.auth!.sub },
        include: { messages: { orderBy: { createdAt: 'asc' } } },
        orderBy: { updatedAt: 'desc' },
      });
      res.json({ success: true, data: { tickets } });
    })
  );

  router.post(
    '/support-tickets',
    requireAuth,
    validateRequest({ body: CreateTicketSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const ticket = await prisma.supportTicket.create({
        data: {
          code: `TKT-${Math.floor(10000 + Math.random() * 89999)}`,
          userId: req.auth!.sub,
          subject: req.body.subject,
          messages: {
            create: {
              senderRole: req.auth!.role,
              body: req.body.body,
            },
          },
        },
        include: { messages: true },
      });
      res.status(201).json({ success: true, data: { ticket } });
    })
  );

  router.post(
    '/support-tickets/:id/messages',
    requireAuth,
    validateRequest({ body: TicketMessageSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const ticket = await prisma.supportTicket.findUnique({ where: { id: req.params.id } });
      if (!ticket) throw new AppError(404, 'TICKET_NOT_FOUND', 'Support ticket not found.');
      if (req.auth!.role !== 'ADMIN' && ticket.userId !== req.auth!.sub) {
        throw new AppError(403, 'FORBIDDEN_TICKET', 'Unauthorized ticket access.');
      }
      const message = await prisma.supportMessage.create({
        data: {
          ticketId: ticket.id,
          senderRole: req.auth!.role,
          body: req.body.body,
        },
      });
      res.status(201).json({ success: true, data: { message } });
    })
  );

  return router;
}
