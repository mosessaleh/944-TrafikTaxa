import { prisma } from '@/lib/db';

export function previousMonthPeriod(now: Date = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function periodDueDate(period: string): string {
  const [y, m] = period.split('-').map(Number);
  const due = new Date(y, m, 9); // 9th of the month following the period
  const yyyy = due.getFullYear();
  const mm = String(due.getMonth() + 1).padStart(2, '0');
  const dd = String(due.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export async function computePartnerPeriodSettlement(
  partnerId: number,
  period: string,
  commissionRate: number
) {
  const [y, m] = period.split('-').map(Number);
  const from = new Date(y, m - 1, 1);
  const to = new Date(y, m, 1);

  const drivers = await prisma.comDriver.findMany({
    where: { comId: partnerId },
    select: { id: true },
  });
  const ids = drivers.map((d) => d.id);

  // نجمع قيم الورديات المستقرة (المصدر الموثوق الوحيد) بدل إعادة الحساب من الرحلات،
  // حتى تتطابق الدفعة دائماً مع ما تم تسويته عند إنهاء كل وردية.
  const shifts = await prisma.driversvagt.findMany({
    where: { drId: { in: ids }, startVagt: { gte: from, lt: to } },
    select: { salary: true, cashAmount: true },
  });

  const gross = shifts.reduce((s, sh) => s + Number(sh.salary || 0), 0);
  const cash = shifts.reduce((s, sh) => s + Number(sh.cashAmount || 0), 0);
  const commission = gross * (commissionRate / 100);

  const rideCount = await prisma.ride.count({
    where: { driverId: { in: ids }, status: 'COMPLETED', createdAt: { gte: from, lt: to } },
  });

  return {
    rideCount,
    gross: Math.round(gross * 100) / 100,
    cash: Math.round(cash * 100) / 100,
    commission: Math.round(commission * 100) / 100,
    // العمولة على كل الرحلات، وخصم مبالغ الكاش/العداد التي استلمها السائق مباشرة
    net: Math.round((gross - commission - cash) * 100) / 100,
  };
}
