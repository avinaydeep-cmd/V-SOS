import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthRoleType, PrismaClient } from '@prisma/client';
import { AuthService, normalizeIndianPhone, verifyPassword } from '../src/modules/auth/auth.service';
import { env } from '../src/config/env';

// Ensure dev fallback is enabled for offline OTP test capture without external Fast2SMS call
vi.mock('../src/integrations/fast2sms.service', () => ({
  sendOtpViaFast2SMS: vi.fn(async () => ({ delivered: true, provider: 'dev_fallback' })),
}));

function createAuthMockPrisma() {
  const users = new Map<string, Record<string, unknown>>();
  const otps: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, Record<string, unknown>>();
  const refreshTokens = new Map<string, Record<string, unknown>>();
  const auditLogs: Array<Record<string, unknown>> = [];

  const mock = {
    user: {
      findUnique: async ({ where }: { where: { phone?: string; id?: string } }) => {
        for (const u of users.values()) {
          if ((where.phone && u.phone === where.phone) || (where.id && u.id === where.id)) return u;
        }
        return null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const id = `usr-${users.size + 1}`;
        const user = {
          id,
          countryCode: data.countryCode,
          phone: data.phone,
          isActive: true,
          deletedAt: null,
          profile: { fullName: 'Test Rider' },
          userRoles: [{ role: { code: AuthRoleType.RIDER }, garageBranchId: null, showroomBranchId: null }],
          riderProfile: { id: `rp-${users.size + 1}` },
          showroomManagers: [],
          showroomSupervisor: null,
        };
        users.set(id, user);
        return user;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const u = users.get(where.id)!;
        Object.assign(u, data);
        return u;
      },
    },
    role: {
      findUniqueOrThrow: async ({ where }: { where: { code: AuthRoleType } }) => ({
        id: `role-${where.code}`,
        code: where.code,
      }),
    },
    otpVerification: {
      findFirst: async ({ where }: { where: { countryCode: string; phone: string; usedAt?: null; createdAt?: { gte: Date } } }) => {
        return [...otps]
          .reverse()
          .find(
            (o) =>
              o.countryCode === where.countryCode &&
              o.phone === where.phone &&
              (where.usedAt === undefined || o.usedAt === null) &&
              (!where.createdAt?.gte || (o.createdAt as Date) >= where.createdAt.gte)
          ) || null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const rec = {
          id: `otp-${otps.length + 1}`,
          ...data,
          attempts: 0,
          usedAt: null,
          createdAt: new Date(),
        };
        otps.push(rec);
        return rec;
      },
      update: async ({ where, data }: { where: { id: string }; data: { attempts?: { increment: number } } }) => {
        const rec = otps.find((o) => o.id === where.id)!;
        if (data.attempts?.increment) rec.attempts = Number(rec.attempts) + data.attempts.increment;
        return rec;
      },
      updateMany: async ({ where, data }: { where: { id: string; usedAt: null }; data: { usedAt: Date } }) => {
        const rec = otps.find((o) => o.id === where.id && o.usedAt === null);
        if (!rec) return { count: 0 };
        rec.usedAt = data.usedAt;
        return { count: 1 };
      },
    },
    session: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const s = { id: `sess-${sessions.size + 1}`, ...data, revokedAt: null, createdAt: new Date() };
        sessions.set(s.id, s);
        return s;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const s = sessions.get(where.id)!;
        Object.assign(s, data);
        return s;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id?: string; userId?: string; revokedAt?: Date | null };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const s of sessions.values()) {
          if (
            (!where.id || s.id === where.id) &&
            (!where.userId || s.userId === where.userId) &&
            (where.revokedAt === undefined || s.revokedAt === where.revokedAt)
          ) {
            Object.assign(s, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    refreshToken: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const rt = { id: `rt-${refreshTokens.size + 1}`, ...data, usedAt: null, revokedAt: null };
        refreshTokens.set(String(data.tokenHash), rt);
        return rt;
      },
      findUnique: async ({ where }: { where: { tokenHash: string } }) => {
        const rt = refreshTokens.get(where.tokenHash);
        if (!rt) return null;
        return {
          ...rt,
          session: sessions.get(String(rt.sessionId)),
          user: users.get(String(rt.userId)),
        };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        for (const rt of refreshTokens.values()) {
          if (rt.id === where.id) Object.assign(rt, data);
        }
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { tokenFamilyId?: string; sessionId?: string; userId?: string; revokedAt?: Date | null };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const rt of refreshTokens.values()) {
          if (
            (!where.tokenFamilyId || rt.tokenFamilyId === where.tokenFamilyId) &&
            (!where.sessionId || rt.sessionId === where.sessionId) &&
            (!where.userId || rt.userId === where.userId) &&
            (where.revokedAt === undefined || rt.revokedAt === where.revokedAt)
          ) {
            Object.assign(rt, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
    $transaction: async <T>(arg: ((tx: unknown) => Promise<T>) | Array<Promise<T>>) => {
      if (typeof arg === 'function') return arg(mock);
      return Promise.all(arg);
    },
    _otps: otps,
    _users: users,
  };

  return mock as unknown as PrismaClient & {
    _otps: Array<Record<string, unknown>>;
    _users: Map<string, Record<string, unknown>>;
  };
}

describe('AuthService & Indian Phone Normalization', () => {
  beforeEach(() => {
    env.OTP_DEV_FALLBACK_ENABLED = true;
  });

  it('normalizes +91 10-digit numbers and rejects invalid phone lengths', () => {
    expect(normalizeIndianPhone('+91', '919121088220')).toEqual({
      cc: '+91',
      local: '9121088220',
      full: '+919121088220',
    });
    expect(() => normalizeIndianPhone('+91', '123')).toThrow();
    expect(() => normalizeIndianPhone('+91', '1234567890')).toThrow(/10-digit Indian mobile number/);
  });

  it('hashes OTPs, enforces resend cooldown, rotates refresh tokens, and revokes on token reuse', async () => {
    const prisma = createAuthMockPrisma();
    const auth = new AuthService(prisma);

    const req1 = await auth.requestOtp({ countryCode: '+91', phone: '9121088220' });
    expect(req1.sent).toBe(true);
    expect(req1.devOtpHint).toMatch(/^\d{6}$/);
    expect(prisma._otps[0].otpHash).not.toEqual(req1.devOtpHint);

    // Cooldown rejection
    await expect(auth.requestOtp({ countryCode: '+91', phone: '9121088220' })).rejects.toThrow(/wait/i);

    // Wrong OTP attempt
    await expect(
      auth.verifyOtp({ countryCode: '+91', phone: '9121088220', otp: '000000' })
    ).rejects.toThrow(/Invalid OTP/i);

    // Valid OTP consumes challenge and returns JWT + refresh token
    const verified = await auth.verifyOtp({
      countryCode: '+91',
      phone: '9121088220',
      otp: req1.devOtpHint!,
      fullName: 'Ananya Reddy',
    });
    expect(verified.accessToken).toBeTruthy();
    expect(verified.refreshToken).toBeTruthy();
    expect(verified.user.role).toBe('RIDER');

    // Refresh rotation
    const rotated = await auth.refreshSession(verified.refreshToken);
    expect(rotated.refreshToken).not.toEqual(verified.refreshToken);

    // Replay of already-used refresh token triggers reuse detection & revokes session
    await expect(auth.refreshSession(verified.refreshToken)).rejects.toThrow(/compromised|expired/i);

    // Subsequent attempt with rotated token is ALSO rejected because family was revoked
    await expect(auth.refreshSession(rotated.refreshToken)).rejects.toThrow(/compromised|expired/i);
  });

  it('removes inactive supervisors from refreshed role and branch claims', async () => {
    const prisma = createAuthMockPrisma();
    const auth = new AuthService(prisma);
    const requested = await auth.requestOtp({ countryCode: '+91', phone: '9121088220' });
    const signedIn = await auth.verifyOtp({
      countryCode: '+91',
      phone: '9121088220',
      otp: requested.devOtpHint!,
    });
    const user = prisma._users.get(signedIn.user.sub)!;
    user.userRoles = [
      { role: { code: AuthRoleType.SUPERVISOR }, garageBranchId: null, showroomBranchId: 'branch-supervisor' },
      { role: { code: AuthRoleType.RIDER }, garageBranchId: null, showroomBranchId: null },
    ];
    user.showroomSupervisor = {
      id: 'supervisor-id',
      showroomBranchId: 'branch-supervisor',
      active: true,
    };

    const active = await auth.refreshSession(signedIn.refreshToken);
    expect(active.user.role).toBe('SUPERVISOR');
    expect(active.user.showroomBranchIds).toContain('branch-supervisor');
    expect(active.user.supervisorId).toBe('supervisor-id');

    user.showroomSupervisor = {
      id: 'supervisor-id',
      showroomBranchId: 'branch-supervisor',
      active: false,
    };

    const refreshed = await auth.refreshSession(active.refreshToken);

    expect(refreshed.user.role).toBe('RIDER');
    expect(refreshed.user.showroomBranchIds).not.toContain('branch-supervisor');
    expect(refreshed.user.supervisorId).toBeUndefined();
  });

  it('resets an existing account password from a single-use OTP and revokes its sessions', async () => {
    const prisma = createAuthMockPrisma();
    const auth = new AuthService(prisma);
    const loginChallenge = await auth.requestOtp({ countryCode: '+91', phone: '9121088220' });
    const signedIn = await auth.verifyOtp({
      countryCode: '+91',
      phone: '9121088220',
      otp: loginChallenge.devOtpHint!,
    });

    prisma._otps[0].createdAt = new Date(Date.now() - env.OTP_RESEND_COOLDOWN_SECONDS * 1000 - 1);
    const resetChallenge = await auth.requestPasswordResetOtp({
      countryCode: '+91',
      phone: '9121088220',
    });
    expect(resetChallenge.accepted).toBe(true);
    expect(resetChallenge.devOtpHint).toMatch(/^\d{6}$/);

    const reset = await auth.resetPasswordWithOtp({
      countryCode: '+91',
      phone: '9121088220',
      otp: resetChallenge.devOtpHint!,
      newPassword: 'new-secure-password',
    });

    const user = prisma._users.get(signedIn.user.sub)!;
    expect(reset.updated).toBe(true);
    expect(await verifyPassword('new-secure-password', String(user.passwordHash))).toBe(true);
    expect(prisma._otps[1].usedAt).toBeInstanceOf(Date);
    await expect(auth.refreshSession(signedIn.refreshToken)).rejects.toThrow(/compromised|expired/i);
  });

  it('does not disclose account existence in password reset requests', async () => {
    const prisma = createAuthMockPrisma();
    const auth = new AuthService(prisma);

    const result = await auth.requestPasswordResetOtp({
      countryCode: '+91',
      phone: '9000000000',
    });

    expect(result).toMatchObject({
      accepted: true,
      expiresInSeconds: env.OTP_EXPIRY_MINUTES * 60,
      resendCooldownSeconds: env.OTP_RESEND_COOLDOWN_SECONDS,
    });
    expect(result).not.toHaveProperty('devOtpHint');
    expect(prisma._otps).toHaveLength(0);
  });
});
