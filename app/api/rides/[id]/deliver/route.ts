import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireDriverByJWT } from '@/lib/auth';
import { flushDriverLocationNow, invalidateRideContextCache } from '@/lib/location-flush';
import { completeRide } from '@/lib/ride-completion';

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

    // الخدمة المركزية الموحدة: إكمال تشغيلي ذري + مهمة تسوية Outbox —
    // التحصيل والفاتورة ينفذان لاحقاً بصورة مستقلة (ride-settlement).
    const result = await completeRide({
      rideId,
      driver: { id: driver.id },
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

    // حدث مهم (انتهاء الرحلة): حفظ فوري لآخر موقع حي للسائق
    invalidateRideContextCache(rideId);
    await flushDriverLocationNow(driver.id);

    // أحداث Socket.IO متسقة مع مسارات الحالة الأخرى
    const io = (global as any).io;
    if (io) {
      io.to(`driver_${driver.id}`).emit('ride-update', {
        rideId,
        status: 'COMPLETED',
        timestamp: new Date().toISOString(),
      });
      io.to(`booking_${rideId}`).emit('bookingUpdate', {
        bookingId: rideId,
        status: 'COMPLETED',
        timestamp: new Date().toISOString(),
      });
      if (result.queuedRideId) {
        io.to(`driver_${driver.id}`).emit('rideAccepted', { rideId: result.queuedRideId });
      }
    }

    return NextResponse.json({
      ok: true,
      message: 'Ride delivered successfully',
      ride: { id: rideId, status: 'COMPLETED' },
      alreadyCompleted: result.alreadyCompleted,
      settlementStatus: result.settlementStatus,
    });
  } catch (e: any) {
    console.error('Error delivering ride:', e);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}
