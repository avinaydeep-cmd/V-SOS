import { PrismaClient } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { AuthedRequest, requireAuth } from '../../common/auth.middleware';
import { asyncHandler } from '../../common/errors';
import { otpRequestLimiter, otpVerifyLimiter } from '../../common/rateLimit.middleware';
import { validateRequest } from '../../common/validate';
import { AuthService } from './auth.service';

const RequestOtpSchema = z.object({
  countryCode: z.string().min(2).max(5).default('+91'),
  phone: z.string().min(7).max(20),
});

const VerifyOtpSchema = z.object({
  countryCode: z.string().min(2).max(5).default('+91'),
  phone: z.string().min(7).max(20),
  otp: z.string().min(4).max(8),
  fullName: z.string().max(80).optional(),
  platform: z.enum(['web', 'android']).optional(),
  deviceName: z.string().max(120).optional(),
});

const PasswordLoginSchema = z.object({
  countryCode: z.string().min(2).max(5).default('+91'),
  phone: z.string().min(7).max(20),
  password: z.string().min(6).max(128),
  platform: z.enum(['web', 'android']).optional(),
  deviceName: z.string().max(120).optional(),
});

const PasswordRegisterSchema = z.object({
  countryCode: z.string().min(2).max(5).default('+91'),
  phone: z.string().min(7).max(20),
  password: z.string().min(6).max(128),
  fullName: z.string().min(2).max(80),
  platform: z.enum(['web', 'android']).optional(),
  deviceName: z.string().max(120).optional(),
});

const PartnerRegisterSchema = z.object({
  accountType: z.enum(['GARAGE', 'MANAGER']),
  countryCode: z.string().min(2).max(5).default('+91'),
  phone: z.string().min(7).max(20),
  password: z.string().min(6).max(128),
  fullName: z.string().min(2).max(80),
  businessName: z.string().min(2).max(120),
  branchName: z.string().max(120).optional(),
  brandName: z.string().max(60).optional(),
  area: z.string().min(2).max(80),
  address: z.string().min(4).max(240),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  platform: z.enum(['web', 'android']).optional(),
  deviceName: z.string().max(120).optional(),
});

const SetPasswordSchema = z.object({
  currentPassword: z.string().min(6).max(128).optional(),
  newPassword: z.string().min(6).max(128),
});

const RefreshSchema = z.object({
  refreshToken: z.string().min(20),
});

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
      res.json({ success: true, data: result });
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
      res.json({ success: true, data: result });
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
      res.status(201).json({ success: true, data: result });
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
      res.status(201).json({ success: true, data: result });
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
      const result = await authService.refreshSession(req.body.refreshToken);
      res.json({ success: true, data: result });
    })
  );

  router.post(
    '/logout',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await authService.logout(req.auth!.sessionId, req.auth!.sub);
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
