import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';
import {
  previousMonthPeriod,
  currentMonthPeriod,
  periodDueDate,
  computeUnsettledSettlement,
  EARLY_SETTLEMENT_FEE,
  EARLY_SETTLEMENT_MIN_INCOME,
} from '@/lib/partner-payout';

export async function GET() {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const rate = Number((user as any).commissionRate || 0);
  const prevPeriod = previousMonthPeriod();
  const curPeriod = currentMonthPeriod();

  const [regular, early] = await Promise.all([
    computeUnsettledSettlement(user.id, prevPeriod, rate),
    computeUnsettledSettlement(user.id, curPeriod, rate),
  ]);

  let nextPayout: any = null;
  if (regular.gross > 0) {
    nextPayout = {
      period: prevPeriod,
      dueDate: periodDueDate(prevPeriod),
      settlementType: 'REGULAR',
      settlementFee: 0,
      grossEarnings: regular.gross,
      cashEarnings: regular.cash,
      commissionRate: rate,
      commissionAmount: regular.commission,
      netAmount: regular.net,
      rideCount: regular.shiftCount,
    };
  } else if (early.gross > 0) {
    const fee = early.gross > EARLY_SETTLEMENT_MIN_INCOME ? EARLY_SETTLEMENT_FEE : 0;
    nextPayout = {
      period: curPeriod,
      dueDate: periodDueDate(curPeriod),
      settlementType: 'EARLY',
      settlementFee: fee,
      grossEarnings: early.gross,
      cashEarnings: early.cash,
      commissionRate: rate,
      commissionAmount: early.commission,
      netAmount: Math.round((early.net - fee) * 100) / 100,
      rideCount: early.shiftCount,
    };
  }

  const history = await prisma.partnerPayout.findMany({
    where: { partnerId: user.id },
    orderBy: { paidAt: 'desc' },
  });

  return NextResponse.json({ ok: true, nextPayout, history });
}
