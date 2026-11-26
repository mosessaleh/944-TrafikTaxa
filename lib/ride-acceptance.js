// =============================================================================
// ride-acceptance.js — المنطق المركزي الموحد لقبول الرحلات الفورية
// -----------------------------------------------------------------------------
// يستخدمه مسار REST  /api/rides/[id]/accept  ومعالج Socket.IO  acceptRide
// بنفس الفحوصات تماماً:
//   - الرحلة موجودة وغير مجدولة وحالتها CONFIRMED وغير مسندة.
//   - فحص Pending Offer عبر أقفال Redis المشتركة بين النسخ (وضع صارم)
//     مع استثناء الرحلات المفتوحة (openToAll) التي تُحسم ذرياً في MySQL.
//   - تعطل Redis في الوضع الصارم → رفض offer_state_unavailable (fail-closed)
//     حتى لا يتجاوز القبول قواعد العروض.
//   - إسناد ذري واحد (ride + driver) بشروط updateMany يمنع الإسناد المزدوج
//     ويمنع سائقاً واحداً من حمل رحلتين متعارضتين.
// =============================================================================

const offerLocks = require('./offer-locks');
const liveLocations = require('./live-locations');

const ACTIVE_RIDE_STATUSES = new Set([
  'DISPATCHED',
  'ONGOING',
  'PICKED_UP',
  'IN_PROGRESS',
]);

/**
 * القبول الفوري الموحد للرحلة.
 * @param {object} prisma Prisma client
 * @param {number|string} rideId
 * @param {object} driver سجل السائق الموثق (يحوي id و car على الأقل)
 * @param {{pendingCheckMode?: 'strict'|'skip', allowScheduled?: boolean}} options
 * @returns {Promise<{ok:boolean, status?:number, reason?:string}>}
 *   ok=false: status 400/404/409/503 مع reason آمن للعرض.
 */
async function acceptImmediateRide(prisma, rideId, driver, options = {}) {
  const rid = Number(rideId);
  if (!Number.isFinite(rid) || rid <= 0) {
    return { ok: false, status: 400, reason: 'invalid_ride' };
  }
  const driverId = Number(driver?.id);
  if (!Number.isFinite(driverId) || driverId <= 0) {
    return { ok: false, status: 401, reason: 'invalid_driver' };
  }

  const ride = await prisma.ride.findUnique({
    where: { id: rid },
    select: {
      id: true,
      status: true,
      driverId: true,
      scheduled: true,
      openToAll: true,
    },
  });

  if (!ride) return { ok: false, status: 404, reason: 'not_found' };
  if (ride.scheduled && !options.allowScheduled) {
    return { ok: false, status: 409, reason: 'scheduled_ride' };
  }
  if (ride.status !== 'CONFIRMED' || ride.driverId) {
    return { ok: false, status: 409, reason: 'not_available' };
  }

  // فحص العرض المعلق (انتهاء من جهة الخادم) — الوضع الصارم الموحد:
  // لا يُقبل عرض لم تُسجَّل حالته أو انتهى أو وُجّه لسائق آخر.
  if (!ride.openToAll && options.pendingCheckMode !== 'skip') {
    let pendingCheck = null;
    try {
      pendingCheck = await offerLocks.checkPendingOffer(rid, driverId, { strictMissing: true });
    } catch (err) {
      return { ok: false, status: 503, reason: 'offer_state_unavailable' };
    }
    if (pendingCheck && !pendingCheck.ok) {
      return { ok: false, status: 409, reason: pendingCheck.reason };
    }
    // pendingCheck === null: الوحدة غير متاحة في هذه العملية (تشغيل بدون خادم
    // Socket.IO) — قاعدة البيانات تبقى الحكم النهائي.
  }

  const now = new Date();
  const driverName = `${driver.drFname || ''} ${driver.drLname || ''}`.trim();
  try {
    await prisma.$transaction(async (tx) => {
      const rideClaim = await tx.ride.updateMany({
        where: { id: rid, status: 'CONFIRMED', driverId: null },
        data: {
          driverId,
          car: driver.car || null,
          status: 'DISPATCHED',
          acceptedAt: now,
          openToAll: false,
          explanation: driverName
            ? `${driverName} is on the way with car ${driver.car || 'N/A'}.`
            : 'Driver is on the way.',
        },
      });
      if (rideClaim.count !== 1) {
        throw Object.assign(new Error('RIDE_NOT_AVAILABLE'), { code: 'RIDE_NOT_AVAILABLE' });
      }

      const driverClaim = await tx.comDriver.updateMany({
        where: {
          id: driverId,
          currentRideId: null,
          isBusy: false,
          OR: [{ bannedUntil: null }, { bannedUntil: { lte: now } }],
        },
        data: {
          currentRideId: rid,
          rideAccepted: 1,
          isBusy: true,
        },
      });
      if (driverClaim.count !== 1) {
        throw Object.assign(new Error('DRIVER_NOT_AVAILABLE'), { code: 'DRIVER_NOT_AVAILABLE' });
      }
    });
  } catch (err) {
    if (err?.code === 'RIDE_NOT_AVAILABLE') return { ok: false, status: 409, reason: 'not_available' };
    if (err?.code === 'DRIVER_NOT_AVAILABLE') return { ok: false, status: 409, reason: 'driver_not_available' };
    console.error('[RideAcceptance] transaction failed:', err);
    return { ok: false, status: 500, reason: 'internal_error' };
  }

  return { ok: true, rideId: rid, driverId };
}

/**
 * الآثار الجانبية بعد نجاح القبول (مشتركة بين REST وSocket):
 * تنظيف القفل والسجل، تحديث سياق السائق، حفظ فوري للموقع، بث لقطة تتبع.
 */
async function finalizeAcceptedRide(rideId, driverId, token) {
  const rid = Number(rideId);
  const did = Number(driverId);

  try {
    const g = global;
    if (typeof g.invalidateRideContext === 'function') g.invalidateRideContext(rid);
    if (typeof g.updateDriverRideContext === 'function') g.updateDriverRideContext(did, rid);
    if (typeof g.emitDriverTrackingSnapshot === 'function') {
      g.emitDriverTrackingSnapshot(rid, did).catch(() => {});
    }
  } catch (err) {
    // تجاهل أخطاء السياق المحلي
  }

  try {
    await liveLocations.flushDriverLocation(did, { force: true });
  } catch (err) {
    // الدورة الدورية ستتولى الحفظ لاحقاً
  }

  try {
    if (token) {
      await offerLocks.releaseOffer(rid, did, token);
    } else {
      await offerLocks.releaseOffer(rid, did);
    }
    await offerLocks.removeOfferRecord(rid);
  } catch (err) {
    // القفل ينتهي بـ TTL تلقائياً — لا يؤثر على نجاح القبول
  }
}

module.exports = { acceptImmediateRide, finalizeAcceptedRide, ACTIVE_RIDE_STATUSES };
