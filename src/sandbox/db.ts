import fs from 'fs';
import path from 'path';
import {
  AdminTeamMember,
  AppNotification,
  AuditLog,
  AuthRole,
  AuthUser,
  Complaint,
  MarketplaceVehicle,
  Mechanic,
  RefundRecord,
  ServiceBooking,
  ServiceHistoryRecord,
  ServiceOutlet,
  SOSRequest,
  SparePartListing,
  SubscriptionInvoice,
  Supervisor,
  SupportTicket,
  Vehicle,
} from './types';
import {
  HYDERABAD_AREAS,
  INITIAL_ADMIN_TEAM,
  INITIAL_AUDIT_LOGS,
  INITIAL_BOOKINGS,
  INITIAL_COMPLAINTS,
  INITIAL_HISTORY,
  INITIAL_INVOICES,
  INITIAL_MARKETPLACE_VEHICLES,
  INITIAL_MECHANICS,
  INITIAL_NOTIFICATIONS,
  INITIAL_OUTLETS,
  INITIAL_REFUNDS,
  INITIAL_SOS_REQUESTS,
  INITIAL_SPARES_CATALOG,
  INITIAL_SUPERVISORS,
  INITIAL_SUPPORT_TICKETS,
  INITIAL_VEHICLES,
} from './seedData';

export interface RiderProfileData {
  id: string;
  name: string;
  phone: string;
  area: string;
  address: string;
  lat: number;
  lng: number;
  mapX: number;
  mapY: number;
  gpsAccuracy: number;
  trustedContact: string;
  onboarded: boolean;
}

export interface ServerAccount extends AuthUser {
  countryCode: string;
  localPhone: string;
  roleLabel: string;
  passwordHash?: string;
}

export interface EcosystemDatabase {
  accounts: ServerAccount[];
  riderProfile: RiderProfileData;
  vehicles: Vehicle[];
  outlets: ServiceOutlet[];
  supervisors: Supervisor[];
  mechanics: Mechanic[];
  sosRequests: SOSRequest[];
  bookings: ServiceBooking[];
  history: ServiceHistoryRecord[];
  marketplaceVehicles: MarketplaceVehicle[];
  sparesCatalog: SparePartListing[];
  refunds: RefundRecord[];
  complaints: Complaint[];
  invoices: SubscriptionInvoice[];
  notifications: AppNotification[];
  supportTickets: SupportTicket[];
  adminTeam: AdminTeamMember[];
  auditLogs: AuditLog[];
}

export const DEMO_ACCOUNTS: ServerAccount[] = [
  {
    id: 'rider-1',
    name: 'Ananya Reddy',
    phone: '+91 91210 88220',
    countryCode: '+91',
    localPhone: '9121088220',
    role: 'rider',
    roleLabel: 'Rider · Honda Activa 6G & Classic 350',
    area: 'Madhapur',
    avatarInitials: 'AR',
    isDemoAccount: true,
  },
  {
    id: 'acc-garage-1',
    name: 'Srinivas Rao',
    phone: '+91 90001 11201',
    countryCode: '+91',
    localPhone: '9000111201',
    role: 'garage',
    roleLabel: 'Garage Partner · Sri Sai Bike Care',
    outletId: 'gar-1',
    area: 'Madhapur',
    avatarInitials: 'SR',
    isDemoAccount: true,
  },
  {
    id: 'acc-manager-1',
    name: 'Karthik P. (Prime Motors)',
    phone: '+91 98490 11220',
    countryCode: '+91',
    localPhone: '9849011220',
    role: 'manager',
    roleLabel: 'Showroom Manager · Prime Motors Madhapur',
    outletId: 'show-1',
    area: 'Madhapur',
    avatarInitials: 'KP',
    isDemoAccount: true,
  },
  {
    id: 'acc-sup-1',
    name: 'Suresh Babu',
    phone: '+91 98490 33441',
    countryCode: '+91',
    localPhone: '9849033441',
    role: 'supervisor',
    roleLabel: 'Showroom Supervisor · Prime Motors Bay 1',
    outletId: 'show-1',
    supervisorId: 'sup-1',
    area: 'Madhapur',
    avatarInitials: 'SB',
    isDemoAccount: true,
  },
  {
    id: 'admin-1',
    name: 'Vinay Deep A.',
    phone: '+91 90000 99999',
    countryCode: '+91',
    localPhone: '9000099999',
    role: 'admin',
    roleLabel: 'BIKE SOS Super Admin · Hyderabad Command',
    area: 'Hyderabad HQ',
    avatarInitials: 'VD',
    isDemoAccount: true,
  },
];

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.max(0.4, Number((R * c).toFixed(1)));
}

export function computeGarageSOSFee(distanceKm: number): { base: number; extra: number; total: number } {
  const base = 250;
  const extraKm = Math.max(0, Math.ceil(distanceKm - 5));
  const extra = extraKm * 10;
  return { base, extra, total: base + extra };
}

export function createSeedDatabase(): EcosystemDatabase {
  return {
    accounts: JSON.parse(JSON.stringify(DEMO_ACCOUNTS)),
    riderProfile: {
      id: 'rider-1',
      name: 'Ananya Reddy',
      phone: '+91 91210 88220',
      area: 'Madhapur',
      address: 'Cyber Pearl Gate 2, Hitech City Rd, Madhapur, Hyderabad',
      lat: 17.4486,
      lng: 78.3908,
      mapX: 34,
      mapY: 42,
      gpsAccuracy: 9,
      trustedContact: '+91 98480 11223 (Karthik)',
      onboarded: true,
    },
    vehicles: JSON.parse(JSON.stringify(INITIAL_VEHICLES)),
    outlets: JSON.parse(JSON.stringify(INITIAL_OUTLETS)),
    supervisors: JSON.parse(JSON.stringify(INITIAL_SUPERVISORS)),
    mechanics: JSON.parse(JSON.stringify(INITIAL_MECHANICS)),
    sosRequests: JSON.parse(JSON.stringify(INITIAL_SOS_REQUESTS)),
    bookings: JSON.parse(JSON.stringify(INITIAL_BOOKINGS)),
    history: JSON.parse(JSON.stringify(INITIAL_HISTORY)),
    marketplaceVehicles: JSON.parse(JSON.stringify(INITIAL_MARKETPLACE_VEHICLES)),
    sparesCatalog: JSON.parse(JSON.stringify(INITIAL_SPARES_CATALOG)),
    refunds: JSON.parse(JSON.stringify(INITIAL_REFUNDS)),
    complaints: JSON.parse(JSON.stringify(INITIAL_COMPLAINTS)),
    invoices: JSON.parse(JSON.stringify(INITIAL_INVOICES)),
    notifications: JSON.parse(JSON.stringify(INITIAL_NOTIFICATIONS)),
    supportTickets: JSON.parse(JSON.stringify(INITIAL_SUPPORT_TICKETS)),
    adminTeam: JSON.parse(JSON.stringify(INITIAL_ADMIN_TEAM)),
    auditLogs: JSON.parse(JSON.stringify(INITIAL_AUDIT_LOGS)),
  };
}

const DATA_DIR = path.resolve(process.cwd(), '.data');
const DB_FILE = path.resolve(DATA_DIR, 'bikesos-db.json');

export function loadDatabase(): EcosystemDatabase {
  try {
    if (!DB_FILE.startsWith(DATA_DIR + path.sep)) {
      return createSeedDatabase();
    }
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<EcosystemDatabase>;
      return { ...createSeedDatabase(), ...parsed };
    }
  } catch {
    // Fallback cleanly to fresh seed
  }
  return createSeedDatabase();
}

export function saveDatabase(db: EcosystemDatabase): void {
  try {
    if (!DB_FILE.startsWith(DATA_DIR + path.sep)) return;
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
  } catch {
    // Non-fatal in read-only environments
  }
}

export function scopeDataForRole(db: EcosystemDatabase, user: AuthUser) {
  const role: AuthRole = user.role;

  if (role === 'admin') {
    return {
      riderProfile: db.riderProfile,
      vehicles: db.vehicles,
      outlets: db.outlets,
      supervisors: db.supervisors,
      mechanics: db.mechanics,
      sosRequests: db.sosRequests,
      bookings: db.bookings,
      history: db.history,
      marketplaceVehicles: db.marketplaceVehicles,
      sparesCatalog: db.sparesCatalog,
      refunds: db.refunds,
      complaints: db.complaints,
      invoices: db.invoices,
      notifications: db.notifications,
      supportTickets: db.supportTickets,
      adminTeam: db.adminTeam,
      auditLogs: db.auditLogs,
    };
  }

  if (role === 'rider') {
    return {
      riderProfile: db.riderProfile,
      vehicles: db.vehicles.filter((v) => v.riderId === user.id || v.riderId === 'rider-1'),
      outlets: db.outlets.filter((o) => o.verificationStatus === 'approved'),
      supervisors: [],
      mechanics: [],
      sosRequests: db.sosRequests.filter((s) => s.riderId === user.id || s.riderId === 'rider-1'),
      bookings: db.bookings.filter((b) => b.riderId === user.id || b.riderId === 'rider-1'),
      history: db.history,
      marketplaceVehicles: db.marketplaceVehicles.filter(
        (m) => m.status === 'approved' || m.sellerName.includes(user.name)
      ),
      sparesCatalog: db.sparesCatalog,
      refunds: db.refunds.filter((r) => r.riderId === user.id || r.riderId === 'rider-1'),
      complaints: db.complaints.filter((c) => c.riderId === user.id || c.riderId === 'rider-1'),
      invoices: [],
      notifications: db.notifications.filter((n) => n.targetRole === 'rider' || n.targetRole === 'all'),
      supportTickets: db.supportTickets,
      adminTeam: [],
      auditLogs: [],
    };
  }

  if (role === 'garage') {
    const garages = db.outlets.filter(
      (o) => o.type === 'garage' && (!user.isDemoAccount && user.outletId ? o.id === user.outletId : true)
    );
    const managedIds = new Set(garages.map((g) => g.id));
    return {
      riderProfile: db.riderProfile,
      vehicles: [],
      outlets: garages,
      supervisors: [],
      mechanics: db.mechanics.filter((m) => managedIds.has(m.outletId)),
      sosRequests: db.sosRequests.filter((s) =>
        s.currentGarageId ? managedIds.has(s.currentGarageId) : s.eligibleGarageIds.some((id) => managedIds.has(id))
      ),
      bookings: db.bookings.filter((b) => managedIds.has(b.outletId)),
      history: [],
      marketplaceVehicles: [],
      sparesCatalog: db.sparesCatalog,
      refunds: [],
      complaints: db.complaints.filter((c) => managedIds.has(c.outletId)),
      invoices: db.invoices.filter((i) => managedIds.has(i.outletId)),
      notifications: db.notifications.filter((n) => n.targetRole === 'garage' || n.targetRole === 'all'),
      supportTickets: [],
      adminTeam: [],
      auditLogs: [],
    };
  }

  if (role === 'manager') {
    const showrooms = db.outlets.filter(
      (o) => o.type === 'showroom' && (!user.isDemoAccount && user.outletId ? o.id === user.outletId : true)
    );
    const branchIds = new Set(showrooms.map((s) => s.id));
    return {
      riderProfile: db.riderProfile,
      vehicles: [],
      outlets: showrooms,
      supervisors: db.supervisors.filter((s) => branchIds.has(s.branchId)),
      mechanics: db.mechanics.filter((m) => branchIds.has(m.outletId)),
      sosRequests: [],
      bookings: db.bookings.filter((b) => branchIds.has(b.outletId)),
      history: db.history,
      marketplaceVehicles: [],
      sparesCatalog: db.sparesCatalog,
      refunds: [],
      complaints: db.complaints.filter((c) => branchIds.has(c.outletId)),
      invoices: db.invoices.filter((i) => branchIds.has(i.outletId)),
      notifications: db.notifications.filter((n) => n.targetRole === 'manager' || n.targetRole === 'all'),
      supportTickets: [],
      adminTeam: [],
      auditLogs: [],
    };
  }

  // supervisor
  const supShowrooms = db.outlets.filter(
    (o) => o.type === 'showroom' && (user.outletId ? o.id === user.outletId : true)
  );
  const branchIds = new Set(supShowrooms.map((s) => s.id));
  return {
    riderProfile: db.riderProfile,
    vehicles: [],
    outlets: supShowrooms,
    supervisors: db.supervisors.filter((s) => branchIds.has(s.branchId)),
    mechanics: db.mechanics.filter((m) => branchIds.has(m.outletId)),
    sosRequests: [],
    bookings: db.bookings.filter((b) => branchIds.has(b.outletId)),
    history: db.history,
    marketplaceVehicles: [],
    sparesCatalog: [],
    refunds: [],
    complaints: [],
    invoices: [],
    notifications: db.notifications.filter((n) => n.targetRole === 'supervisor' || n.targetRole === 'all'),
    supportTickets: [],
    adminTeam: [],
    auditLogs: [],
  };
}

export { HYDERABAD_AREAS };
