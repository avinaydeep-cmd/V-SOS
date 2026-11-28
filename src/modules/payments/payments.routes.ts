import {
  PaymentPurpose,
  PaymentStatus,
  PrismaClient,
  RefundStatus,
  SubscriptionOwnerType,
  SubscriptionStatus,
} from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { validateRequest } from '../../common/validate';
import {
  createRazorpayOrder,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
} from '../../integrations/razorpay.service';

const CreateOrderSchema = z.object({
  purpose: z.nativeEnum(PaymentPurpose),
  referenceId: z.string().min(2).max(100),
  planCode: z.string().optional(),
  idempotencyKey: z.string().min(8).max(100),
});

const VerifyPaymentSchema = z.object({
  paymentId: z.string().uuid(),
  razorpayOrderId: z.string(),
  razorpayPaymentId: z.string(),
  razorpaySignature: z.string(),
});

export function createPaymentsRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.get(
    '/subscriptions/plans',
    asyncHandler(async (_req, res) => {
      const plans = await prisma.subscriptionPlan.findMany({
        where: { isActive: true },
        orderBy: [{ ownerType: 'asc' }, { priceInr: 'asc' }],
      });
      res.json({ success: true, data: { plans } });
    })
  );

  router.post(
    '/orders',
    requireAuth,
    validateRequest({ body: CreateOrderSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const existing = await prisma.payment.findUnique({ where: { idempotencyKey: req.body.idempotencyKey } });
      if (existing) {
        res.json({ success: true, data: { payment: existing } });
        return;
      }

      // Compute authoritative amount strictly on backend
      let amountInr = 50;
      if (req.body.purpose === PaymentPurpose.SOS_FEE) {
        const feeSetting = await prisma.systemSetting.findUnique({ where: { key: 'sos.rider_fee_inr' } });
        amountInr = Number(feeSetting?.value || 50);
      } else if (req.body.purpose === PaymentPurpose.SUBSCRIPTION) {
        if (!req.body.planCode) throw new AppError(400, 'PLAN_REQUIRED', 'planCode is required for subscriptions.');
        const plan = await prisma.subscriptionPlan.findUnique({ where: { code: req.body.planCode } });
        if (!plan || !plan.isActive) throw new AppError(404, 'PLAN_NOT_FOUND', 'Subscription plan not found.');
        amountInr = plan.priceInr;
      } else if (req.body.purpose === PaymentPurpose.SERVICE_INVOICE) {
        const invoice = await prisma.serviceInvoice.findUnique({ where: { id: req.body.referenceId } });
        if (!invoice) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
        amountInr = invoice.totalInr;
      }

      const rzpOrder = await createRazorpayOrder({
        amountInr,
        receipt: req.body.idempotencyKey.slice(0, 40),
        notes: { purpose: req.body.purpose, referenceId: req.body.referenceId },
      });

      const payment = await prisma.payment.create({
        data: {
          userId: req.auth!.sub,
          purpose: req.body.purpose,
          referenceId: req.body.referenceId,
          amountInr,
          razorpayOrderId: rzpOrder.orderId,
          status: PaymentStatus.CREATED,
          idempotencyKey: req.body.idempotencyKey,
        },
      });

      res.status(201).json({
        success: true,
        data: { payment, razorpayOrder: rzpOrder },
      });
    })
  );

  router.post(
    '/verify',
    requireAuth,
    validateRequest({ body: VerifyPaymentSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const payment = await prisma.payment.findUnique({ where: { id: req.body.paymentId } });
      if (!payment || payment.userId !== req.auth!.sub) {
        throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment record not found.');
      }

      const valid = verifyRazorpayPaymentSignature({
        orderId: req.body.razorpayOrderId,
        paymentId: req.body.razorpayPaymentId,
        signature: req.body.razorpaySignature,
      });

      if (!valid) {
        await prisma.payment.update({
          where: { id: payment.id },
          data: {
            status: PaymentStatus.FAILED,
            attempts: { create: { status: PaymentStatus.FAILED, errorDesc: 'Invalid Razorpay signature' } },
          },
        });
        throw new AppError(400, 'INVALID_PAYMENT_SIGNATURE', 'Payment verification failed.');
      }

      const captured = await prisma.$transaction(async (tx) => {
        const updated = await tx.payment.update({
          where: { id: payment.id },
          data: {
            razorpayPaymentId: req.body.razorpayPaymentId,
            status: PaymentStatus.CAPTURED,
            attempts: { create: { status: PaymentStatus.CAPTURED } },
          },
        });

        if (payment.purpose === PaymentPurpose.SUBSCRIPTION) {
          const plan = await tx.subscriptionPlan.findFirst({ where: { priceInr: payment.amountInr } });
          if (plan) {
            const renewalDate = new Date(
              Date.now() + (plan.cadence === 'YEARLY' ? 365 : 30) * 24 * 60 * 60 * 1000
            );
            const sub = await tx.subscription.create({
              data: {
                planId: plan.id,
                ownerType: plan.ownerType,
                garageBranchId: plan.ownerType === SubscriptionOwnerType.GARAGE_BRANCH ? payment.referenceId : null,
                showroomBranchId: plan.ownerType === SubscriptionOwnerType.SHOWROOM_BRANCH ? payment.referenceId : null,
                extraSupervisorId:
                  plan.ownerType === SubscriptionOwnerType.EXTRA_SUPERVISOR ? payment.referenceId : null,
                status: SubscriptionStatus.ACTIVE,
                renewalDate,
              },
            });
            await tx.subscriptionTransaction.create({
              data: {
                subscriptionId: sub.id,
                invoiceCode: `SUB-${Date.now().toString().slice(-6)}`,
                amountInr: payment.amountInr,
                status: 'PAID',
                paidAt: new Date(),
              },
            });
          }
        }
        return updated;
      });

      res.json({ success: true, data: { payment: captured } });
    })
  );

  // Idempotent Razorpay Webhook
  router.post(
    '/webhooks/razorpay',
    asyncHandler(async (req, res) => {
      const sig = String(req.headers['x-razorpay-signature'] || '');
      const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody || JSON.stringify(req.body);
      if (!verifyRazorpayWebhookSignature(rawBody, sig)) {
        throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid Razorpay webhook signature.');
      }

      const eventId = String(req.headers['x-razorpay-event-id'] || req.body?.payload?.payment?.entity?.id || '');
      const eventType = String(req.body?.event || 'unknown');
      if (!eventId) {
        throw new AppError(400, 'MISSING_EVENT_ID', 'Webhook event identifier missing.');
      }

      // Deduplicate webhook replay
      const existingEvent = await prisma.paymentWebhook.findUnique({ where: { razorpayEventId: eventId } });
      if (existingEvent) {
        res.json({ success: true, data: { duplicate: true } });
        return;
      }

      await prisma.$transaction(async (tx) => {
        await tx.paymentWebhook.create({
          data: { razorpayEventId: eventId, eventType, payload: req.body },
        });

        const orderId = req.body?.payload?.payment?.entity?.order_id;
        const rzpPaymentId = req.body?.payload?.payment?.entity?.id;
        if (eventType === 'payment.captured' && orderId) {
          await tx.payment.updateMany({
            where: { razorpayOrderId: orderId },
            data: { status: PaymentStatus.CAPTURED, razorpayPaymentId: rzpPaymentId },
          });
        } else if (eventType === 'refund.processed') {
          const rzpRefundId = req.body?.payload?.refund?.entity?.id;
          if (rzpRefundId) {
            await tx.refundTransaction.updateMany({
              where: { razorpayRefundId: rzpRefundId },
              data: { status: RefundStatus.PROCESSED, processedAt: new Date() },
            });
          }
        }
      });

      res.json({ success: true, data: { processed: true } });
    })
  );

  return router;
}
