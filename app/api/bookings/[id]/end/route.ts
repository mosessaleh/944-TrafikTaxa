import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireDriverByJWT } from '@/lib/auth';
import { getSocketServer } from '@/lib/socket-server';
import { flushDriverLocationNow, invalidateRideContextCache } from '@/lib/location-flush';
import { completeRide } from '@/lib/ride-completion';

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const rideId = parseInt(params.id);
    if (isNaN(rideId)) {
      return NextResponse.json({ ok: false, error: 'Invalid ride ID' }, { status: 400 });
    }

    // المصادقة المركزية الموحدة (توقيع + jti/blacklist + حساب نشط + شركة)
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
        user: true
      }
    });

    if (!ride) {
      return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
    }

    if (ride.driverId !== driver.id) {
      return NextResponse.json({ ok: false, error: 'Ride not assigned to this driver' }, { status: 403 });
    }

    // عقد هذا المسار: الإكمال من IN_PROGRESS فقط
    if (ride.status !== 'IN_PROGRESS') {
      return NextResponse.json({ ok: false, error: 'Ride is not in progress' }, { status: 400 });
    }

    // الخدمة المركزية الموحدة: إكمال تشغيلي + مهمة تسوية Outbox —
    // التحصيل والفاتورة لاحقاً بصورة مستقلة.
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

    invalidateRideContextCache(rideId);
    await flushDriverLocationNow(driver.id);

    const io = getSocketServer();
    if (io) {
      io.to(`booking_${rideId}`).emit('bookingUpdate', {
        bookingId: rideId,
        status: 'COMPLETED',
        timestamp: new Date().toISOString()
      });
    }

    return NextResponse.json({
      ok: true,
      message: 'Ride completed successfully',
      alreadyCompleted: result.alreadyCompleted,
      settlementStatus: result.settlementStatus,
    });

  } catch (e: any) {
    console.error('Error completing ride:', e);
    return NextResponse.json({ ok: false, error: e?.message || 'Invalid request' }, { status: 400 });
  }
}
