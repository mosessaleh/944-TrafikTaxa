import { prisma } from '@/lib/db';

export const EARLY_SETTLEMENT_FEE = 1800;
export const EARLY_SETTLEMENT_MIN_INCOME = 10000;

export function currentMonthPeriod(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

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

// يحسب تسوية الورديات التي بدأت في الفترة المحددة ولم تُسوَّ بعد (payoutId = null).
export async function computeUnsettledSettlement(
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

  const shifts = await prisma.driversvagt.findMany({
    where: {
      drId: { in: ids },
      startVagt: { gte: from, lt: to },
      endVagt: { not: null },
      payoutId: null,
    },
    select: { id: true, salary: true, cashAmount: true },
  });

  const gross = shifts.reduce((s, sh) => s + Number(sh.salary || 0), 0);
  const cash = shifts.reduce((s, sh) => s + Number(sh.cashAmount || 0), 0);
  const commission = gross * (commissionRate / 100);

  return {
    shiftCount: shifts.length,
    shiftIds: shifts.map((sh) => sh.id),
    gross: Math.round(gross * 100) / 100,
    cash: Math.round(cash * 100) / 100,
    commission: Math.round(commission * 100) / 100,
    net: Math.round((gross - commission - cash) * 100) / 100,
  };
}
