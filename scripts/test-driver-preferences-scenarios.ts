// =============================================================================
// test-driver-preferences-scenarios.ts — سيناريوهات تفضيلات السائق
// -----------------------------------------------------------------------------
// استدعاء مسار /api/driver/ride-preferences مباشرة (NextRequest) على قاعدة
// بيانات التطوير: إعادة التسمية + التوحيد الأمني (requireDriverByJWT) +
// رفض القيم السالبة.
// التشغيل: npx tsx scripts/test-driver-preferences-scenarios.ts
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

  let driverId: number | null = null;
  let companyId: number | null = null;

  async function cleanup() {
    if (driverId) {
      try { await prisma.driver_ride_preferences.deleteMany({ where: { driverId } }); } catch {}
      try { await prisma.comDriver.deleteMany({ where: { id: driverId } }); } catch {}
    }
    if (companyId) {
      try { await prisma.partnerCompany.deleteMany({ where: { id: companyId } }); } catch {}
    }
    await prisma.$disconnect();
  }

  try {
    const company = await prisma.partnerCompany.create({
      data: {
        cvr: `PREF${runSuffix}`,
        comName: 'Pref Test Co',
        contactPerson: 'T',
        comAddress: 'Vej 1',
        comPhone: '00000000',
        comBankInfo: 'bank',
        comStatus: true,
        commissionRate: 0,
        contractSigned: false,
        comUserName: `prefco_${runSuffix}`,
        comPass: await authMod.hashPassword('TestPass123!'),
      },
    });
    companyId = company.id;

    const driver = await prisma.comDriver.create({
      data: {
        comId: company.id,
        cpr: 'test',
        drFname: 'Pref', drLname: 'Driver',
        sex: 'MALE', drAddress: 'Vej', drPhone: '000',
        licenceNr: 'L', drCard: `PREF${runSuffix}`,
        drUsername: `prefdrv_${runSuffix}`,
        drPass: await authMod.hashPassword('TestPass123!'),
        isActive: true, isOnline: true, isBusy: false,
      },
    });
    driverId = driver.id;

    const secret = authMod.getAuthSecret();
    const token = jwt.sign(
      { id: driver.id, driverId: driver.id, type: 'driver' },
      secret,
      { algorithm: 'HS256', expiresIn: '1h' },
    );

    const route = await import(pathToFileURL(path.resolve('app/api/driver/ride-preferences/route.ts')).href);

    const postRequest = (body: any, tokenOverride?: string | null) =>
      new NextRequest('http://localhost/api/driver/ride-preferences', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(tokenOverride !== null ? { authorization: `Bearer ${tokenOverride ?? token}` } : {}),
        },
        body: JSON.stringify(body),
      });

    // S1: حفظ بالأسماء الجديدة
    const saveRes = await route.POST(postRequest({ maxPickupDistanceKm: 4.5, maxPickupTimeMinutes: 12 }));
    const saveBody = await saveRes.json();
    record(
      'S1: حفظ التفضيلات بالأسماء الجديدة (maxPickupDistanceKm/maxPickupTimeMinutes)',
      saveRes.status === 200
        && saveBody?.success === true
        && saveBody?.preferences?.maxPickupDistanceKm === 4.5
        && saveBody?.preferences?.maxPickupTimeMinutes === 12,
      `body=${JSON.stringify(saveBody)}`,
    );

    const dbRow = await prisma.driver_ride_preferences.findUnique({ where: { driverId } });
    record(
      'S2: الأعمدة الجديدة موجودة فعلاً في قاعدة التطوير',
      dbRow?.maxPickupDistanceKm === 4.5 && dbRow?.maxPickupTimeMinutes === 12,
      `row=${JSON.stringify(dbRow)}`,
    );

    // S3: قراءة بالأسماء الجديدة
    const getRes = await route.GET(
      new NextRequest('http://localhost/api/driver/ride-preferences', {
        headers: { authorization: `Bearer ${token}` },
      }) as any,
    );
    const getBody = await getRes.json();
    record(
      'S3: قراءة التفضيلات بالأسماء الجديدة',
      getRes.status === 200 && getBody?.preferences?.maxPickupDistanceKm === 4.5,
      `body=${JSON.stringify(getBody)}`,
    );

    // S4: رفض القيم السالبة
    const negativeRes = await route.POST(postRequest({ maxPickupDistanceKm: -1, maxPickupTimeMinutes: 5 }));
    record(
      'S4: قيمة سالبة مرفوضة 400',
      negativeRes.status === 400,
      `status=${negativeRes.status}`,
    );

    // S5: توحيد الأمن — سائق معطَّل يُرفض (requireDriverByJWT يشمل isActive)
    await prisma.comDriver.update({ where: { id: driverId }, data: { isActive: false } });
    const disabledRes = await route.POST(postRequest({ maxPickupDistanceKm: 1, maxPickupTimeMinutes: 1 }));
    record(
      'S5: سائق معطَّل مرفوض الآن (كان الفحص اليدوي يسمح له)',
      disabledRes.status === 401 || disabledRes.status === 403,
      `status=${disabledRes.status}`,
    );
    await prisma.comDriver.update({ where: { id: driverId }, data: { isActive: true } });

    // S6: بلا توكن → 401
    const noTokenRes = await route.POST(postRequest({ maxPickupDistanceKm: 1, maxPickupTimeMinutes: 1 }, null));
    record(
      'S6: بلا توكن → 401',
      noTokenRes.status === 401,
      `status=${noTokenRes.status}`,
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
