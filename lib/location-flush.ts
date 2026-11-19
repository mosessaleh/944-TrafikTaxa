// =============================================================================
// location-flush.ts — مساعد لحفظ آخر موقع حي للسائق في MySQL عند الأحداث المهمة
// (قبول الرحلة، بدءها، انتهاؤها، الخروج من الخدمة...)
//
// يستدعي وحدة live-locations عبر global؛ في حال تشغيل العملية بدون خادم
// Socket.IO (مثل next start مستقل) يكون الاستدعاء no-op آمناً.
// =============================================================================

export interface LiveLocationsController {
  flushDriverLocation: (driverId: number, options?: { force?: boolean }) => Promise<boolean>;
  setDriverContext: (
    driverId: number,
    context: { car?: string; currentRideId?: number | null; vehicleTypeId?: number }
  ) => void;
  getLiveLocation: (driverId: number) => Promise<{ lat: number; lng: number; ts: number } | null>;
  getLiveLocations: (
    driverIds: number[]
  ) => Promise<Map<number, { lat: number; lng: number; ts: number; vehicleTypeId?: number | null }>>;
  isLocationFresh: (ts: number, now?: number) => boolean;
  getStats: () => any;
}

export interface OfferLocksController {
  acquireOffer: (
    rideId: number,
    driverId: number,
    ttlMs?: number
  ) => Promise<{ ok: boolean; reason?: string; token?: string }>;
  releaseOffer: (rideId: number, driverId: number, token?: string) => Promise<void>;
  releaseOfferByRide: (rideId: number) => Promise<void>;
  hasPendingOfferForDriver: (driverId: number) => Promise<boolean>;
  hasPendingOfferForRide: (rideId: number) => Promise<boolean>;
  canOfferSafely: () => boolean;
  getStatus: () => { mode: string; strictMode: boolean; redisHealthy: boolean };
  checkPendingOffer: (
    rideId: number,
    driverId: number,
    opts?: { strictMissing?: boolean }
  ) => Promise<{ ok: boolean; reason?: string; noRecord?: boolean; unverified?: boolean }>;
  removeOfferRecord: (rideId: number) => Promise<void>;
  registerExpiryHandler: (fn: (rideId: number, driverId: number, token: string) => Promise<void>) => void;
}

export function getLiveLocationsController(): LiveLocationsController | null {
  return (global as any).liveLocations || null;
}

export function getOfferLocksController(): OfferLocksController | null {
  return (global as any).offerLocks || null;
}

/**
 * حفظ فوري لآخر موقع حي للسائق في MySQL (حدث مهم).
 * آمن: لا يرمي أخطاء، ولا يؤثر على مسار الطلب إن لم تتوفر الوحدة.
 */
export async function flushDriverLocationNow(driverId: number | null | undefined): Promise<void> {
  if (!driverId || !Number.isFinite(Number(driverId))) return;
  const controller = getLiveLocationsController();
  if (!controller) return;
  try {
    await controller.flushDriverLocation(Number(driverId), { force: true });
  } catch {
    // تجاهل أخطاء الحفظ — الدورة الدورية ستتولى الحفظ لاحقاً
  }
}

/**
 * إبطال كاش سياق الرحلة في الخادم بعد تغيير حالة الرحلة.
 */
export function invalidateRideContextCache(rideId: number | null | undefined): void {
  if (!rideId || !Number.isFinite(Number(rideId))) return;
  const g = global as any;
  if (typeof g.invalidateRideContext === 'function') {
    try {
      g.invalidateRideContext(Number(rideId));
    } catch {
      // تجاهل
    }
  }
}

/**
 * تحديث سياق الرحلة الحالية للسائق في ذاكرة الخادم فور نجاح الإسناد
 * (connectedDrivers + liveLocations) دون انتظار دورة المراقب.
 */
export function updateDriverRideContext(driverId: number | null | undefined, currentRideId: number | null): void {
  if (!driverId || !Number.isFinite(Number(driverId))) return;
  const g = global as any;
  if (typeof g.updateDriverRideContext === 'function') {
    try {
      g.updateDriverRideContext(Number(driverId), currentRideId ?? null);
    } catch {
      // تجاهل
    }
  }
}

/**
 * بث لقطة تتبع فورية للعميل (آخر موقع حي صالح + ETA) فور نجاح الإسناد.
 */
export function emitDriverTrackingSnapshot(rideId: number | null | undefined, driverId: number | null | undefined): void {
  if (!rideId || !driverId || !Number.isFinite(Number(rideId)) || !Number.isFinite(Number(driverId))) return;
  const g = global as any;
  if (typeof g.emitDriverTrackingSnapshot === 'function') {
    try {
      g.emitDriverTrackingSnapshot(Number(rideId), Number(driverId)).catch(() => {});
    } catch {
      // تجاهل
    }
  }
}

/**
 * اكتساب قفل عرض فوري (سائق + رحلة) عبر Redis مع token فريد.
 * يعيد null عند غياب الوحدة (لا قفل) — تبقى حماية قاعدة البيانات نهائية.
 */
export async function tryAcquireOfferLock(
  rideId: number,
  driverId: number,
  ttlMs?: number
): Promise<{ ok: boolean; reason?: string; token?: string } | null> {
  const controller = getOfferLocksController();
  if (!controller) return null;
  try {
    return await controller.acquireOffer(rideId, driverId, ttlMs);
  } catch {
    return null;
  }
}

/**
 * تحرير قفل عرض فوري بالـ token بعد القبول/الرفض/المهلة/الإلغاء.
 * بدون token يقرأ القفل الحالي ويتحقق من تطابق السائق.
 * يزيل سجل العرض المعلق دائماً (تنظيف مركزي لكل مسارات الإغلاق).
 */
export function releaseOfferLock(rideId: number | null | undefined, driverId?: number | null, token?: string | null): void {
  if (!rideId || !Number.isFinite(Number(rideId))) return;
  const controller = getOfferLocksController();
  if (!controller) return;
  try {
    if (token) {
      controller.releaseOffer(Number(rideId), Number(driverId || 0), token).catch(() => {});
    } else if (driverId && Number.isFinite(Number(driverId))) {
      controller.releaseOffer(Number(rideId), Number(driverId)).catch(() => {});
    } else {
      controller.releaseOfferByRide(Number(rideId)).catch(() => {});
    }
    controller.removeOfferRecord(Number(rideId)).catch(() => {});
  } catch {
    // تجاهل
  }
}

/**
 * إزالة سجل العرض المعلق (انتهاء الخادم) بعد القبول/الرفض/الإلغاء.
 */
export function removeOfferRecord(rideId: number | null | undefined): void {
  if (!rideId || !Number.isFinite(Number(rideId))) return;
  const controller = getOfferLocksController();
  if (!controller) return;
  try {
    controller.removeOfferRecord(Number(rideId)).catch(() => {});
  } catch {
    // تجاهل
  }
}

/**
 * فحص صلاحية العرض المعلق قبل القبول.
 * يعيد null عند غياب الوحدة (يُسمح بالقبول — قاعدة البيانات حكم نهائي).
 */
export async function checkPendingOffer(
  rideId: number,
  driverId: number,
  opts?: { strictMissing?: boolean }
): Promise<{ ok: boolean; reason?: string; noRecord?: boolean; unverified?: boolean } | null> {
  const controller = getOfferLocksController();
  if (!controller) return null;
  try {
    return await controller.checkPendingOffer(rideId, driverId, opts);
  } catch {
    return null;
  }
}
