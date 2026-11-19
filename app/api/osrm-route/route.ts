import { NextResponse } from 'next/server';

const CACHE_TTL_MS = 30 * 1000;
const CACHE_MAX = 500;
const cache = new Map<string, { expires: number; value: { coordinates: [number, number][]; distanceKm: number; durationMin: number } }>();

function getCached(key: string) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expires < Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key: string, value: { coordinates: [number, number][]; distanceKm: number; durationMin: number }) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { expires: Date.now() + CACHE_TTL_MS, value });
}

function parseCoords(raw: string): { lng: number; lat: number }[] | null {
  const parts = raw.split(';').filter(Boolean);
  if (parts.length < 2 || parts.length > 10) return null;
  const points: { lng: number; lat: number }[] = [];
  for (const part of parts) {
    const [lng, lat] = part.split(',').map(Number);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    points.push({ lng, lat });
  }
  return points;
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const coordsRaw = (url.searchParams.get('coords') || '').trim();
    const points = parseCoords(coordsRaw);
    if (!points) {
      return NextResponse.json({ ok: false, error: 'Invalid coordinates' }, { status: 400 });
    }

    const cacheKey = coordsRaw;
    const cached = getCached(cacheKey);
    if (cached) {
      return NextResponse.json({ ok: true, ...cached });
    }

    const osrmUrl = process.env.OSRM_SERVER_URL || 'https://router.project-osrm.org';
    const coordsStr = points.map(p => `${p.lng},${p.lat}`).join(';');
    const routeUrl = `${osrmUrl}/route/v1/driving/${coordsStr}?overview=full&geometries=geojson&alternatives=false&steps=false`;

    const response = await fetch(routeUrl, {
      signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': '944trafik/1.0' }
    });

    if (!response.ok) {
      console.warn('OSRM API error:', response.status);
      return NextResponse.json({ ok: false, error: 'Route service error' }, { status: 502 });
    }

    const data = await response.json();
    const route = data?.routes?.[0];
    const geometry = route?.geometry?.coordinates;
    if (data.code !== 'Ok' || !Array.isArray(geometry) || geometry.length < 2) {
      console.warn('OSRM returned no valid route:', data?.code);
      return NextResponse.json({ ok: false, error: 'No route found' }, { status: 404 });
    }

    const coordinates: [number, number][] = geometry.map((c: [number, number]) => [c[1], c[0]]);
    const distanceKm = Number(route.distance) / 1000 || 0;
    const durationMin = Number(route.duration) / 60 || 0;

    const value = { coordinates, distanceKm, durationMin };
    setCached(cacheKey, value);
    return NextResponse.json({ ok: true, ...value });
  } catch (error: any) {
    console.error('OSRM route API error:', error?.name === 'AbortError' ? 'timeout' : error);
    return NextResponse.json({ ok: false, error: 'Route service unavailable' }, { status: 502 });
  }
}
