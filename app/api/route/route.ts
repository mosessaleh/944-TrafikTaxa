import { NextResponse } from 'next/server';
import { LRUCache } from 'lru-cache';
import { limitOrThrow, clientIpKey } from '@/lib/rate-limit';

// Route planning API — free OSRM engine primary, Google Directions as fallback.

// كاش نتائج ناجحة (OSRM وGoogle) لمنع إعادة حساب نفس المسار واستهلاك
// الخدمات المدفوعة: المفتاح بإحداثيات مقرّبة ~11م، عمر 5 دقائق، حد أقصى 2000.
const routeCache = new LRUCache<string, { body: any; cachedAt: number }>({
  max: 2000,
  ttl: 5 * 60 * 1000,
});

// حد سقف عام لاستهلاك Google المدفوع عبر كل العملاء (حماية الحصة عند تعطل OSRM)
const GOOGLE_FALLBACK_GLOBAL_LIMIT = { points: 300, durationSec: 60 };
// حد لكل عميل (IP) على النقطة كلها
const ROUTE_PER_IP_LIMIT = { points: 30, durationSec: 60 };

function parseCoord(raw: string | null): number | null {
  if (raw === null || raw === undefined) return null;
  if (!/^-?\d{1,3}(\.\d{1,10})?$/.test(raw.trim())) return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  return value;
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const startLatRaw = url.searchParams.get('startLat');
    const startLonRaw = url.searchParams.get('startLon');
    const endLatRaw = url.searchParams.get('endLat');
    const endLonRaw = url.searchParams.get('endLon');

    // 1) صلاحية الإحداثيات قبل أي استدعاء خارجي — الإدخال غير الصالح لا
    //    يستهلك OSRM ولا Google إطلاقاً.
    const startLat = parseCoord(startLatRaw);
    const startLon = parseCoord(startLonRaw);
    const endLat = parseCoord(endLatRaw);
    const endLon = parseCoord(endLonRaw);

    if (startLat === null || startLon === null || endLat === null || endLon === null) {
      return NextResponse.json({ ok: false, error: 'Missing or invalid coordinates' }, { status: 400 });
    }

    if (
      startLat < -90 || startLat > 90 || endLat < -90 || endLat > 90 ||
      startLon < -180 || startLon > 180 || endLon < -180 || endLon > 180
    ) {
      return NextResponse.json({ ok: false, error: 'Coordinates out of range' }, { status: 400 });
    }

    if ((startLat === 0 && startLon === 0) || (endLat === 0 && endLon === 0)) {
      return NextResponse.json({ ok: false, error: 'Invalid zero coordinates' }, { status: 400 });
    }

    // 2) Rate Limiting لكل IP — منع إساءة استهلاك النقطة والخدمات المدفوعة
    try {
      await limitOrThrow(`route:${clientIpKey(req)}`, ROUTE_PER_IP_LIMIT);
    } catch (rateLimitError: any) {
      return NextResponse.json(
        { ok: false, error: 'Too many route requests' },
        { status: 429, headers: { 'Retry-After': String(rateLimitError.retryAfter || 60) } }
      );
    }

    const cacheKey = `route:${startLat.toFixed(4)},${startLon.toFixed(4)};${endLat.toFixed(4)},${endLon.toFixed(4)}`;
    const cached = routeCache.get(cacheKey);
    if (cached) {
      return NextResponse.json(cached.body);
    }

    const startLatStr = String(startLat);
    const startLonStr = String(startLon);
    const endLatStr = String(endLat);
    const endLonStr = String(endLon);

    // Try OSRM first (free)
    try {
      const osrmBase = (process.env.OSRM_SERVER_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');
      const osrmUrl = `${osrmBase}/route/v1/driving/${startLonStr},${startLatStr};${endLonStr},${endLatStr}?overview=full&geometries=geojson&alternatives=false`;
      const response = await fetch(osrmUrl, {
        signal: AbortSignal.timeout(7000),
        headers: { 'User-Agent': '944trafik/1.0' }
      });

      if (response.ok) {
        const data = await response.json();
        const route = data?.routes?.[0];
        const coords = route?.geometry?.coordinates;
        if (data.code === 'Ok' && Array.isArray(coords) && coords.length >= 2) {
          const body = {
            ok: true,
            route: {
              geometry: {
                type: 'LineString',
                coordinates: coords // [lng, lat] from OSRM
              },
              distance: Number(route.distance) || 0, // meters
              duration: Number(route.duration) || 0 // seconds
            }
          };
          routeCache.set(cacheKey, { body, cachedAt: Date.now() });
          return NextResponse.json(body);
        }
      }
    } catch (osrmError) {
      console.warn('OSRM route request failed:', osrmError);
    }

    // 3) سقف استهلاك Google المدفوع — حماية الحصة حتى لو تعددت عناوين IP
    try {
      await limitOrThrow('route:google-fallback:global', GOOGLE_FALLBACK_GLOBAL_LIMIT);
    } catch (rateLimitError: any) {
      console.warn('Google fallback global rate limit reached');
      return NextResponse.json(
        { ok: false, error: 'Route service temporarily unavailable' },
        { status: 503, headers: { 'Retry-After': String(rateLimitError.retryAfter || 30) } }
      );
    }

    // Fallback to Google Directions (paid — used only when OSRM is unavailable)
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    const directionsUrl = `https://maps.googleapis.com/maps/api/directions/json?origin=${startLatStr},${startLonStr}&destination=${endLatStr},${endLonStr}&mode=driving&key=${apiKey}`;

    try {
      const response = await fetch(directionsUrl, {
        signal: AbortSignal.timeout(10000)
      });

      if (!response.ok) {
        console.error('Google Directions API error status:', response.status);
        return fallbackResponse(startLatStr, startLonStr, endLatStr, endLonStr);
      }

      const data = await response.json();

      if (data.status !== 'OK' || !data.routes || data.routes.length === 0) {
        console.warn('Google Directions: no routes returned, status:', data.status);
        return fallbackResponse(startLatStr, startLonStr, endLatStr, endLonStr);
      }

      const route = data.routes[0];
      const leg = route.legs[0];

      // Convert Google polyline to GeoJSON format
      const geometry = {
        type: 'LineString',
        coordinates: decodePolyline(route.overview_polyline.points).map((point: [number, number]) => [point[1], point[0]]) // [lng, lat]
      };

      const body = {
        ok: true,
        route: {
          geometry,
          distance: leg.distance.value, // meters
          duration: leg.duration.value // seconds
        }
      };
      routeCache.set(cacheKey, { body, cachedAt: Date.now() });
      return NextResponse.json(body);

    } catch (directionsError) {
      console.error('Google Directions request failed, falling back to straight line:', directionsError);
      return fallbackResponse(startLatStr, startLonStr, endLatStr, endLonStr);
    }

  } catch (error: any) {
    console.error('Route API error:', error);

    if (error.name === 'AbortError') {
      return NextResponse.json({
        ok: false,
        error: 'Route service timeout'
      }, { status: 504 });
    }

    return NextResponse.json({
      ok: false,
      error: 'Route service error'
    }, { status: 500 });
  }
}

function fallbackResponse(startLat: string, startLon: string, endLat: string, endLon: string) {
  return NextResponse.json({
    ok: true,
    route: {
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: [
          [parseFloat(startLon), parseFloat(startLat)],
          [parseFloat(endLon), parseFloat(endLat)]
        ]
      },
      distance: 0,
      duration: 0
    }
  });
}

// Decode Google Maps encoded polyline
function decodePolyline(encoded: string): [number, number][] {
  const points: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    const dlat = ((result & 1) ? ~(result >> 1) : (result >> 1));
    lat += dlat;

    shift = 0;
    result = 0;

    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);

    const dlng = ((result & 1) ? ~(result >> 1) : (result >> 1));
    lng += dlng;

    points.push([lat / 1e5, lng / 1e5]);
  }

  return points;
}
