import { NextRequest, NextResponse } from 'next/server';
import { requireDriverByJWT } from '@/lib/auth';
import { prisma } from '@/lib/db';

// =============================================================================
// location-update — استقبال تحديثات GPS عبر المنطق المركزي للمواقع الحية
// -----------------------------------------------------------------------------
// - المسار الطبيعي (تشغيل عبر server.js): يُسجَّل الموقع في Redis (GEO + meta)
//   وذاكرة العملية عبر live-locations، مع رفض التحديثات القديمة/المستقبلية،
//   والحفظ الدوري في MySQL يتولاه الماسح المركزي (كل 5 دقائق).
// - عند غياب وحدة live-locations (تشغيل next start بدون الخادم المخصص):
//   تراجع آمن للكتابة المباشرة في MySQL كما كان سابقاً — مع حارس ترتيب
//   يمنع كتابة موقع قديم فوق موقع أحدث.
// =============================================================================

function isValidCoordinates(latitude: any, longitude: any): boolean {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
  if (lat === 0 && lon === 0) return false; // إحداثيات GPS معطوبة
  return true;
}

export async function POST(request: NextRequest) {
  try {
    // مصادقة موحدة: سائق بجلسة JWT صالحة فقط
    let driver;
    try {
      driver = await requireDriverByJWT(request as any);
    } catch (error: any) {
      return NextResponse.json(
        { error: error?.status === 403 ? 'Forbidden' : 'Unauthorized' },
        { status: error?.status || 401 }
      );
    }

    // Get location data from request body
    const body = await request.json().catch(() => ({}));
    const { latitude, longitude, timestamp } = body;

    if (!isValidCoordinates(latitude, longitude)) {
      return NextResponse.json(
        { error: 'Invalid latitude or longitude values' },
        { status: 400 }
      );
    }

    const lat = Number(latitude);
    const lon = Number(longitude);
    const parsedTs = Number(timestamp);
    const ts = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Date.now();

    // رفض الطوابع المستقبلية غير المنطقية (نفس حد انحراف ساعة الهاتف
    // المعتمد في live-locations — LOCATION_FUTURE_SKEW_MS)
    const liveLocationsRef = (global as any).liveLocations;
    const maxFutureSkewMs = liveLocationsRef?.getConfig
      ? liveLocationsRef.getConfig().maxFutureSkewMs
      : Number(process.env.LOCATION_FUTURE_SKEW_MS) || 5 * 60 * 1000;
    if (ts > Date.now() + maxFutureSkewMs) {
      return NextResponse.json(
        { error: 'Invalid timestamp: too far in the future' },
        { status: 400 }
      );
    }

    // التحقق من وجود المركبة المسندة للسائق — الربط عبر comVehicles.uId
    // (معرّف السائق)، مع تراجع لرقم اللوحة (driver.car) للحالات القديمة.
    const vehicle = await (prisma as any).comVehicles.findFirst({
      where: {
        OR: [
          { uId: driver.id },
          ...(driver.car ? [{ regNumber: driver.car }] : []),
        ],
      },
      select: { id: true, regNumber: true },
    });

    if (!vehicle) {
      return NextResponse.json(
        { error: 'No active vehicle found for this driver' },
        { status: 404 }
      );
    }

    // المسار المركزي: Redis + ذاكرة العملية + منع القديم/المستقبلي
    const liveLocations = (global as any).liveLocations;
    if (liveLocations && typeof liveLocations.recordLiveLocation === 'function') {
      const record = await liveLocations.recordLiveLocation(driver.id, { lat, lng: lon }, {
        ts,
        car: driver.car ?? null,
      });

      if (!record.accepted) {
        if (record.reason === 'out_of_order') {
          // تحديث متأخر الوصول (ضعف الإنترنت) — نتجاهله دون كتابة MySQL
          return NextResponse.json(
            { success: true, message: 'Location accepted (stale update ignored)', stale: true },
            { status: 200 }
          );
        }
        if (record.reason === 'future_timestamp') {
          return NextResponse.json(
            { error: 'Invalid timestamp: too far in the future' },
            { status: 400 }
          );
        }
        return NextResponse.json({ error: 'Invalid location update' }, { status: 400 });
      }

      return NextResponse.json({
        success: true,
        message: 'Location updated successfully',
        timestamp: new Date(ts),
      });
    }

    // تراجع آمن: لا وحدة مواقع حية في هذه العملية → الكتابة المباشرة كما كان،
    // في معاملة واحدة بتحديث شرطي ذري: لا يُكتب موقع أقدم فوق موقع أحدث حتى
    // لو وصل طلبان متزامنان (شرط lastLocationUpdate < ts داخل UPDATE نفسه —
    // بلا فحص منفصل)، وتحديث موقع السائق لا يحدث إلا إذا نجح تحديث السيارة
    // (اتساق كامل بين موقعي السيارة والسائق).
    let writeResult: { count: number } = { count: 0 };
    await (prisma as any).$transaction(async (tx: any) => {
      writeResult = await tx.comVehicles.updateMany({
        where: {
          id: vehicle.id,
          lastLocationUpdate: { lt: new Date(ts) },
        },
        data: {
          lastLat: lat,
          lastLon: lon,
          lastLocationUpdate: new Date(ts),
        },
      });

      if (writeResult.count !== 1) return; // قديم/مكرر — لا مساس بموقع السائق

      await tx.comDriver.updateMany({
        where: { id: driver.id },
        data: { lastLocation: [lat, lon] },
      });
    });

    if (writeResult.count === 0) {
      // تحديث قديم/مكرر — نتجاهله دون تراجع بالموقع
      return NextResponse.json(
        { success: true, message: 'Location accepted (stale update ignored)', stale: true },
        { status: 200 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Location updated successfully',
      timestamp: new Date(ts),
    });
  } catch (error: any) {
    console.error('driver/location-update: error', { message: error?.message });
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
