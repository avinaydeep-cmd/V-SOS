import { AuthRoleType, BillingCadence, PrismaClient, SubscriptionOwnerType, VerificationStatus } from '@prisma/client';
import { hashPassword } from '../src/modules/auth/auth.service';

const prisma = new PrismaClient();

async function main() {
  console.log('Seeding BIKE SOS PostgreSQL baseline...');
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  if (!adminPassword) {
    throw new Error('SEED_ADMIN_PASSWORD must be set before seeding the admin account.');
  }
  const garagePassword = process.env.SEED_GARAGE_PASSWORD;
  if (!garagePassword) {
    throw new Error('SEED_GARAGE_PASSWORD must be set before seeding the garage account.');
  }
  const adminPasswordHash = await hashPassword(adminPassword);
  const garagePasswordHash = await hashPassword(garagePassword);

  // 1. Roles
  const roleDefs: { code: AuthRoleType; name: string; description: string }[] = [
    { code: AuthRoleType.RIDER, name: 'Rider', description: 'Two-wheeler owner requesting SOS, servicing & marketplace' },
    { code: AuthRoleType.GARAGE, name: 'Garage Partner', description: 'Verified 24/7 roadside garage partner' },
    { code: AuthRoleType.MANAGER, name: 'Showroom Manager', description: 'Authorised showroom branch operations manager' },
    { code: AuthRoleType.SUPERVISOR, name: 'Showroom Supervisor', description: 'Service bay supervisor & walk-in intake lead' },
    { code: AuthRoleType.ADMIN, name: 'Super Admin', description: 'Platform command, verification, refunds & audit control' },
  ];

  for (const r of roleDefs) {
    await prisma.role.upsert({
      where: { code: r.code },
      update: { name: r.name, description: r.description },
      create: r,
    });
  }

  // 2. Vehicle Brands (Hyderabad Two-Wheeler Ecosystem)
  const brands = ['Honda', 'Hero', 'TVS', 'Bajaj', 'Royal Enfield', 'Yamaha', 'Suzuki', 'Ather', 'Ola Electric'];
  for (const name of brands) {
    await prisma.vehicleBrand.upsert({
      where: { name },
      update: {},
      create: { name },
    });
  }

  // 3. Configurable Subscription Plans (Strict Section 13 Pricing)
  const plans: {
    code: string;
    name: string;
    ownerType: SubscriptionOwnerType;
    cadence: BillingCadence;
    priceInr: number;
    isLaunch: boolean;
    description: string;
  }[] = [
    {
      code: 'GARAGE_LAUNCH_49_MO',
      name: 'Garage Launch Plan',
      ownerType: SubscriptionOwnerType.GARAGE_BRANCH,
      cadence: BillingCadence.MONTHLY,
      priceInr: 49,
      isLaunch: true,
      description: 'Promotional launch onboarding for verified Hyderabad garages',
    },
    {
      code: 'GARAGE_STD_499_MO',
      name: 'Garage Standard Monthly',
      ownerType: SubscriptionOwnerType.GARAGE_BRANCH,
      cadence: BillingCadence.MONTHLY,
      priceInr: 499,
      isLaunch: false,
      description: 'Standard monthly SOS dispatch + slot bookings for garages',
    },
    {
      code: 'GARAGE_PRO_4999_YR',
      name: 'Garage Annual Plan',
      ownerType: SubscriptionOwnerType.GARAGE_BRANCH,
      cadence: BillingCadence.YEARLY,
      priceInr: 4999,
      isLaunch: false,
      description: 'Annual garage partner subscription',
    },
    {
      code: 'SHOWROOM_BRANCH_4999_MO',
      name: 'Showroom Branch Monthly',
      ownerType: SubscriptionOwnerType.SHOWROOM_BRANCH,
      cadence: BillingCadence.MONTHLY,
      priceInr: 4999,
      isLaunch: false,
      description: 'Separate branch ownership plan (includes 1 manager & 1 supervisor)',
    },
    {
      code: 'SHOWROOM_BRANCH_50000_YR',
      name: 'Showroom Branch Annual',
      ownerType: SubscriptionOwnerType.SHOWROOM_BRANCH,
      cadence: BillingCadence.YEARLY,
      priceInr: 50000,
      isLaunch: false,
      description: 'Annual authorised showroom branch license',
    },
    {
      code: 'EXTRA_SUPERVISOR_500_MO',
      name: 'Additional Supervisor Monthly',
      ownerType: SubscriptionOwnerType.EXTRA_SUPERVISOR,
      cadence: BillingCadence.MONTHLY,
      priceInr: 500,
      isLaunch: false,
      description: 'Additional bay supervisor license per showroom branch',
    },
    {
      code: 'EXTRA_SUPERVISOR_6000_YR',
      name: 'Additional Supervisor Annual',
      ownerType: SubscriptionOwnerType.EXTRA_SUPERVISOR,
      cadence: BillingCadence.YEARLY,
      priceInr: 6000,
      isLaunch: false,
      description: 'Annual additional supervisor seat per branch',
    },
  ];

  for (const plan of plans) {
    await prisma.subscriptionPlan.upsert({
      where: { code: plan.code },
      update: { priceInr: plan.priceInr, name: plan.name, isActive: true },
      create: plan,
    });
  }

  // 4. Configurable Pricing & Dispatch System Settings
  const settings = [
    { key: 'sos.rider_fee_inr', value: '50', description: 'Refundable BIKE SOS platform fee' },
    { key: 'sos.garage_base_fee_inr', value: '250', description: 'Base garage fee for first 5 km' },
    { key: 'sos.garage_extra_km_fee_inr', value: '10', description: 'Per additional km beyond 5 km' },
    { key: 'sos.acceptance_window_seconds', value: '30', description: 'Garage acceptance countdown window' },
    { key: 'sos.max_radius_km', value: '50', description: 'Maximum PostGIS garage discovery radius' },
    { key: 'maintenance.days_interval', value: '90', description: 'Default periodic service reminder in days' },
    { key: 'maintenance.km_interval', value: '3000', description: 'Default periodic service reminder in km' },
  ];

  for (const s of settings) {
    await prisma.systemSetting.upsert({
      where: { key: s.key },
      update: { value: s.value, description: s.description },
      create: s,
    });
  }

  // 5. Marketplace Categories
  for (const cat of ['Motorcycle', 'Scooter', 'Electric']) {
    await prisma.marketplaceCategory.upsert({
      where: { name: cat },
      update: {},
      create: { name: cat },
    });
  }

  // 6. Seed Initial Super Admin & Sample Hyderabad Outlets (only when empty)
  const adminPhone = '+919000099999';
  const adminRole = await prisma.role.findUniqueOrThrow({ where: { code: AuthRoleType.ADMIN } });
  const adminUser = await prisma.user.upsert({
    where: { phone: adminPhone },
    update: { passwordHash: adminPasswordHash },
    create: {
      countryCode: '+91',
      phone: adminPhone,
      passwordHash: adminPasswordHash,
      profile: {
        create: { fullName: 'Vinay Deep A.', avatarInitials: 'VD' },
      },
      userRoles: {
        create: { roleId: adminRole.id },
      },
    },
  });

  const garageUser = await prisma.user.upsert({
    where: { phone: '+919000111201' },
    update: { passwordHash: garagePasswordHash },
    create: {
      countryCode: '+91',
      phone: '+919000111201',
      passwordHash: garagePasswordHash,
      profile: { create: { fullName: 'Srinivas Rao', avatarInitials: 'SR' } },
    },
  });

  const existingGarageCount = await prisma.garageBranch.count();
  if (existingGarageCount === 0) {
    const garageRole = await prisma.role.findUniqueOrThrow({ where: { code: AuthRoleType.GARAGE } });
    const garage = await prisma.garage.create({
      data: {
        ownerUserId: garageUser.id,
        legalName: 'Sri Sai Bike Care',
        ownerName: 'Srinivas Rao',
        verificationStatus: VerificationStatus.APPROVED,
        branches: {
          create: {
            name: 'Sri Sai Bike Care Madhapur',
            area: 'Madhapur',
            address: '100 Feet Road, Madhapur, Hyderabad',
            phone: '+91 90001 11201',
            lat: 17.4482,
            lng: 78.3915,
            sosEnabled: true,
            isVerified: true,
            verificationStatus: VerificationStatus.APPROVED,
          },
        },
      },
      include: { branches: true },
    });
    await prisma.userRole.create({
      data: {
        userId: garageUser.id,
        roleId: garageRole.id,
        garageBranchId: garage.branches[0].id,
      },
    });
    await prisma.garageMechanic.create({
      data: {
        garageBranchId: garage.branches[0].id,
        name: 'Ramesh K.',
        phone: '+91 90001 11209',
      },
    });
  }

  console.log(`Seed complete. Admin ID: ${adminUser.id}`);
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
