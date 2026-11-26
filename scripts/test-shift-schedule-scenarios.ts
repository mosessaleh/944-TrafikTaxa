// =============================================================================
// test-shift-schedule-scenarios.ts — سيناريوهات الجداول والشيفتات على قاعدة
// بيانات التطوير الحقيقية (قراءة/كتابة تجريبية مع تنظيف كامل في النهاية).
// بلا خادم HTTP وبلا إشعارات حقيقية.
// التشغيل: npx tsx scripts/test-shift-schedule-scenarios.ts
// =============================================================================
import fs from 'fs';
import path from 'path';

function loadEnv() {
  const envPath = path.resolve('.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

loadEnv();
process.env.WHATSAPP_SENDING_ENABLED = '0';
process.env.EMAIL_SENDING_ENABLED = '0';
process.env.EXPO_SENDING_ENABLED = '0';

const results: { name: string; ok: boolean; detail?: string }[] = [];
let failures = 0;
function record(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`);
}

const {
  getDriverScheduleEligibility,
  checkScheduledRideTimeConflict,
  upsertDriverScheduleTemplate,
  upsertDriverScheduleException,
  invalidateDriverScheduleCache,
} = require('../lib/driver-schedule');

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const createdDriverIds: number[] = [];
const createdRideIds: number[] = [];

async function cleanup() {
  for (const driverId of createdDriverIds) {
    try {
      await prisma.$executeRawUnsafe('DELETE FROM driver_work_schedule_template WHERE driverId = ?', driverId);
      await prisma.$executeRawUnsafe('DELETE FROM driver_work_schedule_exception WHERE driverId = ?', driverId);
      await prisma.driversvagt.deleteMany({ where: { drId: driverId } });
      await prisma.comDriver.deleteMany({ where: { id: driverId } });
    } catch (err: any) {
      console.error(`cleanup driver ${driverId} failed:`, err?.message || err);
    }
  }
  for (const rideId of createdRideIds) {
    try {
      await prisma.ride.deleteMany({ where: { id: rideId } });
    } catch (err: any) {
      console.error(`cleanup ride ${rideId} failed:`, err?.message || err);
    }
  }
  await prisma.$disconnect();
}

async function createTestDriver(templateDays: number[]) {
  const company = await prisma.partnerCompany.findFirst({ select: { id: true } });
  if (!company) throw new Error('No partner company found in dev DB');

  const username = `schedtest_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const driver = await prisma.comDriver.create({
    data: {
      comId: company.id,
      cpr: 'test',
      drFname: 'Schedule',
      drLname: 'Test',
      sex: 'MALE',
      drAddress: 'Testvej 1',
      drPhone: '00000000',
      licenceNr: 'TEST-1',
      drCard: 'TEST-CARD-1',
      drUsername: username,
      drPass: 'not-used',
      isActive: true,
      isOnline: false,
      isBusy: false,
    },
  });
  createdDriverIds.push(driver.id);

  if (templateDays.length) {
    const rows = templateDays.map((day) => ({
      dayOfWeek: day,
      startMinute: 0,
      endMinute: 1439,
      isActive: true,
    }));
    await upsertDriverScheduleTemplate(prisma, driver.id, rows);
  }

  return driver;
}

async function main() {
  const now = new Date();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);

  // ---------------------------------------------------------------------------
  // S1/S2: كاش الأهلية + حد اليوم على قاعدة حقيقية (نفس الدقيقة، مدتان مختلفتان)
  // ---------------------------------------------------------------------------
  const allDays = [0, 1, 2, 3, 4, 5, 6];
  const driverA = await createTestDriver(allDays);

  const shiftStart = new Date(Math.max(startOfDay.getTime() + 60000, now.getTime() - 570 * 60000));
  await prisma.driversvagt.create({
    data: {
      drId: driverA.id,
      startVagt: shiftStart,
      endVagt: null,
      date: now,
      startKM: 100,
      endKM: 100,
      deffKM: 0,
      salary: 0,
      hourSalary: 0,
    },
  });

  const dailyWorked = Math.round((now.getTime() - shiftStart.getTime()) / 60000);
  const first = await getDriverScheduleEligibility(prisma, driverA.id, {
    strict: true,
    now: new Date(),
  });
  record('S1: فحص أول (بدون مدة رحلة) مؤهل', first.eligible === true, `reason=${first.reason}, dailyWorked=${dailyWorked}`);

  const exceedingDuration = Math.max(30, 660 - dailyWorked + 30);
  const rideStart = new Date(now.getTime() + 60 * 60000);
  const rideEnd = new Date(rideStart.getTime() + exceedingDuration * 60000);
  const second = await getDriverScheduleEligibility(prisma, driverA.id, {
    strict: true,
    now: new Date(),
    rideStart,
    rideEnd,
    rideDurationMin: exceedingDuration,
  });
  record(
    'S2: نفس الدقيقة بمدة رحلة تتجاوز الحد → DAILY_LIMIT (لا تلوث من الكاش)',
    second.eligible === false && second.reason === 'DAILY_LIMIT',
    `reason=${second.reason}, projected=${second.metrics?.projectedDailyMinutes}`
  );

  // ---------------------------------------------------------------------------
  // S3: خارج جدول العمل (قالب ليوم آخر فقط)
  // ---------------------------------------------------------------------------
  const otherDay = (now.getDay() + 1) % 7;
  const driverB = await createTestDriver([otherDay]);
  const outside = await getDriverScheduleEligibility(prisma, driverB.id, {
    strict: true,
    now: new Date(),
  });
  record(
    'S3: سائق خارج نافذة جدوله اليوم → OUTSIDE_SCHEDULE',
    outside.eligible === false && outside.reason === 'OUTSIDE_SCHEDULE',
    `reason=${outside.reason}`
  );

  // ---------------------------------------------------------------------------
  // S4: الحد الأدنى للراحة (شيفت منتهي منذ 5 ساعات فقط)
  // ---------------------------------------------------------------------------
  const driverC = await createTestDriver(allDays);
  const endedShiftStart = new Date(now.getTime() - 8 * 3600000);
  const endedShiftEnd = new Date(now.getTime() - 5 * 3600000);
  await prisma.driversvagt.create({
    data: {
      drId: driverC.id,
      startVagt: endedShiftStart,
      endVagt: endedShiftEnd,
      date: now,
      startKM: 50,
      endKM: 80,
      deffKM: 30,
      salary: 500,
      hourSalary: 166,
    },
  });

  const rest = await getDriverScheduleEligibility(prisma, driverC.id, {
    strict: true,
    now: new Date(),
  });
  record(
    'S4: راحة أقل من الحد الأدنى → MIN_REST_REQUIRED',
    rest.eligible === false && rest.reason === 'MIN_REST_REQUIRED',
    `reason=${rest.reason}`
  );

  // ---------------------------------------------------------------------------
  // S5: checkScheduledRideTimeConflict على قاعدة حقيقية
  // ---------------------------------------------------------------------------
  const anyUser = await prisma.user.findFirst({ select: { id: true } });
  if (anyUser) {
    const pickupA = new Date(now.getTime() + 30 * 60000);
    const anyVehicleType = await prisma.vehicleType.findFirst({ select: { id: true } });
    if (!anyVehicleType) throw new Error('No vehicle type found in dev DB');
    const rideA = await prisma.ride.create({
      data: {
        user: { connect: { id: anyUser.id } },
        vehicleType: { connect: { id: anyVehicleType.id } },
        riderName: 'Scenario Test',
        pickupAddress: 'Test Pickup',
        dropoffAddress: 'Test Dropoff',
        pickupTime: pickupA,
        durationMin: 60,
        distanceKm: 8,
        price: 150,
        status: 'CONFIRMED',
        scheduled: true,
        driverId: driverA.id,
      },
    });
    createdRideIds.push(rideA.id);

    const conflict = await checkScheduledRideTimeConflict(prisma, driverA.id, {
      pickupTime: new Date(now.getTime() + 45 * 60000),
      durationMin: 60,
    });
    record(
      'S5: تعارض زمني لرحلة مجدولة يُكشف على قاعدة حقيقية',
      conflict.ok === false && conflict.conflictingRideId === rideA.id,
      `conflictingRideId=${conflict.conflictingRideId}`
    );

    const noConflict = await checkScheduledRideTimeConflict(prisma, driverA.id, {
      pickupTime: new Date(now.getTime() + 300 * 60000),
      durationMin: 30,
    });
    record('S6: رحلة بعد انتهاء الرحلة القائمة بفاصل → بلا تعارض', noConflict.ok === true, `ok=${noConflict.ok}`);
  } else {
    record('S5: تعارض زمني (تخطي — لا يوجد مستخدمون في قاعدة التطوير)', true, 'skipped');
    record('S6: بلا تعارض (تخطي)', true, 'skipped');
  }

  // ---------------------------------------------------------------------------
  // S7: استثناء CUSTOM خارج النطاق يُرفض على قاعدة حقيقية
  // ---------------------------------------------------------------------------
  let rejected = false;
  try {
    await upsertDriverScheduleException(prisma, driverA.id, {
      date: '2026-01-05',
      type: 'CUSTOM',
      startMinute: 2500,
      endMinute: 100,
    });
  } catch {
    rejected = true;
  }
  record('S7: استثناء CUSTOM خارج النطاق يُرفض', rejected === true);

  invalidateDriverScheduleCache(driverA.id);

  console.log('');
  console.log(`=== النتيجة: ${results.filter((r) => r.ok).length}/${results.length} سيناريو نجح ===`);
  if (failures > 0) {
    console.log(`فشل: ${failures} سيناريو`);
  }
}

main()
  .catch((error) => {
    console.error('Scenario script error:', error);
    failures += 1;
  })
  .finally(async () => {
    await cleanup();
    process.exit(failures > 0 ? 1 : 0);
  });
