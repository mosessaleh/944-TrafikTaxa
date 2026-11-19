import { CacheManager } from './cache';
import { osrmTable, osrmDistance } from './osrm';

// Haversine distance calculation (fallback)
function calculateDistance(lat1: any, lon1: any, lat2: any, lon2: any) {
  const R = 6371; // Earth's radius in kilometers
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function toRadians(degrees: any) {
  return degrees * (Math.PI / 180);
}

// Get distance and duration using the configured routing engine.
// Default engine: free OSRM table API (one batched request).
// Set ROUTE_ENGINE=google to force the paid Google Distance Matrix instead.
async function getDistanceAndDuration(origins: any, destinations: any) {
  // Assume single origin for simplicity (as used in vehicle selection)
  const origin = origins[0];
  if (!origin) return destinations.map(() => null);

  const results: ({ distance: number; duration: number } | null)[] = [];

  // Check cache first for each destination (memory L1 + Redis L2)
  for (const dest of destinations) {
    const cached = await CacheManager.getDistanceCacheAsync(origin.lat, origin.lng, dest.lat, dest.lng);
    if (cached) {
      results.push(cached);
    } else {
      results.push(null); // Mark for API call
    }
  }

  // If all results are cached, return them
  if (results.every(r => r !== null)) {
    return results as ({ distance: number; duration: number })[];
  }

  // Prepare uncached destinations
  const uncachedIndices: number[] = [];
  const uncachedDestinations: { lat: number; lng: number }[] = [];
  results.forEach((result, index) => {
    if (result === null) {
      uncachedIndices.push(index);
      uncachedDestinations.push(destinations[index]);
    }
  });

  if (uncachedDestinations.length === 0) {
    return results as ({ distance: number; duration: number })[];
  }

  const fillUncached = (values: ({ distance: number; duration: number } | null)[]) => {
    values.forEach((value, i) => {
      const resultIndex = uncachedIndices[i];
      if (resultIndex === undefined) return;
      if (value) {
        results[resultIndex] = value;
        const dest = uncachedDestinations[i];
        if (dest) CacheManager.setDistanceCacheAsync(origin.lat, origin.lng, dest.lat, dest.lng, value.distance, value.duration).catch(() => {});
      } else {
        results[resultIndex] = null;
      }
    });
  };

  const useGoogle = process.env.ROUTE_ENGINE === 'google';

  // ---- Engine 1: Google Distance Matrix (only when explicitly enabled) ----
  if (useGoogle) {
    try {
      const apiKey = process.env.GOOGLE_MAPS_API_KEY;
      const originsStr = `${origin.lat},${origin.lng}`;
      const destinationsStr = uncachedDestinations.map(d => `${d.lat},${d.lng}`).join('|');

      const url = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${originsStr}&destinations=${destinationsStr}&mode=driving&units=metric&departure_time=now&traffic_model=best_guess&key=${apiKey}`;

      const response = await fetch(url, {
        signal: AbortSignal.timeout(5000)
      });

      if (!response.ok) {
        console.warn('Distance Matrix API error:', response.status);
        fillUncached(uncachedDestinations.map(() => null));
        return results;
      }

      const data = await response.json();

      if (data.status !== 'OK' || !data.rows?.[0]?.elements) {
        console.warn('Distance Matrix API returned invalid data:', data.status);
        fillUncached(uncachedDestinations.map(() => null));
        return results;
      }

      const elements = data.rows[0].elements;
      const values = elements.map((element: any) => {
        if (element.status !== 'OK') return null;
        return {
          distance: element.distance.value / 1000, // Convert meters to km
          duration: (element.duration_in_traffic?.value || element.duration.value) / 60 // Convert seconds to minutes, prefer traffic-aware duration
        };
      });
      fillUncached(values);
      return results;
    } catch (error) {
      console.warn('Distance Matrix API failed:', error);
      fillUncached(uncachedDestinations.map(() => null));
      return results;
    }
  }

  // ---- Engine 2: OSRM table (free, default) ----
  try {
    const table = await osrmTable(
      [{ lat: origin.lat, lng: origin.lng }],
      uncachedDestinations
    );
    if (table) {
      const values = table.map(r => (r ? { distance: r.distanceKm, duration: r.durationMin } : null));
      fillUncached(values);
      return results;
    }
  } catch (error) {
    console.warn('OSRM table failed:', error);
  }

  // ---- Engine 3: per-pair OSRM routes ----
  try {
    const values = await Promise.all(uncachedDestinations.map(async dest => {
      const r = await osrmDistance({ lat: origin.lat, lng: origin.lng }, { lat: dest.lat, lng: dest.lng });
      return r ? { distance: r.distanceKm, duration: r.durationMin } : null;
    }));
    fillUncached(values);
    return results;
  } catch (error) {
    console.warn('OSRM per-pair routing failed:', error);
  }

  // ---- Final fallback: Haversine (no external API) ----
  const values = uncachedDestinations.map(dest => {
    const km = calculateDistance(origin.lat, origin.lng, dest.lat, dest.lng);
    const duration = estimateArrivalTime(km);
    return { distance: km, duration };
  });
  fillUncached(values);
  return results;
}

// Legacy function for single destination (backwards compatibility)
async function getDistanceAndDurationSingle(origins: any, destination: any) {
  const results = await getDistanceAndDuration(origins, [destination]);
  return results[0];
}

// Estimate arrival time in minutes based on distance.
// Uses a distance-aware average speed: short city trips are slow, longer trips
// include highways and are significantly faster. A flat 30 km/h grossly
// overestimated long runs (e.g. a 43 km airport trip → 86 min instead of ~55).
function estimateArrivalTime(distanceKm: any) {
  const d = Number(distanceKm);
  if (!Number.isFinite(d) || d <= 0) return 1;
  let averageSpeedKmh = 30; // dense city
  if (d >= 5) averageSpeedKmh = 40; // mixed city
  if (d >= 15) averageSpeedKmh = 50; // suburban / partial highway
  if (d >= 40) averageSpeedKmh = 58; // mostly highway
  const timeMinutes = (d / averageSpeedKmh) * 60;
  return Math.max(1, Math.ceil(timeMinutes)); // Round up to next minute
}

// Format time for display
function formatArrivalTime(minutes: any) {
  if (minutes < 1) return "less than 1 minute";
  if (minutes === 1) return "1 minute";
  return `${minutes} minutes`;
}

export {
  calculateDistance,
  getDistanceAndDuration,
  getDistanceAndDurationSingle,
  estimateArrivalTime,
  formatArrivalTime
};
