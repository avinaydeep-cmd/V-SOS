import crypto from 'crypto';
import Razorpay from 'razorpay';
import { env } from '../config/env';
import { AppError } from '../common/errors';

let razorpayClient: Razorpay | null = null;

function getRazorpayClient(): Razorpay {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw new AppError(503, 'RAZORPAY_UNCONFIGURED', 'Razorpay credentials are not configured.');
  }
  if (!razorpayClient) {
    razorpayClient = new Razorpay({
      key_id: env.RAZORPAY_KEY_ID,
      key_secret: env.RAZORPAY_KEY_SECRET,
    });
  }
  return razorpayClient;
}

export async function createRazorpayOrder(params: {
  amountInr: number;
  receipt: string;
  notes?: Record<string, string>;
}) {
  const client = getRazorpayClient();
  const order = await client.orders.create({
    amount: Math.round(params.amountInr * 100), // paise
    currency: 'INR',
    receipt: params.receipt,
    notes: params.notes,
  });
  return {
    orderId: order.id,
    amountPaise: order.amount,
    currency: order.currency,
    keyId: env.RAZORPAY_KEY_ID,
  };
}

export async function fetchRazorpayPayment(paymentId: string) {
  const client = getRazorpayClient();
  return client.payments.fetch(paymentId);
}

export function verifyRazorpayPaymentSignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
}): boolean {
  if (!env.RAZORPAY_KEY_SECRET) {
    throw new AppError(503, 'RAZORPAY_UNCONFIGURED', 'Razorpay key secret is not configured.');
  }
  const expected = crypto
    .createHmac('sha256', env.RAZORPAY_KEY_SECRET)
    .update(`${params.orderId}|${params.paymentId}`)
    .digest('hex');

  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(params.signature, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyRazorpayWebhookSignature(rawBody: Buffer | string, signatureHeader: string): boolean {
  if (!env.RAZORPAY_WEBHOOK_SECRET) {
    throw new AppError(503, 'RAZORPAY_WEBHOOK_UNCONFIGURED', 'Razorpay webhook secret is not configured.');
  }
  const expected = crypto
    .createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex');

  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signatureHeader.trim(), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function issueRazorpayRefund(razorpayPaymentId: string, amountInr: number, notes?: Record<string, string>) {
  const client = getRazorpayClient();
  return client.payments.refund(razorpayPaymentId, {
    amount: Math.round(amountInr * 100),
    notes,
  });
}
