// Server-side OSRM helpers (free routing engine).
// Defaults to the public OSRM demo server; set OSRM_SERVER_URL to a
// self-hosted instance for production volume.

export type Point = { lat: number; lng: number };
export type DistanceResult = { distanceKm: number; durationMin: number };

function osrmBase(): string {
  return (process.env.OSRM_SERVER_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');
}

const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 2000;
const cache = new Map<string, { expires: number; value: DistanceResult }>();

function getCached(key: string): DistanceResult | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expires < Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key: string, value: DistanceResult) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { expires: Date.now() + CACHE_TTL_MS, value });
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export async function osrmDistance(a: Point, b: Point): Promise<DistanceResult | null> {
  const key = `r:${round(a.lat)},${round(a.lng)}:${round(b.lat)},${round(b.lng)}`;
  const cached = getCached(key);
  if (cached) return cached;

  try {
    const url = `${osrmBase()}/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=false&alternatives=false`;
    const r = await fetch(url, {
      headers: { 'User-Agent': '944trafik/1.0' },
      signal: AbortSignal.timeout(5000)
    });
    if (!r.ok) return null;
    const j = await r.json();
    const route = j?.routes?.[0];
    if (j.code !== 'Ok' || !route) return null;
    const result: DistanceResult = {
      distanceKm: Number(route.distance) / 1000,
      durationMin: Math.max(1, Math.round(Number(route.duration) / 60))
    };
    if (!Number.isFinite(result.distanceKm) || !Number.isFinite(result.durationMin)) return null;
    setCached(key, result);
    return result;
  } catch (err) {
    console.warn('[OSRM] route failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

// Batch distance matrix via OSRM table API (origins[0] -> all destinations).
export async function osrmTable(origins: Point[], destinations: Point[]): Promise<(DistanceResult | null)[]> {
  if (origins.length === 0 || destinations.length === 0) return [];
  const origin = origins[0];

  const coords = [origin, ...destinations]
    .map((p) => `${round(p.lng)},${round(p.lat)}`)
    .join(';');
  const destIndices = destinations.map((_, i) => String(i + 1)).join(';');

  try {
    const url = `${osrmBase()}/table/v1/driving/${coords}?sources=0&destinations=${destIndices}&annotations=duration,distance`;
    const r = await fetch(url, {
      headers: { 'User-Agent': '944trafik/1.0' },
      signal: AbortSignal.timeout(7000)
    });
    if (!r.ok) return null as any;
    const j = await r.json();
    if (j.code !== 'Ok' || !Array.isArray(j.distances) || !Array.isArray(j.durations)) return null as any;
    const distRow = j.distances[0] as number[];
    const durRow = j.durations[0] as number[];
    if (!distRow || !durRow) return null as any;

    return destinations.map((_, i) => {
      const d = distRow[i];
      const t = durRow[i];
      if (d == null || t == null || !Number.isFinite(d) || !Number.isFinite(t)) return null;
      return { distanceKm: d / 1000, durationMin: Math.max(1, Math.round(t / 60)) };
    });
  } catch (err) {
    console.warn('[OSRM] table failed:', err instanceof Error ? err.message : err);
    return null as any;
  }
}
