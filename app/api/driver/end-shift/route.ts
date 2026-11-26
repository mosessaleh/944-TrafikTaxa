import { NextRequest, NextResponse } from 'next/server';
import { requireDriverByJWT } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { flushDriverLocationNow } from '@/lib/location-flush';

const {
  invalidateDriverScheduleCache,
  ensureDriverScheduleTables
} = require('@/lib/driver-schedule');

export async function POST(request: NextRequest) {
  try {
    await ensureDriverScheduleTables(prisma);

    // Verify driver authentication
    const driver = await requireDriverByJWT(request as any);

    // Get end KM from request body
    const body = await request.json();
    const { endKM } = body;

    // Validate endKM
    if (typeof endKM !== 'number' || endKM < 0) {
      return NextResponse.json(
        { error: 'Valid end KM is required' },
        { status: 400 }
      );
    }

    // Check for active rides that haven't been completed
    const activeRides = await prisma.ride.findMany({
      where: {
        driverId: driver.id,
        status: { in: ['DISPATCHED', 'ONGOING', 'IN_PROGRESS'] }
      },
      select: { id: true, status: true }
    });

    if (activeRides.length > 0) {
      return NextResponse.json(
        { error: 'Cannot end shift while having active rides. Please complete all rides first.' },
        { status: 400 }
      );
    }

    // Find the current shift (active shift that hasn't ended yet)
    const currentShift = await prisma.driversvagt.findFirst({
      where: {
        drId: driver.id,
        endVagt: null // Shift hasn't ended yet
      },
      orderBy: {
        date: 'desc' // Get the most recent active shift
      }
    });

    if (!currentShift) {
      return NextResponse.json(
        { error: 'No active shift found for today' },
        { status: 404 }
      );
    }

    const endTime = new Date();

    // Calculate work time in hours
    const startTime = currentShift.startVagt;
    if (!startTime) {
      return NextResponse.json(
        { error: 'Shift start time not found' },
        { status: 400 }
      );
    }

    // Ensure startTime is a Date object
    const startDateTime = new Date(startTime);
    const workTimeMs = endTime.getTime() - startDateTime.getTime();
    const workTimeHours = workTimeMs / (1000 * 60 * 60); // Convert to hours

    // Calculate distance difference
    const deffKM = endKM - currentShift.startKM;

    // Get all rides completed today during this shift
    const shiftRides = await prisma.ride.findMany({
      where: {
        driverId: driver.id,
        status: 'COMPLETED',
        createdAt: {
          gte: startTime,
          lte: endTime
        }
      },
      select: {
        price: true,
        finalPriceOre: true,
        distanceKm: true
      }
    });

    // Calculate total salary from rides — الإيراد الفعلي (السعر النهائي أولاً)
    const totalSalary = shiftRides.reduce((sum, ride) => {
      const ore = Number((ride as any).finalPriceOre);
      return sum + (Number.isFinite(ore) && ore > 0 ? ore / 100 : ride.price);
    }, 0);

    // Calculate total distance from rides
    const totalRideDistance = shiftRides.reduce((sum, ride) => sum + (ride.distanceKm || 0), 0);

    // Validate endKM against minimum required
    const minEndKM = currentShift.startKM + totalRideDistance;
    if (endKM < minEndKM) {
      return NextResponse.json(
        {
          error: `End kilometers is too low. You drove ${totalRideDistance} km in rides. Please enter at least ${minEndKM} km.`,
          message: `End kilometers is too low. You drove ${totalRideDistance} km in rides. Please enter at least ${minEndKM} km.`
        },
        { status: 400 }
      );
    }

    // Calculate hourly salary
    const hourSalary = workTimeHours > 0 ? totalSalary / workTimeHours : 0;

    // Update the shift record
    await prisma.driversvagt.update({
      where: { id: currentShift.id },
      data: {
        endVagt: endTime.toISOString(),
        endKM: endKM,
        deffKM: deffKM,
        workTime: workTimeHours,
        salary: totalSalary,
        hourSalary: hourSalary
      }
    });

    // Set driver as offline
    await prisma.comDriver.update({
      where: { id: driver.id },
      data: { isOnline: false }
    });

    // حدث مهم (الخروج من الخدمة): حفظ فوري لآخر موقع حي
    await flushDriverLocationNow(driver.id);

    invalidateDriverScheduleCache(driver.id);

    console.log('Ending shift for driver:', driver.id, 'shiftData:', {
      workTime: workTimeHours,
      totalSalary: totalSalary,
      hourSalary: hourSalary,
      distance: deffKM,
      ridesCount: shiftRides.length
    });

    return NextResponse.json({
      success: true,
      message: 'Shift ended successfully',
      shiftData: {
        workTime: workTimeHours,
        totalSalary: totalSalary,
        hourSalary: hourSalary,
        distance: deffKM,
        ridesCount: shiftRides.length
      }
    });

  } catch (error) {
    console.error('End shift error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
