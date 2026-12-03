import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';

export async function GET(req: NextRequest) {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const status = req.nextUrl.searchParams.get('status');
  const where: any = { comId: user.id };
  if (status === 'active') where.isActive = true;
  if (status === 'inactive') where.isActive = false;

  const drivers = await prisma.comDriver.findMany({
    where,
    select: {
      id: true,
      drFname: true,
      drLname: true,
      drPhone: true,
      drEmail: true,
      drAddress: true,
      drPhoto: true,
      isOnline: true,
      isActive: true,
      isBusy: true,
      bannedUntil: true,
      rating: true,
      acceptedRides: true,
      rejectedRides: true,
      acceptedStreak: true,
      currentRideId: true,
      licenceNr: true,
      drCard: true,
      car: true,
    },
    orderBy: { drFname: 'asc' },
  });

  return NextResponse.json({ ok: true, drivers });
}
