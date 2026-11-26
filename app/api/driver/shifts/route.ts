import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireDriverByJWT } from '@/lib/auth';

const MAX_LIMIT = 500;
const DEFAULT_LIMIT = 120;

function toFiniteNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function GET(request: NextRequest) {
  let driver;
  try {
    driver = await requireDriverByJWT(request as any);
  } catch (error: any) {
    return NextResponse.json(
      { error: 'Unauthorized' },
      { status: error?.status || 401 }
    );
  }

  try {
    const searchParams = request.nextUrl.searchParams;
    const rawLimit = Number(searchParams.get('limit'));
    const limit = Math.min(
      MAX_LIMIT,
      Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : DEFAULT_LIMIT)
    );

    const shifts = await prisma.driversvagt.findMany({
      where: {
        drId: driver.id,
        endVagt: { not: null }
      },
      orderBy: { endVagt: 'desc' },
      take: limit,
      select: {
        id: true,
        startVagt: true,
        endVagt: true,
        startKM: true,
        endKM: true,
        deffKM: true,
        workTime: true,
        salary: true
      }
    });

    const enrichedShifts = [];
    for (const shift of shifts) {
      const ridesCount = await prisma.ride.count({
        where: {
          driverId: driver.id,
          status: 'COMPLETED',
          createdAt: {
            gte: shift.startVagt ?? undefined,
            lte: shift.endVagt ?? undefined
          }
        }
      });

      enrichedShifts.push({
        id: shift.id,
        startVagt: shift.startVagt ? shift.startVagt.toISOString() : null,
        endVagt: shift.endVagt ? shift.endVagt.toISOString() : null,
        startKM: shift.startKM,
        endKM: shift.endKM,
        deffKM: shift.deffKM,
        workTime: toFiniteNumber(shift.workTime),
        salary: toFiniteNumber(shift.salary),
        ridesCount
      });
    }

    const totalWorkHours = enrichedShifts.reduce((sum, shift) => sum + toFiniteNumber(shift.workTime), 0);
    const totalEarnings = enrichedShifts.reduce((sum, shift) => sum + toFiniteNumber(shift.salary), 0);
    const totalDistance = enrichedShifts.reduce((sum, shift) => sum + toFiniteNumber(shift.deffKM), 0);

    return NextResponse.json({
      ok: true,
      shifts: enrichedShifts,
      summary: {
        totalShifts: enrichedShifts.length,
        totalWorkHours: Math.round(totalWorkHours * 10) / 10,
        totalEarnings: Math.round(totalEarnings * 100) / 100,
        totalDistance: Math.round(totalDistance * 10) / 10
      }
    });
  } catch (error) {
    console.error('Driver shifts GET error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
