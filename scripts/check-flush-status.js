// =============================================================================
// check-flush-status.js — فحص حالة الحفظ الدوري في MySQL (قاعدة الاختبار)
// -----------------------------------------------------------------------------
// يعرض: عدد السائقين وآخر تحديث موقع لكل منهم، توزيع عمر آخر تحديث،
// ومتى حدثت موجات الحفظ. يثبت أن الحفظ الدوري يعمل كل ~5 دقائق.
//
// الاستخدام: node scripts/check-flush-status.js
// =============================================================================

const DB_URL = process.env.LOAD_TEST_DB_URL;
if (!DB_URL) {
  console.error('خطأ: يجب ضبط LOAD_TEST_DB_URL');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });

async function main() {
  const now = new Date();
  const vehicles = await prisma.comVehicles.findMany({
    where: { regNumber: { startsWith: 'LT' } },
    select: { regNumber: true, lastLocationUpdate: true }
  });
  const drivers = await prisma.comDriver.findMany({
    where: { drUsername: { startsWith: 'lt_' } },
    select: { id: true, lastLocation: true, isOnline: true, isBusy: true, currentRideId: true }
  });

  const ages = vehicles
    .map((v) => (v.lastLocationUpdate ? Math.round((now - v.lastLocationUpdate) / 1000) : null))
    .filter((a) => a !== null);

  const buckets = { 'أقل من دقيقة': 0, '1-2 دقيقة': 0, '2-5 دقيقة': 0, '5-7 دقيقة': 0, 'أقدم من 7 دقائق': 0 };
  for (const age of ages) {
    if (age < 60) buckets['أقل من دقيقة']++;
    else if (age < 120) buckets['1-2 دقيقة']++;
    else if (age < 300) buckets['2-5 دقيقة']++;
    else if (age < 420) buckets['5-7 دقيقة']++;
    else buckets['أقدم من 7 دقائق']++;
  }

  console.log(`وقت الفحص: ${now.toISOString()}`);
  console.log(`مركبات الاختبار: ${vehicles.length} | سائقون: ${drivers.length}`);
  console.log(`توزيع عمر آخر حفظ للموقع في MySQL:`);
  for (const [k, v] of Object.entries(buckets)) {
    console.log(`  ${k}: ${v}`);
  }
  const withLocation = drivers.filter((d) => d.lastLocation);
  console.log(`سائقون لديهم lastLocation: ${withLocation.length}/${drivers.length}`);
  const online = drivers.filter((d) => d.isOnline).length;
  const inRide = drivers.filter((d) => d.currentRideId).length;
  console.log(`isOnline=true: ${online} | في رحلة نشطة (currentRideId): ${inRide}`);

  // أحدث 3 وأقدم 3 أوقات حفظ
  const sorted = [...ages].sort((a, b) => a - b);
  if (sorted.length) {
    console.log(`أحدث حفظ: منذ ${sorted[0]} ثانية | أقدم حفظ: منذ ${sorted[sorted.length - 1]} ثانية`);
  }

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('فشل:', err);
  process.exit(1);
});
