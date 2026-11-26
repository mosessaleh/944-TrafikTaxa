// =============================================================================
// اختبارات وحدة lib/driver-preference-guards.ts — فلترة تفضيلات السائق
// =============================================================================

const {
  decidePreferenceSkip,
  isLocationEntryFresh,
  PICKUP_LOCATION_MAX_AGE_MS,
} = require('../../lib/driver-preference-guards');

const NOW = 1_750_000_000_000;

const PREFS = { maxPickupDistanceKm: 5, maxPickupTimeMinutes: 15 };
const FRESH_ENTRY = {
  location: { lat: 55.6761, lng: 12.5683 },
  lastUpdate: NOW - 30_000, // قبل 30 ثانية
};
const PICKUP = { lat: 55.67, lon: 12.58 };

describe('isLocationEntryFresh — نضارة الموقع الحي', () => {
  test('موقع حديث داخل دقيقتين → طازج', () => {
    expect(isLocationEntryFresh(FRESH_ENTRY, NOW)).toBe(true);
  });

  test('أقدم من دقيقتين → قديم', () => {
    const stale = { ...FRESH_ENTRY, lastUpdate: NOW - PICKUP_LOCATION_MAX_AGE_MS - 1 };
    expect(isLocationEntryFresh(stale, NOW)).toBe(false);
  });

  test('بلا موقع أو بلا طابع زمني → غير طازج', () => {
    expect(isLocationEntryFresh(null, NOW)).toBe(false);
    expect(isLocationEntryFresh({ location: FRESH_ENTRY.location }, NOW)).toBe(false);
    expect(isLocationEntryFresh({ lastUpdate: NOW }, NOW)).toBe(false);
  });

  test('طابع مستقبلي → غير طازج (منع موقع مزيف شاب)', () => {
    const future = { ...FRESH_ENTRY, lastUpdate: NOW + 10_000 };
    expect(isLocationEntryFresh(future, NOW)).toBe(false);
  });
});

describe('decidePreferenceSkip — القرار المركزي', () => {
  test('بلا تفضيلات أو كلاهما صفر → لا تخطي', () => {
    expect(decidePreferenceSkip({
      preferences: null, liveEntry: null, nowMs: NOW, timeMinutes: 5, pickupLat: null, pickupLon: null,
    })).toEqual({ skip: false, reason: 'NONE' });
    expect(decidePreferenceSkip({
      preferences: { maxPickupDistanceKm: 0, maxPickupTimeMinutes: 0 },
      liveEntry: null, nowMs: NOW, timeMinutes: 5, pickupLat: null, pickupLon: null,
    }).skip).toBe(false);
  });

  test('زمن الوصول يتجاوز الحد → تخطي', () => {
    const decision = decidePreferenceSkip({
      preferences: PREFS, liveEntry: FRESH_ENTRY, nowMs: NOW, timeMinutes: 20,
      pickupLat: PICKUP.lat, pickupLon: PICKUP.lon,
    });
    expect(decision).toEqual({ skip: true, reason: 'TIME_EXCEEDED' });
  });

  test('موقع مجهول أو قديم مع تفضيل مسافة → تجاهل السائق كلياً', () => {
    const stale = { ...FRESH_ENTRY, lastUpdate: NOW - PICKUP_LOCATION_MAX_AGE_MS - 1 };
    expect(decidePreferenceSkip({
      preferences: PREFS, liveEntry: null, nowMs: NOW, timeMinutes: 5,
      pickupLat: PICKUP.lat, pickupLon: PICKUP.lon,
    }).reason).toBe('LOCATION_STALE_OR_MISSING');
    expect(decidePreferenceSkip({
      preferences: PREFS, liveEntry: stale, nowMs: NOW, timeMinutes: 5,
      pickupLat: PICKUP.lat, pickupLon: PICKUP.lon,
    }).reason).toBe('LOCATION_STALE_OR_MISSING');
  });

  test('نقطة التقاط مجهولة مع تفضيل مسافة → تخطي', () => {
    expect(decidePreferenceSkip({
      preferences: PREFS, liveEntry: FRESH_ENTRY, nowMs: NOW, timeMinutes: 5,
      pickupLat: null, pickupLon: null,
    }).reason).toBe('PICKUP_UNKNOWN');
  });

  test('مسافة تتجاوز الحد → تخطي', () => {
    const farPickup = { lat: 56.0, lon: 12.6 }; // > 5 كم من كوبنهاغن
    expect(decidePreferenceSkip({
      preferences: PREFS, liveEntry: FRESH_ENTRY, nowMs: NOW, timeMinutes: 5,
      pickupLat: farPickup.lat, pickupLon: farPickup.lon,
    }).reason).toBe('DISTANCE_EXCEEDED');
  });

  test('كل شيء ضمن الحدود → لا تخطي', () => {
    expect(decidePreferenceSkip({
      preferences: PREFS, liveEntry: FRESH_ENTRY, nowMs: NOW, timeMinutes: 10,
      pickupLat: PICKUP.lat, pickupLon: PICKUP.lon,
    })).toEqual({ skip: false, reason: 'NONE' });
  });

  test('تفضيل وقت فقط بلا تفضيل مسافة → لا يشترط موقعاً', () => {
    const decision = decidePreferenceSkip({
      preferences: { maxPickupDistanceKm: 0, maxPickupTimeMinutes: 15 },
      liveEntry: null, nowMs: NOW, timeMinutes: 10, pickupLat: null, pickupLon: null,
    });
    expect(decision).toEqual({ skip: false, reason: 'NONE' });
  });
});
