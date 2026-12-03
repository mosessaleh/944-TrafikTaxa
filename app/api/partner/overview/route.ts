import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';

export async function GET() {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const driverIds = await prisma.comDriver.findMany({
    where: { comId: user.id },
    select: { id: true },
  });
  const ids = driverIds.map((d) => d.id);

  const [driversTotal, driversOnline, vehiclesTotal, pendingRequests, completedToday] =
    await Promise.all([
      prisma.comDriver.count({ where: { comId: user.id } }),
      prisma.comDriver.count({ where: { comId: user.id, isOnline: true } }),
      prisma.comVehicles.count({ where: { comId: user.id } }),
      prisma.partnerRequest.count({ where: { partnerId: user.id, status: 'PENDING' } }),
      prisma.ride.count({
        where: { driverId: { in: ids }, status: 'COMPLETED', createdAt: { gte: today } },
      }),
    ]);

  return NextResponse.json({
    ok: true,
    stats: { driversTotal, driversOnline, vehiclesTotal, pendingRequests, completedToday },
  });
}
