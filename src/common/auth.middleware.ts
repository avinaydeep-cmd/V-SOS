import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { AppError } from './errors';

export type ApiRole = 'RIDER' | 'GARAGE' | 'MANAGER' | 'SUPERVISOR' | 'ADMIN';

export interface AccessTokenClaims {
  sub: string;
  sessionId: string;
  role: ApiRole;
  phone: string;
  name: string;
  garageBranchIds: string[];
  showroomBranchIds: string[];
  supervisorId?: string;
  riderProfileId?: string;
}

export interface AuthedRequest extends Request {
  auth?: AccessTokenClaims;
}

export function hashSecret(value: string, secret = env.OTP_HASH_SECRET): string {
  return crypto.createHmac('sha256', secret).update(value).digest('hex');
}

export function constantTimeHexEquals(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function signAccessToken(claims: AccessTokenClaims): string {
  return jwt.sign(claims, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_TTL as jwt.SignOptions['expiresIn'],
    issuer: 'bikesos-api',
    audience: 'bikesos-clients',
  });
}

export function verifyAccessToken(token: string): AccessTokenClaims {
  const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
    issuer: 'bikesos-api',
    audience: 'bikesos-clients',
  });
  return decoded as AccessTokenClaims;
}

export function requireAuth(req: AuthedRequest, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  let token: string | undefined;

  if (header && header.startsWith('Bearer ')) {
    token = header.slice(7).trim();
  } else if (req.headers.cookie) {
    const match = req.headers.cookie
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('bikesos_access='));
    if (match) {
      token = decodeURIComponent(match.slice('bikesos_access='.length));
    }
  }

  if (!token) {
    next(new AppError(401, 'UNAUTHORIZED', 'Authentication token is missing.'));
    return;
  }

  try {
    req.auth = verifyAccessToken(token);
    next();
  } catch {
    next(new AppError(401, 'TOKEN_INVALID', 'Session token expired or invalid.'));
  }
}

export function requireRole(...allowed: ApiRole[]) {
  return (req: AuthedRequest, _res: Response, next: NextFunction) => {
    if (!req.auth) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required.'));
      return;
    }
    if (!allowed.includes(req.auth.role)) {
      next(
        new AppError(
          403,
          'FORBIDDEN_ROLE',
          `Role '${req.auth.role}' is not authorized. Required: ${allowed.join(', ')}.`
        )
      );
      return;
    }
    next();
  };
}

export function assertBranchAccess(auth: AccessTokenClaims, outletType: 'GARAGE' | 'SHOWROOM', branchId: string): void {
  if (auth.role === 'ADMIN') return;
  if (outletType === 'GARAGE' && auth.role === 'GARAGE' && auth.garageBranchIds.includes(branchId)) return;
  if (
    outletType === 'SHOWROOM' &&
    (auth.role === 'MANAGER' || auth.role === 'SUPERVISOR') &&
    auth.showroomBranchIds.includes(branchId)
  ) {
    return;
  }
  throw new AppError(403, 'FORBIDDEN_BRANCH_SCOPE', 'You do not have access to this branch.');
}
