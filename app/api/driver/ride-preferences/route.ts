import { NextRequest, NextResponse } from 'next/server';
import { requireDriverByJWT } from '@/lib/auth';
import { prisma } from '@/lib/db';

export async function GET(request: NextRequest) {
  let driver;
  try {
    driver = await requireDriverByJWT(request as any);
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.status === 403 ? 'Forbidden' : 'Unauthorized' },
      { status: error?.status || 401 }
    );
  }

  try {
    const preferences = await prisma.driver_ride_preferences.findUnique({ where: { driverId: driver.id } });
    if (!preferences) return NextResponse.json({ success: true, preferences: null });
    return NextResponse.json({
      success: true,
      preferences: {
        maxPickupDistanceKm: preferences.maxPickupDistanceKm,
        maxPickupTimeMinutes: preferences.maxPickupTimeMinutes,
      },
    });
  } catch (error) {
    console.error('Error fetching ride preferences:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  let driver;
  try {
    driver = await requireDriverByJWT(request as any);
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.status === 403 ? 'Forbidden' : 'Unauthorized' },
      { status: error?.status || 401 }
    );
  }

  try {
    const body = await request.json();
    const maxPickupDistanceKm = Number(body.maxPickupDistanceKm);
    const maxPickupTimeMinutes = Number(body.maxPickupTimeMinutes);
    if (
      !Number.isFinite(maxPickupDistanceKm) ||
      !Number.isFinite(maxPickupTimeMinutes) ||
      maxPickupDistanceKm < 0 ||
      maxPickupTimeMinutes < 0
    ) {
      return NextResponse.json({ error: 'Invalid values' }, { status: 400 });
    }
    const preferences = await prisma.driver_ride_preferences.upsert({
      where: { driverId: driver.id },
      update: { maxPickupDistanceKm, maxPickupTimeMinutes },
      create: { driverId: driver.id, maxPickupDistanceKm, maxPickupTimeMinutes },
    });
    return NextResponse.json({
      success: true,
      preferences: {
        maxPickupDistanceKm: preferences.maxPickupDistanceKm,
        maxPickupTimeMinutes: preferences.maxPickupTimeMinutes,
      },
    });
  } catch (error) {
    console.error('Error saving ride preferences:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
