import crypto from 'crypto';
import express, { NextFunction, Request, Response, Router } from 'express';
import {
  computeGarageSOSFee,
  createSeedDatabase,
  EcosystemDatabase,
  haversineKm,
  HYDERABAD_AREAS,
  loadDatabase,
  saveDatabase,
  scopeDataForRole,
  ServerAccount,
} from './db';
import { hashPassword, verifyPassword } from '../modules/auth/auth.service';
import { AdminTeamMember, AuthRole, AuthUser, BookingStatus, RefundRecord, ServiceBooking, ServiceOutlet, SOSRequest, SOSStatus } from './types';

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_COOKIE_NAME = 'bikesos_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;

interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

const otpChallenges = new Map<string, { code: string; expiresAt: number }>();

function nowTimeStr(): string {
  return new Date().toTimeString().slice(0, 8);
}

function nowDateTimeStr(): string {
  const d = new Date();
  return `${d.toISOString().slice(0, 10)} ${d.toTimeString().slice(0, 5)}`;
}

function normalizePhone(countryCode: string, phone: string) {
  const cc = (countryCode || '+91').trim();
  const digits = String(phone || '').replace(/\D/g, '');
  const local = digits.length > 10 && cc === '+91' ? digits.slice(-10) : digits;
  return { cc, local, full: `${cc} ${local}` };
}

function sanitizeAccount(account: ServerAccount): AuthUser {
  return {
    id: account.id,
    name: account.name,
    phone: account.phone,
    role: account.role,
    outletId: account.outletId,
    supervisorId: account.supervisorId,
    area: account.area,
    avatarInitials: account.avatarInitials,
    isDemoAccount: account.isDemoAccount,
  };
}

function signToken(user: AuthUser): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      role: user.role,
      name: user.name,
      phone: user.phone,
      outletId: user.outletId,
      supervisorId: user.supervisorId,
      area: user.area,
      avatarInitials: user.avatarInitials,
      isDemoAccount: Boolean(user.isDemoAccount),
      exp: Date.now() + SESSION_TTL_MS,
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token: string): AuthUser | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
    const a = Buffer.from(sigB64);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    if (!decoded || typeof decoded.exp !== 'number' || decoded.exp < Date.now()) return null;
    return {
      id: String(decoded.sub),
      name: String(decoded.name),
      phone: String(decoded.phone),
      role: decoded.role as AuthRole,
      outletId: decoded.outletId ? String(decoded.outletId) : undefined,
      supervisorId: decoded.supervisorId ? String(decoded.supervisorId) : undefined,
      area: decoded.area ? String(decoded.area) : undefined,
      avatarInitials: String(decoded.avatarInitials || 'BS'),
      isDemoAccount: Boolean(decoded.isDemoAccount),
    };
  } catch {
    return null;
  }
}

function requireDemoAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  let token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
  if (!token && req.headers.cookie) {
    const cookie = req.headers.cookie
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(`${SESSION_COOKIE_NAME}=`));
    if (cookie) token = decodeURIComponent(cookie.slice(SESSION_COOKIE_NAME.length + 1));
  }
  if (!token) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const user = verifyToken(token);
  if (!user) {
    res.status(401).json({ error: 'Session expired.' });
    return;
  }
  req.user = user;
  next();
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader(
    'Set-Cookie',
    [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      isHttps ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax',
    ].join('; ')
  );
}

/**
 * Isolated dev-only sandbox router. NEVER mounted when DATABASE_URL is configured or NODE_ENV === 'production'.
 */
export function createDemoSandboxRouter(): Router {
  const router = Router();
  let db: EcosystemDatabase = loadDatabase();

  router.use(express.json({ limit: '2mb' }));

  router.post('/auth/request-otp', (req, res) => {
    const { countryCode = '+91', phone } = req.body || {};
    const norm = normalizePhone(countryCode, phone);
    if (norm.local.length < 7) {
      res.status(400).json({ error: 'Please enter a valid mobile number.' });
      return;
    }
    const otpCode = '4821';
    otpChallenges.set(`${norm.cc}:${norm.local}`, { code: otpCode, expiresAt: Date.now() + 300_000 });
    const known = db.accounts.find((a) => a.localPhone === norm.local);
    res.json({
      sent: true,
      maskedPhone: `${norm.cc} ******${norm.local.slice(-4)}`,
      demoMode: true,
      demoOtpHint: otpCode,
      recognizedRoleLabel: known ? known.roleLabel : 'New Rider Account',
    });
  });

  router.post('/auth/verify-otp', (req, res) => {
    const { countryCode = '+91', phone, otp, name } = req.body || {};
    const norm = normalizePhone(countryCode, phone);
    const challenge = otpChallenges.get(`${norm.cc}:${norm.local}`);
    if (!challenge || challenge.expiresAt < Date.now() || String(otp).trim() !== challenge.code) {
      res.status(401).json({ error: 'Invalid or expired sandbox OTP.' });
      return;
    }
    otpChallenges.delete(`${norm.cc}:${norm.local}`);
    let account: ServerAccount | undefined = db.accounts.find((a) => a.localPhone === norm.local);
    if (!account) {
      const displayName = typeof name === 'string' && name.trim() ? name.trim() : 'Hyderabad Rider';
      account = {
        id: 'rider-1',
        name: displayName,
        phone: norm.full,
        countryCode: norm.cc,
        localPhone: norm.local,
        role: 'rider',
        roleLabel: 'Rider Account',
        area: db.riderProfile.area,
        avatarInitials: 'HR',
        isDemoAccount: true,
      };
    }
    const token = signToken(account);
    setSessionCookie(req, res, token);
    res.json({ token, user: sanitizeAccount(account), demoMode: true });
  });

  router.post('/auth/password-login', async (req, res) => {
    const { countryCode = '+91', phone, password } = req.body || {};
    const norm = normalizePhone(countryCode, phone);
    if (norm.local.length < 7 || typeof password !== 'string' || password.length < 6) {
      res.status(400).json({ error: 'Enter a valid mobile number and password (min 6 characters).' });
      return;
    }
    const account = db.accounts.find((a) => a.localPhone === norm.local);
    if (!account) {
      res.status(401).json({ error: 'Invalid mobile number or password.' });
      return;
    }
    const sandboxDefault = process.env.DEMO_ACCOUNT_PASSWORD || 'bikesos123';
    const ok = account.passwordHash
      ? await verifyPassword(password, account.passwordHash)
      : account.isDemoAccount && password === sandboxDefault;
    if (!ok) {
      res.status(401).json({ error: 'Invalid mobile number or password.' });
      return;
    }
    const token = signToken(account);
    setSessionCookie(req, res, token);
    res.json({ token, user: sanitizeAccount(account), demoMode: true });
  });

  router.post('/auth/password-register', async (req, res) => {
    const { countryCode = '+91', phone, password, fullName, name } = req.body || {};
    const norm = normalizePhone(countryCode, phone);
    if (norm.local.length < 7) {
      res.status(400).json({ error: 'Please enter a valid mobile number.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }
    if (db.accounts.some((a) => a.localPhone === norm.local)) {
      res.status(409).json({ error: 'An account with this mobile number already exists. Sign in instead.' });
      return;
    }
    const displayName =
      typeof fullName === 'string' && fullName.trim()
        ? fullName.trim()
        : typeof name === 'string' && name.trim()
          ? name.trim()
          : 'Hyderabad Rider';
    const initials = displayName
      .split(' ')
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();
    const account: ServerAccount = {
      id: `rider-${Date.now()}`,
      name: displayName,
      phone: norm.full,
      countryCode: norm.cc,
      localPhone: norm.local,
      role: 'rider',
      roleLabel: 'Rider Account',
      area: db.riderProfile.area,
      avatarInitials: initials || 'HR',
      isDemoAccount: false,
      passwordHash: await hashPassword(password),
    };
    db.accounts.push(account);
    saveDatabase(db);
    const token = signToken(account);
    setSessionCookie(req, res, token);
    res.status(201).json({ token, user: sanitizeAccount(account), demoMode: true });
  });

  router.post('/auth/partner-register', async (req, res) => {
    const {
      accountType = 'garage',
      countryCode = '+91',
      phone,
      password,
      fullName,
      businessName,
      branchName,
      brandName = 'Honda',
      area = 'Madhapur',
      address,
    } = req.body || {};

    const norm = normalizePhone(countryCode, phone);
    if (norm.local.length < 7) {
      res.status(400).json({ error: 'Please enter a valid mobile number.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }
    if (!fullName || !String(fullName).trim() || !businessName || !String(businessName).trim()) {
      res.status(400).json({ error: 'Full name and business/outlet name are required.' });
      return;
    }
    if (db.accounts.some((a) => a.localPhone === norm.local)) {
      res.status(409).json({ error: 'An account with this mobile number already exists. Sign in instead.' });
      return;
    }

    const isManager = String(accountType).toLowerCase() === 'manager';
    const areaMeta = HYDERABAD_AREAS.find((a) => a.name === area) || HYDERABAD_AREAS[0];
    const outletId = `${isManager ? 'show' : 'gar'}-${Date.now()}`;
    const displayName = String(fullName).trim();
    const outletTitle = String(branchName || `${businessName} ${areaMeta.name}`).trim();
    const initials = displayName
      .split(' ')
      .filter(Boolean)
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

    const newOutlet: ServiceOutlet = {
      id: outletId,
      name: outletTitle,
      type: isManager ? 'showroom' : 'garage',
      brand: isManager ? String(brandName || 'Honda') : 'Multi-Brand',
      area: areaMeta.name,
      address: String(address || `${areaMeta.name}, Hyderabad`).trim(),
      lat: areaMeta.lat,
      lng: areaMeta.lng,
      mapX: areaMeta.mapX,
      mapY: areaMeta.mapY,
      phone: norm.full,
      operatingHours: isManager ? '09:00–20:00' : '08:00–22:00',
      isOpenNow: true,
      sosEnabled: false,
      isVerified: false,
      verificationStatus: 'pending',
      isCallOnly: false,
      rating: 4.5,
      reviewCount: 0,
      complaintsCount: 0,
      qualityFlagged: false,
      servicesOffered: ['General Service', 'Oil Change', 'Brake Inspection'],
      supportedBrands: isManager ? [String(brandName || 'Honda')] : ['Honda', 'Hero', 'TVS', 'Bajaj'],
      capacityPerSlot: isManager ? 3 : 2,
      bookedSlots: {},
      subscriptionPlan: isManager ? 'showroom_monthly_4999' : 'garage_launch_49',
      subscriptionStatus: 'active',
      renewalDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      extraSupervisorsCount: 0,
      sparesInventory: [],
    };
    db.outlets.unshift(newOutlet);

    const account: ServerAccount = {
      id: `${isManager ? 'acc-mgr' : 'acc-gar'}-${Date.now()}`,
      name: displayName,
      phone: norm.full,
      countryCode: norm.cc,
      localPhone: norm.local,
      role: isManager ? 'manager' : 'garage',
      roleLabel: `${isManager ? 'Showroom Manager' : 'Garage Partner'} · ${outletTitle}`,
      outletId,
      area: areaMeta.name,
      avatarInitials: initials || 'BP',
      isDemoAccount: false,
      passwordHash: await hashPassword(password),
    };
    db.accounts.push(account);
    saveDatabase(db);

    const token = signToken(account);
    setSessionCookie(req, res, token);
    res.status(201).json({ token, user: sanitizeAccount(account), outlet: newOutlet, demoMode: true });
  });

  router.post('/ecosystem/supervisors/create', requireDemoAuth, async (req: AuthenticatedRequest, res) => {
    if (!req.user || (req.user.role !== 'manager' && req.user.role !== 'admin')) {
      res.status(403).json({ error: 'Only Showroom Managers or Super Admins can register supervisors.' });
      return;
    }
    const { branchId, name, countryCode = '+91', phone, password } = req.body || {};
    const norm = normalizePhone(countryCode, phone);
    if (!name || !String(name).trim() || norm.local.length < 7) {
      res.status(400).json({ error: 'Supervisor name and valid mobile number are required.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 6) {
      res.status(400).json({ error: 'Initial password must be at least 6 characters.' });
      return;
    }
    if (db.accounts.some((a) => a.localPhone === norm.local)) {
      res.status(409).json({ error: 'An account with this mobile number already exists.' });
      return;
    }

    const supId = `sup-${Date.now()}`;
    const resolvedBranchId = String(branchId || req.user.outletId || 'show-1');
    const supName = String(name).trim();
    const initials = supName
      .split(' ')
      .filter(Boolean)
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

    const supervisor = {
      id: supId,
      branchId: resolvedBranchId,
      name: supName,
      phone: norm.full,
      active: true,
      assignedJobsCount: 0,
      completedJobsCount: 0,
      permissions: {
        assignMechanics: true,
        createWalkIns: true,
        updateParts: true,
        requestCustomerApproval: true,
      },
    };
    db.supervisors.push(supervisor);

    const account: ServerAccount = {
      id: `acc-${supId}`,
      name: supName,
      phone: norm.full,
      countryCode: norm.cc,
      localPhone: norm.local,
      role: 'supervisor',
      roleLabel: `Showroom Supervisor · ${supName}`,
      outletId: resolvedBranchId,
      supervisorId: supId,
      area: req.user.area || 'Madhapur',
      avatarInitials: initials || 'SV',
      isDemoAccount: false,
      passwordHash: await hashPassword(password),
    };
    db.accounts.push(account);
    saveDatabase(db);
    res.status(201).json({ supervisor, account: sanitizeAccount(account) });
  });

  router.post('/ecosystem/admin-staff/create', requireDemoAuth, async (req: AuthenticatedRequest, res) => {
    if (!req.user || req.user.role !== 'admin') {
      res.status(403).json({ error: 'Super Admin access required.' });
      return;
    }
    const { fullName, countryCode = '+91', phone, password, adminRole = 'Operations Admin' } = req.body || {};
    const norm = normalizePhone(countryCode, phone);
    if (!fullName || !String(fullName).trim() || norm.local.length < 7) {
      res.status(400).json({ error: 'Admin name and valid mobile number are required.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }
    if (db.accounts.some((a) => a.localPhone === norm.local)) {
      res.status(409).json({ error: 'An account with this mobile number already exists.' });
      return;
    }

    const displayName = String(fullName).trim();
    const initials = displayName
      .split(' ')
      .filter(Boolean)
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

    const allowedRoles: AdminTeamMember['adminRole'][] = [
      'Super Admin',
      'Operations Admin',
      'Garage Onboarding Admin',
      'Showroom Admin',
      'Customer Support',
      'Finance Admin',
    ];
    const resolvedAdminRole: AdminTeamMember['adminRole'] = allowedRoles.includes(
      adminRole as AdminTeamMember['adminRole']
    )
      ? (adminRole as AdminTeamMember['adminRole'])
      : 'Operations Admin';

    const teamMember: AdminTeamMember = {
      id: `adm-${Date.now()}`,
      name: displayName,
      email: `${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '.')}@bikesos.in`,
      adminRole: resolvedAdminRole,
      permissions: ['SOS Ops', 'Partner Verification', 'Refunds', 'Audit'],
      active: true,
    };
    db.adminTeam.push(teamMember);

    const account: ServerAccount = {
      id: `acc-${teamMember.id}`,
      name: displayName,
      phone: norm.full,
      countryCode: norm.cc,
      localPhone: norm.local,
      role: 'admin',
      roleLabel: `BIKE SOS ${adminRole}`,
      area: 'Hyderabad HQ',
      avatarInitials: initials || 'AD',
      isDemoAccount: false,
      passwordHash: await hashPassword(password),
    };
    db.accounts.push(account);
    saveDatabase(db);
    res.status(201).json({ teamMember, account: sanitizeAccount(account) });
  });

  router.get('/auth/demo-accounts', (_req, res) => {
    res.json({
      demoMode: true,
      accounts: db.accounts.map((a) => ({
        id: a.id,
        name: a.name,
        phone: a.phone,
        role: a.role,
        roleLabel: a.roleLabel,
        avatarInitials: a.avatarInitials,
      })),
    });
  });

  router.post('/auth/demo-login', (req, res) => {
    const account = db.accounts.find((a) => a.id === req.body?.accountId);
    if (!account) {
      res.status(404).json({ error: 'Demo account not found.' });
      return;
    }
    const token = signToken(account);
    setSessionCookie(req, res, token);
    res.json({ token, user: sanitizeAccount(account), demoMode: true });
  });

  router.get('/auth/me', requireDemoAuth, (req: AuthenticatedRequest, res) => {
    res.json({ user: req.user, demoMode: true });
  });

  router.post('/auth/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0`);
    res.json({ ok: true });
  });

  router.get('/ecosystem/bootstrap', requireDemoAuth, (req: AuthenticatedRequest, res) => {
    res.json({ user: req.user, demoMode: true, data: scopeDataForRole(db, req.user!) });
  });

  router.post('/ecosystem/reset', requireDemoAuth, (req: AuthenticatedRequest, res) => {
    db = createSeedDatabase();
    saveDatabase(db);
    res.json({ ok: true, data: scopeDataForRole(db, req.user!) });
  });

  // Minimal sandbox CRUD pass-through for preview continuity when ALLOW_DEMO_MODE=true
  router.patch('/ecosystem/rider/profile', requireDemoAuth, (req, res) => {
    Object.assign(db.riderProfile, req.body || {});
    if (typeof req.body?.area === 'string') {
      const found = HYDERABAD_AREAS.find((a) => a.name === req.body.area);
      if (found) Object.assign(db.riderProfile, { lat: found.lat, lng: found.lng, mapX: found.mapX, mapY: found.mapY });
    }
    saveDatabase(db);
    res.json({ riderProfile: db.riderProfile });
  });

  router.post('/ecosystem/sos', requireDemoAuth, (req, res) => {
    const { issueSummary, paymentMethod = 'UPI', vehicleId } = req.body || {};
    const veh = db.vehicles.find((v) => v.id === vehicleId) || db.vehicles[0];
    const rp = db.riderProfile;
    const eligible = db.outlets
      .filter((o) => o.type === 'garage' && o.verificationStatus === 'approved' && o.sosEnabled && !o.temporaryPause)
      .map((o) => ({ outlet: o, dist: haversineKm(rp.lat, rp.lng, o.lat, o.lng) }))
      .sort((a, b) => a.dist - b.dist);
    const first = eligible[0];
    const id = `SOS-${Math.floor(9100 + Math.random() * 899)}`;
    if (!first) {
      const ref: RefundRecord = {
        id: `REF-${Math.floor(300 + Math.random() * 699)}`,
        sosRequestId: id,
        riderId: rp.id,
        riderName: rp.name,
        amount: 50,
        reason: 'No SOS-enabled garage online.',
        eligibility: 'Eligible — No Garage Accepted',
        status: 'none',
        paymentRef: `UPI-${Date.now().toString().slice(-6)}`,
        createdAt: nowDateTimeStr(),
      };
      db.refunds.unshift(ref);
      saveDatabase(db);
      res.status(201).json({ sos: null, refund: ref });
      return;
    }
    const fees = computeGarageSOSFee(first.dist);
    const newSos: SOSRequest = {
      id,
      riderId: rp.id,
      riderName: rp.name,
      vehicleId: veh.id,
      vehicleLabel: `${veh.brand} ${veh.model} · ${veh.regNumber}`,
      vehicleBrand: veh.brand,
      area: rp.area,
      address: rp.address,
      lat: rp.lat,
      lng: rp.lng,
      mapX: rp.mapX,
      mapY: rp.mapY,
      gpsAccuracyMeters: rp.gpsAccuracy,
      issueSummary: String(issueSummary || 'Roadside breakdown'),
      status: 'offered',
      eligibleGarageIds: eligible.map((e) => e.outlet.id),
      currentGarageId: first.outlet.id,
      rejectedGarageIds: [],
      attemptNumber: 1,
      countdownSeconds: 60,
      garageDistanceKm: first.dist,
      etaMinutes: Math.max(4, Math.round(first.dist * 3.2)),
      bikeSosFee: 50,
      garageBaseFee: fees.base,
      extraKmFee: fees.extra,
      totalGarageFee: fees.total,
      paymentMethod,
      bikeSosFeePaid: true,
      refundStatus: 'none',
      createdAt: nowDateTimeStr(),
      timeline: [{ time: nowTimeStr(), label: `Offered to ${first.outlet.name}`, detail: `${first.dist} km away` }],
    };
    db.sosRequests.unshift(newSos);
    saveDatabase(db);
    res.status(201).json({ sos: newSos });
  });

  router.post('/ecosystem/sos/:id/respond', requireDemoAuth, (req, res) => {
    const sos = db.sosRequests.find((s) => s.id === req.params.id);
    if (!sos) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (req.body?.action === 'accept') {
      sos.status = 'accepted';
      sos.countdownSeconds = 0;
    } else {
      sos.status = 'failed_no_garage';
      if (!db.refunds.some((refund) => refund.sosRequestId === sos.id)) {
        db.refunds.unshift({
          id: `REF-${Math.floor(300 + Math.random() * 699)}`,
          sosRequestId: sos.id,
          riderId: sos.riderId,
          riderName: sos.riderName,
          amount: sos.bikeSosFee,
          reason: 'All eligible garages declined or timed out.',
          eligibility: 'Eligible — No Garage Accepted',
          status: 'none',
          paymentRef: '',
          createdAt: nowDateTimeStr(),
        });
        sos.refundStatus = 'none';
        sos.refundReason = 'All eligible garages declined or timed out.';
      }
    }
    saveDatabase(db);
    res.json({ ok: true });
  });

  router.post('/ecosystem/refunds/:sosRequestId/request', requireDemoAuth, (req: AuthenticatedRequest, res) => {
    const user = req.user;
    if (!user || user.role !== 'rider') {
      res.status(403).json({ error: 'Only the SOS rider can request this refund.' });
      return;
    }

    const refund = db.refunds.find(
      (item) =>
        item.sosRequestId === req.params.sosRequestId &&
        (item.riderId === user.id || item.riderId === 'rider-1')
    );
    if (!refund) {
      res.status(404).json({ error: 'Eligible SOS refund record not found.' });
      return;
    }
    const sos = db.sosRequests.find((item) => item.id === refund.sosRequestId);
    const eligibleReason =
      refund.eligibility === 'Eligible — No Garage Accepted' ||
      refund.eligibility === 'Eligible — Unable to Service On-Site' ||
      refund.eligibility === 'Eligible — Rider Cancelled Before Acceptance';
    const eligibleSos =
      !sos ||
      (sos.bikeSosFeePaid &&
        (sos.status === 'failed_no_garage' ||
          sos.status === 'unable_to_service' ||
          (sos.status === 'cancelled' &&
            refund.eligibility === 'Eligible — Rider Cancelled Before Acceptance')));
    if (!eligibleReason || !eligibleSos || refund.amount <= 0) {
      res.status(409).json({ error: 'This SOS request is not eligible for a refund.' });
      return;
    }
    if (refund.requestedAt) {
      res.json({ refund, alreadyRequested: true });
      return;
    }
    if (refund.status !== 'none') {
      res.status(409).json({ error: 'This refund request is already being reviewed or resolved.' });
      return;
    }

    refund.status = 'initiated';
    refund.requestedAt = new Date().toISOString();
    refund.requestNote = String(req.body?.requestNote || '').trim().slice(0, 400) || undefined;
    if (sos) sos.refundStatus = 'initiated';
    saveDatabase(db);
    res.status(201).json({ refund, alreadyRequested: false });
  });

  router.patch('/ecosystem/refunds/:refundId/review', requireDemoAuth, (req: AuthenticatedRequest, res) => {
    if (!req.user || req.user.role !== 'admin') {
      res.status(403).json({ error: 'Super Admin access required.' });
      return;
    }

    const refund = db.refunds.find((item) => item.id === req.params.refundId);
    const status = req.body?.status;
    const note = String(req.body?.note || '').trim();
    if (!refund) {
      res.status(404).json({ error: 'Refund record not found.' });
      return;
    }
    if (refund.status !== 'initiated' || (status !== 'APPROVED' && status !== 'REJECTED')) {
      res.status(409).json({ error: 'Only a pending refund request can be reviewed.' });
      return;
    }
    if (status === 'REJECTED' && note.length < 3) {
      res.status(400).json({ error: 'A rejection reason of at least 3 characters is required.' });
      return;
    }

    refund.status = status === 'APPROVED' ? 'processing' : 'rejected';
    refund.reviewedAt = new Date().toISOString();
    refund.reviewerName = req.user.name;
    refund.reviewNote = note || undefined;
    const sos = db.sosRequests.find((item) => item.id === refund.sosRequestId);
    if (sos) sos.refundStatus = refund.status;
    saveDatabase(db);
    res.json({ refund });
  });

  router.patch('/ecosystem/sos/:id/status', requireDemoAuth, (req, res) => {
    const sos = db.sosRequests.find((s) => s.id === req.params.id);
    if (sos && req.body?.action === 'cancel') {
      if (sos.status !== 'searching' && sos.status !== 'offered') {
        res.status(409).json({ error: 'An SOS can only be cancelled before a garage accepts it.' });
        return;
      }
      sos.status = 'cancelled';
      sos.currentGarageId = null;
      if (sos.bikeSosFeePaid && !db.refunds.some((refund) => refund.sosRequestId === sos.id)) {
        db.refunds.unshift({
          id: `REF-${Math.floor(300 + Math.random() * 699)}`,
          sosRequestId: sos.id,
          riderId: sos.riderId,
          riderName: sos.riderName,
          amount: sos.bikeSosFee,
          reason: 'The rider cancelled before a garage accepted the SOS request.',
          eligibility: 'Eligible — Rider Cancelled Before Acceptance',
          status: 'none',
          paymentRef: '',
          createdAt: nowDateTimeStr(),
        });
        sos.refundStatus = 'none';
        sos.refundReason = 'Cancelled before a garage accepted.';
      }
      saveDatabase(db);
      res.json({ ok: true, refundEligible: sos.bikeSosFeePaid });
      return;
    }
    if (sos && req.body?.status) {
      sos.status = req.body.status as SOSStatus;
      if (sos.status === 'unable_to_service' && !db.refunds.some((refund) => refund.sosRequestId === sos.id)) {
        const reason = 'The mechanic could not service the bike on-site.';
        db.refunds.unshift({
          id: `REF-${Math.floor(300 + Math.random() * 699)}`,
          sosRequestId: sos.id,
          riderId: sos.riderId,
          riderName: sos.riderName,
          amount: sos.bikeSosFee,
          reason,
          eligibility: 'Eligible — Unable to Service On-Site',
          status: 'none',
          paymentRef: '',
          createdAt: nowDateTimeStr(),
        });
        sos.refundStatus = 'none';
        sos.refundReason = reason;
      }
    }
    saveDatabase(db);
    res.json({ ok: true });
  });

  router.post('/ecosystem/outlets/:id/toggle-sos', requireDemoAuth, (req, res) => {
    const o = db.outlets.find((x) => x.id === req.params.id);
    if (o) o.sosEnabled = !o.sosEnabled;
    saveDatabase(db);
    res.json({ outlet: o });
  });

  router.post('/ecosystem/outlets/register', requireDemoAuth, (req, res) => {
    const newOutlet: ServiceOutlet = {
      ...db.outlets[0],
      id: `gar-${Date.now()}`,
      name: String(req.body?.name || 'New Garage'),
      verificationStatus: 'pending',
      isVerified: false,
      sosEnabled: false,
    };
    db.outlets.unshift(newOutlet);
    saveDatabase(db);
    res.status(201).json({ outlet: newOutlet });
  });

  router.post('/ecosystem/bookings', requireDemoAuth, (req, res) => {
    const b = req.body || {};
    const newBooking: ServiceBooking = {
      id: `BK-${Date.now().toString().slice(-4)}`,
      riderId: 'rider-1',
      riderName: db.riderProfile.name,
      riderPhoneMasked: '+91 91*** **220',
      vehicleId: db.vehicles[0].id,
      vehicleLabel: `${db.vehicles[0].brand} ${db.vehicles[0].model}`,
      vehicleBrand: db.vehicles[0].brand,
      outletId: b.outletId,
      outletName: 'BIKE SOS Partner',
      outletType: 'garage',
      serviceType: b.serviceType || 'General Service',
      problemDescription: b.problemDescription || '',
      date: b.date,
      timeSlot: b.timeSlot,
      sparesRequested: [],
      status: 'pending',
      estimatedCost: Number(b.estimatedCost) || 650,
      isWalkIn: Boolean(b.isWalkIn),
      createdAt: nowDateTimeStr(),
    };
    db.bookings.unshift(newBooking);
    saveDatabase(db);
    res.status(201).json({ booking: newBooking });
  });

  router.patch('/ecosystem/bookings/:id', requireDemoAuth, (req, res) => {
    const bk = db.bookings.find((x) => x.id === req.params.id);
    if (bk && req.body?.status) bk.status = req.body.status as BookingStatus;
    saveDatabase(db);
    res.json({ booking: bk });
  });

  return router;
}
