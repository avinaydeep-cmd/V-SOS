import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

export const generalApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 180,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    success: false,
    error: { code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' },
  },
});

export const otpRequestLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip || '127.0.0.1')}:${String(req.body?.phone || '')}`,
  message: {
    success: false,
    error: { code: 'OTP_RATE_LIMITED', message: 'Too many OTP requests. Please wait before trying again.' },
  },
});

export const otpVerifyLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 15,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip || '127.0.0.1')}:${String(req.body?.phone || '')}`,
  message: {
    success: false,
    error: { code: 'OTP_VERIFY_RATE_LIMITED', message: 'Too many failed verification attempts. Try later.' },
  },
});
