import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { resolveRideAccess } from '@/lib/ride-access';

export async function GET(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const rideId = parseInt(params.id);
    if (isNaN(rideId)) {
      return NextResponse.json({ ok: false, error: 'Invalid ride ID' }, { status: 400 });
    }

    // Get ride details
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      include: {
        vehicleType: {
          select: {
            id: true,
            title: true,
            capacity: true,
          }
        }
      }
    });

    if (!ride) {
      return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
    }

    // التحقق من الهوية والملكية/الصلاحية قبل كشف أي تفاصيل
    const access = await resolveRideAccess(req as any, ride);
    if (!access.ok) {
      if (access.status === 401) {
        return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
      }
      return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: 403 });
    }

    // بيانات المستخدم الحساسة (هاتف/بريد) تظهر فقط للمالك أو للطاقم الإداري.
    // السائق المسند لا يرى أكثر من الاسم.
    let user: any = null;
    if (access.actor === 'user') {
      user = await prisma.user.findUnique({
        where: { id: ride.userId },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          phone: true,
          email: true,
        }
      });
    } else {
      user = await prisma.user.findUnique({
        where: { id: ride.userId },
        select: {
          id: true,
          firstName: true,
          lastName: true,
        }
      });
    }

    return NextResponse.json({
      ok: true,
      ride: {
        ...ride,
        user,
      }
    });

  } catch (e: any) {
    console.error('Error fetching ride details:', e);
    return NextResponse.json({ ok: false, error: 'Failed to fetch ride details' }, { status: 500 });
  }
}
