// =============================================================================
// GET /api/internal/perf-stats — إحصاءات الأداء الداخلية (للاختبار فقط)
// محمية بمفتاح الـ Internal API مثل باقي النقاط الداخلية.
// لا تعرض أي بيانات حساسة: فقط عدادات الاستعلامات وزمن معالجة المواقع.
// =============================================================================
import { NextRequest, NextResponse } from 'next/server';
import { isInternalApiKeyValid } from '@/lib/internal-api';
import { getLiveLocationsController } from '@/lib/location-flush';

export async function GET(request: NextRequest) {
  if (!isInternalApiKeyValid(request.headers.get('x-internal-api-key'))) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: 403 });
  }

  const perf = (global as any).perfStats || null;
  const controller = getLiveLocationsController();

  const now = Date.now();
  const uptimeMs = now - (perf?.startedAt || now);
  const updates = perf?.location?.updates || 0;
  const avgProcessingMs = updates > 0 ? Number(((perf.location.totalMs || 0) / updates).toFixed(2)) : 0;

  return NextResponse.json({
    ok: true,
    uptimeMs,
    mysql: perf?.mysql
      ? {
          reads: perf.mysql.reads,
          writes: perf.mysql.writes,
          readsPerMinute: Number(((perf.mysql.reads / uptimeMs) * 60000).toFixed(1)),
          writesPerMinute: Number(((perf.mysql.writes / uptimeMs) * 60000).toFixed(1)),
          byModel: perf.mysql.byModel
        }
      : null,
    location: perf?.location
      ? {
          updates,
          avgProcessingMs,
          maxProcessingMs: perf.location.maxMs || 0,
          errors: perf.location.errors || 0
        }
      : null,
    liveLocations: controller ? controller.getStats() : null,
    memory: {
      rssMB: Number(((process.memoryUsage().rss / 1024 / 1024) || 0).toFixed(1)),
      heapUsedMB: Number(((process.memoryUsage().heapUsed / 1024 / 1024) || 0).toFixed(1))
    },
    cpu: {
      userMs: process.cpuUsage().user / 1000,
      systemMs: process.cpuUsage().system / 1000
    }
  });
}
