import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';

export async function GET(req: NextRequest) {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const commissionRate = Number((user as any).commissionRate || 0);

  const sp = req.nextUrl.searchParams;
  const from = sp.get('from');
  const to = sp.get('to');

  const dateFilter: any = {};
  if (from || to) {
    dateFilter.createdAt = {};
    if (from) dateFilter.createdAt.gte = new Date(from);
    if (to) dateFilter.createdAt.lte = new Date(to);
  }

  const drivers = await prisma.comDriver.findMany({
    where: { comId: user.id },
    select: { id: true, drFname: true, drLname: true },
  });
  const driverIds = drivers.map((d) => d.id);
  const nameById = new Map(
    drivers.map((d) => [d.id, `${d.drFname} ${d.drLname}`.trim()])
  );

  const rides: any[] = await prisma.ride.findMany({
    where: { driverId: { in: driverIds }, status: 'COMPLETED', ...dateFilter },
    select: {
      id: true,
      driverId: true,
      pickupAddress: true,
      dropoffAddress: true,
      price: true,
      finalPriceOre: true,
      distanceKm: true,
      durationMin: true,
      paymentMethod: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
    take: 500,
  });

  const earnOf = (r: any) => {
    const ore = Number(r.finalPriceOre);
    if (Number.isFinite(ore) && ore > 0) return ore / 100;
    return Number(r.price) || 0;
  };

  const totalEarnings = rides.reduce((s, r) => s + earnOf(r), 0);
  const commission = totalEarnings * (commissionRate / 100);
  const net = totalEarnings - commission;

  const perDriverMap = new Map<number, { rides: number; earnings: number }>();
  for (const r of rides) {
    const dId = Number(r.driverId);
    const e = earnOf(r);
    const cur = perDriverMap.get(dId) || { rides: 0, earnings: 0 };
    cur.rides += 1;
    cur.earnings += e;
    perDriverMap.set(dId, cur);
  }
  const perDriver = Array.from(perDriverMap.entries())
    .map(([driverId, v]) => ({
      driverId,
      driverName: nameById.get(driverId) || `Driver #${driverId}`,
      rides: v.rides,
      earnings: Math.round(v.earnings * 100) / 100,
    }))
    .sort((a, b) => b.earnings - a.earnings);

  return NextResponse.json({
    ok: true,
    summary: {
      totalRides: rides.length,
      totalEarnings: Math.round(totalEarnings * 100) / 100,
      commissionRate,
      commission: Math.round(commission * 100) / 100,
      net: Math.round(net * 100) / 100,
    },
    perDriver,
    rides: rides.map((r) => ({
      id: r.id,
      driverId: r.driverId,
      driverName: nameById.get(Number(r.driverId)) || `Driver #${r.driverId}`,
      pickupAddress: r.pickupAddress,
      dropoffAddress: r.dropoffAddress,
      price: Math.round(earnOf(r) * 100) / 100,
      distanceKm: r.distanceKm,
      durationMin: r.durationMin,
      paymentMethod: r.paymentMethod,
      createdAt: r.createdAt,
    })),
  });
}
