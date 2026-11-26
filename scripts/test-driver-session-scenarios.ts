// =============================================================================
// test-driver-session-scenarios.ts — سيناريوهات دورة الرموز على قاعدة التطوير
// -----------------------------------------------------------------------------
// S1: التدوير يبطل توكن الوصول القديم فوراً (القائمة السوداء)
// S2: توكن الوصول القديم مرفوض في المصادقة المشتركة
// S3: تسجيل دخول جديد (استبدال الجلسات) يبطل توكن الجلسة السابقة
// التشغيل: npx tsx scripts/test-driver-session-scenarios.ts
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
  const { NextRequest } = require('next/server');
  const authMod = require('../lib/auth');
  const sessionManager = require('../lib/session-manager');

  const runSuffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  let driverId: number | null = null;
  let companyId: number | null = null;
  const createdJtis: string[] = [];

  async function cleanup() {
    if (driverId) {
      try { await prisma.driverSession.deleteMany({ where: { driverId } }); } catch {}
      try { await prisma.comDriver.deleteMany({ where: { id: driverId } }); } catch {}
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
        cvr: `SESS${runSuffix}`,
        comName: 'Session Test Co',
        contactPerson: 'T', comAddress: 'Vej 1', comPhone: '00000000',
        comBankInfo: 'bank', comStatus: true, commissionRate: 0,
        contractSigned: false, comUserName: `sessco_${runSuffix}`,
        comPass: await authMod.hashPassword('TestPass123!'),
      },
    });
    companyId = company.id;

    const driver = await prisma.comDriver.create({
      data: {
        comId: company.id, cpr: 'test',
        drFname: 'Session', drLname: 'Driver', sex: 'MALE',
        drAddress: 'Vej', drPhone: '000', licenceNr: 'L',
        drCard: `SESS${runSuffix}`, drUsername: `sessdrv_${runSuffix}`,
        drPass: await authMod.hashPassword('TestPass123!'),
        isActive: true, isOnline: false, isBusy: false,
      },
    });
    driverId = driver.id;

    // ------------------------------------------------------------------ S1
    const sessionA = await sessionManager.createDriverSession(driverId, 'dev-a', 'Test A', '1.1.1.1', 'ua-a');
    createdJtis.push(sessionA.jti);

    const refreshed = await sessionManager.refreshAccessToken(sessionA.refreshToken, '2.2.2.2');
    if (refreshed) createdJtis.push(refreshed.jti);

    const blacklistRow = await prisma.tokenBlacklist.findUnique({ where: { jti: sessionA.jti } });
    record(
      'S1a: التدوير يدرج توكن الوصول القديم في القائمة السوداء فوراً',
      !!blacklistRow,
      `blacklisted=${!!blacklistRow}`
    );

    const reuseOldRefresh = await sessionManager.refreshAccessToken(sessionA.refreshToken, '3.3.3.3');
    record(
      'S1b: إعادة استخدام توكن التحديث القديم مرفوضة (تدوير كامل)',
      reuseOldRefresh === null,
      `result=${reuseOldRefresh ? 'non-null' : 'null'}`
    );

    // ------------------------------------------------------------------ S2
    const oldTokenRequest = new NextRequest('http://localhost/api/test', {
      headers: { authorization: `Bearer ${sessionA.accessToken}` },
    });
    let oldTokenRejected = false;
    try {
      await authMod.requireDriverByJWT(oldTokenRequest);
    } catch (e: any) {
      oldTokenRejected = e?.status === 401 || e?.status === 403;
    }
    record(
      'S2: توكن الوصول القديم مرفوض في المصادقة المشتركة بعد التدوير',
      oldTokenRejected === true,
      `rejected=${oldTokenRejected}`
    );

    // ------------------------------------------------------------------ S3
    const sessionC = await sessionManager.createDriverSession(driverId, 'dev-c', 'Test C', '4.4.4.4', 'ua-c');
    createdJtis.push(sessionC.jti);

    const tokenBRejected = await (async () => {
      if (!refreshed) return true;
      const blacklisted = await prisma.tokenBlacklist.findUnique({ where: { jti: refreshed.jti } });
      return !!blacklisted;
    })();
    record(
      'S3a: تسجيل دخول جديد (استبدال الجلسات) يبطل توكن الجلسة السابقة',
      tokenBRejected === true,
      `blacklisted=${tokenBRejected}`
    );

    const newTokenRequest = new NextRequest('http://localhost/api/test', {
      headers: { authorization: `Bearer ${sessionC.accessToken}` },
    });
    let newTokenAccepted = false;
    try {
      const me = await authMod.requireDriverByJWT(newTokenRequest);
      newTokenAccepted = me?.id === driverId;
    } catch {}
    record(
      'S3b: توكن الجلسة الجديدة مقبول',
      newTokenAccepted === true,
      `accepted=${newTokenAccepted}`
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
