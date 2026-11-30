import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';
import { validateRequestOrigin } from '@/lib/security-headers';

// =============================================================================
// عدّاد تحويل الحجوزات — يقيس معيار "محاولات الحجز المهجورة ≤ 25%"
// -----------------------------------------------------------------------------
// المحاولة: أي رحلة أُنشئت في الفترة (وصلت لمرحلة الدفع).
// المكتملة: وصلت فعلاً لإتمام الدفع (paymentStatus = 'PAID').
// المهجورة: أنشئت ولم تُدفع (توقفت قبل إتمام الدفع).
// الإنذار: معدل التخلي > 25% (أي إتمام < 75%) — معيار القرار الاقتصادي.
// =============================================================================

const ABANDONMENT_ALERT_THRESHOLD = 0.25;

const DEFAULT_DAYS = 30;
const MAX_DAYS = 90;

export async function GET(request: NextRequest) {
  // أصل موثوق فقط (نفس نمط مسارات الأدمن الأخرى)
  const originCheck = validateRequestOrigin(request);
  if (!originCheck.ok) {
    return NextResponse.json({ ok: false, error: 'Invalid request origin' }, { status: 403 });
  }

  try {
    await requirePermission('bookings.read');
  } catch (error: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: error?.status || 403 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const rawDays = Number(searchParams.get('days'));
    const days = Math.min(
      MAX_DAYS,
      Math.max(1, Number.isFinite(rawDays) && rawDays > 0 ? Math.trunc(rawDays) : DEFAULT_DAYS),
    );

    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    // تجميع يومي مباشر في SQL (خفيف حتى مع أحجام كبيرة)
    const rows = await (prisma as any).$queryRawUnsafe(
      `SELECT DATE(createdAt) AS day, paymentStatus, COUNT(*) AS count
       FROM ride
       WHERE createdAt >= ?
       GROUP BY DATE(createdAt), paymentStatus`,
      since,
    );

    type Row = { day: Date | string; paymentStatus: string | null; count: number };
    const daily = new Map<string, { attempts: number; completed: number }>();

    for (const row of rows as Row[]) {
      const dayKey =
        row.day instanceof Date
          ? row.day.toISOString().slice(0, 10)
          : String(row.day).slice(0, 10);
      const entry = daily.get(dayKey) || { attempts: 0, completed: 0 };
      const count = Number(row.count) || 0;
      entry.attempts += count;
      if (row.paymentStatus === 'PAID') {
        entry.completed += count;
      }
      daily.set(dayKey, entry);
    }

    const dailySeries = Array.from(daily.entries())
      .map(([date, value]) => ({
        date,
        attempts: value.attempts,
        completed: value.completed,
        abandoned: Math.max(0, value.attempts - value.completed),
        abandonmentRate:
          value.attempts > 0
            ? Math.round(((value.attempts - value.completed) / value.attempts) * 1000) / 1000
            : 0,
      }))
      .sort((a, b) => (a.date < b.date ? -1 : 1));

    const totalAttempts = dailySeries.reduce((sum, d) => sum + d.attempts, 0);
    const totalCompleted = dailySeries.reduce((sum, d) => sum + d.completed, 0);
    const totalAbandoned = Math.max(0, totalAttempts - totalCompleted);
    const completionRate =
      totalAttempts > 0 ? Math.round((totalCompleted / totalAttempts) * 1000) / 1000 : 0;
    const abandonmentRate =
      totalAttempts > 0 ? Math.round((totalAbandoned / totalAttempts) * 1000) / 1000 : 0;

    return NextResponse.json({
      ok: true,
      periodDays: days,
      totals: {
        attempts: totalAttempts,
        completed: totalCompleted,
        abandoned: totalAbandoned,
        completionRate,
        abandonmentRate,
      },
      alert: {
        exceeded: totalAttempts > 0 && abandonmentRate > ABANDONMENT_ALERT_THRESHOLD,
        threshold: ABANDONMENT_ALERT_THRESHOLD,
        message:
          totalAttempts > 0 && abandonmentRate > ABANDONMENT_ALERT_THRESHOLD
            ? `Abandonment rate ${Math.round(abandonmentRate * 100)}% exceeds the 25% business threshold`
            : null,
      },
      daily: dailySeries,
    });
  } catch (error) {
    console.error('booking-conversion GET error:', error);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}
