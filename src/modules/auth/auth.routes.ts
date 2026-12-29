import { PrismaClient } from '@prisma/client';
import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth } from '../../common/auth.middleware';
import { AppError, asyncHandler } from '../../common/errors';
import { env } from '../../config/env';
import { otpRequestLimiter, otpVerifyLimiter } from '../../common/rateLimit.middleware';
import { validateRequest } from '../../common/validate';
import { AuthService } from './auth.service';

const PhoneSchema = z
  .string()
  .trim()
  .min(7)
  .max(20)
  .regex(/^[+\d\s().-]+$/, 'Enter a valid phone number.');
const PasswordSchema = z
  .string()
  .min(6)
  .max(128)
  .refine((value) => value.trim().length > 0, 'Password cannot be blank.');
const PersonNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .refine((value) => /\p{L}/u.test(value), 'Enter a valid name.');
const BusinessNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(120)
  .refine((value) => /[\p{L}\p{N}]/u.test(value), 'Enter a valid business name.');
const AddressSchema = z
  .string()
  .trim()
  .min(4)
  .max(240)
  .refine((value) => /[\p{L}\p{N}]/u.test(value), 'Enter a valid address.');
const OtpSchema = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code.');
const CountryCodeSchema = z.string().regex(/^\+\d{1,4}$/);

const RequestOtpSchema = z.object({
  countryCode: CountryCodeSchema.default('+91'),
  phone: PhoneSchema,
});

const VerifyOtpSchema = z.object({
  countryCode: CountryCodeSchema.default('+91'),
  phone: PhoneSchema,
  otp: OtpSchema,
  fullName: PersonNameSchema.optional(),
  platform: z.enum(['web', 'android']).optional(),
  deviceName: z.string().max(120).optional(),
});

const PasswordLoginSchema = z.object({
  countryCode: CountryCodeSchema.default('+91'),
  phone: PhoneSchema,
  password: PasswordSchema,
  platform: z.enum(['web', 'android']).optional(),
  deviceName: z.string().max(120).optional(),
});

const PasswordRegisterSchema = z.object({
  countryCode: CountryCodeSchema.default('+91'),
  phone: PhoneSchema,
  password: PasswordSchema,
  fullName: PersonNameSchema,
  platform: z.enum(['web', 'android']).optional(),
  deviceName: z.string().max(120).optional(),
});

const PartnerRegisterSchema = z.object({
  accountType: z.enum(['GARAGE', 'MANAGER']),
  countryCode: CountryCodeSchema.default('+91'),
  phone: PhoneSchema,
  password: PasswordSchema,
  fullName: PersonNameSchema,
  businessName: BusinessNameSchema,
  branchName: z.string().trim().max(120).optional(),
  brandName: z.string().max(60).optional(),
  area: z.string().trim().min(2).max(80),
  address: AddressSchema,
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  platform: z.enum(['web', 'android']).optional(),
  deviceName: z.string().max(120).optional(),
});

const SetPasswordSchema = z.object({
  currentPassword: PasswordSchema.optional(),
  newPassword: PasswordSchema,
});

const PasswordResetSchema = z.object({
  countryCode: CountryCodeSchema.default('+91'),
  phone: PhoneSchema,
  otp: OtpSchema,
  newPassword: PasswordSchema,
});

const RefreshSchema = z.object({
  refreshToken: z.string().min(20).optional(),
  platform: z.enum(['web', 'android']).optional(),
});

const REFRESH_COOKIE_NAME = 'bikesos_refresh';

function isNativeOrigin(req: Request): boolean {
  const origin = req.get('Origin');
  return !origin || origin === 'capacitor://localhost' || origin === 'https://localhost';
}

function isNativeRequest(req: Request): boolean {
  return req.body?.platform === 'android' && isNativeOrigin(req);
}

function refreshCookieOptions() {
  const production = env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: production,
    sameSite: production ? ('none' as const) : ('lax' as const),
    path: '/api/v1/auth',
    maxAge: env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000,
  };
}

function refreshTokenFromCookie(req: Request): string | null {
  const prefix = `${REFRESH_COOKIE_NAME}=`;
  const pair = req.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return pair ? pair.slice(prefix.length) || null : null;
}

function sendSessionTokens(
  req: Request,
  res: Response,
  result: { accessToken: string; refreshToken: string; user: unknown }
) {
  if (isNativeRequest(req)) {
    res.json({ success: true, data: result });
    return;
  }

  const { refreshToken, ...data } = result;
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, refreshCookieOptions());
  res.json({ success: true, data });
}

export function createAuthRouter(prisma: PrismaClient): Router {
  const router = Router();
  const authService = new AuthService(prisma);

  router.post(
    '/otp/request',
    otpRequestLimiter,
    validateRequest({ body: RequestOtpSchema }),
    asyncHandler(async (req, res) => {
      const result = await authService.requestOtp({
        countryCode: req.body.countryCode,
        phone: req.body.phone,
        ipAddress: req.ip,
      });
      res.json({ success: true, data: result });
    })
  );

  router.post(
    '/otp/verify',
    otpVerifyLimiter,
    validateRequest({ body: VerifyOtpSchema }),
    asyncHandler(async (req, res) => {
      const result = await authService.verifyOtp({
        countryCode: req.body.countryCode,
        phone: req.body.phone,
        otp: req.body.otp,
        fullName: req.body.fullName,
        platform: req.body.platform,
        deviceName: req.body.deviceName,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
      sendSessionTokens(req, res, result);
    })
  );

  router.post(
    '/password/login',
    otpVerifyLimiter,
    validateRequest({ body: PasswordLoginSchema }),
    asyncHandler(async (req, res) => {
      const result = await authService.loginWithPassword({
        countryCode: req.body.countryCode,
        phone: req.body.phone,
        password: req.body.password,
        platform: req.body.platform,
        deviceName: req.body.deviceName,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
      sendSessionTokens(req, res, result);
    })
  );

  router.post(
    '/password/register',
    otpRequestLimiter,
    validateRequest({ body: PasswordRegisterSchema }),
    asyncHandler(async (req, res) => {
      const result = await authService.registerWithPassword({
        countryCode: req.body.countryCode,
        phone: req.body.phone,
        password: req.body.password,
        fullName: req.body.fullName,
        platform: req.body.platform,
        deviceName: req.body.deviceName,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
      sendSessionTokens(req, res.status(201), result);
    })
  );

  router.post(
    '/partner/register',
    otpRequestLimiter,
    validateRequest({ body: PartnerRegisterSchema }),
    asyncHandler(async (req, res) => {
      const result = await authService.registerPartnerWithPassword({
        accountType: req.body.accountType,
        countryCode: req.body.countryCode,
        phone: req.body.phone,
        password: req.body.password,
        fullName: req.body.fullName,
        businessName: req.body.businessName,
        branchName: req.body.branchName,
        brandName: req.body.brandName,
        area: req.body.area,
        address: req.body.address,
        lat: req.body.lat,
        lng: req.body.lng,
        platform: req.body.platform,
        deviceName: req.body.deviceName,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });
      sendSessionTokens(req, res.status(201), result);
    })
  );

  router.post(
    '/password/forgot/request',
    otpRequestLimiter,
    validateRequest({ body: RequestOtpSchema }),
    asyncHandler(async (req, res) => {
      const result = await authService.requestPasswordResetOtp({
        countryCode: req.body.countryCode,
        phone: req.body.phone,
        ipAddress: req.ip,
      });
      res.json({ success: true, data: result });
    })
  );

  router.post(
    '/password/forgot/reset',
    otpVerifyLimiter,
    validateRequest({ body: PasswordResetSchema }),
    asyncHandler(async (req, res) => {
      const result = await authService.resetPasswordWithOtp({
        countryCode: req.body.countryCode,
        phone: req.body.phone,
        otp: req.body.otp,
        newPassword: req.body.newPassword,
      });
      res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions());
      res.json({ success: true, data: result });
    })
  );

  router.post(
    '/password/set',
    requireAuth,
    validateRequest({ body: SetPasswordSchema }),
    asyncHandler(async (req: AuthedRequest, res) => {
      const result = await authService.setPassword(
        req.auth!.sub,
        req.body.newPassword,
        req.body.currentPassword
      );
      res.json({ success: true, data: result });
    })
  );

  router.post(
    '/refresh',
    validateRequest({ body: RefreshSchema }),
    asyncHandler(async (req, res) => {
      if (req.get('X-Requested-With') !== 'BikeSOS') {
        throw new AppError(403, 'CSRF_CHECK_FAILED', 'Missing required request header.');
      }

      const bodyRefreshToken = req.body.refreshToken as string | undefined;
      const isNative =
        isNativeOrigin(req) &&
        (req.body.platform === 'android' || (!req.body.platform && Boolean(bodyRefreshToken)));
      const refreshToken = bodyRefreshToken || refreshTokenFromCookie(req);
      if (!refreshToken) {
        throw new AppError(401, 'REFRESH_TOKEN_REQUIRED', 'Session expired. Please sign in again.');
      }

      const result = await authService.refreshSession(refreshToken);
      if (isNative) {
        res.json({ success: true, data: result });
      } else {
        sendSessionTokens(req, res, result);
      }
    })
  );

  router.post(
    '/logout',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await authService.logout(req.auth!.sessionId, req.auth!.sub);
      res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions());
      res.json({ success: true, data: { loggedOut: true } });
    })
  );

  router.get(
    '/me',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      res.json({ success: true, data: { user: req.auth } });
    })
  );

  router.get(
    '/sessions',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const sessions = await prisma.session.findMany({
        where: { userId: req.auth!.sub, revokedAt: null },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          platform: true,
          deviceName: true,
          ipAddress: true,
          createdAt: true,
          expiresAt: true,
        },
      });
      res.json({ success: true, data: { sessions } });
    })
  );

  router.delete(
    '/sessions/:id',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await authService.logout(req.params.id, req.auth!.sub);
      res.json({ success: true, data: { revoked: true } });
    })
  );

  return router;
}
