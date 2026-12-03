import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';

export async function GET() {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const vehicles = await prisma.comVehicles.findMany({
    where: { comId: user.id },
    orderBy: { createdAt: 'desc' },
  });

  return NextResponse.json({ ok: true, vehicles });
}
