// =============================================================================
// test-history-scenarios.ts — سيناريوهات صفحة تاريخ الرحلات (الخادم)
// -----------------------------------------------------------------------------
// S1: الرحلات الملغاة بتهجئة CANCELLED تظهر في السجل (كانت تُسقط صامتة)
// S2: الملخص يجمع المنجزة فقط وبالمبلغ النهائي المعتمد
// S3: وسيط all=true لم يعد يكشف رحلات سائقين آخرين
// S4: فلترة النطاق الزمني تعمل
// التشغيل: npx tsx scripts/test-history-scenarios.ts
// =============================================================================
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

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

const results: { name: string; ok: boolean; detail?: string }[] = [];
let failures = 0;
function record(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`);
}

async function main() {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  const jwt = require('jsonwebtoken');
  const { NextRequest } = require('next/server');
  const authMod = require('../lib/auth');

  const runSuffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const driverIds: number[] = [];
  const rideIds: number[] = [];
  let companyId: number | null = null;

  async function cleanup() {
    if (rideIds.length) {
      try { await prisma.ride.deleteMany({ where: { id: { in: rideIds } } }); } catch {}
    }
    if (driverIds.length) {
      try { await prisma.comDriver.deleteMany({ where: { id: { in: driverIds } } }); } catch {}
    }
    if (companyId) {
      try { await prisma.partnerCompany.deleteMany({ where: { id: companyId } }); } catch {}
    }
    await prisma.$disconnect();
  }

  try {
    const company = await prisma.partnerCompany.create({
      data: {
        cvr: `HIST${runSuffix}`,
        comName: 'History Test Co',
        contactPerson: 'T', comAddress: 'Vej 1', comPhone: '00000000',
        comBankInfo: 'bank', comStatus: true, commissionRate: 0,
        contractSigned: false, comUserName: `histco_${runSuffix}`,
        comPass: await authMod.hashPassword('TestPass123!'),
      },
    });
    companyId = company.id;

    const makeDriver = async (suffix: string) => {
      const driver = await prisma.comDriver.create({
        data: {
          comId: company.id, cpr: 'test',
          drFname: `Hist${suffix}`, drLname: 'Driver', sex: 'MALE',
          drAddress: 'Vej', drPhone: '000', licenceNr: 'L',
          drCard: `HIST${suffix}${runSuffix}`, drUsername: `histdrv_${suffix}_${runSuffix}`,
          drPass: await authMod.hashPassword('TestPass123!'),
          isActive: true, isOnline: false, isBusy: false,
        },
      });
      driverIds.push(driver.id);
      return driver;
    };

    const driverA = await makeDriver('A');
    const driverB = await makeDriver('B');

    const makeRide = async (driverId: number, overrides: Record<string, unknown>) => {
      const anyUser = await prisma.user.findFirst({ select: { id: true } });
      const anyVehicleType = await prisma.vehicleType.findFirst({ select: { id: true } });
      if (!anyUser || !anyVehicleType) throw new Error('No seed user/vehicleType in dev DB');
      const ride = await prisma.ride.create({
        data: {
          user: { connect: { id: anyUser.id } },
          vehicleType: { connect: { id: anyVehicleType.id } },
          riderName: 'Hist Test',
          pickupAddress: 'A St', dropoffAddress: 'B St',
          pickupTime: new Date(Date.now() - 3600000),
          durationMin: 20, distanceKm: 10, price: 100,
          driverId,
          ...overrides,
        },
      });
      rideIds.push(ride.id);
      return ride;
    };

    await makeRide(driverA.id, { status: 'COMPLETED', price: 100, finalPriceOre: 10500 });
    await makeRide(driverA.id, { status: 'CANCELLED', price: 80, finalPriceOre: 0 });
    await makeRide(driverA.id, { status: 'CANCELED', price: 70, finalPriceOre: 0 });
    const rideB = await makeRide(driverB.id, { status: 'COMPLETED', price: 999, finalPriceOre: 99900 });

    const secret = authMod.getAuthSecret();
    const tokenA = jwt.sign(
      { id: driverA.id, driverId: driverA.id, type: 'driver' },
      secret,
      { algorithm: 'HS256', expiresIn: '1h' },
    );

    const route = await import(pathToFileURL(path.resolve('app/api/driver/history/route.ts')).href);
    const call = (query: string) =>
      route.GET(new NextRequest(`http://localhost/api/driver/history${query}`, {
        headers: { authorization: `Bearer ${tokenA}` },
      }));

    // ---------------------------------------------------------------- S1/S2
    const res1 = await call('');
    const body1 = await res1.json();
    const statuses = (body1.rides || []).map((r: any) => r.status);
    record(
      'S1: الرحلات CANCELLED (بتهجئتين) تظهر في السجل',
      statuses.includes('CANCELLED') && statuses.includes('CANCELED'),
      `statuses=${JSON.stringify(statuses)}`
    );
    record(
      'S2a: الملخص يعدّ المنجزة فقط',
      body1.summary?.totalRides === 1,
      `totalRides=${body1.summary?.totalRides}`
    );
    record(
      'S2b: الإجمالي من السعر النهائي المعتمد (10500÷100 = 105)',
      body1.summary?.totalAmount === 105,
      `totalAmount=${body1.summary?.totalAmount}`
    );

    // ---------------------------------------------------------------- S3
    const res3 = await call('?all=true');
    const body3 = await res3.json();
    const rideIdsInResponse = new Set((body3.rides || []).map((r: any) => r.id));
    record(
      'S3: وسيط all=true لم يعد يكشف رحلات سائقين آخرين',
      !rideIdsInResponse.has(rideB.id) && rideIdsInResponse.size > 0,
      `otherDriverRideLeaked=${rideIdsInResponse.has(rideB.id)}`
    );

    // ---------------------------------------------------------------- S4
    const futureDate = new Date(Date.now() + 30 * 86400000);
    const futureIso = `${futureDate.getFullYear()}-${String(futureDate.getMonth() + 1).padStart(2, '0')}-${String(futureDate.getDate()).padStart(2, '0')}`;
    const res4 = await call(`?startDate=${futureIso}&endDate=${futureIso}`);
    const body4 = await res4.json();
    record(
      'S4: فلترة النطاق الزمني تُرجع صفراً لنطاق مستقبلي',
      Array.isArray(body4.rides) && body4.rides.length === 0,
      `rides=${body4.rides?.length}`
    );
  } finally {
    await cleanup();
  }

  console.log('');
  console.log(`=== النتيجة: ${results.filter((r) => r.ok).length}/${results.length} سيناريو نجح ===`);
  if (failures > 0) console.log(`فشل: ${failures} سيناريو`);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error('Scenario script error:', error);
  process.exit(1);
});
