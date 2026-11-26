// =============================================================================
// driver-ride-state.js — تحديث موحد وآمن لحالة السائق المتعلقة برحلته
// -----------------------------------------------------------------------------
// يمنع تغيير currentRideId / isBusy / rideAccepted بصورة غير آمنة:
//   - كل قيمة من العميل تُعامل كتأكيد (assertion) لا كأمر، وتُتحقق منها
//     مستقلةً من قاعدة البيانات.
//   - لا يمكن للسائق ربط نفسه برحلة غير مسندة إليه فعلاً في قاعدة البيانات.
//   - لا يمكن ربطه برحلة منتهية أو ملغاة.
//   - لا يمكن مسح رحلة نشطة (فقط مكتملة/ملغاة).
//   - isBusy / rideAccepted تُشتقان من حالة الرحلة الفعلية، وأي قيمة مرسلة
//     تتعارض مع الحقيقة تُرفض بـ 409.
//   - التحديث يتم بـ updateMany شرطي (لقطة متوقعة) لمنع تجاوز تغيير متزامن.
// =============================================================================

const ACTIVE_RIDE_STATUSES = new Set([
  'DISPATCHED',
  'ONGOING',
  'PICKED_UP',
  'IN_PROGRESS',
  'CONFIRMED',
]);

const FINAL_RIDE_STATUSES = new Set(['COMPLETED', 'CANCELED']);

/**
 * @param {object} prisma
 * @param {object} params
 * @param {number} params.driverId
 * @param {boolean} params.isAdmin
 * @param {{currentRideId?: number|null, isBusy?: boolean, rideAccepted?: 0|1}} params.changes
 * @returns {Promise<{ok:boolean, status?:number, reason?:string, driver?:object, rideId?:number|null, cleared?:boolean}>}
 */
async function applyDriverRideUpdate(prisma, { driverId, isAdmin, changes = {} }) {
  const did = Number(driverId);
  if (!Number.isFinite(did) || did <= 0) {
    return { ok: false, status: 400, reason: 'invalid_driver' };
  }

  const wantsRideField = changes.currentRideId !== undefined;
  const requestedRideId =
    changes.currentRideId === null || changes.currentRideId === 0 || changes.currentRideId === undefined
      ? null
      : Number(changes.currentRideId);

  const driver = await prisma.comDriver.findUnique({
    where: { id: did },
    select: { id: true, currentRideId: true, isBusy: true, rideAccepted: true },
  });
  if (!driver) return { ok: false, status: 404, reason: 'not_found' };

  // ---------------------------------------------------------------------------
  // 1) تحديد الرحلة المراد الربط بها (إن وجدت) والتحقق المستقل من DB
  // ---------------------------------------------------------------------------
  let targetRide = null;
  if (requestedRideId !== null) {
    targetRide = await prisma.ride.findUnique({
      where: { id: requestedRideId },
      select: { id: true, status: true, driverId: true },
    });
    if (!targetRide) return { ok: false, status: 404, reason: 'ride_not_found' };
    if (!isAdmin && targetRide.driverId !== did) {
      return { ok: false, status: 403, reason: 'ride_not_assigned_to_driver' };
    }
    if (!ACTIVE_RIDE_STATUSES.has(targetRide.status)) {
      return { ok: false, status: 409, reason: 'ride_not_active' };
    }
  }

  // ---------------------------------------------------------------------------
  // 2) التحقق من مسح رحلة نشطة (ممنوع لغير المكتملة/الملغاة)
  // ---------------------------------------------------------------------------
  let clearing = false;
  if (wantsRideField && requestedRideId === null) {
    clearing = driver.currentRideId !== null;
    if (clearing && !isAdmin) {
      const current = await prisma.ride.findUnique({
        where: { id: driver.currentRideId },
        select: { id: true, status: true, driverId: true },
      });
      // مسح مسموح فقط عندما تكون الرحلة الحالية مكتملة/ملغاة، أو لم تعد
      // مسندة لهذا السائق أصلاً (مؤشر قديم) — ولا يؤثر المسح على الرحلة نفسها.
      if (current && current.driverId === did && !FINAL_RIDE_STATUSES.has(current.status)) {
        return { ok: false, status: 409, reason: 'ride_still_active' };
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 3) اشتقاق الحالة النهائية من الحقائق + التحقق من تعارض قيم العميل
  // ---------------------------------------------------------------------------
  const existingRideId = driver.currentRideId ?? null;
  let finalRideId = existingRideId;
  if (wantsRideField) finalRideId = requestedRideId;

  const finalIsBusy = finalRideId !== null;
  const finalRideAccepted = finalRideId !== null ? 1 : 0;

  if (changes.isBusy !== undefined && Boolean(changes.isBusy) !== finalIsBusy) {
    return { ok: false, status: 409, reason: 'isBusy_conflicts_with_ride_state' };
  }
  if (changes.rideAccepted !== undefined) {
    const parsed = Number(changes.rideAccepted);
    if (![0, 1].includes(parsed)) return { ok: false, status: 400, reason: 'invalid_rideAccepted' };
    if (parsed !== finalRideAccepted) {
      return { ok: false, status: 409, reason: 'rideAccepted_conflicts_with_ride_state' };
    }
  }

  // إدارة: منع ربط السائق برحلة مسندة لسائق آخر
  if (targetRide && isAdmin && targetRide.driverId !== null && targetRide.driverId !== did) {
    return { ok: false, status: 409, reason: 'ride_assigned_to_another_driver' };
  }

  // ---------------------------------------------------------------------------
  // 4) تحديث شرطي (لقطة متوقعة) لمنع تجاوز تغيير متزامن
  // ---------------------------------------------------------------------------
  const expectedSnapshot = {
    id: did,
    currentRideId: driver.currentRideId,
    isBusy: driver.isBusy,
    rideAccepted: driver.rideAccepted,
  };

  const result = await prisma.comDriver.updateMany({
    where: {
      id: expectedSnapshot.id,
      currentRideId: expectedSnapshot.currentRideId,
      isBusy: expectedSnapshot.isBusy,
      rideAccepted: expectedSnapshot.rideAccepted,
    },
    data: {
      currentRideId: finalRideId,
      isBusy: finalIsBusy,
      rideAccepted: finalRideAccepted,
    },
  });

  if (result.count !== 1) {
    return { ok: false, status: 409, reason: 'state_changed_concurrently' };
  }

  return {
    ok: true,
    driver: {
      id: did,
      currentRideId: finalRideId,
      isBusy: finalIsBusy,
      rideAccepted: finalRideAccepted,
    },
    cleared: clearing,
    rideId: finalRideId,
  };
}

module.exports = { applyDriverRideUpdate };
