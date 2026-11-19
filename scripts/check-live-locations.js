// =============================================================================
// check-live-locations.js — فحص المسار الحقيقي لقراءة المواقع الحية
// -----------------------------------------------------------------------------
// يعمل كعملية مستقلة (بدون خادم): يقرأ من Redis فقط عبر وحدة live-locations
// ويطبق فلترة القديم — يثبت أن المواقع القديمة لا تُعرض على أنها حية.
//
// الاستخدام: node scripts/check-live-locations.js <driverId> [driverId ...]
// =============================================================================

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6390';
const ids = process.argv.slice(2).map(Number).filter((n) => Number.isFinite(n) && n > 0);
if (!ids.length) {
  console.error('استخدام: node scripts/check-live-locations.js <driverId> ...');
  process.exit(1);
}

const liveLocations = require('../lib/live-locations.js');

async function main() {
  liveLocations.init({ prisma: null, redisUrl: REDIS_URL });
  // انتظار اتصال Redis (وحدة الفحص تعمل عبر الصحة الدورية، لكن ننتظر قليلاً)
  await new Promise((r) => setTimeout(r, 1500));
  const controller = global.liveLocations;

  const fresh = [];
  const stale = [];
  const missing = [];

  for (const id of ids) {
    const live = await controller.getLiveLocation(id);
    if (!live) {
      missing.push(id);
      continue;
    }
    const ageMs = Date.now() - live.ts;
    if (controller.isLocationFresh(live.ts)) {
      fresh.push({ id, lat: live.lat, lng: live.lng, ageSec: Math.round(ageMs / 1000) });
    } else {
      stale.push({ id, ageSec: Math.round(ageMs / 1000) });
    }
  }

  console.log(`\nنتائج ${ids.length} سائقاً (قراءة Redis حقيقية + فلترة القديم):`);
  console.log(`  مواقع حية: ${fresh.length}`);
  fresh.forEach((f) => console.log(`    السائق ${f.id}: (${f.lat}, ${f.lng}) عمره ${f.ageSec} ثانية ✓`));
  console.log(`  مواقع قديمة مُفلترة (لن تُعرض كحية): ${stale.length}`);
  stale.forEach((s) => console.log(`    السائق ${s.id}: عمره ${s.ageSec} ثانية ✗`));
  console.log(`  غير موجودة إطلاقاً: ${missing.length} ${missing.length ? `(${missing.join(', ')})` : ''}`);

  const stats = controller.getStats();
  console.log(`\nإحصاءات الوحدة: redisHealthy=${stats.redisHealthy} redisErrors=${stats.redisErrors}`);
  process.exit(0);
}

main().catch((err) => {
  console.error('فشل:', err.message);
  process.exit(1);
});
