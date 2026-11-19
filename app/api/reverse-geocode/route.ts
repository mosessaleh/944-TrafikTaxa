import { NextResponse } from 'next/server';

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 2000;
const cache = new Map<string, { expires: number; value: { address: string; postcode: string | null; city: string | null } }>();

function getCached(key: string) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expires < Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key: string, value: { address: string; postcode: string | null; city: string | null }) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { expires: Date.now() + CACHE_TTL_MS, value });
}

function cleanAddress(address: string): string {
  return address.replace(/, Denmark$/i, '').replace(/, Danmark$/i, '').trim();
}

async function reverseNominatim(lat: number, lng: number) {
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&accept-language=da&addressdetails=1`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(4000),
    headers: { 'User-Agent': '944trafik/1.0 (taxi booking app)' }
  });
  if (!response.ok) return null;
  const data = await response.json();
  if (!data || !data.display_name) return null;

  const addr = data.address || {};
  const postcode = addr.postcode || null;
  const city = addr.city || addr.town || addr.village || addr.municipality || null;
  return { address: cleanAddress(data.display_name), postcode, city };
}

async function reverseGoogle(lat: number, lng: number) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) return null;
  const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&region=dk&key=${apiKey}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) return null;
  const data = await response.json();
  const result = data?.results?.[0];
  if (!result || !result.formatted_address) return null;

  let postcode: string | null = null;
  let city: string | null = null;
  for (const component of result.address_components || []) {
    if (component.types.includes('postal_code')) postcode = component.long_name;
    if (component.types.includes('locality') || component.types.includes('administrative_area_level_2')) {
      city = component.long_name;
    }
  }
  return { address: cleanAddress(result.formatted_address), postcode, city };
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const lat = Number(url.searchParams.get('lat'));
    const lng = Number(url.searchParams.get('lng'));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return NextResponse.json({ ok: false, error: 'Invalid coordinates' }, { status: 400 });
    }

    const cacheKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
    const cached = getCached(cacheKey);
    if (cached) {
      return NextResponse.json({ ok: true, ...cached, lat, lng });
    }

    const result = (await reverseNominatim(lat, lng)) || (await reverseGoogle(lat, lng));
    if (!result) {
      return NextResponse.json({ ok: false, error: 'Address not found' }, { status: 404 });
    }

    setCached(cacheKey, result);
    return NextResponse.json({ ok: true, ...result, lat, lng });
  } catch (error: any) {
    console.error('Reverse geocode API error:', error?.name === 'AbortError' ? 'timeout' : error);
    return NextResponse.json({ ok: false, error: 'Reverse geocoding unavailable' }, { status: 502 });
  }
}
