import crypto from 'crypto';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  FRONTEND_URL: z.string().default('http://localhost:3000'),
  BACKEND_PUBLIC_URL: z.string().default('http://localhost:3000'),
  CORS_ORIGINS: z.string().optional().default(''),

  DATABASE_URL: z.string().optional().default(''),
  DIRECT_URL: z.string().optional().default(''),
  REDIS_URL: z.string().optional().default(''),

  JWT_ACCESS_SECRET: z.string().optional().default(''),
  JWT_REFRESH_SECRET: z.string().optional().default(''),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),

  OTP_HASH_SECRET: z.string().optional().default(''),
  OTP_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(30).default(5),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
  OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().min(10).max(300).default(30),
  OTP_DEV_FALLBACK_ENABLED: z.string().optional().default('false'),

  FAST2SMS_API_KEY: z.string().optional().default(''),
  FAST2SMS_ROUTE: z.string().optional().default('dlt'),
  FAST2SMS_SENDER_ID: z.string().optional().default('BKSOS'),
  FAST2SMS_TEMPLATE_ID: z.string().optional().default(''),

  RAZORPAY_KEY_ID: z.string().optional().default(''),
  RAZORPAY_KEY_SECRET: z.string().optional().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().default(''),
  PAYMENT_TEST_MODE: z.enum(['true', 'false']).optional().default('false'),

  R2_ACCESS_KEY: z.string().optional().default(''),
  R2_SECRET_KEY: z.string().optional().default(''),
  R2_ENDPOINT: z.string().optional().default(''),
  R2_PUBLIC_BASE: z.string().optional().default(''),
  R2_BUCKET_NAME: z.string().optional().default('bikesos-media'),

  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_IMAGE_MODEL: z.string().optional().default('gemini-4-hydrogen'),
  GEMINI_FALLBACK_MODE: z.string().optional().default('true'),
  OPENAI_API_KEY: z.string().optional().default(''),

  SMTP_EMAIL: z.string().optional().default(''),
  SMTP_PASSWORD: z.string().optional().default(''),

  FIREBASE_PROJECT_ID: z.string().optional().default(''),
  FIREBASE_CLIENT_EMAIL: z.string().optional().default(''),
  FIREBASE_PRIVATE_KEY: z.string().optional().default(''),

  GOOGLE_MAPS_API_KEY: z.string().optional().default(''),
});

const parsed = EnvSchema.parse(process.env);

const ephemeralAccessSecret = crypto.randomBytes(32).toString('hex');
const ephemeralRefreshSecret = crypto.randomBytes(32).toString('hex');
const ephemeralOtpSecret = crypto.randomBytes(32).toString('hex');

if (parsed.NODE_ENV === 'production') {
  if (!parsed.JWT_ACCESS_SECRET || !parsed.JWT_REFRESH_SECRET || !parsed.OTP_HASH_SECRET) {
    throw new Error('JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, and OTP_HASH_SECRET must be set in production.');
  }
}

export const env = {
  ...parsed,
  JWT_ACCESS_SECRET: parsed.JWT_ACCESS_SECRET || ephemeralAccessSecret,
  JWT_REFRESH_SECRET: parsed.JWT_REFRESH_SECRET || ephemeralRefreshSecret,
  OTP_HASH_SECRET: parsed.OTP_HASH_SECRET || ephemeralOtpSecret,
  OTP_DEV_FALLBACK_ENABLED: parsed.NODE_ENV !== 'production' && parsed.OTP_DEV_FALLBACK_ENABLED === 'true',
  GEMINI_FALLBACK_MODE: parsed.GEMINI_FALLBACK_MODE !== 'false',
};

export function isDatabaseConfigured(): boolean {
  return Boolean(env.DATABASE_URL && env.DATABASE_URL.startsWith('postgres'));
}

export function isRedisConfigured(): boolean {
  return Boolean(env.REDIS_URL && (env.REDIS_URL.startsWith('redis://') || env.REDIS_URL.startsWith('rediss://')));
}
