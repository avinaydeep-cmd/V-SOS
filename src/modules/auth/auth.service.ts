import crypto from 'crypto';
import { AuthRoleType, PrismaClient, VerificationStatus } from '@prisma/client';
import {
  AccessTokenClaims,
  ApiRole,
  constantTimeHexEquals,
  hashSecret,
  signAccessToken,
} from '../../common/auth.middleware';
import { recordAuditLog } from '../../common/audit.service';
import { AppError } from '../../common/errors';
import { env } from '../../config/env';
import { sendOtpViaFast2SMS } from '../../integrations/fast2sms.service';

export function normalizeIndianPhone(countryCode: string, phone: string) {
  const cc = (countryCode || '+91').trim();
  const digits = phone.replace(/\D/g, '');
  const local = cc === '+91' && digits.length > 10 ? digits.slice(-10) : digits;
  if (cc === '+91' && (local.length !== 10 || !/^[6-9]\d{9}$/.test(local))) {
    throw new AppError(400, 'INVALID_PHONE', 'Please enter a valid 10-digit Indian mobile number.');
  }
  if (local.length < 7 || local.length > 15) {
    throw new AppError(400, 'INVALID_PHONE', 'Please enter a valid mobile number.');
  }
    return { cc, local, full: `${cc}${local}` };
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key)));
  });
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key)));
  });
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export class AuthService {
  constructor(private readonly prisma: PrismaClient) {}

  async requestOtp(params: { countryCode: string; phone: string; ipAddress?: string }) {
    const norm = normalizeIndianPhone(params.countryCode, params.phone);

    // Enforce resend cooldown
    const recent = await this.prisma.otpVerification.findFirst({
      where: {
        countryCode: norm.cc,
        phone: norm.local,
        createdAt: { gte: new Date(Date.now() - env.OTP_RESEND_COOLDOWN_SECONDS * 1000) },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (recent) {
      throw new AppError(
        429,
        'OTP_COOLDOWN',
        `Please wait ${env.OTP_RESEND_COOLDOWN_SECONDS} seconds before requesting a new OTP.`
      );
    }

    const otpCode = String(crypto.randomInt(100000, 999999));
    const otpHash = hashSecret(`${norm.cc}:${norm.local}:${otpCode}`);
    const expiresAt = new Date(Date.now() + env.OTP_EXPIRY_MINUTES * 60 * 1000);

    const existingUser = await this.prisma.user.findUnique({ where: { phone: norm.full } });

    await this.prisma.otpVerification.create({
      data: {
        userId: existingUser?.id,
        countryCode: norm.cc,
        phone: norm.local,
        otpHash,
        maxAttempts: env.OTP_MAX_ATTEMPTS,
        expiresAt,
        ipAddress: params.ipAddress,
      },
    });

    const smsResult = await sendOtpViaFast2SMS(norm.local, otpCode);

    return {
      sent: smsResult.delivered,
      maskedPhone: `${norm.cc} ******${norm.local.slice(-4)}`,
      expiresInSeconds: env.OTP_EXPIRY_MINUTES * 60,
      resendCooldownSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
      // Only expose dev hint when OTP_DEV_FALLBACK_ENABLED=true outside production
      devOtpHint: env.OTP_DEV_FALLBACK_ENABLED && smsResult.provider === 'dev_fallback' ? otpCode : undefined,
    };
  }

  async requestPasswordResetOtp(params: { countryCode: string; phone: string; ipAddress?: string }) {
    const norm = normalizeIndianPhone(params.countryCode, params.phone);
    const recent = await this.prisma.otpVerification.findFirst({
      where: {
        countryCode: norm.cc,
        phone: norm.local,
        createdAt: { gte: new Date(Date.now() - env.OTP_RESEND_COOLDOWN_SECONDS * 1000) },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (recent) {
      throw new AppError(
        429,
        'OTP_COOLDOWN',
        `Please wait ${env.OTP_RESEND_COOLDOWN_SECONDS} seconds before requesting a new OTP.`
      );
    }

    const user = await this.prisma.user.findUnique({ where: { phone: norm.full } });
    const response: {
      accepted: boolean;
      expiresInSeconds: number;
      resendCooldownSeconds: number;
      devOtpHint?: string;
    } = {
      accepted: true,
      expiresInSeconds: env.OTP_EXPIRY_MINUTES * 60,
      resendCooldownSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
    };

    if (!user || !user.isActive || user.deletedAt) return response;

    const otpCode = String(crypto.randomInt(100000, 999999));
    const otpHash = hashSecret(`${norm.cc}:${norm.local}:${otpCode}`);
    const expiresAt = new Date(Date.now() + env.OTP_EXPIRY_MINUTES * 60 * 1000);
    await this.prisma.otpVerification.create({
      data: {
        userId: user.id,
        countryCode: norm.cc,
        phone: norm.local,
        otpHash,
        maxAttempts: env.OTP_MAX_ATTEMPTS,
        expiresAt,
        ipAddress: params.ipAddress,
      },
    });

    const smsResult = await sendOtpViaFast2SMS(norm.local, otpCode);
    return {
      ...response,
      devOtpHint:
        env.OTP_DEV_FALLBACK_ENABLED && smsResult.provider === 'dev_fallback' ? otpCode : undefined,
    };
  }

  async resetPasswordWithOtp(params: {
    countryCode: string;
    phone: string;
    otp: string;
    newPassword: string;
  }) {
    const norm = normalizeIndianPhone(params.countryCode, params.phone);
    if (params.newPassword.length < 6) {
      throw new AppError(400, 'WEAK_PASSWORD', 'Password must be at least 6 characters.');
    }

    const record = await this.prisma.otpVerification.findFirst({
      where: { countryCode: norm.cc, phone: norm.local, usedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    const invalidCode = () =>
      new AppError(400, 'PASSWORD_RESET_INVALID', 'Invalid or expired code. Request a new OTP.');

    if (!record || record.expiresAt < new Date() || record.attempts >= record.maxAttempts) {
      throw invalidCode();
    }

    const expectedHash = hashSecret(`${norm.cc}:${norm.local}:${params.otp.trim()}`);
    if (!constantTimeHexEquals(expectedHash, record.otpHash)) {
      await this.prisma.otpVerification.update({
        where: { id: record.id },
        data: { attempts: { increment: 1 } },
      });
      throw invalidCode();
    }

    const user = record.userId
      ? await this.prisma.user.findUnique({
          where: { id: record.userId },
          include: { profile: true, userRoles: { include: { role: true } } },
        })
      : null;
    if (!user || user.phone !== norm.full || !user.isActive || user.deletedAt) {
      throw invalidCode();
    }

    const passwordHash = await hashPassword(params.newPassword);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const consumed = await tx.otpVerification.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: now },
      });
      if (consumed.count !== 1) throw invalidCode();

      await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
      await tx.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now },
      });
      await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: now },
      });
    });

    await recordAuditLog(this.prisma, {
      actorUserId: user.id,
      actorName: user.profile?.fullName || norm.full,
      actorRole: user.userRoles[0]?.role.code || 'RIDER',
      action: 'PASSWORD_RESET',
      module: 'Auth',
      entity: norm.full,
    });

    return { updated: true };
  }

  async verifyOtp(params: {
    countryCode: string;
    phone: string;
    otp: string;
    fullName?: string;
    platform?: string;
    deviceName?: string;
    ipAddress?: string;
    userAgent?: string;
  }) {
    const norm = normalizeIndianPhone(params.countryCode, params.phone);

    const record = await this.prisma.otpVerification.findFirst({
      where: { countryCode: norm.cc, phone: norm.local, usedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (!record) {
      throw new AppError(400, 'OTP_NOT_FOUND', 'No active OTP challenge found. Request a new OTP.');
    }

    if (record.expiresAt < new Date()) {
      throw new AppError(400, 'OTP_EXPIRED', 'OTP has expired. Please request a new code.');
    }

    if (record.attempts >= record.maxAttempts) {
      throw new AppError(429, 'OTP_MAX_ATTEMPTS', 'Maximum verification attempts exceeded. Request a new OTP.');
    }

    const expectedHash = hashSecret(`${norm.cc}:${norm.local}:${params.otp.trim()}`);
    const valid = constantTimeHexEquals(expectedHash, record.otpHash);

    if (!valid) {
      await this.prisma.otpVerification.update({
        where: { id: record.id },
        data: { attempts: { increment: 1 } },
      });
      throw new AppError(401, 'OTP_INVALID', 'Invalid OTP code.');
    }

    // Atomic single-use OTP consumption + user/rider creation + session & refresh token creation
    const result = await this.prisma.$transaction(async (tx) => {
      const marked = await tx.otpVerification.updateMany({
        where: { id: record.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (marked.count === 0) {
        throw new AppError(400, 'OTP_ALREADY_USED', 'This OTP has already been used.');
      }

      let user = await tx.user.findUnique({
        where: { phone: norm.full },
        include: {
          profile: true,
          userRoles: { include: { role: true } },
          riderProfile: true,
          showroomManagers: true,
          showroomSupervisor: true,
        },
      });

      if (!user) {
        const riderRole = await tx.role.findUniqueOrThrow({ where: { code: AuthRoleType.RIDER } });
        const displayName = params.fullName?.trim() || 'Hyderabad Rider';
        const initials = displayName
          .split(' ')
          .map((p) => p[0])
          .join('')
          .slice(0, 2)
          .toUpperCase();

        user = await tx.user.create({
          data: {
            countryCode: norm.cc,
            phone: norm.full,
            lastLoginAt: new Date(),
            profile: { create: { fullName: displayName, avatarInitials: initials || 'HR' } },
            userRoles: { create: { roleId: riderRole.id } },
            riderProfile: { create: {} },
          },
          include: {
            profile: true,
            userRoles: { include: { role: true } },
            riderProfile: true,
            showroomManagers: true,
            showroomSupervisor: true,
          },
        });
      } else {
        await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
      }

      if (!user.isActive || user.deletedAt) {
        throw new AppError(403, 'ACCOUNT_DISABLED', 'This account has been suspended.');
      }

      return this.issueSessionTokens(tx, user, {
        platform: params.platform,
        deviceName: params.deviceName,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      });
    });

    await recordAuditLog(this.prisma, {
      actorUserId: result.user.sub,
      actorName: result.user.name,
      actorRole: result.user.role,
      action: 'LOGIN_OTP_VERIFIED',
      module: 'Auth',
      entity: result.user.phone,
    });

    return result;
  }

  async registerWithPassword(params: {
    countryCode: string;
    phone: string;
    password: string;
    fullName: string;
    platform?: string;
    deviceName?: string;
    ipAddress?: string;
    userAgent?: string;
  }) {
    const norm = normalizeIndianPhone(params.countryCode, params.phone);
    if (params.password.length < 6) {
      throw new AppError(400, 'WEAK_PASSWORD', 'Password must be at least 6 characters.');
    }

    const existing = await this.prisma.user.findUnique({ where: { phone: norm.full } });
    if (existing) {
      throw new AppError(
        409,
        'ACCOUNT_EXISTS',
        existing.passwordHash
          ? 'An account with this mobile number already exists. Sign in with your password or OTP.'
          : 'This mobile number is already registered. Sign in with OTP to set a password.'
      );
    }

    const passwordHash = await hashPassword(params.password);
    const displayName = params.fullName.trim() || 'Hyderabad Rider';
    const initials = displayName
      .split(' ')
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

    const result = await this.prisma.$transaction(async (tx) => {
      const riderRole = await tx.role.findUniqueOrThrow({ where: { code: AuthRoleType.RIDER } });
      const user = await tx.user.create({
        data: {
          countryCode: norm.cc,
          phone: norm.full,
          passwordHash,
          lastLoginAt: new Date(),
          profile: { create: { fullName: displayName, avatarInitials: initials || 'HR' } },
          userRoles: { create: { roleId: riderRole.id } },
          riderProfile: { create: {} },
        },
        include: {
          profile: true,
          userRoles: { include: { role: true } },
          riderProfile: true,
          showroomManagers: true,
          showroomSupervisor: true,
        },
      });

      return this.issueSessionTokens(tx, user, {
        platform: params.platform,
        deviceName: params.deviceName,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      });
    });

    await recordAuditLog(this.prisma, {
      actorUserId: result.user.sub,
      actorName: result.user.name,
      actorRole: result.user.role,
      action: 'REGISTER_PASSWORD',
      module: 'Auth',
      entity: result.user.phone,
    });

    return result;
  }

  async registerPartnerWithPassword(params: {
    accountType: 'GARAGE' | 'MANAGER';
    countryCode: string;
    phone: string;
    password: string;
    fullName: string;
    businessName: string;
    branchName?: string;
    brandName?: string;
    area: string;
    address: string;
    lat?: number;
    lng?: number;
    platform?: string;
    deviceName?: string;
    ipAddress?: string;
    userAgent?: string;
  }) {
    const norm = normalizeIndianPhone(params.countryCode, params.phone);
    if (params.password.length < 6) {
      throw new AppError(400, 'WEAK_PASSWORD', 'Password must be at least 6 characters.');
    }

    const existing = await this.prisma.user.findUnique({ where: { phone: norm.full } });
    if (existing) {
      throw new AppError(
        409,
        'ACCOUNT_EXISTS',
        'An account with this mobile number already exists. Sign in instead.'
      );
    }

    const passwordHash = await hashPassword(params.password);
    const displayName = params.fullName.trim();
    const initials = displayName
      .split(' ')
      .filter(Boolean)
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

    const lat = params.lat ?? 17.4486;
    const lng = params.lng ?? 78.3908;
    const branchTitle = (params.branchName || `${params.businessName} ${params.area}`).trim();

    const result = await this.prisma.$transaction(async (tx) => {
      const role = await tx.role.findUniqueOrThrow({
        where: { code: params.accountType === 'GARAGE' ? AuthRoleType.GARAGE : AuthRoleType.MANAGER },
      });

      const createdUser = await tx.user.create({
        data: {
          countryCode: norm.cc,
          phone: norm.full,
          passwordHash,
          lastLoginAt: new Date(),
          profile: { create: { fullName: displayName, avatarInitials: initials || 'BP' } },
        },
      });

      if (params.accountType === 'GARAGE') {
        const garage = await tx.garage.create({
          data: {
            ownerUserId: createdUser.id,
            legalName: params.businessName.trim(),
            ownerName: displayName,
            verificationStatus: VerificationStatus.PENDING,
            branches: {
              create: {
                name: branchTitle,
                area: params.area.trim(),
                address: params.address.trim(),
                phone: norm.full,
                lat,
                lng,
                sosEnabled: false,
                isVerified: false,
                verificationStatus: VerificationStatus.PENDING,
              },
            },
          },
          include: { branches: true },
        });

        await tx.userRole.create({
          data: {
            userId: createdUser.id,
            roleId: role.id,
            garageBranchId: garage.branches[0].id,
          },
        });
      } else {
        const brand = await tx.vehicleBrand.upsert({
          where: { name: (params.brandName || 'Honda').trim() },
          update: {},
          create: { name: (params.brandName || 'Honda').trim() },
        });
        const showroom = await tx.showroom.create({
          data: {
            brandId: brand.id,
            name: params.businessName.trim(),
            branches: {
              create: {
                name: branchTitle,
                area: params.area.trim(),
                address: params.address.trim(),
                phone: norm.full,
                lat,
                lng,
                isVerified: false,
                isCallOnly: false,
                verificationStatus: VerificationStatus.PENDING,
              },
            },
          },
          include: { branches: true },
        });
        const branchId = showroom.branches[0].id;
        await tx.showroomManager.create({
          data: {
            userId: createdUser.id,
            showroomBranchId: branchId,
          },
        });
        await tx.userRole.create({
          data: {
            userId: createdUser.id,
            roleId: role.id,
            showroomBranchId: branchId,
          },
        });
      }

      const fullUser = await tx.user.findUniqueOrThrow({
        where: { id: createdUser.id },
        include: {
          profile: true,
          userRoles: { include: { role: true } },
          riderProfile: true,
          showroomManagers: true,
          showroomSupervisor: true,
        },
      });

      return this.issueSessionTokens(tx, fullUser, {
        platform: params.platform,
        deviceName: params.deviceName,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      });
    });

    await recordAuditLog(this.prisma, {
      actorUserId: result.user.sub,
      actorName: result.user.name,
      actorRole: result.user.role,
      action: `REGISTER_PARTNER_${params.accountType}`,
      module: 'Auth',
      entity: `${params.businessName} (${result.user.phone})`,
    });

    return result;
  }

  async loginWithPassword(params: {
    countryCode: string;
    phone: string;
    password: string;
    platform?: string;
    deviceName?: string;
    ipAddress?: string;
    userAgent?: string;
  }) {
    const norm = normalizeIndianPhone(params.countryCode, params.phone);

    const user = await this.prisma.user.findUnique({
      where: { phone: norm.full },
      include: {
        profile: true,
        userRoles: { include: { role: true } },
        riderProfile: true,
        showroomManagers: true,
        showroomSupervisor: true,
      },
    });

    if (!user || !user.passwordHash) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid mobile number or password.');
    }

    const ok = await verifyPassword(params.password, user.passwordHash);
    if (!ok) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid mobile number or password.');
    }

    if (!user.isActive || user.deletedAt) {
      throw new AppError(403, 'ACCOUNT_DISABLED', 'This account has been suspended.');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
      return this.issueSessionTokens(tx, user, {
        platform: params.platform,
        deviceName: params.deviceName,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      });
    });

    await recordAuditLog(this.prisma, {
      actorUserId: result.user.sub,
      actorName: result.user.name,
      actorRole: result.user.role,
      action: 'LOGIN_PASSWORD_VERIFIED',
      module: 'Auth',
      entity: result.user.phone,
    });

    return result;
  }

  async setPassword(userId: string, newPassword: string, currentPassword?: string) {
    if (newPassword.length < 6) {
      throw new AppError(400, 'WEAK_PASSWORD', 'Password must be at least 6 characters.');
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found.');

    if (user.passwordHash) {
      if (!currentPassword || !(await verifyPassword(currentPassword, user.passwordHash))) {
        throw new AppError(401, 'INVALID_CURRENT_PASSWORD', 'Current password is incorrect.');
      }
    }

    const passwordHash = await hashPassword(newPassword);
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash } });
    return { updated: true };
  }

  private async issueSessionTokens(
    tx: Pick<PrismaClient, 'session' | 'refreshToken'>,
    user: {
      id: string;
      phone: string;
      profile: { fullName: string } | null;
      userRoles: { role: { code: AuthRoleType }; garageBranchId: string | null; showroomBranchId: string | null }[];
      riderProfile: { id: string } | null;
      showroomManagers: { showroomBranchId: string }[];
      showroomSupervisor: { id: string; showroomBranchId: string; active: boolean } | null;
    },
    meta: { platform?: string; deviceName?: string; ipAddress?: string; userAgent?: string }
  ) {
    const sessionExpires = new Date(Date.now() + env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000);
    const session = await tx.session.create({
      data: {
        userId: user.id,
        platform: meta.platform || 'web',
        deviceName: meta.deviceName,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        expiresAt: sessionExpires,
      },
    });

    const rawRefresh = crypto.randomBytes(48).toString('base64url');
    const tokenFamilyId = crypto.randomUUID();
    await tx.refreshToken.create({
      data: {
        userId: user.id,
        sessionId: session.id,
        tokenFamilyId,
        tokenHash: hashSecret(rawRefresh, env.JWT_REFRESH_SECRET),
        expiresAt: sessionExpires,
      },
    });

    const claims = this.buildClaims(user, session.id);
    const accessToken = signAccessToken(claims);

    return { accessToken, refreshToken: rawRefresh, user: claims };
  }

  async refreshSession(rawRefreshToken: string) {
    const tokenHash = hashSecret(rawRefreshToken, env.JWT_REFRESH_SECRET);

    const existing = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: {
        session: true,
        user: {
          include: {
            profile: true,
            userRoles: { include: { role: true } },
            riderProfile: true,
            showroomManagers: true,
            showroomSupervisor: true,
          },
        },
      },
    });

    if (!existing) {
      throw new AppError(401, 'REFRESH_TOKEN_INVALID', 'Invalid refresh token.');
    }

    // Reuse detection: revoke entire token family & session immediately
    if (existing.usedAt || existing.revokedAt || existing.session.revokedAt) {
      await this.prisma.$transaction([
        this.prisma.refreshToken.updateMany({
          where: { tokenFamilyId: existing.tokenFamilyId },
          data: { revokedAt: new Date() },
        }),
        this.prisma.session.update({
          where: { id: existing.sessionId },
          data: { revokedAt: new Date() },
        }),
      ]);
      throw new AppError(401, 'REFRESH_TOKEN_REUSED', 'Session compromised or expired. Please log in again.');
    }

    if (existing.expiresAt < new Date()) {
      throw new AppError(401, 'REFRESH_TOKEN_EXPIRED', 'Session expired. Please log in again.');
    }

    const nextRawRefresh = crypto.randomBytes(48).toString('base64url');
    const nextExpires = new Date(Date.now() + env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000);

    await this.prisma.$transaction(async (tx) => {
      await tx.refreshToken.update({
        where: { id: existing.id },
        data: { usedAt: new Date() },
      });
      await tx.refreshToken.create({
        data: {
          userId: existing.userId,
          sessionId: existing.sessionId,
          tokenFamilyId: existing.tokenFamilyId,
          tokenHash: hashSecret(nextRawRefresh, env.JWT_REFRESH_SECRET),
          expiresAt: nextExpires,
        },
      });
    });

    const claims = this.buildClaims(existing.user, existing.sessionId);
    const accessToken = signAccessToken(claims);

    return { accessToken, refreshToken: nextRawRefresh, user: claims };
  }

  async logout(sessionId: string, userId: string) {
    await this.prisma.$transaction([
      this.prisma.session.updateMany({
        where: { id: sessionId, userId },
        data: { revokedAt: new Date() },
      }),
      this.prisma.refreshToken.updateMany({
        where: { sessionId, userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
  }

  private buildClaims(
    user: {
      id: string;
      phone: string;
      profile: { fullName: string } | null;
      userRoles: { role: { code: AuthRoleType }; garageBranchId: string | null; showroomBranchId: string | null }[];
      riderProfile: { id: string } | null;
      showroomManagers: { showroomBranchId: string }[];
      showroomSupervisor: { id: string; showroomBranchId: string; active: boolean } | null;
    },
    sessionId: string
  ): AccessTokenClaims {
    const activeSupervisor = user.showroomSupervisor?.active ? user.showroomSupervisor : null;
    const activeUserRoles = user.userRoles.filter(
      (userRole) => userRole.role.code !== AuthRoleType.SUPERVISOR || activeSupervisor !== null
    );
    const primaryRole = (activeUserRoles[0]?.role.code || 'RIDER') as ApiRole;
    const garageBranchIds = activeUserRoles
      .map((ur) => ur.garageBranchId)
      .filter((id): id is string => Boolean(id));

    const showroomBranchIds = Array.from(
      new Set([
        ...activeUserRoles.map((ur) => ur.showroomBranchId).filter((id): id is string => Boolean(id)),
        ...user.showroomManagers.map((m) => m.showroomBranchId),
        ...(activeSupervisor ? [activeSupervisor.showroomBranchId] : []),
      ])
    );

    return {
      sub: user.id,
      sessionId,
      role: primaryRole,
      phone: user.phone,
      name: user.profile?.fullName || 'BIKE SOS User',
      garageBranchIds,
      showroomBranchIds,
      supervisorId: activeSupervisor?.id,
      riderProfileId: user.riderProfile?.id,
    };
  }
}
