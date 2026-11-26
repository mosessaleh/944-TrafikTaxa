// =============================================================================
// test-push-token-scenarios.ts — سيناريوهات تسجيل توكنات الدفع على قاعدة التطوير
// -----------------------------------------------------------------------------
// S1: ربط توكن دفع لسائق (نجاح)
// S2: الجهاز نفسه لحساب آخر → يُنزع التوكن من الأول (لا اختلاس إشعارات)
// S3: جلسة ملغاة (بلا قائمة سوداء) → رفض عبر فحص إلغاء الجلسة الجديد
// التشغيل: npx tsx scripts/test-push-token-scenarios.ts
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
process.env.EXPO_SENDING_ENABLED = '0';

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
  const sessionManager = require('../lib/session-manager');

  const runSuffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const driverIds: number[] = [];
  let companyId: number | null = null;
  const createdJtis: string[] = [];

  async function cleanup() {
    if (driverIds.length) {
      try { await prisma.driverSession.deleteMany({ where: { driverId: { in: driverIds } } }); } catch {}
      try { await prisma.comDriver.deleteMany({ where: { id: { in: driverIds } } }); } catch {}
    }
    if (createdJtis.length) {
      try { await prisma.tokenBlacklist.deleteMany({ where: { jti: { in: createdJtis } } }); } catch {}
    }
    if (companyId) {
      try { await prisma.partnerCompany.deleteMany({ where: { id: companyId } }); } catch {}
    }
    await prisma.$disconnect();
  }

  try {
    const company = await prisma.partnerCompany.create({
      data: {
        cvr: `PUSH${runSuffix}`,
        comName: 'Push Test Co',
        contactPerson: 'T', comAddress: 'Vej 1', comPhone: '00000000',
        comBankInfo: 'bank', comStatus: true, commissionRate: 0,
        contractSigned: false, comUserName: `pushco_${runSuffix}`,
        comPass: await authMod.hashPassword('TestPass123!'),
      },
    });
    companyId = company.id;

    const makeDriver = async (suffix: string) => {
      const driver = await prisma.comDriver.create({
        data: {
          comId: company.id, cpr: 'test',
          drFname: `Push${suffix}`, drLname: 'Driver', sex: 'MALE',
          drAddress: 'Vej', drPhone: '000', licenceNr: 'L',
          drCard: `PUSH${suffix}${runSuffix}`, drUsername: `pushdrv_${suffix}_${runSuffix}`,
          drPass: await authMod.hashPassword('TestPass123!'),
          isActive: true, isOnline: false, isBusy: false,
        },
      });
      driverIds.push(driver.id);
      return driver;
    };

    const driverA = await makeDriver('A');
    const driverB = await makeDriver('B');

    const secret = authMod.getAuthSecret();
    const signDriverToken = (driverId: number, jti: string) =>
      jwt.sign({ id: driverId, driverId, type: 'driver', jti }, secret, { algorithm: 'HS256', expiresIn: '1h' });

    const route = await import(pathToFileURL(path.resolve('app/api/driver/push-token/route.ts')).href);
    const callRoute = (token: string, pushToken: string) =>
      route.POST(new NextRequest('http://localhost/api/driver/push-token', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pushToken }),
      }));

    const EXPO_LIKE_TOKEN = 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]';

    // ---------------------------------------------------------------- S1
    const tokenA = signDriverToken(driverA.id, `push-jti-a-${runSuffix}`);
    const res1 = await callRoute(tokenA, EXPO_LIKE_TOKEN);
    const dbA = await prisma.comDriver.findUnique({ where: { id: driverA.id }, select: { expoPushToken: true } });
    record(
      'S1: ربط توكن دفع لسائق (نجاح)',
      res1.status === 200 && dbA?.expoPushToken === EXPO_LIKE_TOKEN,
      `status=${res1.status}, stored=${dbA?.expoPushToken === EXPO_LIKE_TOKEN}`
    );

    // ---------------------------------------------------------------- S2
    const tokenB = signDriverToken(driverB.id, `push-jti-b-${runSuffix}`);
    const res2 = await callRoute(tokenB, EXPO_LIKE_TOKEN);
    const dbA2 = await prisma.comDriver.findUnique({ where: { id: driverA.id }, select: { expoPushToken: true } });
    const dbB = await prisma.comDriver.findUnique({ where: { id: driverB.id }, select: { expoPushToken: true } });
    record(
      'S2: الجهاز نفسه لحساب آخر → يُنزع من الأول ويبقى للثاني',
      res2.status === 200 && dbA2?.expoPushToken === null && dbB?.expoPushToken === EXPO_LIKE_TOKEN,
      `A=${dbA2?.expoPushToken}, B=${dbB?.expoPushToken}`
    );

    // ---------------------------------------------------------------- S3
    // جلسة ثم إلغاء صفها مباشرة (بلا قائمة سوداء) — يختبر طبقة فحص
    // إلغاء الجلسة الجديدة في requireDriverByJWT حصراً.
    const sessionX = await sessionManager.createDriverSession(driverA.id, 'dev-x', 'Test', '9.9.9.9', 'ua');
    createdJtis.push(sessionX.jti);
    await prisma.driverSession.updateMany({
      where: { jti: sessionX.jti },
      data: { isRevoked: true, revokedAt: new Date() },
    });

    const revokedTokenRes = await callRoute(sessionX.accessToken, 'ExponentPushToken[yyyyyyyyyyyyyyyyyyyyyy]');
    const dbA3 = await prisma.comDriver.findUnique({ where: { id: driverA.id }, select: { expoPushToken: true } });
    record(
      'S3: توكن جلسة ملغاة مرفوض (لا تسجيل توكن دفع)',
      (revokedTokenRes.status === 401 || revokedTokenRes.status === 403) && dbA3?.expoPushToken !== 'ExponentPushToken[yyyyyyyyyyyyyyyyyyyyyy]',
      `status=${revokedTokenRes.status}`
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
