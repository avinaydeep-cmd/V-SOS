import { env } from '../config/env';
import { haversineDistanceKm } from '../modules/sos/pricing.service';

export interface RouteMatrixResult {
  distanceKm: number;
  etaMinutes: number;
  source: 'google_maps' | 'haversine_fallback';
}

export async function getRoadDistanceAndEta(
  originLat: number,
  originLng: number,
  destLat: number,
  destLng: number
): Promise<RouteMatrixResult> {
  if (env.GOOGLE_MAPS_API_KEY) {
    try {
      const url = new URL('https://maps.googleapis.com/maps/api/distancematrix/json');
      url.searchParams.set('origins', `${originLat},${originLng}`);
      url.searchParams.set('destinations', `${destLat},${destLng}`);
      url.searchParams.set('mode', 'driving');
      url.searchParams.set('key', env.GOOGLE_MAPS_API_KEY);

      const res = await fetch(url.toString());
      const json = (await res.json()) as {
        rows?: { elements?: { status: string; distance?: { value: number }; duration?: { value: number } }[] }[];
      };
      const elem = json.rows?.[0]?.elements?.[0];
      if (elem?.status === 'OK' && elem.distance && elem.duration) {
        return {
          distanceKm: Math.max(0.4, Number((elem.distance.value / 1000).toFixed(1))),
          etaMinutes: Math.max(3, Math.round(elem.duration.value / 60)),
          source: 'google_maps',
        };
      }
    } catch {
      // Fallback cleanly to Haversine road multiplier below
    }
  }

  const straight = haversineDistanceKm(originLat, originLng, destLat, destLng);
  const roadKm = Number((straight * 1.25).toFixed(1));
  return {
    distanceKm: roadKm,
    etaMinutes: Math.max(4, Math.round(roadKm * 3.1)),
    source: 'haversine_fallback',
  };
}
