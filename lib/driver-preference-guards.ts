// =============================================================================
// driver-preference-guards.ts — قرارات تفضيلات السائق النقية (قابلة للاختبار)
// -----------------------------------------------------------------------------
// - التفضيلات تُطبق على الرحلات الفورية فقط (القرار التجاري المؤكد):
//   الرحلات المجدولة تُعرض على السائق وله حرية القبول/الرفض.
// - الموقع: من المصدر الحي (Redis/خريطة المتصلين) حصراً — لا قراءة من
//   قاعدة البيانات. موقع مجهول أو أقدم من دقيقتين → تجاهل السائق.
// - الحقول معاد تسميتها لدلالة صحيحة: maxPickupDistanceKm / maxPickupTimeMinutes
//   (كانت minDistanceKm/minTimeMinutes رغم استخدامها كسقوف قصوى).
// =============================================================================

// العمر الأقصى المقبول للموقع الحي (قرار العمل: دقيقتان)
export const PICKUP_LOCATION_MAX_AGE_MS = 2 * 60 * 1000;

export interface DriverRidePreferences {
  maxPickupDistanceKm: number;
  maxPickupTimeMinutes: number;
}

export interface LiveLocationEntry {
  location?: { lat?: number; lng?: number } | null;
  lastUpdate?: number | null;
}

export interface PreferenceSkipInput {
  preferences: DriverRidePreferences | null | undefined;
  liveEntry: LiveLocationEntry | null | undefined;
  nowMs: number;
  timeMinutes: number;
  pickupLat: number | null | undefined;
  pickupLon: number | null | undefined;
}

export type PreferenceSkipReason =
  | 'NONE'
  | 'TIME_EXCEEDED'
  | 'LOCATION_STALE_OR_MISSING'
  | 'DISTANCE_EXCEEDED'
  | 'PICKUP_UNKNOWN';

export interface PreferenceSkipDecision {
  skip: boolean;
  reason: PreferenceSkipReason;
}

function toFinite(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * نضارة الموقع الحي: طابع زمني صالح، ليس مستقبلياً (منع بقاء موقع
 * مزيف شاباً)، وداخل نافذة العمر المسموح.
 */
export function isLocationEntryFresh(
  entry: LiveLocationEntry | null | undefined,
  nowMs: number,
  maxAgeMs: number = PICKUP_LOCATION_MAX_AGE_MS,
): boolean {
  const ts = toFinite(entry?.lastUpdate);
  if (ts === null || ts <= 0) return false;
  if (ts > nowMs) return false; // طابع مستقبلي
  if (nowMs - ts > maxAgeMs) return false;
  return !!(entry?.location && (entry.location.lat != null) && (entry.location.lng != null));
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * القرار المركزي لفلترة الرحلات الفورية حسب تفضيل السائق:
 * - بلا تفضيلات أو كلاهما صفر → لا تخطي.
 * - أقصى وقت: زمن الوصول المقدر > الحد → تخطي.
 * - أقصى مسافة: موقع حي طازج مطلوب — غيابه/قدمه → تخطي السائق كلياً،
 *   وإلا تُحسب المسافة من الموقع الحي وإن تجاوزت الحد → تخطي.
 */
export function decidePreferenceSkip(input: PreferenceSkipInput): PreferenceSkipDecision {
  const prefs = input.preferences;
  const hasMaxDistance = (toFinite(prefs?.maxPickupDistanceKm) ?? 0) > 0;
  const hasMaxTime = (toFinite(prefs?.maxPickupTimeMinutes) ?? 0) > 0;

  if (!prefs || (!hasMaxDistance && !hasMaxTime)) {
    return { skip: false, reason: 'NONE' };
  }

  const timeMinutes = toFinite(input.timeMinutes);
  if (hasMaxTime && timeMinutes !== null && timeMinutes > (toFinite(prefs.maxPickupTimeMinutes) ?? 0)) {
    return { skip: true, reason: 'TIME_EXCEEDED' };
  }

  if (hasMaxDistance) {
    const maxDistanceKm = toFinite(prefs.maxPickupDistanceKm) ?? 0;
    // الموقع من المصدر الحي حصراً: مجهول أو قديم (أو بلا موقع) → تجاهل السائق
    if (!isLocationEntryFresh(input.liveEntry, input.nowMs)) {
      return { skip: true, reason: 'LOCATION_STALE_OR_MISSING' };
    }

    const pickupLat = toFinite(input.pickupLat);
    const pickupLon = toFinite(input.pickupLon);
    if (pickupLat === null || pickupLon === null) {
      return { skip: true, reason: 'PICKUP_UNKNOWN' };
    }

    const entryLat = toFinite(input.liveEntry?.location?.lat);
    const entryLng = toFinite(input.liveEntry?.location?.lng);
    if (entryLat === null || entryLng === null) {
      return { skip: true, reason: 'LOCATION_STALE_OR_MISSING' };
    }

    const distanceKm = haversineKm(entryLat, entryLng, pickupLat, pickupLon);
    if (distanceKm > maxDistanceKm) {
      return { skip: true, reason: 'DISTANCE_EXCEEDED' };
    }
  }

  return { skip: false, reason: 'NONE' };
}
