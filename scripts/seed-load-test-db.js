// =============================================================================
// seed-load-test-db.js — تجهيز قاعدة بيانات الاختبار المنفصلة
// -----------------------------------------------------------------------------
// ينشئ: شركة شريكة + نوع مركبة + مستخدمين + 500 سائق ومركبة وهميين + 30 رحلة
// نشطة (ONGOING) للتحقق من التتبع المباشر وETA.
//
// متغيرات البيئة:
//   LOAD_TEST_DB_URL   عنوان قاعدة الاختبار (إلزامي — لا يعمل بدونها)
//   LOAD_TEST_DRIVERS  عدد السائقين (افتراضي 500)
//   LOAD_TEST_RIDES    عدد الرحلات النشطة (افتراضي 30)
//   LOAD_TEST_RESET=1  حذف البيانات الوهمية السابقة قبل التجهيز
//
// أمان: يستخدم قاعدة بيانات اختبار منفصلة فقط ولا يلمس بيانات الإنتاج.
// =============================================================================

const DB_URL = process.env.LOAD_TEST_DB_URL;
if (!DB_URL) {
  console.error('خطأ: يجب ضبط LOAD_TEST_DB_URL (قاعدة الاختبار المنفصلة)');
  process.exit(1);
}
const DRIVERS = parseInt(process.env.LOAD_TEST_DRIVERS || '500', 10);
const RIDES = parseInt(process.env.LOAD_TEST_RIDES || '30', 10);
const RESET = process.env.LOAD_TEST_RESET === '1';
const PREFIX = 'lt_';

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });

const BASE_LAT = 55.6761; // كوبنهاغن
const BASE_LON = 12.5683;

function jitter(base, span) {
  return Number((base + (Math.random() - 0.5) * span).toFixed(6));
}

async function main() {
  if (RESET) {
    console.log('[Seed] حذف البيانات الوهمية السابقة...');
    await prisma.ride.deleteMany({ where: { riderName: { startsWith: PREFIX } } });
    await prisma.comVehicles.deleteMany({ where: { regNumber: { startsWith: 'LT' } } });
    await prisma.comDriver.deleteMany({ where: { drUsername: { startsWith: PREFIX } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: PREFIX } } });
    await prisma.partnerCompany.deleteMany({ where: { comUserName: { startsWith: PREFIX } } });
  }

  const company = await prisma.partnerCompany.create({
    data: {
      comName: 'LoadTest Company',
      contactPerson: 'Test',
      comAddress: 'Testvej 1',
      comPhone: '00000000',
      comUserName: `${PREFIX}company`,
      comPass: 'unused-hash',
      comStatus: true
    }
  });

  const vehicleType = await prisma.vehicleType.upsert({
    where: { key: 'sedan' },
    update: {},
    create: { key: 'sedan', title: 'Sedan', capacity: 4, active: true, multiplier: 1.0 }
  });

  // مستخدمون وهميون للرحلات
  const users = [];
  for (let i = 0; i < 10; i++) {
    users.push(
      await prisma.user.create({
        data: {
          email: `${PREFIX}user${i}@test.local`,
          hashedPassword: 'unused-hash',
          firstName: 'Test',
          lastName: `User${i}`,
          phone: `1000${String(i).padStart(4, '0')}`,
          address: 'Testvej 1',
          role: 'USER',
          language: 'dk'
        }
      })
    );
  }

  const settings = await prisma.settings.upsert({
    where: { id: 1 },
    update: {},
    create: {}
  });

  // 500 سائق + مركبة
  const driverIds = [];
  for (let i = 0; i < DRIVERS; i++) {
    const plate = `LT${String(i).padStart(5, '0')}`;
    const lat = jitter(BASE_LAT, 0.1);
    const lon = jitter(BASE_LON, 0.1);
    const vehicle = await prisma.comVehicles.create({
      data: {
        comId: company.id,
        regNumber: plate,
        make: 'LoadTest',
        model: 'Sim',
        vehicleType: 'SEDAN5',
        year: 2024,
        color: 'gray',
        status: 1,
        lastLat: lat,
        lastLon: lon,
        lastLocationUpdate: new Date()
      }
    });
    const driver = await prisma.comDriver.create({
      data: {
        comId: company.id,
        cpr: `000000-${String(1000 + i)}`,
        drFname: 'LoadTest',
        drLname: `Driver${i}`,
        sex: 'MALE',
        drAddress: 'Testvej 1',
        drPhone: `2000${String(i).padStart(4, '0')}`,
        licenceNr: `LIC${i}`,
        drCard: `CARD${i}`,
        drUsername: `${PREFIX}driver_${i}`,
        drPass: 'unused-hash',
        car: vehicle.regNumber,
        isActive: true,
        isOnline: false,
        isBusy: false,
        lastLocation: { lat, lon }
      }
    });
    driverIds.push(driver.id);
  }
  console.log(`[Seed] أُنشئ ${DRIVERS} سائقاً ومركبة`);

  // 30 رحلة نشطة لأول 30 سائقاً (للتحقق من التتبع المباشر وETA)
  const rideIds = [];
  for (let i = 0; i < Math.min(RIDES, driverIds.length); i++) {
    const driverId = driverIds[i];
    const driver = await prisma.comDriver.findUnique({ where: { id: driverId }, select: { car: true } });
    const pickupLat = jitter(BASE_LAT, 0.05);
    const pickupLon = jitter(BASE_LON, 0.05);
    const ride = await prisma.ride.create({
      data: {
        userId: users[i % users.length].id,
        riderName: `${PREFIX} Rider ${i}`,
        passengers: 1,
        pickupAddress: `Test Pickup ${i}, Copenhagen`,
        dropoffAddress: `Test Dropoff ${i}, Copenhagen`,
        startLatLon: { lat: pickupLat, lon: pickupLon },
        endLatLon: { lat: jitter(BASE_LAT, 0.06), lon: jitter(BASE_LON, 0.06) },
        scheduled: false,
        pickupTime: new Date(),
        price: 150,
        status: 'ONGOING',
        explanation: 'Load test ride',
        paymentStatus: 'UNPAID',
        driverId,
        car: driver.car,
        acceptedAt: new Date(),
        vehicleTypeId: vehicleType.id
      }
    });
    await prisma.comDriver.update({
      where: { id: driverId },
      data: { currentRideId: ride.id, isBusy: true, isOnline: false }
    });
    rideIds.push(ride.id);
  }
  console.log(`[Seed] أُنشئت ${rideIds.length} رحلة نشطة`);

  console.log('[Seed] أرقام البيانات الوهمية:');
  console.log(`  سائقون: ids ${driverIds[0]}..${driverIds[driverIds.length - 1]}`);
  console.log(`  رحلات: ids ${rideIds[0]}..${rideIds[rideIds.length - 1]}`);
  console.log(`  مستخدمون: ids ${users[0].id}..${users[users.length - 1].id}`);

  await prisma.$disconnect();
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[Seed] فشل:', err);
    process.exit(1);
  });
