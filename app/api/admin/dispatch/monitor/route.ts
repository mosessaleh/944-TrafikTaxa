import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';
import { getSocketServer } from '@/lib/socket-server';
import { releaseOfferLock } from '@/lib/location-flush';

function activeOffersMap(): Map<number, number> {
  const m = (global as any).activeOffers;
  return m instanceof Map ? m : new Map();
}

function scheduledOffersMap(): Map<number, any> {
  const m = (global as any).scheduledOffers;
  return m instanceof Map ? m : new Map();
}

const ACTIVE_STATUSES = ['DISPATCHED', 'ONGOING', 'PICKED_UP'];
const PENDING_STATUSES = ['PENDING', 'CONFIRMED'];
const TERMINAL = ['CANCELED', 'REFUNDED', 'REFUNDING'];

export async function GET() {
  try {
    await requirePermission('dispatch.manage');
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  const activeOffers = activeOffersMap();
  const scheduledOffers = scheduledOffersMap();

  const rides = await prisma.ride.findMany({
    where: {
      status: { in: [...PENDING_STATUSES, ...ACTIVE_STATUSES, 'COMPLETED'] },
    },
    select: {
      id: true,
      status: true,
      paymentMethod: true,
      paymentStatus: true,
      pickupAddress: true,
      stopAddress: true,
      dropoffAddress: true,
      driverId: true,
      driverQueue: true,
      scheduled: true,
      pickupTime: true,
      price: true,
      vehicleTypeId: true,
      createdAt: true,
      dispatchedAt: true,
      acceptedAt: true,
      pickedAt: true,
      droppedAt: true,
    },
    orderBy: { createdAt: 'desc' },
    take: 500,
  });

  // جمع معرّفات السائقين لجلْب أسمائهم (لا توجد علاقة مباشرة Ride->comDriver)
  const offeredDriverIds = Array.from(activeOffers.values()).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  const driverIds = Array.from(
    new Set([
      ...rides.map((r) => r.driverId).filter((id): id is number => Number.isFinite(id) && Number(id) > 0),
      ...offeredDriverIds,
    ])
  );
  const drivers = driverIds.length
    ? await prisma.comDriver.findMany({
        where: { id: { in: driverIds } },
        select: { id: true, drFname: true, drLname: true, drPhone: true },
      })
    : [];
  const nameById = new Map(drivers.map((d) => [d.id, `${d.drFname} ${d.drLname}`.trim()]));
  const phoneById = new Map(drivers.map((d) => [d.id, d.drPhone]));

  const availableDrivers = await prisma.comDriver.count({
    where: { isOnline: true, isActive: true, isBusy: false },
  });

  const unassigned: any[] = [];
  const assigned: any[] = [];
  const active: any[] = [];

  for (const r of rides) {
    const offeredId = activeOffers.has(r.id) ? Number(activeOffers.get(r.id)) : null;
    const effectiveDriverId =
      r.driverId ?? (Number.isFinite(offeredId as any) && (offeredId as number) > 0 ? (offeredId as number) : null);
    const hasOffer = activeOffers.has(r.id) || scheduledOffers.has(r.id);
    const driverName = effectiveDriverId != null ? nameById.get(effectiveDriverId) || `#${effectiveDriverId}` : null;
    const driverPhone = effectiveDriverId != null ? phoneById.get(effectiveDriverId) || null : null;

    const base = {
      id: r.id,
      status: r.status,
      paymentMethod: r.paymentMethod,
      paymentStatus: r.paymentStatus,
      pickupAddress: r.pickupAddress,
      stopAddress: r.stopAddress,
      dropoffAddress: r.dropoffAddress,
      driverId: effectiveDriverId,
      driverName,
      driverPhone,
      scheduled: r.scheduled,
      pickupTime: r.pickupTime,
      price: r.price,
      createdAt: r.createdAt,
      dispatchedAt: r.dispatchedAt,
      acceptedAt: r.acceptedAt,
      pickedAt: r.pickedAt,
      droppedAt: r.droppedAt,
    };

    if (ACTIVE_STATUSES.includes(r.status)) {
      active.push(base);
    } else if (r.status === 'COMPLETED' && r.droppedAt) {
      // الرحلة المكتملة تُعرض في التبويب "جارية" لمدة 20 ثانية فقط بعد إيصال
      // العميل (droppedAt)، ثم تُزال من القائمة نهائياً.
      const secondsSinceDropoff = (Date.now() - new Date(r.droppedAt).getTime()) / 1000;
      if (secondsSinceDropoff >= 0 && secondsSinceDropoff <= 20) {
        active.push(base);
      }
    } else if ((effectiveDriverId != null && !r.acceptedAt) || hasOffer) {
      assigned.push(base);
    } else if (PENDING_STATUSES.includes(r.status)) {
      // سبب عدم الإسناد
      let reason = 'Awaiting driver assignment';
      if (r.status === 'PENDING') reason = 'Awaiting payment method';
      else if (!hasOffer && availableDrivers === 0) reason = 'No available drivers';
      else if (hasOffer) reason = 'Driver offer pending';
      unassigned.push({ ...base, reason });
    }
  }

  return NextResponse.json({ ok: true, availableDrivers, unassigned, assigned, active });
}

export async function POST(req: NextRequest) {
  try {
    await requirePermission('dispatch.manage');
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  const body = await req.json().catch(() => null);
  const rideId = Number(body?.rideId);
  const action = body?.action; // 'unassign'

  if (!rideId || action !== 'unassign') {
    return NextResponse.json({ ok: false, error: 'Invalid input' }, { status: 400 });
  }

  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: { id: true, status: true, driverId: true },
  });
  if (!ride) {
    return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
  }

  // إزالة عرض السائق الحالي (فوري + مجدول)
  const activeOffers = activeOffersMap();
  const scheduledOffers = scheduledOffersMap();
  if (activeOffers.has(rideId)) {
    const currentDriverId = Number(activeOffers.get(rideId));
    const io = getSocketServer();
    if (io && Number.isFinite(currentDriverId)) {
      io.to(`driver_${currentDriverId}`).emit('rideCancelled', { rideId, reason: 'Ride was unassigned by dispatcher' });
    }
    activeOffers.delete(rideId);
    releaseOfferLock(rideId, currentDriverId);
  }
  if (scheduledOffers.has(rideId)) {
    const state = scheduledOffers.get(rideId);
    if (state?.timerId) clearTimeout(state.timerId);
    scheduledOffers.delete(rideId);
    const io = getSocketServer();
    if (io && Array.isArray(state?.candidates)) {
      for (const c of state.candidates) {
        const cid = Number(c?.driverId);
        if (Number.isFinite(cid)) io.to(`driver_${cid}`).emit('rideCancelled', { rideId });
      }
    }
  }

  const updated = await prisma.ride.update({
    where: { id: rideId },
    data: {
      driverId: null,
      car: null,
      dispatchedAt: null,
      driverQueue: [],
      status: ride.status === 'DISPATCHED' ? 'CONFIRMED' : ride.status,
    },
  });

  return NextResponse.json({ ok: true, ride: updated });
}
