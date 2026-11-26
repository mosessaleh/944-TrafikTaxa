import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireDriverByJWT } from '@/lib/auth';
import { validateDriverApiOrigin } from '@/lib/security-headers';
import { getSocketServer } from '@/lib/socket-server';
import { applyCancellationPayment } from '@/lib/payment-processor';
import { calculateDistance } from '@/lib/distance';
import {
  resolveDriverCancelType,
  claimRideCancellation,
  releaseDriverAndRequeueQueuedRide
} from '@/lib/ride-cancellation';
import { flushDriverLocationNow, invalidateRideContextCache, releaseOfferLock } from '@/lib/location-flush';

const CAR_PROBLEM_PENALTY_MINUTES = 60;
const FORCED_TO_GO_RATING_PENALTY = 0.2;
const AVG_SPEED_KMH = 30;
const DRIVER_LATE_CANCEL_FEE_DKK = 50;

// قائمة أسباب الإلغاء المسموحة (تطابق خيارات تطبيق السائقين) — أي قيمة
// أخرى مرفوضة، فلا يمكن اختلاق سبب لتجنب العقوبة أو تزوير السجل.
const ALLOWED_CANCEL_REASONS = [
  'car_problem',
  'price_not_suitable',
  'forced_to_go',
  'passenger_no_show',
  'traffic_issue',
  'wrong_address'
];

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originCheck = validateDriverApiOrigin(req);
  if (!originCheck.ok) {
    return NextResponse.json({ ok: false, error: 'Invalid request origin' }, { status: 403 });
  }

  let driver;
  try {
    driver = await requireDriverByJWT(req);
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  try {
    const { id } = await params;
    const rideId = parseInt(id);
    if (isNaN(rideId)) {
      return NextResponse.json({ ok: false, error: 'Invalid ride ID' }, { status: 400 });
    }

    const body = await req.json();
    const { reason } = body as { reason?: string };

    if (!reason || !ALLOWED_CANCEL_REASONS.includes(reason)) {
      return NextResponse.json({ ok: false, error: 'Invalid cancel reason' }, { status: 400 });
    }

    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      include: {
        user: true,
        vehicleType: true,
        savedPaymentMethod: true
      }
    });

    if (!ride) {
      return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
    }

    if (ride.driverId !== driver.id) {
      return NextResponse.json({ ok: false, error: 'Access denied' }, { status: 403 });
    }

    // Allow canceling CONFIRMED scheduled rides (driver releasing before dispatch)
    if (ride.status === 'CONFIRMED' && ride.scheduled) {
      // مطالبة ذرية: فائز واحد فقط يحرر الرحلة — لا سباق مع الإسناد
      const released = await prisma.ride.updateMany({
        where: { id: rideId, status: 'CONFIRMED', driverId: driver.id, scheduled: true },
        data: {
          driverId: null,
          car: null,
          driverQueue: []
        }
      });
      if (released.count === 0) {
        return NextResponse.json({ ok: false, error: 'Ride state changed - cannot cancel' }, { status: 400 });
      }

      await prisma.$transaction(async (tx) => {
        await tx.comDriver.update({
          where: { id: driver.id },
          data: { currentRideId: null, isBusy: false }
        });
        await releaseDriverAndRequeueQueuedRide(tx, driver.id);
      });

      const io = getSocketServer();
      if (io) {
        io.to(`driver_${driver.id}`).emit('driverStatusUpdate', {
          currentRideId: null,
          isBusy: false,
          isOnline: true
        });
      }

      return NextResponse.json({
        ok: true,
        data: { message: 'Scheduled ride released successfully', cost: 0 }
      });
    }

    // Check if ride is in correct status (DISPATCHED or ONGOING)
    if (ride.status !== 'DISPATCHED' && ride.status !== 'ONGOING') {
      return NextResponse.json({ ok: false, error: 'Ride cannot be canceled' }, { status: 400 });
    }

    // =========================================================================
    // نوع الإلغاء (early/late) لا يُؤخذ من العميل — يُشتق من بيانات موثوقة
    // على الخادم: عدّاد الالتقاط (5 دقائق) المخزّن في pickupProximitySent
    // (countdownStart + countdownDuration + expiredAt). التطبيق يرسل القيمة
    // نفسها المشتقة من countdownExpired، فالدلالة التجارية واحدة، ويصبح
    // تلاعب السائق بالقيمة بلا أثر.
    // عند غياب سجل العدّاد (إعادة تشغيل الخادم) التقدير متساهل: early —
    // فلا رسوم على العميل بلا إثبات.
    // =========================================================================
    const proximityMap = (global as any).pickupProximitySent as Map<string, any> | undefined;
    const proximityKey = `${rideId}_${driver.id}`;
    const proximity = proximityMap?.get(proximityKey);

    if (resolveDriverCancelType(proximity) === 'late') {
      // Late cancellation: after the 5-minute countdown ends (fee applies)
      return await handleLateCancel(ride, driver, reason);
    }

    // Early cancellation: before the 5-minute pickup countdown ends (no fee, re-dispatch)
    return await handleEarlyCancel(ride, driver, reason);
  } catch (e: any) {
    console.error('Cancel ride error:', e);
    const errorResponse = { ok: false, error: e?.message || 'Invalid request' };
    return NextResponse.json(errorResponse, { status: 400 });
  }
}

/**
 * Early cancellation: no fee. Applies a reason-specific consequence to the driver,
 * then releases the ride back for re-dispatch to a new driver.
 */
async function handleEarlyCancel(
  ride: any,
  driver: any,
  reason: string
) {
  const rideId = ride.id;
  const now = new Date();

  // Compute how many minutes the driver is away from the ride (ETA), for dispute reporting
  let driverDistanceMin = 0;
  const startLatLon = ride.startLatLon as { lat?: number; lng?: number; lon?: number } | null;
  const pickupLat = startLatLon && typeof startLatLon.lat === 'number' ? startLatLon.lat : null;
  const pickupLng = startLatLon
    ? typeof startLatLon.lng === 'number'
      ? startLatLon.lng
      : typeof (startLatLon as any).lon === 'number'
        ? (startLatLon as any).lon
        : null
    : null;

  if (pickupLat !== null && pickupLng !== null && Array.isArray(driver.lastLocation) && driver.lastLocation.length >= 2) {
    const lastLat = Number(driver.lastLocation[0]);
    const lastLng = Number(driver.lastLocation[1]);
    if (!Number.isNaN(lastLat) && !Number.isNaN(lastLng)) {
      const distanceKm = calculateDistance(lastLat, lastLng, pickupLat, pickupLng);
      driverDistanceMin = Math.round((distanceKm / AVG_SPEED_KMH) * 60);
    }
  }

  // =========================================================================
  // المطالبة الذرية: فائز واحد فقط يعيد الرحلة للتوزيع — لا إحياء لرحلة
  // ألغاها العميل/اكتملت في سباق، ولا كتابة فوق حالة أحدث.
  // =========================================================================
  const claimed = await prisma.ride.updateMany({
    where: {
      id: rideId,
      status: { in: ['DISPATCHED', 'ONGOING'] },
      driverId: driver.id
    },
    data: {
      driverId: null,
      car: null,
      driverQueue: [],
      status: 'CONFIRMED',
      cancellationReason: reason,
      canceledBy: 'driver',
      explanation: 'Driver released the ride before pickup'
    }
  });

  if (claimed.count === 0) {
    return NextResponse.json(
      { ok: false, error: 'Ride state changed - cannot cancel' },
      { status: 400 }
    );
  }

  await prisma.$transaction(async (tx) => {
    // Reason-specific driver consequences
    if (reason === 'car_problem') {
      const penaltyUntil = new Date(now.getTime() + CAR_PROBLEM_PENALTY_MINUTES * 60000);
      await tx.comDriver.update({
        where: { id: driver.id },
        data: {
          currentRideId: null,
          isBusy: false,
          bannedUntil: penaltyUntil
        }
      });
    } else if (reason === 'price_not_suitable') {
      await tx.cancellationDispute.create({
        data: {
          rideId,
          driverId: driver.id,
          driverName: `${driver.drFname || ''} ${driver.drLname || ''}`.trim() || driver.drUsername,
          ridePrice: ride.price || 0,
          driverDistanceMin,
          rideDurationMin: ride.durationMin ?? null,
          reason: 'price_not_suitable',
          status: 'OPEN'
        }
      });
      await tx.comDriver.update({
        where: { id: driver.id },
        data: { currentRideId: null, isBusy: false }
      });
    } else if (reason === 'forced_to_go') {
      // Decrement rating by 0.2, flooring at 0
      const current = await tx.comDriver.findUnique({
        where: { id: driver.id },
        select: { rating: true }
      });
      const currentRating = Number(current?.rating || 0);
      const newRating = Math.max(0, Math.round((currentRating - FORCED_TO_GO_RATING_PENALTY) * 100) / 100);
      await tx.comDriver.update({
        where: { id: driver.id },
        data: {
          currentRideId: null,
          isBusy: false,
          rating: newRating
        }
      });
    } else {
      await tx.comDriver.update({
        where: { id: driver.id },
        data: { currentRideId: null, isBusy: false }
      });
    }

    // الرحلة المكدسة (سلسلة) تعود للتوزيع بدل البقاء يتيمة
    await releaseDriverAndRequeueQueuedRide(tx, driver.id);
  });

  // Clean up in-memory dispatch state
  cleanupDispatchState(rideId);

  // حدث مهم (إلغاء قبل الالتقاط): حفظ فوري لآخر موقع حي للسائق
  invalidateRideContextCache(rideId);
  await flushDriverLocationNow(driver.id);

  const io = getSocketServer();
  if (io) {
    io.to(`driver_${driver.id}`).emit('driverStatusUpdate', {
      currentRideId: null,
      isBusy: false,
      isOnline: true
    });
    // The ride is not cancelled — it is being re-dispatched, so we do not emit
    // `rideCancelled` to the passenger; the dispatcher will notify them of the new driver.
    io.to('admins').emit('rideCancelledByDriver', {
      rideId,
      driverId: driver.id,
      driverName: `${driver.drFname || ''} ${driver.drLname || ''}`.trim() || driver.drUsername,
      passengerId: ride.userId,
      reason,
      cost: 0
    });
  }

  // Trigger re-dispatch to a new driver
  triggerRedispatch();

  return NextResponse.json({
    ok: true,
    data: {
      message: 'Ride released and a new driver is being assigned',
      cost: 0,
      reason
    }
  });
}

/**
 * Late cancellation: after the 5-minute countdown ends.
 * A 50 DKK cancellation fee applies (the driver already spent time waiting).
 */
async function handleLateCancel(
  ride: any,
  driver: any,
  reason: string
) {
  const rideId = ride.id;

  // =========================================================================
  // المطالبة الذرية المشتركة: فائز واحد فقط (سائق/عميل/واتسآب) — لا رسوم
  // متضاربة ولا إحياء ولا كتابة فوق تسوية أحدث. رسوم الإلغاء (50 DKK)
  // تُسجَّل مع المطالبة لتقرأها مسارات التسوية المتأخرة (Webhook).
  // canceledBy يُكتب خادمياً 'driver' — لا قيمة من العميل.
  // =========================================================================
  const claim = await claimRideCancellation(prisma, rideId, {
    canceledBy: 'driver',
    cancellationReason: reason,
    cancellationFeeOre: Math.round(DRIVER_LATE_CANCEL_FEE_DKK * 100)
  });
  if (!claim.claimed) {
    return NextResponse.json(
      { ok: false, error: 'Ride state changed - cannot cancel' },
      { status: 400 }
    );
  }

  // The driver has already spent time waiting: apply a 50 DKK cancellation fee.
  // Only card and invoice payments are affected; meter/cash are left untouched.
  let paymentStatus = ride.paymentStatus;
  let paymentRef = ride.paymentRef;
  let explanation = 'Ride cancelled by driver after the pickup countdown';

  if (ride.paymentMethod === 'card' || ride.paymentMethod === 'invoice') {
    try {
      const paymentResult = await applyCancellationPayment(
        { ...ride, savedPaymentMethod: ride.savedPaymentMethod },
        DRIVER_LATE_CANCEL_FEE_DKK
      );
      if (paymentResult.success) {
        if (paymentResult.refunded) {
          paymentStatus = 'REFUNDED';
        } else if (paymentResult.chargedFeeDkk > 0) {
          paymentStatus = 'PAID';
        }
        explanation = paymentResult.chargedFeeDkk > 0
          ? `Cancellation fee ${paymentResult.chargedFeeDkk} DKK applied`
          : 'Refunded - no cancellation fee';
      } else {
        explanation = `Cancellation payment handling failed: ${paymentResult.error || 'unknown error'}`;
      }
    } catch (e) {
      console.error('[driver cancel] payment handling failed', e);
      explanation = 'Cancellation payment handling failed';
    }
  }

  // تحديث شرطي: لا كتابة فوق تسوية أحدث سجلها Webhook متزامن
  await prisma.ride.updateMany({
    where: {
      id: rideId,
      status: 'CANCELED',
      canceledBy: 'driver',
      paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] }
    },
    data: {
      paymentStatus,
      paymentRef: paymentRef || undefined,
      explanation
    }
  });

  await prisma.$transaction(async (tx) => {
    await tx.comDriver.update({
      where: { id: driver.id },
      data: {
        isOnline: true,
        isBusy: false,
        currentRideId: null
      }
    });
    // الرحلة المكدسة (سلسلة) تعود للتوزيع بدل البقاء يتيمة
    await releaseDriverAndRequeueQueuedRide(tx, driver.id);
  });

  cleanupDispatchState(rideId);

  // حدث مهم (إلغاء متأخر): حفظ فوري لآخر موقع حي للسائق
  invalidateRideContextCache(rideId);
  await flushDriverLocationNow(driver.id);

  const appliedFee =
    ride.paymentMethod === 'card' || ride.paymentMethod === 'invoice'
      ? DRIVER_LATE_CANCEL_FEE_DKK
      : 0;

  const io = getSocketServer();
  if (io) {
    io.to(`driver_${driver.id}`).emit('driverStatusUpdate', {
      currentRideId: null,
      isBusy: false,
      isOnline: true
    });

    io.to(`user_${ride.userId}`).emit('rideCancelled', {
      rideId,
      reason,
      canceledBy: 'driver',
      cost: appliedFee,
      message: 'The driver has cancelled the ride'
    });

    io.to('admins').emit('rideCancelledByDriver', {
      rideId,
      driverId: driver.id,
      driverName: `${driver.drFname || ''} ${driver.drLname || ''}`.trim() || driver.drUsername,
      passengerId: ride.userId,
      reason,
      cost: appliedFee
    });
  }

  return NextResponse.json({
    ok: true,
    data: {
      message: 'Ride canceled successfully',
      cost: appliedFee,
      reason
    }
  });
}

/** Remove in-memory dispatch state so the ride can be freshly re-dispatched. */
function cleanupDispatchState(rideId: number) {
  const proximityMap = (global as any).pickupProximitySent as Map<string, any> | undefined;
  if (proximityMap?.size) {
    for (const key of Array.from(proximityMap.keys())) {
      if (String(key).startsWith(`${rideId}_`)) proximityMap.delete(key);
    }
  }
  if ((global as any).activeOffers instanceof Map) {
    const offerDriverId = (global as any).activeOffers.get(rideId);
    (global as any).activeOffers.delete(rideId);
    releaseOfferLock(rideId, offerDriverId);
  }
  if ((global as any).scheduledOffers instanceof Map) {
    const offerState = (global as any).scheduledOffers.get(rideId);
    if (offerState) {
      if (offerState.timerId) clearTimeout(offerState.timerId);
      (global as any).scheduledOffers.delete(rideId);
    }
  }
  if ((global as any).rejectedRides instanceof Map) (global as any).rejectedRides.delete(rideId);
  (global as any).clearPendingDispatchState?.(rideId);
  (global as any).emitScheduledUpcomingOffersUpdate?.();
}

/** Ask the dispatcher loop to pick a new driver for the released ride. */
function triggerRedispatch() {
  if (typeof (global as any).checkForNewRides === 'function') {
    (global as any).checkForNewRides().catch((e: any) => {
      console.error('[API] Failed to re-dispatch ride after driver cancellation:', e);
    });
  }
}
