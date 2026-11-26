import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { requireDriverByJWT } from '@/lib/auth';
import { notifyCustomerPickedUp } from '@/lib/whatsapp-notify';
import { sendWAButtons } from '@/lib/wa-client';
import { flushDriverLocationNow, invalidateRideContextCache } from '@/lib/location-flush';
import { completeRide } from '@/lib/ride-completion';

const UpdateStatusSchema = z.object({
  status: z.enum(['PICKED_UP', 'COMPLETED']),
  pickedAt: z.string().optional(),
  droppedAt: z.string().optional(),
  droppedOnLocation: z.array(z.number()).optional(),
  meterPrice: z.number().positive().optional(),
});

// حذف موقع العميل الحي (Redis) وإعلام السائق بإخفاء العلامة — يُستدعى
// عند التقاط العميل أو إكمال الرحلة: مشاركة الموقع تنتهي فور انتهاء مرحلة التقاط.
function clearCustomerLiveLocation(rideId: number, driverId: number) {
  const customerLocations = (global as any).customerLocations;
  if (customerLocations?.deleteCustomerLocation) {
    customerLocations.deleteCustomerLocation(rideId).catch(() => {});
  }
  const io = (global as any).io;
  if (io) {
    io.to(`driver_${driverId}`).emit('customerLocationCleared', { rideId });
  }
}

// مجموعة فرعية أضيق من الخريطة القانونية الموحدة (lib/ride-transitions)
const allowedStatusTransitions: Record<string, string[]> = {
  DISPATCHED: ['PICKED_UP'],
  ONGOING: ['PICKED_UP'],
  PICKED_UP: ['COMPLETED'],
  IN_PROGRESS: ['COMPLETED'],
};

export async function PUT(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const rideId = parseInt(params.id);
    if (isNaN(rideId)) {
      return NextResponse.json({ ok: false, error: 'Invalid ride ID' }, { status: 400 });
    }

    const body = await req.json();
    const { status, pickedAt, droppedAt, droppedOnLocation, meterPrice } = UpdateStatusSchema.parse(body);

    // المصادقة المركزية الموحدة: توقيع HS256 + النوع + jti وقائمة الإلغاء
    // + حساب نشط + شركة نشطة (نفس requireDriverByJWT في بقية المسارات).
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
      include: {
        savedPaymentMethod: true,
        user: true,
      },
    });

    if (!ride) {
      return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
    }

    if (ride.driverId !== driver.id) {
      return NextResponse.json({ ok: false, error: 'Ride not assigned to this driver' }, { status: 403 });
    }

    const currentStatus = String(ride.status || '').toUpperCase();
    const requestedStatus = String(status || '').toUpperCase();
    const allowedNext = allowedStatusTransitions[currentStatus] || [];
    if (!allowedNext.includes(requestedStatus)) {
      return NextResponse.json(
        { ok: false, error: `Invalid status transition from ${currentStatus} to ${requestedStatus}` },
        { status: 400 }
      );
    }

    // -------------------------------------------------------------------------
    // PICKED_UP — مسار وصول العميل (منفصل عن الإكمال المالي)
    // -------------------------------------------------------------------------
    if (status === 'PICKED_UP') {
      const updateData: any = { status: 'PICKED_UP' };
      if (pickedAt) updateData.pickedAt = new Date(pickedAt);

      // انتقال ذري شرطي يمنع سباقين متزامنين
      const picked = await prisma.ride.updateMany({
        where: { id: rideId, status: currentStatus, driverId: driver.id },
        data: updateData,
      });
      if (picked.count !== 1) {
        return NextResponse.json(
          { ok: false, error: 'Ride state changed concurrently' },
          { status: 409 }
        );
      }

      setTimeout(() => {
        notifyCustomerPickedUp(rideId).catch(err =>
          console.error('[WA Notify] Picked up error:', err)
        );
      }, 1000);

      // Increment acceptance counters when driver picks up
      try {
        const driverRecord = await (prisma as any).comDriver.findUnique({
          where: { id: driver.id },
          select: { acceptedRides: true, rejectedRides: true, acceptedStreak: true },
        });
        const newStreak = (driverRecord?.acceptedStreak || 0) + 1;
        const updateDriverData: any = {
          acceptedRides: { increment: 1 },
          acceptedStreak: newStreak,
        };
        if (newStreak >= 10 && (driverRecord?.rejectedRides || 0) > 0) {
          updateDriverData.rejectedRides = { decrement: 1 };
          updateDriverData.acceptedStreak = 0;
        }
        await (prisma as any).comDriver.update({
          where: { id: driver.id },
          data: updateDriverData,
        });
      } catch (e) { console.error('[Accept Counter] Error:', e); }

      invalidateRideContextCache(rideId);
      await flushDriverLocationNow(driver.id);

      const io = (global as any).io;
      if (io) {
        io.to(`driver_${driver.id}`).emit('ride-update', { rideId, status, timestamp: new Date().toISOString() });
        io.to(`booking_${rideId}`).emit('bookingUpdate', { bookingId: rideId, status, timestamp: new Date().toISOString() });
      }

      clearCustomerLiveLocation(rideId, driver.id);

      const proximityMap = (global as any).pickupProximitySent as Map<string, any> | undefined;
      const lateWarningMap = (global as any).scheduledLateWarnings as Map<string, any> | undefined;
      const proximityKey = `${rideId}_${driver.id}`;
      if (proximityMap?.delete) proximityMap.delete(proximityKey);
      if (lateWarningMap?.delete) lateWarningMap.delete(proximityKey);

      return NextResponse.json({ ok: true, message: 'Ride status updated to PICKED_UP' });
    }

    // -------------------------------------------------------------------------
    // COMPLETED — الإكمال التشغيلي المركزي فقط:
    //   معاملة ذرية (COMPLETED + تحرير السائق + ترقية السلسلة + مهمة تسوية
    //   Outbox) ثم رد فوري — التحصيل والفاتورة تنفذان لاحقاً في العامل،
    //   وحالة الدفع مستقلة عن حالة الرحلة.
    // -------------------------------------------------------------------------
    const result = await completeRide({
      rideId,
      driver: { id: driver.id },
      droppedAt,
      droppedOnLocation,
      meterPrice,
    });

    if (!result.ok) {
      const statusMap: Record<string, number> = {
        invalid_ride: 400,
        invalid_driver: 401,
        not_found: 404,
        not_assigned: 403,
        concurrent_state_change: 409,
        internal_error: 500,
      };
      const httpStatus = result.reason.startsWith('invalid_transition_from_') ? 409 : statusMap[result.reason] || 500;
      return NextResponse.json({ ok: false, error: result.reason }, { status: httpStatus });
    }

    // أحداث وسياق مشتركة بعد النجاح
    invalidateRideContextCache(rideId);
    await flushDriverLocationNow(driver.id);

    const proximityMap = (global as any).pickupProximitySent as Map<string, any> | undefined;
    const lateWarningMap = (global as any).scheduledLateWarnings as Map<string, any> | undefined;
    const proximityKey = `${rideId}_${driver.id}`;
    if (proximityMap?.delete) proximityMap.delete(proximityKey);
    if (lateWarningMap?.delete) lateWarningMap.delete(proximityKey);

    const io = (global as any).io;
    if (io) {
      io.to(`driver_${driver.id}`).emit('ride-update', { rideId, status, timestamp: new Date().toISOString() });
      io.to(`booking_${rideId}`).emit('bookingUpdate', { bookingId: rideId, status, timestamp: new Date().toISOString() });

      // ترقية السلسلة: إشعار السائق بالرحلة التالية
      if (result.queuedRideId) {
        io.to(`driver_${driver.id}`).emit('rideAccepted', { rideId: result.queuedRideId });
      }
    }

    clearCustomerLiveLocation(rideId, driver.id);

    // تأكيد العداد عبر WhatsApp — فقط عندما يختلف مبلغ السائق عن التقدير
    // (المطابقة تُعتمد فوراً بلا تأكيد). يُظهر للعميل الثلاث قيم: المقدر،
    // مبلغ السائق، والفرق الموقع.
    if (!result.alreadyCompleted && result.meterConfirmationNeeded && meterPrice && meterPrice > 0) {
      try {
        const rider = await prisma.user.findUnique({
          where: { id: ride.userId },
          select: { phone: true, firstName: true },
        });
        if (rider?.phone) {
          const estimated = Math.round(Number(ride.price || 0) * 100) / 100;
          const driverAmt = Math.round(meterPrice * 100) / 100;
          const diff = Math.round((driverAmt - estimated) * 100) / 100;
          const diffText = diff > 0 ? `+${diff.toFixed(2)} DKK` : `${diff.toFixed(2)} DKK`;
          const msgBody = `🚕 *Ride completed!*\n\n📊 Estimated price: *${estimated.toFixed(2)} DKK*\n🧾 Driver entered: *${driverAmt.toFixed(2)} DKK*\n↕ Difference: *${diffText}*\n📋 Ride #${rideId}\n\nIs the new amount correct?`;
          const buttons = [
            { id: `meter_yes_${rideId}`, title: '✅ Yes' },
            { id: `meter_no_${rideId}`, title: '❌ No' },
          ];
          sendWAButtons(rider.phone, msgBody, buttons).catch(() => {});
        }
      } catch (e) { console.error('[Meter Confirm]', e); }
    }

    return NextResponse.json({
      ok: true,
      message: `Ride status updated to ${status}`,
      alreadyCompleted: result.alreadyCompleted,
      settlementStatus: result.settlementStatus,
      meterDecision: result.meterDecision,
      meterConfirmationNeeded: result.meterConfirmationNeeded,
    });
  } catch (e: any) {
    console.error('driver/rides/status: error updating ride status', { message: e?.message });
    return NextResponse.json({ ok: false, error: e?.message || 'Invalid request' }, { status: 400 });
  }
}
