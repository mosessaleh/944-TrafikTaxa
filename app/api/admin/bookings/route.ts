import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';

export async function GET(){
  try{
    await requirePermission('bookings.read');
  }catch(e:any){
    return NextResponse.json({ ok:false, error:'Forbidden' }, { status: e?.status||403 });
  }

  try{
    const rides = await prisma.ride.findMany({
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true
          }
        },
        vehicleType: {
          select: {
            title: true,
            key: true
          }
        },
        PriceDisputes: {
          orderBy: { createdAt: 'desc' },
          take: 1
        },
        PriceAdjustments: {
          orderBy: { createdAt: 'desc' },
          take: 5
        }
      },
      orderBy: { pickupTime: 'desc' },
      take: 500
    });

    // Ride has no relation to comDriver, so fetch assigned drivers separately
    const driverIds = Array.from(new Set(
      rides.map((r) => r.driverId).filter((id): id is number => id != null)
    ));
    const drivers = driverIds.length
      ? await prisma.comDriver.findMany({
          where: { id: { in: driverIds } },
          select: {
            id: true,
            drFname: true,
            drLname: true,
            drPhone: true,
            car: true,
            rating: true,
            currentRideId: true,
            isOnline: true,
            isActive: true,
          }
        })
      : [];
    const driverMap = new Map(drivers.map((d) => [d.id, d]));

    const ridesWithDriver = rides.map((ride) => ({
      ...ride,
      driver: ride.driverId != null ? driverMap.get(ride.driverId) || null : null,
    }));

    return NextResponse.json({ ok: true, rides: ridesWithDriver });
  }catch(e:any){
    console.error('Error fetching rides:', e);
    return NextResponse.json({ ok:false, error: 'Database error' }, { status:500 });
  }
}
