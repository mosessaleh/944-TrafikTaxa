import { NextRequest, NextResponse } from 'next/server';
import { requireDriverByJWT } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { sendEmail } from '@/lib/email';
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
        cashReceivedOre: true,
        distanceKm: true,
        paymentMethod: true
      }
    });

    const earnOf = (ride: any) => {
      const ore = Number(ride.finalPriceOre);
      if (Number.isFinite(ore) && ore > 0) return ore / 100;
      const cashOre = Number(ride.cashReceivedOre);
      if (Number.isFinite(cashOre) && cashOre > 0) return cashOre / 100;
      return Number(ride.price) || 0;
    };

    // Calculate total salary from rides — الإيراد الفعلي (السعر النهائي أولاً)
    const totalSalary = shiftRides.reduce((sum, ride) => sum + earnOf(ride), 0);

    // الكاش المستلم في السيارة (رحلات كاش/عداد)
    const cashAmount = shiftRides
      .filter((ride) => (ride as any).paymentMethod === 'cash' || (ride as any).paymentMethod === 'meter')
      .reduce((sum, ride) => sum + earnOf(ride), 0);

    // عمولة المنصة + صافي المستحق للشريك
    const company = await prisma.partnerCompany.findUnique({
      where: { id: (driver as any).comId },
      select: { comEmail: true, commissionRate: true, comName: true },
    });
    const commissionRate = Number(company?.commissionRate || 0);
    const commissionAmount = totalSalary * (commissionRate / 100);
    const netAmount = totalSalary - commissionAmount - cashAmount;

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
        hourSalary: hourSalary,
        cashAmount: cashAmount,
        commissionAmount: commissionAmount,
        netAmount: netAmount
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

    // إيميل لصاحب الشركة بانتهاء الوردية (في الخلفية)
    if (company?.comEmail) {
      const driverName = `${(driver as any).drFname || ''} ${(driver as any).drLname || ''}`.trim();
      const html = `
        <p>Dear ${company.comName},</p>
        <p>The driver's shift has ended. Summary below:</p>
        <table style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px">
          <tr><td style="padding:6px 12px;color:#555">Driver</td><td style="padding:6px 12px;font-weight:bold">${driverName}</td></tr>
          <tr><td style="padding:6px 12px;color:#555">Shift number</td><td style="padding:6px 12px;font-weight:bold">#${currentShift.id}</td></tr>
          <tr><td style="padding:6px 12px;color:#555">Driver card</td><td style="padding:6px 12px;font-weight:bold">${(driver as any).drCard || '—'}</td></tr>
          <tr><td style="padding:6px 12px;color:#555">Start KM</td><td style="padding:6px 12px;font-weight:bold">${currentShift.startKM}</td></tr>
          <tr><td style="padding:6px 12px;color:#555">End KM</td><td style="padding:6px 12px;font-weight:bold">${endKM}</td></tr>
          <tr><td style="padding:6px 12px;color:#555">KM difference</td><td style="padding:6px 12px;font-weight:bold">${deffKM}</td></tr>
          <tr><td style="padding:6px 12px;color:#555">Total amount</td><td style="padding:6px 12px;font-weight:bold">${totalSalary.toFixed(2)} DKK</td></tr>
          <tr><td style="padding:6px 12px;color:#555">Cash (in car)</td><td style="padding:6px 12px;font-weight:bold">-${cashAmount.toFixed(2)} DKK</td></tr>
          <tr><td style="padding:6px 12px;color:#555">Amount due to you</td><td style="padding:6px 12px;font-weight:bold;font-size:16px">${netAmount.toFixed(2)} DKK</td></tr>
        </table>
        <p>944 Taxi</p>`;
      sendEmail(
        company.comEmail,
        `Shift ended — ${driverName}`,
        html
      ).catch((e: any) => console.error('[end-shift] failed to email company:', e?.message));
    }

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
