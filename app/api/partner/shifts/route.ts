import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';

export async function GET(req: NextRequest) {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const sp = req.nextUrl.searchParams;
  const from = sp.get('from');
  const to = sp.get('to');

  const dateFilter: any = {};
  if (from || to) {
    dateFilter.date = {};
    if (from) dateFilter.date.gte = new Date(from);
    if (to) dateFilter.date.lte = new Date(to);
  }

  const shifts = await prisma.driversvagt.findMany({
    where: { driver: { comId: user.id }, ...dateFilter },
    include: {
      driver: { select: { drFname: true, drLname: true } },
    },
    orderBy: { date: 'desc' },
    take: 500,
  });

  return NextResponse.json({ ok: true, shifts });
}
