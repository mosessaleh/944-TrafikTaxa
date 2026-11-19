import { CacheManager } from '@/lib/cache';
import { isPeakHour } from '@/lib/peak-hours';
import { osrmDistance } from '@/lib/osrm';

function badText(a: string){
  const s = (a||'').trim();
  if (!s) return true;
  if (s.length > 200) return true;
  if (/^https?:\/\//i.test(s)) return true;
  if (/[<>]/.test(s)) return true;
  return false;
}

// Simple TTL cache for Google Distance Matrix results (the paid engine).
const GOOGLE_CACHE_TTL_LIVE_MS = 90 * 1000;
const GOOGLE_CACHE_TTL_SCHEDULED_MS = 10 * 60 * 1000;
const GOOGLE_CACHE_MAX = 5000;
const googleCache = new Map<string, { expires: number; value: { distanceKm: number; durationMin: number } }>();

function googleCacheGet(key: string) {
  const entry = googleCache.get(key);
  if (!entry) return null;
  if (entry.expires < Date.now()) {
    googleCache.delete(key);
    return null;
  }
  return entry.value;
}

function googleCacheSet(key: string, value: { distanceKm: number; durationMin: number }, ttlMs: number) {
  if (googleCache.size >= GOOGLE_CACHE_MAX) {
    const oldest = googleCache.keys().next().value;
    if (oldest) googleCache.delete(oldest);
  }
  googleCache.set(key, { expires: Date.now() + ttlMs, value });
}

function googleCacheKey(lat1:number, lon1:number, lat2:number, lon2:number, departureParam: string){
  const round = (n:number)=>Math.round(n*10000)/10000;
  return `${round(lat1)},${round(lon1)}:${round(lat2)},${round(lon2)}:${departureParam.slice(0, 12)}`;
}

async function googleDistance(lat1:number, lon1:number, lat2:number, lon2:number, departureTime?: Date){
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) return null;
  try {
    // For immediate rides use live traffic ("now"); for scheduled rides pass the
    // future pickup time so Google returns its predicted traffic at that time.
    let departureParam = 'now';
    let ttlMs = GOOGLE_CACHE_TTL_LIVE_MS;
    if (departureTime && !isNaN(departureTime.getTime()) && departureTime.getTime() > Date.now()) {
      departureParam = String(Math.floor(departureTime.getTime() / 1000));
      ttlMs = GOOGLE_CACHE_TTL_SCHEDULED_MS;
    }
    const cacheKey = googleCacheKey(lat1, lon1, lat2, lon2, departureParam);
    const cached = googleCacheGet(cacheKey);
    if (cached) return cached;

    const url = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${lat1},${lon1}&destinations=${lat2},${lon2}&mode=driving&region=dk&departure_time=${departureParam}&traffic_model=best_guess&key=${apiKey}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const j = await r.json();
    const element = j?.rows?.[0]?.elements?.[0];
    if (!element || element.status !== 'OK' || !element.distance || !element.duration) return null;
    const distanceKm = element.distance.value / 1000;
    // Prefer traffic-aware duration when Google provides it (live or predicted)
    const durationMin = Math.max(1, Math.round((element.duration_in_traffic?.value || element.duration.value) / 60));
    console.log('[ROUTE] Google Distance Matrix:', { distanceKm: distanceKm.toFixed(1), durationMin, departure: departureParam });
    const result = { distanceKm, durationMin };
    googleCacheSet(cacheKey, result, ttlMs);
    return result;
  } catch {
    return null;
  }
}

async function osrmDistanceSafe(lat1:number, lon1:number, lat2:number, lon2:number){
  const result = await osrmDistance({ lat: lat1, lng: lon1 }, { lat: lat2, lng: lon2 });
  if (!result) throw new Error('OSRM failed');
  console.log('[ROUTE] OSRM result:', { distanceKm: result.distanceKm.toFixed(1), durationMin: result.durationMin });
  return result;
}

async function geocode(addr:string): Promise<{ lat: number; lon: number }> {
  // Check cache first
  const cached = CacheManager.getGeoCache(addr);
  if (cached) {
    return cached;
  }

  const u = new URL('https://nominatim.openstreetmap.org/search');
  u.searchParams.set('format','json');
  u.searchParams.set('q', addr);
  u.searchParams.set('limit','1');
  const r = await fetch(u, { headers:{'Accept':'application/json','User-Agent':'944-trafik-app'}, next:{ revalidate: 0 } });
  if(!r.ok) throw new Error('Geocode failed');
  const j:any[] = await r.json();
  const p = j?.[0]; if(!p) throw new Error('No geocode');

  // Validate match quality — reject low-confidence results
  const displayName = (p.display_name || '').toLowerCase();
  const queryLower = addr.toLowerCase();
  const osmType = (p.type || '');

  // If result is just a city/town/postcode but user typed a street, reject
  const broadTypes = ['administrative', 'city', 'town', 'municipality', 'county', 'postcode', 'boundary', 'postal_code'];
  const isBroadResult = broadTypes.includes(osmType);
  const hasStreetTerms = /\b(vej|gade|stræde|alle|boulevard|plads|torv|road|street|avenue|lane|drive|court|way|close|park|plaats|شا|شارع|طريق|ساحة|weg|steeg|gracht|kade|singel|laan|hof|pad|dreef|plantsoen)\b/i.test(queryLower);
  // Also detect if user typed numbers that look like a street number (e.g. "18", "137") not present in result
  const hasStreetNumber = /\b\d{1,4}\b/.test(queryLower);
  const resultHasStreetNumber = /\b\d{1,4}\b/.test(displayName);

  if (isBroadResult && hasStreetTerms) {
    throw new Error(`Broad match for specific query: "${addr}" → "${displayName}" (${osmType})`);
  }

  // If user typed a street number but result doesn't contain one, likely a non-existent address
  if (hasStreetNumber && !resultHasStreetNumber && hasStreetTerms) {
    throw new Error(`Missing street number in result: "${addr}" → "${displayName}"`);
  }

  const result = { lat: Number(p.lat), lon: Number(p.lon) };
  CacheManager.setGeoCache(addr, result);
  return result;
}

export type LocInput = { address?: string|null; lat?: number|null; lon?: number|null };

// Early/estimate trip distance: free OSRM engine first, Google only as a
// resilience fallback when OSRM is unavailable.
export async function safeEstimateDistance(a: LocInput, b: LocInput, departureTime?: Date){
  // 1) Prefer coordinates when available — try OSRM first, fall back to Google
  if (Number.isFinite(a.lat as any) && Number.isFinite(a.lon as any) && Number.isFinite(b.lat as any) && Number.isFinite(b.lon as any)){
    const osrmResult = await osrmDistanceSafe(a.lat as number, a.lon as number, b.lat as number, b.lon as number).catch(() => null);
    if (osrmResult) return osrmResult;

    const googleResult = await googleDistance(a.lat as number, a.lon as number, b.lat as number, b.lon as number, departureTime);
    if (googleResult) return googleResult;

    try {
      const { calculateDistance, estimateArrivalTime } = await import('@/lib/distance');
      const straightKm = calculateDistance(a.lat as number, a.lon as number, b.lat as number, b.lon as number);
      return { distanceKm: straightKm, durationMin: estimateArrivalTime(straightKm) };
    } catch (error) {
      console.warn('[ROUTE] all routing engines failed, straight-line fallback failed too:', error);
      return { distanceKm: 0, durationMin: 1 };
    }
  }
  // 2) Fallback to text addresses (sanitize)
  const at = (a.address||'').trim();
  const bt = (b.address||'').trim();
  if (badText(at) || badText(bt)) throw new Error('Invalid address input');
  const A = await geocode(at);
  const B = await geocode(bt);
  const osrmResult = await osrmDistanceSafe(A.lat, A.lon, B.lat, B.lon).catch(() => null);
  if (osrmResult) return osrmResult;
  const googleResult = await googleDistance(A.lat, A.lon, B.lat, B.lon, departureTime);
  if (googleResult) return googleResult;
  try {
    const { calculateDistance, estimateArrivalTime } = await import('@/lib/distance');
    const distanceKm = calculateDistance(A.lat, A.lon, B.lat, B.lon);
    const durationMin = estimateArrivalTime(distanceKm);
    return { distanceKm, durationMin };
  } catch (error) {
    console.warn('[ROUTE] routing failed for geocoded addresses, falling back to straight-line distance:', error);
    const { calculateDistance, estimateArrivalTime } = await import('@/lib/distance');
    const distanceKm = calculateDistance(A.lat, A.lon, B.lat, B.lon);
    const durationMin = estimateArrivalTime(distanceKm);
    return { distanceKm, durationMin };
  }
}

// FINAL booking estimate — the last step before confirming the booking.
// Peak hours: use Google's traffic-aware matrix for the most accurate price.
// Normal hours: use the free OSRM engine.
export async function safeEstimateDistanceFinal(a: LocInput, b: LocInput, departureTime?: Date){
  const effectiveTime = departureTime && !isNaN(departureTime.getTime()) ? departureTime : new Date();
  const peak = isPeakHour(effectiveTime);

  if (peak) {
    // Peak window: Google with live/predicted traffic is authoritative.
    const hasCoords = Number.isFinite(a.lat as any) && Number.isFinite(a.lon as any) && Number.isFinite(b.lat as any) && Number.isFinite(b.lon as any);
    if (hasCoords) {
      const googleResult = await googleDistance(a.lat as number, a.lon as number, b.lat as number, b.lon as number, departureTime);
      if (googleResult) {
        console.log('[ROUTE] peak-hour final estimate using Google traffic');
        return googleResult;
      }
    } else {
      const at = (a.address||'').trim();
      const bt = (b.address||'').trim();
      if (!badText(at) && !badText(bt)) {
        try {
          const A = await geocode(at);
          const B = await geocode(bt);
          const googleResult = await googleDistance(A.lat, A.lon, B.lat, B.lon, departureTime);
          if (googleResult) {
            console.log('[ROUTE] peak-hour final estimate using Google traffic');
            return googleResult;
          }
        } catch {
          // fall through to OSRM below
        }
      }
    }
  }

  console.log('[ROUTE] final estimate using OSRM (non-peak)');
  return safeEstimateDistance(a, b, departureTime);
}
