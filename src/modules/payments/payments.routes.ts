import {
  PaymentPurpose,
  Payment,
  PaymentStatus,
  Prisma,
  PrismaClient,
  RefundStatus,
  SosStatus,
  SubscriptionOwnerType,
  SubscriptionStatus,
} from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AccessTokenClaims, assertBranchAccess, AuthedRequest, requireAuth } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { env } from '../../config/env';
import { validateRequest } from '../../common/validate';
import {
  createRazorpayOrder,
  fetchRazorpayPayment,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
} from '../../integrations/razorpay.service';

const CreateOrderSchema = z.object({
  purpose: z.nativeEnum(PaymentPurpose),
  referenceId: z.string().min(2).max(100),
  planCode: z.string().trim().min(1).max(100).optional(),
  idempotencyKey: z.string().min(8).max(100),
});

const VerifyPaymentSchema = z.object({
  paymentId: z.string().uuid(),
  razorpayOrderId: z.string(),
  razorpayPaymentId: z.string(),
  razorpaySignature: z.string(),
});

function paymentTestModeEnabled(): boolean {
  return env.PAYMENT_TEST_MODE === 'true';
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function authorizeSubscriptionTarget(
  prisma: PrismaClient,
  auth: AccessTokenClaims,
  ownerType: SubscriptionOwnerType,
  referenceId: string
): Promise<void> {
  if (!UUID_PATTERN.test(referenceId)) {
    throw new AppError(400, 'INVALID_SUBSCRIPTION_TARGET', 'A valid branch or supervisor ID is required.');
  }

  if (ownerType === SubscriptionOwnerType.GARAGE_BRANCH) {
    assertBranchAccess(auth, 'GARAGE', referenceId);
    const branch = await prisma.garageBranch.findFirst({
      where: { id: referenceId, deletedAt: null },
      select: { id: true },
    });
    if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Garage branch not found.');
    return;
  }

  if (auth.role !== 'ADMIN' && auth.role !== 'MANAGER') {
    throw new AppError(403, 'FORBIDDEN_ROLE', 'Only a showroom manager can purchase showroom subscriptions.');
  }

  if (ownerType === SubscriptionOwnerType.SHOWROOM_BRANCH) {
    assertBranchAccess(auth, 'SHOWROOM', referenceId);
    const branch = await prisma.showroomBranch.findFirst({
      where: { id: referenceId, deletedAt: null },
      select: { id: true },
    });
    if (!branch) throw new AppError(404, 'BRANCH_NOT_FOUND', 'Showroom branch not found.');
    return;
  }

  const supervisor = await prisma.showroomSupervisor.findFirst({
    where: { id: referenceId, deletedAt: null, isExtraSeat: true },
    include: { showroomBranch: { select: { id: true, deletedAt: true } } },
  });
  if (!supervisor || supervisor.showroomBranch.deletedAt) {
    throw new AppError(404, 'EXTRA_SUPERVISOR_NOT_FOUND', 'An active extra supervisor seat is required.');
  }
  assertBranchAccess(auth, 'SHOWROOM', supervisor.showroomBranch.id);
}

async function activateSubscriptionForPayment(tx: Prisma.TransactionClient, payment: Payment): Promise<void> {
  if (!payment.subscriptionPlanCode) {
    throw new AppError(409, 'SUBSCRIPTION_PLAN_MISSING', 'The payment is not linked to a subscription plan.');
  }

  const plan = await tx.subscriptionPlan.findUnique({ where: { code: payment.subscriptionPlanCode } });
  if (!plan) throw new AppError(409, 'SUBSCRIPTION_PLAN_UNAVAILABLE', 'The purchased subscription plan no longer exists.');

  if (plan.ownerType === SubscriptionOwnerType.GARAGE_BRANCH) {
    const branch = await tx.garageBranch.findFirst({
      where: { id: payment.referenceId, deletedAt: null },
      select: { id: true },
    });
    if (!branch) throw new AppError(409, 'SUBSCRIPTION_TARGET_UNAVAILABLE', 'The garage branch is no longer available.');
  } else if (plan.ownerType === SubscriptionOwnerType.SHOWROOM_BRANCH) {
    const branch = await tx.showroomBranch.findFirst({
      where: { id: payment.referenceId, deletedAt: null },
      select: { id: true },
    });
    if (!branch) throw new AppError(409, 'SUBSCRIPTION_TARGET_UNAVAILABLE', 'The showroom branch is no longer available.');
  } else {
    const supervisor = await tx.showroomSupervisor.findFirst({
      where: { id: payment.referenceId, deletedAt: null, isExtraSeat: true },
      select: { id: true },
    });
    if (!supervisor) {
      throw new AppError(409, 'SUBSCRIPTION_TARGET_UNAVAILABLE', 'The extra supervisor seat is no longer available.');
    }
  }

  const ownerFilter =
    plan.ownerType === SubscriptionOwnerType.GARAGE_BRANCH
      ? { garageBranchId: payment.referenceId }
      : plan.ownerType === SubscriptionOwnerType.SHOWROOM_BRANCH
        ? { showroomBranchId: payment.referenceId }
        : { extraSupervisorId: payment.referenceId };
  const current = await tx.subscription.findFirst({
    where: {
      ownerType: plan.ownerType,
      ...ownerFilter,
      status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.EXPIRING_SOON] },
    },
    orderBy: { renewalDate: 'desc' },
  });
  const now = new Date();
  const canExtend = current?.planId === plan.id && current.renewalDate > now;
  const renewalDate = new Date(
    (canExtend ? current.renewalDate : now).getTime() +
      (plan.cadence === 'YEARLY' ? 365 : 30) * 24 * 60 * 60 * 1000
  );

  if (current && !canExtend) {
    await tx.subscription.update({
      where: { id: current.id },
      data: { status: SubscriptionStatus.EXPIRED },
    });
  }

  const subscription = canExtend
    ? await tx.subscription.update({
        where: { id: current.id },
        data: { status: SubscriptionStatus.ACTIVE, renewalDate },
      })
    : await tx.subscription.create({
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
      subscriptionId: subscription.id,
      invoiceCode: `SUB-${payment.id}`,
      amountInr: payment.amountInr,
      status: 'PAID',
      paidAt: now,
    },
  });
}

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
      if (req.body.purpose === PaymentPurpose.SUBSCRIPTION && !req.body.planCode) {
        throw new AppError(400, 'PLAN_REQUIRED', 'planCode is required for subscriptions.');
      }
      if (req.body.purpose !== PaymentPurpose.SUBSCRIPTION && req.body.planCode) {
        throw new AppError(400, 'PLAN_NOT_ALLOWED', 'planCode is only valid for subscription payments.');
      }

      const existing = await prisma.payment.findUnique({ where: { idempotencyKey: req.body.idempotencyKey } });
      if (existing) {
        if (
          existing.userId !== req.auth!.sub ||
          existing.purpose !== req.body.purpose ||
          existing.referenceId !== req.body.referenceId ||
          (req.body.purpose === PaymentPurpose.SUBSCRIPTION &&
            existing.subscriptionPlanCode !== req.body.planCode)
        ) {
          throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This payment idempotency key belongs to a different request.');
        }

        if (paymentTestModeEnabled()) {
          const testOrderId = existing.razorpayOrderId || `test_order_${existing.id}`;
          const testPaymentId = existing.razorpayPaymentId || `test_payment_${existing.id}`;
          const testCaptured =
            existing.status === PaymentStatus.CAPTURED
              ? existing
              : await prisma.$transaction(async (tx) => {
                  const captured = await tx.payment.update({
                    where: { id: existing.id },
                    data: {
                      razorpayOrderId: testOrderId,
                      razorpayPaymentId: testPaymentId,
                      status: PaymentStatus.CAPTURED,
                      attempts: { create: { status: PaymentStatus.CAPTURED } },
                    },
                  });
                  if (captured.purpose === PaymentPurpose.SUBSCRIPTION) {
                    await activateSubscriptionForPayment(tx, captured);
                  }
                  return captured;
                });
          res.json({
            success: true,
            data: {
              payment: testCaptured,
              razorpayOrder: {
                orderId: testOrderId,
                amountPaise: existing.amountInr * 100,
                currency: existing.currency,
                keyId: 'test_mode',
              },
            },
          });
          return;
        }

        const razorpayOrder =
          existing.razorpayOrderId && env.RAZORPAY_KEY_ID
            ? {
                orderId: existing.razorpayOrderId,
                amountPaise: existing.amountInr * 100,
                currency: existing.currency,
                keyId: env.RAZORPAY_KEY_ID,
              }
            : null;
        if (existing.status !== PaymentStatus.CAPTURED && !razorpayOrder) {
          throw new AppError(503, 'RAZORPAY_UNCONFIGURED', 'Razorpay checkout details are unavailable.');
        }

        res.json({ success: true, data: { payment: existing, razorpayOrder } });
        return;
      }

      if (req.body.purpose === PaymentPurpose.SOS_FEE) {
        const rider = await prisma.riderProfile.findUnique({
          where: { userId: req.auth!.sub },
          select: { id: true },
        });
        if (!rider) throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile required before paying for SOS.');
        const activeSos = await prisma.sosRequest.findFirst({
          where: {
            riderId: rider.id,
            OR: [
              {
                status: {
                  notIn: [
                    SosStatus.REPAIR_COMPLETED,
                    SosStatus.UNABLE_TO_SERVICE,
                    SosStatus.FAILED_NO_GARAGE,
                    SosStatus.CANCELLED,
                  ],
                },
              },
              {
                status: {
                  in: [SosStatus.FAILED_NO_GARAGE, SosStatus.UNABLE_TO_SERVICE, SosStatus.CANCELLED],
                },
                bikeSosFeePaid: true,
                OR: [
                  { sosRefund: { is: { status: { not: RefundStatus.PROCESSED } } } },
                  { sosRefund: { is: null } },
                ],
              },
            ],
          },
          select: { id: true, code: true },
        });
        if (activeSos) {
          throw new AppError(
            409,
            'ACTIVE_SOS_EXISTS',
            `SOS ${activeSos.code} already has an active paid request. Retry it or resolve its refund before paying again.`
          );
        }
      }

      // Compute authoritative amount strictly on backend
      let amountInr = 50;
      if (req.body.purpose === PaymentPurpose.SOS_FEE) {
        const feeSetting = await prisma.systemSetting.findUnique({ where: { key: 'sos.rider_fee_inr' } });
        amountInr = Number(feeSetting?.value || 50);
      } else if (req.body.purpose === PaymentPurpose.SUBSCRIPTION) {
        const plan = await prisma.subscriptionPlan.findUnique({ where: { code: req.body.planCode } });
        if (!plan || !plan.isActive) throw new AppError(404, 'PLAN_NOT_FOUND', 'Subscription plan not found.');
        await authorizeSubscriptionTarget(prisma, req.auth!, plan.ownerType, req.body.referenceId);
        amountInr = plan.priceInr;
      } else if (req.body.purpose === PaymentPurpose.SERVICE_INVOICE) {
        const invoice = await prisma.serviceInvoice.findUnique({ where: { id: req.body.referenceId } });
        if (!invoice) throw new AppError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
        amountInr = invoice.totalInr;
      }

      if (paymentTestModeEnabled()) {
        const payment = await prisma.$transaction(async (tx) => {
          const created = await tx.payment.create({
            data: {
              userId: req.auth!.sub,
              purpose: req.body.purpose,
              referenceId: req.body.referenceId,
              subscriptionPlanCode:
                req.body.purpose === PaymentPurpose.SUBSCRIPTION ? req.body.planCode : null,
              amountInr,
              currency: 'INR',
              razorpayOrderId: `test_order_${req.body.idempotencyKey}`,
              razorpayPaymentId: `test_payment_${req.body.idempotencyKey}`,
              status: PaymentStatus.CAPTURED,
              idempotencyKey: req.body.idempotencyKey,
              attempts: { create: { status: PaymentStatus.CAPTURED } },
            },
          });
          if (created.purpose === PaymentPurpose.SUBSCRIPTION) {
            await activateSubscriptionForPayment(tx, created);
          }
          return created;
        });

        res.status(201).json({
          success: true,
          data: {
            payment,
            razorpayOrder: {
              orderId: payment.razorpayOrderId,
              amountPaise: payment.amountInr * 100,
              currency: payment.currency,
              keyId: 'test_mode',
            },
          },
        });
        return;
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
          subscriptionPlanCode:
            req.body.purpose === PaymentPurpose.SUBSCRIPTION ? req.body.planCode : null,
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
      if (!paymentTestModeEnabled() && (!payment.razorpayOrderId || payment.razorpayOrderId !== req.body.razorpayOrderId)) {
        throw new AppError(400, 'PAYMENT_ORDER_MISMATCH', 'The payment does not match this Razorpay order.');
      }
      if (payment.status === PaymentStatus.CAPTURED) {
        if (!paymentTestModeEnabled() && payment.razorpayPaymentId !== req.body.razorpayPaymentId) {
          throw new AppError(409, 'PAYMENT_ALREADY_CAPTURED', 'A different payment was already captured for this order.');
        }
        res.json({ success: true, data: { payment } });
        return;
      }
      if (payment.purpose === PaymentPurpose.SUBSCRIPTION && !payment.subscriptionPlanCode) {
        throw new AppError(409, 'SUBSCRIPTION_PLAN_MISSING', 'The payment is not linked to a subscription plan.');
      }

      if (paymentTestModeEnabled()) {
        const captured = await prisma.$transaction(async (tx) => {
          const testOrderId = payment.razorpayOrderId || `test_order_${payment.id}`;
          const testPaymentId = req.body.razorpayPaymentId?.startsWith('test_payment_')
            ? req.body.razorpayPaymentId
            : `test_payment_${payment.id}`;
          const updated = await tx.payment.update({
            where: { id: payment.id },
            data: {
              razorpayOrderId: testOrderId,
              razorpayPaymentId: testPaymentId,
              status: PaymentStatus.CAPTURED,
              attempts: { create: { status: PaymentStatus.CAPTURED } },
            },
          });
          if (payment.purpose === PaymentPurpose.SUBSCRIPTION) {
            await activateSubscriptionForPayment(tx, updated);
          }
          return updated;
        });
        res.json({ success: true, data: { payment: captured } });
        return;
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

      const gatewayPayment = await fetchRazorpayPayment(req.body.razorpayPaymentId);
      if (gatewayPayment.order_id !== payment.razorpayOrderId) {
        throw new AppError(400, 'PAYMENT_ORDER_MISMATCH', 'Razorpay payment belongs to a different order.');
      }
      if (gatewayPayment.amount !== payment.amountInr * 100 || gatewayPayment.currency !== payment.currency) {
        throw new AppError(400, 'PAYMENT_AMOUNT_MISMATCH', 'Razorpay payment amount does not match the stored order.');
      }
      if (gatewayPayment.status !== 'captured') {
        throw new AppError(409, 'PAYMENT_NOT_CAPTURED', 'Razorpay has not captured this payment yet.');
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

        if (payment.purpose === PaymentPurpose.SUBSCRIPTION) await activateSubscriptionForPayment(tx, payment);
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

        const gatewayPayment = req.body?.payload?.payment?.entity;
        const orderId = gatewayPayment?.order_id;
        const rzpPaymentId = gatewayPayment?.id;
        if (eventType === 'payment.captured' && orderId && rzpPaymentId) {
          const payment = await tx.payment.findUnique({ where: { razorpayOrderId: String(orderId) } });
          if (
            payment &&
            gatewayPayment.amount === payment.amountInr * 100 &&
            gatewayPayment.currency === payment.currency
          ) {
            if (
              payment.status !== PaymentStatus.CAPTURED ||
              payment.razorpayPaymentId !== String(rzpPaymentId)
            ) {
              await tx.payment.update({
                where: { id: payment.id },
                data: {
                  status: PaymentStatus.CAPTURED,
                  razorpayPaymentId: String(rzpPaymentId),
                  attempts: { create: { status: PaymentStatus.CAPTURED } },
                },
              });
            }
            if (payment.purpose === PaymentPurpose.SUBSCRIPTION && payment.subscriptionPlanCode) {
              const invoice = await tx.subscriptionTransaction.findUnique({
                where: { invoiceCode: `SUB-${payment.id}` },
                select: { id: true },
              });
              if (!invoice) await activateSubscriptionForPayment(tx, payment);
            }
          }
        } else if (eventType === 'refund.processed' || eventType === 'refund.failed') {
          const refundEntity = req.body?.payload?.refund?.entity;
          const rzpRefundId = refundEntity?.id;
          if (rzpRefundId) {
            const refundStatus =
              eventType === 'refund.processed' ? RefundStatus.PROCESSED : RefundStatus.FAILED;
            let transactions = await tx.refundTransaction.findMany({
              where: { razorpayRefundId: String(rzpRefundId) },
              include: { refund: { include: { payment: true } } },
            });
            if (transactions.length === 0 && refundEntity?.notes?.refundCode) {
              const candidate = await tx.refund.findUnique({
                where: { code: String(refundEntity.notes.refundCode) },
                include: { payment: true },
              });
              const amountPaise = Number(refundEntity.amount);
              if (
                candidate &&
                (candidate.status === RefundStatus.APPROVED || candidate.status === RefundStatus.FAILED) &&
                amountPaise === candidate.amountInr * 100 &&
                candidate.payment?.razorpayPaymentId === String(refundEntity.payment_id || '')
              ) {
                const transaction = await tx.refundTransaction.create({
                  data: {
                    refundId: candidate.id,
                    razorpayRefundId: String(rzpRefundId),
                    status: refundStatus,
                    amountInr: candidate.amountInr,
                    processedAt: eventType === 'refund.processed' ? new Date() : undefined,
                  },
                  include: { refund: { include: { payment: true } } },
                });
                transactions = [transaction];
              }
            }
            await tx.refundTransaction.updateMany({
              where: { razorpayRefundId: String(rzpRefundId) },
              data: {
                status: refundStatus,
                processedAt: eventType === 'refund.processed' ? new Date() : undefined,
              },
            });
            for (const transaction of transactions) {
              await tx.refund.update({
                where: { id: transaction.refundId },
                data: {
                  status: refundStatus,
                  failureReason:
                    eventType === 'refund.failed'
                      ? String(req.body?.payload?.refund?.entity?.failure_reason || 'Razorpay refund failed.')
                      : null,
                },
              });
              await tx.sosRefund.updateMany({
                where: { refundId: transaction.refundId },
                data: { status: refundStatus },
              });
              if (
                eventType === 'refund.processed' &&
                transaction.refund.payment &&
                transaction.refund.amountInr >= transaction.refund.payment.amountInr
              ) {
                await tx.payment.update({
                  where: { id: transaction.refund.payment.id },
                  data: { status: PaymentStatus.REFUNDED },
                });
              }
            }
          }
        }
      });

      res.json({ success: true, data: { processed: true } });
    })
  );

  return router;
}
