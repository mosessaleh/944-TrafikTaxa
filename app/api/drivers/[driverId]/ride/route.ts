import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireDriverByJWT, requireAdmin } from '@/lib/auth';
import { flushDriverLocationNow, invalidateRideContextCache } from '@/lib/location-flush';

const { applyDriverRideUpdate } = require('@/lib/driver-ride-state');

export async function PUT(
  req: Request,
  { params }: { params: { driverId: string } }
) {
  try {
    const authHeader = req.headers.get('authorization') || '';
    let isAdmin = false;
    let authedDriverId: number | null = null;

    try {
      const adminUser = await requireAdmin();
      if (adminUser) {
        isAdmin = true;
      }
    } catch {
      // Not an admin cookie session; try driver JWT
    }

    if (!isAdmin) {
      if (!authHeader.startsWith('Bearer ')) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      try {
        const driver = await requireDriverByJWT(req);
        authedDriverId = driver.id;
      } catch (authError: any) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: authError?.status || 401 });
      }
    }

    const driverId = parseInt(params.driverId);
    if (isNaN(driverId)) {
      return NextResponse.json({ error: 'Invalid driver ID' }, { status: 400 });
    }

    if (!isAdmin && authedDriverId !== driverId) {
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const { currentRideId, isBusy, rideAccepted } = body;

    // -------------------------------------------------------------------------
    // لا تُقبل القيم المرسلة كأوامر: كل قيمة تُتحقق منها مستقلةً من قاعدة
    // البيانات وتُشتق الحالة النهائية من الحقائق (انظر driver-ride-state.js).
    // -------------------------------------------------------------------------
    const result = await applyDriverRideUpdate(prisma as any, {
      driverId,
      isAdmin,
      changes: {
        currentRideId: currentRideId !== undefined ? currentRideId : undefined,
        isBusy: isBusy !== undefined ? Boolean(isBusy) : undefined,
        rideAccepted: rideAccepted !== undefined ? Number(rideAccepted) : undefined,
      },
    });

    if (!result.ok) {
      const messageMap: Record<string, string> = {
        ride_not_found: 'Ride not found',
        ride_not_assigned_to_driver: 'Ride is not assigned to this driver',
        ride_not_active: 'Ride is not in an active state',
        ride_still_active: 'Cannot clear an active ride',
        ride_assigned_to_another_driver: 'Ride is assigned to another driver',
        isBusy_conflicts_with_ride_state: 'isBusy conflicts with the actual ride state',
        rideAccepted_conflicts_with_ride_state: 'rideAccepted conflicts with the actual ride state',
        state_changed_concurrently: 'Driver state changed concurrently, retry',
      };
      return NextResponse.json(
        { error: messageMap[result.reason] || result.reason || 'Invalid update' },
        { status: result.status || 400 }
      );
    }

    // -------------------------------------------------------------------------
    // مزامنة Redis والكاش وأحداث Socket.IO بعد نجاح العملية
    // -------------------------------------------------------------------------
    const updatedDriver = result.driver;
    const cleared = Boolean(result.cleared);

    const g = global as any;
    if (typeof g.updateDriverRideContext === 'function') {
      g.updateDriverRideContext(driverId, updatedDriver.currentRideId);
    }
    const liveLocations = g.liveLocations;
    if (liveLocations && typeof liveLocations.setDriverContext === 'function') {
      try {
        liveLocations.setDriverContext(driverId, {
          currentRideId: updatedDriver.currentRideId,
        });
      } catch {
        // تجاهل
      }
    }
    if (updatedDriver.currentRideId) {
      invalidateRideContextCache(updatedDriver.currentRideId);
    }
    if (cleared) {
      await flushDriverLocationNow(driverId);
    }

    if (g.io) {
      g.io.to(`driver_${driverId}`).emit('driverStatusUpdate', {
        currentRideId: updatedDriver.currentRideId,
        isBusy: updatedDriver.isBusy,
        rideAccepted: updatedDriver.rideAccepted,
      });
    }

    return NextResponse.json({
      ok: true,
      driver: updatedDriver
    });

  } catch (error) {
    console.error('Error updating driver ride:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
