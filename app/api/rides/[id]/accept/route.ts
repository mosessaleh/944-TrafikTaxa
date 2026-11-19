import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import jwt from 'jsonwebtoken';
import { requireAuthSecret } from '@/lib/security-config';
import {
  flushDriverLocationNow,
  invalidateRideContextCache,
  updateDriverRideContext,
  emitDriverTrackingSnapshot,
  releaseOfferLock,
  removeOfferRecord,
  checkPendingOffer
} from '@/lib/location-flush';

export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const authHeader = request.headers.get('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const token = authHeader.substring(7);
    const decoded = jwt.verify(token, requireAuthSecret('rides accept route'), { algorithms: ['HS256'] }) as { driverId: number };

    const driver = await prisma.comDriver.findUnique({
      where: { id: decoded.driverId },
      select: {
        id: true,
        drFname: true,
        drLname: true,
        car: true,
        isActive: true,
        currentRideId: true,
        isBusy: true,
      },
    });

    if (!driver || !driver.isActive) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Check if driver is available (not busy and no current ride)
    if (driver.currentRideId !== null || driver.isBusy) {
      return NextResponse.json({ error: 'Driver is currently busy with another ride' }, { status: 409 });
    }

    const rideId = parseInt(params.id);
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
    });

    if (!ride || ride.driverId) {
      return NextResponse.json({ error: 'Ride not available' }, { status: 400 });
    }

    // فحص صلاحية العرض المعلق (انتهاء من جهة الخادم) — مسار REST للقبول
    const pendingCheck = await checkPendingOffer(rideId, driver.id);
    if (pendingCheck && !pendingCheck.ok) {
      const message =
        pendingCheck.reason === 'offer_expired'
          ? 'Offer expired'
          : 'Ride offered to another driver';
      return NextResponse.json({ error: message }, { status: 409 });
    }

    // إسناد ذري في معاملة واحدة: يمنع الإسناد المزدوج المتزامن
    // (طريقان متوازيان: Socket acceptRide وهذا المسار REST) عبر شروط updateMany.
    await prisma.$transaction(async (tx: any) => {
      const rideClaim = await tx.ride.updateMany({
        where: { id: rideId, driverId: null, status: 'CONFIRMED' },
        data: {
          driverId: driver.id,
          car: driver.car,
          status: 'DISPATCHED',
          explanation: `${driver.drFname} ${driver.drLname} with his car ${driver.car} on their way.`,
          acceptedAt: new Date(),
        },
      });
      if (rideClaim.count !== 1) {
        throw new Error('RIDE_NOT_AVAILABLE');
      }

      const driverClaim = await tx.comDriver.updateMany({
        where: { id: driver.id, currentRideId: null, isBusy: false },
        data: {
          currentRideId: rideId,
          rideAccepted: 1,
          isBusy: true,
        },
      });
      if (driverClaim.count !== 1) {
        throw new Error('DRIVER_NOT_AVAILABLE');
      }
    });

    // حدث مهم (قبول الرحلة): حفظ فوري لآخر موقع حي للسائق + مزامنة السياق
    // فوراً (دون انتظار TTL) + بث لقطة تتبع للعميل دون انتظار GPS التالي.
    invalidateRideContextCache(rideId);
    updateDriverRideContext(driver.id, rideId);
    await flushDriverLocationNow(driver.id);
    releaseOfferLock(rideId, driver.id);
    removeOfferRecord(rideId);
    emitDriverTrackingSnapshot(rideId, driver.id);

    return NextResponse.json({ success: true });
  } catch (error: any) {
    if (error?.message === 'RIDE_NOT_AVAILABLE') {
      return NextResponse.json({ error: 'Ride not available' }, { status: 409 });
    }
    if (error?.message === 'DRIVER_NOT_AVAILABLE') {
      return NextResponse.json({ error: 'Driver is currently busy with another ride' }, { status: 409 });
    }
    console.error('Accept ride error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}