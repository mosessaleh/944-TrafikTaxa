import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requireDriverByJWT } from '@/lib/auth';

const { acceptImmediateRide, finalizeAcceptedRide } = require('@/lib/ride-acceptance');

const REASON_MESSAGES: Record<string, string> = {
  invalid_ride: 'Invalid ride ID',
  not_found: 'Ride not found',
  scheduled_ride: 'Scheduled rides cannot be accepted here',
  not_available: 'Ride not available',
  offer_expired: 'Offer expired',
  offered_to_another_driver: 'Ride offered to another driver',
  no_active_offer: 'No active offer for this ride',
  offer_state_unavailable: 'Cannot verify offer state right now — try again',
  driver_not_available: 'Driver is currently busy with another ride',
};

export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    // مصادقة موحدة مع بقية مسارات السائق: توقيع HS256 + النوع + jti وقائمة
    // الإلغاء + حساب نشط + شركة نشطة (نفس requireDriverByJWT في REST وSocket).
    let driver;
    try {
      driver = await requireDriverByJWT(request as any);
    } catch (authError: any) {
      return NextResponse.json(
        { error: authError?.status === 403 ? 'Forbidden' : 'Unauthorized' },
        { status: authError?.status || 401 }
      );
    }

    const rideId = parseInt(params.id);
    if (isNaN(rideId)) {
      return NextResponse.json({ error: 'Invalid ride ID' }, { status: 400 });
    }

    // المنطق المركزي الموحد (نفس فحوصات معالج acceptRide في Socket.IO):
    // Pending Offer بوضع صارم + معاملة MySQL ذرية تمنع الإسناد المزدوج.
    const result = await acceptImmediateRide(prisma as any, rideId, driver);

    if (!result.ok) {
      const status = result.status === 503 ? 503 : result.status || 409;
      return NextResponse.json(
        { error: REASON_MESSAGES[result.reason || ''] || 'Ride not available' },
        { status }
      );
    }

    // تنظيف القفل والسجل + مزامنة السياق + حفظ فوري للموقع + بث لقطة تتبع
    await finalizeAcceptedRide(rideId, driver.id);

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Accept ride error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
