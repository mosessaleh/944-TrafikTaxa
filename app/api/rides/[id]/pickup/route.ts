import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireDriverByJWT } from '@/lib/auth';
import { flushDriverLocationNow, invalidateRideContextCache } from '@/lib/location-flush';

const { canTransition } = require('@/lib/ride-transitions');

// عقد هذا المسار القديم: "السائق في طريقه / وصل"
//   CONFIRMED  → DISPATCHED (قبول ضمني للرحلة المسندة مسبقاً)
//   DISPATCHED → DISPATCHED (طلب متكرر آمن — لا أثر جانبي)
//   ONGOING    → PICKED_UP  (كان سابقاً يرجعها إلى DISPATCHED — منع الرجوع)
const PICKUP_TARGETS: Record<string, string> = {
  CONFIRMED: 'DISPATCHED',
  DISPATCHED: 'DISPATCHED',
  ONGOING: 'PICKED_UP',
};

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const rideId = parseInt(params.id);
    if (isNaN(rideId)) {
      return NextResponse.json({ ok: false, error: 'Invalid ride ID' }, { status: 400 });
    }

    // مصادقة حقيقية: سائق بجلسة صالحة فقط
    let driver;
    try {
      driver = await requireDriverByJWT(req as any);
    } catch (authError: any) {
      return NextResponse.json(
        { ok: false, error: 'Authentication failed' },
        { status: authError?.status || 401 }
      );
    }

    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      select: { id: true, status: true, driverId: true, acceptedAt: true },
    });

    if (!ride) {
      return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
    }

    // السائق لا يستطيع تعديل رحلة غير مسندة إليه
    if (ride.driverId !== driver.id) {
      return NextResponse.json({ ok: false, error: 'Ride not assigned to this driver' }, { status: 403 });
    }

    // الانتقال القانوني الموحد: لا تجاوز لدورة الرحلة ولا رجوع لحالة سابقة.
    // التكرار على نفس الحالة الهدف آمن (Idempotent — لا أثر جانبي).
    const targetStatus = PICKUP_TARGETS[ride.status];
    if (!targetStatus || (targetStatus !== ride.status && !canTransition(ride.status, targetStatus))) {
      return NextResponse.json(
        { ok: false, error: `Invalid status transition from ${ride.status}` },
        { status: 409 }
      );
    }

    const now = new Date();

    // معاملة ذرية: الرحلة والسائق معاً وبشروط تمنع سباق الحالة
    await prisma.$transaction(async (tx: any) => {
      const rideClaim = await tx.ride.updateMany({
        where: { id: rideId, status: ride.status, driverId: driver.id },
        data: {
          status: targetStatus,
          ...(ride.status === 'CONFIRMED' && !ride.acceptedAt ? { acceptedAt: now } : {}),
          ...(targetStatus === 'PICKED_UP' ? { pickedAt: now } : {}),
        },
      });
      if (rideClaim.count !== 1) {
        throw Object.assign(new Error('RIDE_STATE_CHANGED'), { code: 'RIDE_STATE_CHANGED' });
      }

      const driverClaim = await tx.comDriver.updateMany({
        where: { id: driver.id, OR: [{ currentRideId: rideId }, { currentRideId: null }] },
        data: {
          currentRideId: rideId,
          isBusy: true,
          rideAccepted: 1,
        },
      });
      if (driverClaim.count !== 1) {
        throw Object.assign(new Error('DRIVER_STATE_CHANGED'), { code: 'DRIVER_STATE_CHANGED' });
      }
    });

    // حدث مهم: حفظ فوري لآخر موقع حي للسائق
    invalidateRideContextCache(rideId);
    await flushDriverLocationNow(driver.id);

    // أحداث Socket.IO متسقة مع مسارات الحالة الأخرى
    const io = (global as any).io;
    if (io) {
      io.to(`driver_${driver.id}`).emit('ride-update', {
        rideId,
        status: targetStatus,
        timestamp: now.toISOString(),
      });
      io.to(`booking_${rideId}`).emit('bookingUpdate', {
        bookingId: rideId,
        status: targetStatus,
        driverId: driver.id,
        timestamp: now.toISOString(),
      });
    }

    // انتهت مرحلة التقاط: حذف موقع العميل الحي (Redis) وإخفاء علامته عند السائق
    if (targetStatus === 'PICKED_UP') {
      const customerLocations = (global as any).customerLocations;
      if (customerLocations?.deleteCustomerLocation) {
        customerLocations.deleteCustomerLocation(rideId).catch(() => {});
      }
      if (io) {
        io.to(`driver_${driver.id}`).emit('customerLocationCleared', { rideId });
      }
    }

    return NextResponse.json({
      ok: true,
      message: 'Ride pickup started successfully',
      ride: { id: rideId, status: targetStatus }
    });

  } catch (e: any) {
    if (e?.code === 'RIDE_STATE_CHANGED' || e?.code === 'DRIVER_STATE_CHANGED') {
      return NextResponse.json({ ok: false, error: 'Ride state changed concurrently' }, { status: 409 });
    }
    console.error('Error starting ride pickup:', e);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}
