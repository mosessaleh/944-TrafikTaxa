// =============================================================================
// verify-redis-geo.js — فحص حقيقي لبيانات Redis الخاصة بالمواقع الحية
// -----------------------------------------------------------------------------
// يتحقق من:
//   1. عدد الإدخالات في GEO (ZCARD) ومفتاح meta (HLEN)
//   2. إحداثيات عينة من السائقين (GEOPOS) تطابق meta
//   3. البحث الجغرافي GEOSEARCH يعمل ويعيد الأقرب فعلياً (مع مقارنة هافرساين)
//   4. حداثة الطوابع الزمنية (فلترة المواقع القديمة)
//
// الاستخدام: node scripts/verify-redis-geo.js [lat] [lon] [radiusKm]
// =============================================================================

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6390';
const GEO_KEY = process.env.LOCATION_REDIS_GEO_KEY || 'driver:locations';
const META_KEY = process.env.LOCATION_REDIS_META_KEY || 'driver:location:meta';
const FRESH_MS = parseInt(process.env.LOCATION_FRESH_MS || '180000', 10);

const Redis = require('ioredis');
const redis = new Redis(REDIS_URL);

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function main() {
  const lat = Number(process.argv[2] || 55.6761);
  const lon = Number(process.argv[3] || 12.5683);
  const radiusKm = Number(process.argv[4] || 10);

  const card = await redis.zcard(GEO_KEY);
  const hlen = await redis.hlen(META_KEY);
  console.log(`ZCARD ${GEO_KEY} = ${card} | HLEN ${META_KEY} = ${hlen}`);

  // عينة GEOPOS لأول 3 مفاتيح
  const sampleIds = await redis.zrange(GEO_KEY, 0, 2);
  if (sampleIds.length) {
    const positions = await redis.geopos(GEO_KEY, ...sampleIds);
    sampleIds.forEach((id, i) => {
      const pos = positions[i];
      console.log(`GEOPOS ${id} = [lng=${pos?.[0]}, lat=${pos?.[1]}]`);
    });

    // مقارنة GEOPOS مع meta لأحد السائقين
    const meta = await redis.hget(META_KEY, sampleIds[0]);
    const parsed = meta ? JSON.parse(meta) : null;
    if (parsed) {
      const ageMs = Date.now() - parsed.ts;
      console.log(`meta ${sampleIds[0]}: lat=${parsed.lat} lng=${parsed.lng} ts=${new Date(parsed.ts).toISOString()} (عمره ${Math.round(ageMs / 1000)} ثانية) ${ageMs <= FRESH_MS ? 'حديث ✓' : 'قديم ✗ (سيُفلتر)'}`);
    }
  }

  // البحث الجغرافي الفعلي
  console.log(`\nGEOSEARCH من (${lat}, ${lon}) ضمن ${radiusKm} كم:`);
  const nearby = await redis.geosearch(
    GEO_KEY,
    'FROMLONLAT',
    lon,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'COUNT',
    10
  );

  if (!nearby.length) {
    console.log('  لا توجد نتائج ضمن النطاق');
  }
  let lastDist = -1;
  let orderOk = true;
  for (const [id, dist] of nearby) {
    const distKm = Number(dist);
    if (distKm < lastDist) orderOk = false;
    lastDist = distKm;
    // تحقق مطابقة المسافة مع هافرساين
    const meta = await redis.hget(META_KEY, id);
    const parsed = meta ? JSON.parse(meta) : null;
    const haversine = parsed ? haversineKm(lat, lon, parsed.lat, parsed.lng) : null;
    const match = haversine !== null ? Math.abs(haversine - distKm) < 0.5 : null;
    console.log(`  ${id}: ${distKm.toFixed(2)} كم (هافرساين ${haversine ? haversine.toFixed(2) : '?'} كم — ${match === null ? 'بلا meta' : match ? 'مطابق ✓' : 'غير مطابق ✗'})`);
  }
  console.log(`  الترتيب تصاعدياً: ${orderOk ? 'صحيح ✓' : 'خطأ ✗'}`);

  // فلترة القديم: كم إدخالاً في meta يعتبر قديماً؟
  let stale = 0;
  let fresh = 0;
  const allMeta = await redis.hgetall(META_KEY);
  const now = Date.now();
  for (const [id, raw] of Object.entries(allMeta)) {
    try {
      const parsed = JSON.parse(raw);
      if (now - parsed.ts <= FRESH_MS) fresh++;
      else stale++;
    } catch {
      stale++;
    }
  }
  console.log(`\nحداثة meta: حديث=${fresh} | قديم (سيُفلتر)=${stale}`);

  redis.disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error('فشل:', err.message);
  process.exit(1);
});
