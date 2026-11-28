import { PrismaClient } from '@prisma/client';
import { isDatabaseConfigured } from '../config/env';

declare global {
  // eslint-disable-next-line no-var
  var _bikeSosPrisma: PrismaClient | undefined;
}

export function getPrismaClient(): PrismaClient {
  if (!global._bikeSosPrisma) {
    global._bikeSosPrisma = new PrismaClient({
      log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    });
  }
  return global._bikeSosPrisma;
}

export async function disconnectPrisma(): Promise<void> {
  if (global._bikeSosPrisma) {
    await global._bikeSosPrisma.$disconnect();
    global._bikeSosPrisma = undefined;
  }
}

export interface NearbyGarageCandidate {
  id: string;
  name: string;
  area: string;
  address: string;
  phone: string;
  lat: number;
  lng: number;
  distanceMeters: number;
  ratingAvg: number;
  sosEnabled: boolean;
  brandMatch: boolean;
}

/**
 * Parameterized PostGIS geospatial discovery within 0-50 km radius.
 * Ranks by: brand compatibility first, then shortest distance, then rating.
 */
export async function findNearbyEligibleGaragesPostGIS(
  prisma: PrismaClient,
  lat: number,
  lng: number,
  vehicleBrand: string,
  maxRadiusKm = 50
): Promise<NearbyGarageCandidate[]> {
  if (!isDatabaseConfigured()) return [];

  const maxMeters = Math.min(50, Math.max(1, maxRadiusKm)) * 1000;

  const rows = await prisma.$queryRaw<NearbyGarageCandidate[]>`
    SELECT
      gb.id,
      gb.name,
      gb.area,
      gb.address,
      gb.phone,
      gb.lat,
      gb.lng,
      ST_Distance(
        COALESCE(gb.location, ST_SetSRID(ST_MakePoint(gb.lng, gb.lat), 4326)::geography),
        ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography
      ) AS "distanceMeters",
      gb.rating_avg AS "ratingAvg",
      gb.sos_enabled AS "sosEnabled",
      EXISTS (
        SELECT 1
        FROM garage_brand_compatibility gbc
        JOIN vehicle_brands vb ON vb.id = gbc.brand_id
        WHERE gbc.garage_branch_id = gb.id
          AND LOWER(vb.name) = LOWER(${vehicleBrand})
      ) AS "brandMatch"
    FROM garage_branches gb
    WHERE gb.deleted_at IS NULL
      AND gb.is_verified = true
      AND gb.verification_status = 'APPROVED'
      AND gb.sos_enabled = true
      AND gb.temporary_pause = false
      AND EXISTS (
        SELECT 1 FROM subscriptions s
        WHERE s.garage_branch_id = gb.id
          AND s.status IN ('ACTIVE', 'EXPIRING_SOON')
          AND s.renewal_date >= NOW()
      )
      AND ST_DWithin(
        COALESCE(gb.location, ST_SetSRID(ST_MakePoint(gb.lng, gb.lat), 4326)::geography),
        ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography,
        ${maxMeters}
      )
    ORDER BY
      "brandMatch" DESC,
      "distanceMeters" ASC,
      gb.rating_avg DESC
    LIMIT 25;
  `;

  return rows;
}
