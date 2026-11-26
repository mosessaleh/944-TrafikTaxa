import { NextRequest, NextResponse } from 'next/server';
import { Expo } from 'expo-server-sdk';
import { requireDriverByJWT } from '@/lib/auth';
import { prisma } from '@/lib/db';

export async function POST(request: NextRequest) {
  try {
    let driver;
    try {
      driver = await requireDriverByJWT(request as any);
    } catch (error: any) {
      return NextResponse.json(
        { error: error?.status === 403 ? 'Driver account is not active' : 'Unauthorized' },
        { status: error?.status || 401 }
      );
    }

    const { pushToken } = await request.json();

    if (!pushToken || typeof pushToken !== 'string') {
      return NextResponse.json({ error: 'Push token is required' }, { status: 400 });
    }

    const normalizedPushToken = pushToken.trim();
    if (!Expo.isExpoPushToken(normalizedPushToken)) {
      return NextResponse.json({ error: 'Invalid Expo push token' }, { status: 400 });
    }

    // Update driver's push token — first remove from any other driver
    console.log('Updating push token for driverId:', driver.id);
    try {
      await prisma.comDriver.updateMany({
        where: {
          expoPushToken: normalizedPushToken,
          id: { not: driver.id }
        },
        data: { expoPushToken: null },
      });
    } catch {}
    await prisma.comDriver.update({
      where: { id: driver.id },
      data: { expoPushToken: normalizedPushToken },
    });
    console.log('Push token updated successfully for driverId:', driver.id);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error updating push token:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
