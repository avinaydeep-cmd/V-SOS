/**
 * Authoritative BIKE SOS Pricing Service (Backend-only truth)
 * Rules:
 * - Rider SOS platform fee: ₹50 (refundable if no garage accepts or unable to service on-site)
 * - Garage service charge: ₹250 for first 5 km + ₹10 per additional rounded-up km
 */

export interface SosPriceQuote {
  riderSosFeeInr: number;
  roadDistanceKm: number;
  garageBaseFeeInr: number;
  extraKmBilled: number;
  extraKmFeeInr: number;
  totalGarageFeeInr: number;
  estimatedEtaMinutes: number;
  currency: 'INR';
  pricingPolicyVersion: string;
}

export function haversineDistanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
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
  return Math.max(0.4, Number((R * c).toFixed(2)));
}

export function computeAuthoritativeSosPricing(
  distanceKm: number,
  options?: {
    riderSosFeeInr?: number;
    garageBaseFeeInr?: number;
    extraPerKmInr?: number;
    applyRoadFactor?: boolean;
  }
): SosPriceQuote {
  const riderSosFeeInr = options?.riderSosFeeInr ?? 50;
  const garageBaseFeeInr = options?.garageBaseFeeInr ?? 250;
  const extraPerKmInr = options?.extraPerKmInr ?? 10;

  const roadDistanceKm = options?.applyRoadFactor
    ? Number((Math.max(0.4, distanceKm) * 1.25).toFixed(1))
    : Number(Math.max(0.4, distanceKm).toFixed(1));

  const extraKmBilled = roadDistanceKm > 5 ? Math.ceil(roadDistanceKm - 5) : 0;
  const extraKmFeeInr = extraKmBilled * extraPerKmInr;
  const totalGarageFeeInr = garageBaseFeeInr + extraKmFeeInr;
  const estimatedEtaMinutes = Math.max(4, Math.round(roadDistanceKm * 3.1));

  return {
    riderSosFeeInr,
    roadDistanceKm,
    garageBaseFeeInr,
    extraKmBilled,
    extraKmFeeInr,
    totalGarageFeeInr,
    estimatedEtaMinutes,
    currency: 'INR',
    pricingPolicyVersion: 'HYD-SOS-V1',
  };
}
