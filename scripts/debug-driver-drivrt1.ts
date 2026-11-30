import fs from 'fs';
import path from 'path';
const envPath = path.resolve('.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

async function main() {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();

  const drivers = await prisma.comDriver.findMany({
    where: { drUsername: { contains: 'drivrt1' } },
    include: { company: { select: { comStatus: true, comName: true } } },
  });

  for (const d of drivers) {
    console.log('DRIVER:', JSON.stringify({
      id: d.id,
      username: d.drUsername,
      name: `${d.drFname} ${d.drLname}`,
      car: d.car,
      isOnline: d.isOnline,
      isBusy: d.isBusy,
      isActive: d.isActive,
      company: `${d.company?.comName} (status=${d.company?.comStatus})`,
      currentRideId: d.currentRideId,
      lastLocation: d.lastLocation,
      updatedAt: d.updatedAt,
      createdAt: d.createdAt,
      expoPushToken: d.expoPushToken,
    }, null, 2));

    const sessions = await prisma.driverSession.findMany({
      where: { driverId: d.id },
      orderBy: { id: 'desc' },
      take: 4,
      select: { id: true, jti: true, isRevoked: true, revokedAt: true, createdAt: true, lastUsedAt: true, deviceId: true, expiresAt: true },
    });
    console.log('SESSIONS:', JSON.stringify(sessions, null, 2));

    const prefs = await prisma.driver_ride_preferences.findUnique({ where: { driverId: d.id } });
    console.log('PREFS:', JSON.stringify(prefs, null, 2));

    const bans = await prisma.driverBan.findMany({
      where: { driverId: d.id, active: true },
      select: { id: true, banReason: true, startsAt: true, endsAt: true },
    }).catch(() => null);
    console.log('BANS:', JSON.stringify(bans, null, 2));
  }

  console.log('ALL ONLINE DRIVERS:', JSON.stringify(await prisma.comDriver.findMany({
    where: { isOnline: true },
    select: { id: true, drUsername: true, drFname: true, car: true },
  }), null, 2));

  // رحلات أخرى قرب نفس التوقيت لترى نمط الإسناد
  const recentRides = await prisma.ride.findMany({
    where: { createdAt: { gte: new Date(Date.now() - 24 * 3600000) } },
    orderBy: { id: 'desc' },
    take: 8,
    select: { id: true, status: true, driverId: true, paymentMethod: true, scheduled: true, createdAt: true, canceledBy: true },
  });
  console.log('RECENT RIDES:', JSON.stringify(recentRides, null, 2));

  await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
