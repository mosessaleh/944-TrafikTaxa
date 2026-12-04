import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';
import {
  previousMonthPeriod,
  periodDueDate,
  computePartnerPeriodSettlement,
} from '@/lib/partner-payout';

export async function GET() {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const period = previousMonthPeriod();
  const existing = await prisma.partnerPayout.findUnique({
    where: { partnerId_period: { partnerId: user.id, period } },
  });

  let nextPayout: any = null;
  if (existing) {
    if (existing.status === 'PENDING') {
      nextPayout = {
        ...existing,
        dueDate: periodDueDate(period),
      };
    }
  } else {
    const rate = Number((user as any).commissionRate || 0);
    const s = await computePartnerPeriodSettlement(user.id, period, rate);
    nextPayout = {
      period,
      dueDate: periodDueDate(period),
      grossEarnings: s.gross,
      cashEarnings: s.cash,
      commissionRate: rate,
      commissionAmount: s.commission,
      netAmount: s.net,
      rideCount: s.rideCount,
    };
  }

  const history = await prisma.partnerPayout.findMany({
    where: { partnerId: user.id },
    orderBy: { paidAt: 'desc' },
  });

  return NextResponse.json({ ok: true, nextPayout, history });
}
