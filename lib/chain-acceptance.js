// =============================================================================
// chain-acceptance.js — قبول الرحلة المتسلسلة بمعاملة ذرية واحدة
// -----------------------------------------------------------------------------
// ادعاء الرحلة (CONFIRMED → QUEUED) وربطها بـ queuedRideId للسائق يتمان
// داخل معاملة MySQL واحدة بشروط ذرية:
//   - الرحلة ما زالت CONFIRMED وغير مسندة.
//   - السائق ما زال مشغولاً على نفس رحلته الحالية المتوقعة وبلا queuedRideId.
// إذا فشل أي شرط تتراجع المعاملة كاملة (لا رحلة QUEUED يتيمة، ولا رحلتين
// متسلسلتين متعارضتين للسائق نفسه، وqueuedRideId يطابق الرحلة المرتبطة).
// =============================================================================

/**
 * @param {object} prisma
 * @param {object} params
 * @param {number} params.rideId
 * @param {number} params.driverId
 * @param {number} params.expectedCurrentRideId رحلة السائق الحالية وقت الفحص —
 *   شرط ذري يمنع سباق القبول عند تغير حالة السائق بين الفحص والمعاملة.
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
async function acceptChainRide(prisma, { rideId, driverId, expectedCurrentRideId }) {
  const rid = Number(rideId);
  const did = Number(driverId);
  if (!Number.isFinite(rid) || rid <= 0 || !Number.isFinite(did) || did <= 0) {
    return { ok: false, reason: 'invalid_input' };
  }

  const now = new Date();

  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.ride.updateMany({
        where: { id: rid, status: 'CONFIRMED', driverId: null },
        data: {
          status: 'QUEUED',
          driverId: did,
          chainFromRideId: expectedCurrentRideId || null,
          queuedAt: now,
          openToAll: false,
        },
      });
      if (claimed.count === 0) {
        throw Object.assign(new Error('Ride no longer available'), { code: 'RIDE_NOT_AVAILABLE' });
      }

      const driverClaim = await tx.comDriver.updateMany({
        where: {
          id: did,
          queuedRideId: null,
          isBusy: true,
          currentRideId: expectedCurrentRideId,
        },
        data: { queuedRideId: rid },
      });
      if (driverClaim.count === 0) {
        throw Object.assign(new Error('Driver no longer available'), { code: 'DRIVER_UNAVAILABLE' });
      }
    });

    return { ok: true };
  } catch (error) {
    const reason =
      error?.code === 'DRIVER_UNAVAILABLE' ? 'Driver no longer available' : 'Ride no longer available';
    return { ok: false, reason };
  }
}

module.exports = { acceptChainRide };
