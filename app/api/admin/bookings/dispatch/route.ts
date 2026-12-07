import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';
import { getSocketServer } from '@/lib/socket-server';
import { sendPushToDriver } from '@/lib/notification-service';
import { sendWAText } from '@/lib/wa-client';
import { logWAError } from '@/lib/wa-logger';
import { normalizeLang } from '@/lib/lang';
import { waDriverAssigned } from '@/lib/customer-i18n';
import {
  tryAcquireOfferLock,
  releaseOfferLock,
  updateDriverRideContext,
  invalidateRideContextCache,
  emitDriverTrackingSnapshot
} from '@/lib/location-flush';

const { connectedDrivers } = require('@/lib/connected-drivers');
const { checkScheduledRideTimeConflict } = require('@/lib/driver-schedule');

const DispatchSchema = z.discriminatedUnion('mode', [
  z.object({
    id: z.number().int().positive(),
    mode: z.literal('manual'),
    driverId: z.number().int().positive(),
  }),
  z.object({
    id: z.number().int().positive(),
    mode: z.literal('auto'),
  }),
]);

function normalizeDriverQueue(value: unknown): number[] {
  if (!Array.isArray(value)) return [];

  return value
    .map((entry) => Number(entry))
    .filter((entry) => Number.isFinite(entry) && entry > 0);
}

function buildRidePayload(ride: any) {
  return {
    id: ride.id,
    pickupAddress: ride.pickupAddress,
    stopAddress: ride.stopAddress || null,
    dropoffAddress: ride.dropoffAddress,
    price: ride.price,
    distanceKm: ride.distanceKm,
    riderName: ride.riderName,
    startLatLon: ride.startLatLon,
    stopLatLon: ride.stopLatLon,
    endLatLon: ride.endLatLon,
    vehicleTypeId: ride.vehicleTypeId,
    pickupTime: ride.pickupTime,
    scheduled: Boolean(ride.scheduled),
    offerType: ride.scheduled ? 'scheduled' : 'immediate',
  };
}

function clearImmediateOffer(rideId: number, exceptDriverId?: number) {
  const activeOffers = (global as any).activeOffers;
  if (!(activeOffers instanceof Map)) return;

  const currentDriverId = Number(activeOffers.get(rideId));
  if (!Number.isFinite(currentDriverId) || currentDriverId <= 0) return;
  if (exceptDriverId && currentDriverId === exceptDriverId) return;

  const io = getSocketServer();
  if (io) {
    io.to(`driver_${currentDriverId}`).emit('rideCancelled', {
      rideId,
      reason: 'Ride was reassigned by dispatcher',
    });
  }

  activeOffers.delete(rideId);
  releaseOfferLock(rideId, currentDriverId);
}

function clearScheduledOfferState(rideId: number) {
  const scheduledOffers = (global as any).scheduledOffers;
  if (!(scheduledOffers instanceof Map)) return;

  const offerState = scheduledOffers.get(rideId);
  if (!offerState) return;

  if (offerState.timerId) {
    clearTimeout(offerState.timerId);
  }

  scheduledOffers.delete(rideId);

  const io = getSocketServer();
  if (io && Array.isArray(offerState.candidates)) {
    for (const candidate of offerState.candidates) {
      const candidateDriverId = Number(candidate?.driverId);
      if (!Number.isFinite(candidateDriverId) || candidateDriverId <= 0) continue;
      io.to(`driver_${candidateDriverId}`).emit('rideCancelled', { rideId });
    }
  }
}


export async function POST(req: NextRequest) {
  try {
    await requirePermission('dispatch.manage');
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  try {
    const payload = DispatchSchema.parse(await req.json());
    const ride = await prisma.ride.findUnique({
      where: { id: payload.id },
      select: {
        id: true,
        status: true,
        scheduled: true,
        pickupTime: true,
        pickupAddress: true,
        stopAddress: true,
        dropoffAddress: true,
        price: true,
        distanceKm: true,
        durationMin: true,
        riderName: true,
        startLatLon: true,
        stopLatLon: true,
        endLatLon: true,
        vehicleTypeId: true,
        paymentMethod: true,
        driverId: true,
        car: true,
        driverQueue: true,
      },
    });

    if (!ride) {
      return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
    }

    if (ride.status !== 'CONFIRMED') {
      return NextResponse.json({ ok: false, error: 'Only confirmed rides can be dispatched' }, { status: 400 });
    }

    if (!ride.paymentMethod) {
      return NextResponse.json({ ok: false, error: 'Ride has no payment method yet' }, { status: 409 });
    }

    if (payload.mode === 'auto') {
      const activeOffers = (global as any).activeOffers instanceof Map
        ? (global as any).activeOffers
        : ((global as any).activeOffers = new Map());
      if (activeOffers instanceof Map && activeOffers.has(ride.id)) {
        return NextResponse.json({ ok: false, error: 'This ride already has an active driver offer' }, { status: 409 });
      }

      const dispatcher = (global as any).checkForNewRides;
      if (typeof dispatcher !== 'function') {
        return NextResponse.json({ ok: false, error: 'Dispatcher service is not available' }, { status: 503 });
      }

      await dispatcher();

      const updatedRide = await prisma.ride.findUnique({
        where: { id: ride.id },
        select: {
          id: true,
          status: true,
          driverId: true,
          car: true,
          scheduled: true,
          driverQueue: true,
        },
      });

      const nextActiveOfferDriverId = activeOffers instanceof Map ? Number(activeOffers.get(ride.id)) : null;
      const scheduledOffers = (global as any).scheduledOffers;
      const hasScheduledOffer = scheduledOffers instanceof Map ? scheduledOffers.has(ride.id) : false;

      if (updatedRide?.driverId && updatedRide?.scheduled && updatedRide.status === 'CONFIRMED') {
        return NextResponse.json({
          ok: true,
          ride: updatedRide,
          message: `Driver #${updatedRide.driverId} was assigned to the scheduled ride.`,
        });
      }

      if (updatedRide?.driverId && updatedRide.status === 'DISPATCHED') {
        notifyRiderWhatsApp(updatedRide.id, Number(updatedRide.driverId)).catch(() => {});
        return NextResponse.json({
          ok: true,
          ride: updatedRide,
          message: `Ride dispatched to driver #${updatedRide.driverId}.`,
        });
      }

      if (Number.isFinite(nextActiveOfferDriverId) && nextActiveOfferDriverId && nextActiveOfferDriverId > 0) {
        return NextResponse.json({
          ok: true,
          ride: updatedRide,
          message: `Ride offer sent to the nearest available driver #${nextActiveOfferDriverId}.`,
        });
      }

      if (hasScheduledOffer) {
        return NextResponse.json({
          ok: true,
          ride: updatedRide,
          message: 'Scheduled ride offers were sent to available drivers.',
        });
      }

      return NextResponse.json({ ok: false, error: 'No available drivers were found for this ride' }, { status: 409 });
    }

    const driver = await prisma.comDriver.findUnique({
      where: { id: payload.driverId },
      select: {
        id: true,
        drFname: true,
        drLname: true,
        car: true,
        isOnline: true,
        isBusy: true,
        busyMode: true,
        isActive: true,
        currentRideId: true,
        bannedUntil: true,
      },
    });

    if (!driver || !driver.isActive) {
      return NextResponse.json({ ok: false, error: 'Driver not found or inactive' }, { status: 404 });
    }

    if (ride.scheduled) {
      clearImmediateOffer(ride.id);
      clearScheduledOfferState(ride.id);

      // 1) منع إعادة الإسناد غير المقصودة: إن كانت الرحلة معينة لسائق آخر
      //    يجب فك الإسناد أولاً (UNASSIGN) ثم الإسناد الجديد.
      if (ride.driverId && ride.driverId !== driver.id) {
        return NextResponse.json(
          { ok: false, error: `Ride already assigned to driver #${ride.driverId} — unassign it first` },
          { status: 409 }
        );
      }

      // 2) فحص التعارض الزمني مع رحلات السائق الحالية/القادمة (غير المنتهية)
      //    — يحافظ على إمكانية امتلاك عدة حجوزات مستقبلية غير متعارضة.
      let conflictCheck: any = { ok: true };
      try {
        conflictCheck = await checkScheduledRideTimeConflict(prisma, driver.id, {
          pickupTime: ride.pickupTime ? new Date(ride.pickupTime) : null,
          durationMin: ride.durationMin,
          distanceKm: ride.distanceKm,
          excludeRideId: ride.id
        });
      } catch (error) {
        console.error('[dispatch] scheduled time conflict check failed:', error);
      }
      if (!conflictCheck?.ok) {
        const conflictingId = conflictCheck?.conflictingRideId;
        return NextResponse.json(
          {
            ok: false,
            error: `Time conflict with the driver's existing ride${conflictingId ? ` #${conflictingId}` : ''}`
          },
          { status: 409 }
        );
      }

      // 3) إسناد ذري مشروط: يمنع تجاوز حالة الرحلة أو الإسناد المزدوج
      //    الناتج عن طلبين متزامنين (يسمح بإعادة إسناد نفس السائق).
      const assignResult = await prisma.ride.updateMany({
        where: {
          id: ride.id,
          status: 'CONFIRMED',
          scheduled: true,
          OR: [{ driverId: null }, { driverId: driver.id }]
        },
        data: {
          driverId: driver.id,
          car: driver.car || ride.car || null,
          dispatchedAt: new Date(),
          driverQueue: Array.from(new Set([driver.id, ...normalizeDriverQueue(ride.driverQueue)]))
        }
      });
      if (assignResult.count !== 1) {
        return NextResponse.json(
          { ok: false, error: 'Ride state changed concurrently — refresh and retry' },
          { status: 409 }
        );
      }

      const updatedRide = await prisma.ride.findUnique({
        where: { id: ride.id },
        select: {
          id: true,
          status: true,
          driverId: true,
          car: true,
          scheduled: true,
          pickupTime: true,
          pickupAddress: true,
          stopAddress: true,
          dropoffAddress: true,
          price: true,
          distanceKm: true,
          riderName: true,
          startLatLon: true,
          stopLatLon: true,
          endLatLon: true,
          vehicleTypeId: true,
          driverQueue: true,
        },
      });

      if (!updatedRide) {
        return NextResponse.json({ ok: false, error: 'Ride not found after assignment' }, { status: 409 });
      }

      const io = getSocketServer();
      if (io) {
        io.to(`driver_${driver.id}`).emit('scheduledOfferResult', {
          rideId: updatedRide.id,
          selected: true,
          pickupTime: updatedRide.pickupTime,
          rideData: buildRidePayload(updatedRide),
        });
      }

      // مزامنة فورية لسياق السائق (لا انتظار TTL) — الرحلة المجدولة مسجلة
      // في driverQueue وتظهر في قائمة الرحلات القادمة
      invalidateRideContextCache(updatedRide.id);
      updateDriverRideContext(driver.id, driver.currentRideId ?? null);

      try {
        await sendPushToDriver(
          driver.id,
          'Scheduled ride assigned',
          `A scheduled ride has been assigned to you for ${new Date(updatedRide.pickupTime).toLocaleString()}.`,
          {
            type: 'scheduledRideAssigned',
            rideId: updatedRide.id,
            pickupTime: updatedRide.pickupTime,
          }
        );
      } catch (error) {
        console.warn('[dispatch] scheduled driver push failed', error);
      }

      return NextResponse.json({
        ok: true,
        ride: updatedRide,
        message: `Scheduled ride assigned to driver #${driver.id}.`,
      });
    }

    const now = new Date();
    if (driver.bannedUntil && driver.bannedUntil > now) {
      return NextResponse.json({ ok: false, error: 'Driver is temporarily restricted from receiving rides' }, { status: 409 });
    }

    if (!driver.isOnline || !connectedDrivers?.has?.(driver.id)) {
      return NextResponse.json({ ok: false, error: 'Driver is not connected right now' }, { status: 409 });
    }

    // Self-heal stale busy state: if the driver's current ride is already in a
    // terminal state (or no longer exists), clear their busy/current-ride so
    // they can receive new dispatches. This prevents drivers getting stuck as
    // "busy" after a ride was closed via another path.
    if (driver.currentRideId) {
      const currentRide = await prisma.ride.findUnique({
        where: { id: driver.currentRideId },
        select: { id: true, status: true },
      });
      const isTerminal = !currentRide
        || currentRide.status === 'COMPLETED'
        || currentRide.status === 'CANCELED'
        || currentRide.status === 'REFUNDED'
        || currentRide.status === 'REFUNDING';
      if (isTerminal) {
        await prisma.comDriver.update({
          where: { id: driver.id },
          data: { currentRideId: null, isBusy: false, rideAccepted: 0 },
        }).catch(() => {});
        driver.isBusy = false;
        driver.currentRideId = null;
      }
    } else if (driver.isBusy && driver.busyMode !== 'manual') {
      // Busy flag is set but there is no current ride and it is not a manual
      // busy — treat it as a stale leftover and clear it.
      await prisma.comDriver.update({
        where: { id: driver.id },
        data: { isBusy: false },
      }).catch(() => {});
      driver.isBusy = false;
    }

    if (driver.isBusy || (driver.currentRideId && driver.currentRideId !== ride.id)) {
      return NextResponse.json({ ok: false, error: 'Driver is currently busy' }, { status: 409 });
    }

    const io = getSocketServer();
    if (!io) {
      return NextResponse.json({ ok: false, error: 'Socket server is not available' }, { status: 503 });
    }

    clearImmediateOffer(ride.id, driver.id);
    clearScheduledOfferState(ride.id);

    // قفل العرض (سائق + رحلة) عبر Redis لمنع عرضين متعارضين في اللحظة نفسها
    // حتى لو ورد طلبان متزامنان من لوحة الإدارة أو من نسختين من الخادم.
    const lock = await tryAcquireOfferLock(ride.id, driver.id);
    if (lock && !lock.ok) {
      if (lock.reason === 'redis_unavailable') {
        return NextResponse.json(
          { ok: false, error: 'Dispatch temporarily unavailable (offer lock service down) — active rides are not affected' },
          { status: 503 }
        );
      }
      const message =
        lock.reason === 'driver_has_pending_offer'
          ? 'Driver already has a pending ride offer'
          : 'This ride already has an active driver offer';
      return NextResponse.json({ ok: false, error: message }, { status: 409 });
    }

    // تخزين token محاولة العرض للتحرير الآمن لاحقاً
    if (lock?.token) {
      const tokens = (global as any).activeOfferTokens;
      if (tokens instanceof Map) {
        tokens.set(ride.id, lock.token);
      }
    }

    const rideOfferData = {
      type: 'newRide',
      rideId: ride.id,
      rideData: buildRidePayload(ride),
      timestamp: Date.now(),
      timeoutMs: 30000,
    };

    if (!((global as any).activeOffers instanceof Map)) {
      (global as any).activeOffers = new Map();
    }
    (global as any).activeOffers.set(ride.id, driver.id);
    io.to(`driver_${driver.id}`).emit('rideOffer', rideOfferData);

    try {
      await sendPushToDriver(
        driver.id,
        'New ride available',
        `Pickup: ${ride.pickupAddress} -> Dropoff: ${ride.dropoffAddress}`,
        {
          type: 'newRide',
          rideId: ride.id,
        }
      );
    } catch (error) {
      console.warn('[dispatch] immediate driver push failed', error);
    }

    // Send WhatsApp notification to rider when driver is dispatched (manual mode)
    notifyRiderWhatsApp(ride.id, driver.id).catch(err => logWAError('dispatch_notify_rider', err));

    return NextResponse.json({
      ok: true,
      ride,
      message: `Ride offer sent to driver #${driver.id}.`,
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || 'Invalid' }, { status: 400 });
  }
}

async function notifyRiderWhatsApp(rideId: number, driverId: number) {
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      select: { id: true, pickupAddress: true, dropoffAddress: true, userId: true },
    });
    if (!ride) return;

    const user = await prisma.user.findUnique({
      where: { id: ride.userId },
      select: { phone: true, firstName: true, language: true },
    });
    if (!user?.phone) return;

    const driver = await prisma.comDriver.findUnique({
      where: { id: driverId },
      select: { drFname: true, drLname: true, car: true, drPhone: true },
    });
    const driverName = driver ? `${driver.drFname} ${driver.drLname}`.trim() : 'Driver';
    const carInfo = driver?.car || 'N/A';
    const driverPhone = driver?.drPhone || null;

    const lang = normalizeLang(user.language);
    const msg = waDriverAssigned(lang, {
      driverName,
      car: carInfo,
      driverPhone,
      rideId: ride.id,
      pickupAddress: ride.pickupAddress,
      dropoffAddress: ride.dropoffAddress,
    });

    sendWAText(user.phone, msg).catch(() => {});
  } catch (e) {
    logWAError('dispatch_wa_notify', e);
  }
}
