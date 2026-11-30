// one-time sync: set comDriver.car from existing comVehicles.uId linkage.
// The admin panel links vehicles via comVehicles.uId, but the dispatch/location
// system reads comDriver.car. This backfills car so the whole system agrees.
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  const vehicles = await prisma.comVehicles.findMany({
    where: { uId: { not: null } },
    select: { uId: true, regNumber: true },
  });

  let updated = 0;
  for (const v of vehicles) {
    const driver = await prisma.comDriver.findUnique({
      where: { id: v.uId },
      select: { id: true, car: true },
    });
    if (driver && driver.car !== v.regNumber) {
      await prisma.comDriver.update({
        where: { id: driver.id },
        data: { car: v.regNumber },
      });
      updated++;
      console.log(`driver #${driver.id} -> car ${v.regNumber}`);
    }
  }

  console.log(`Done. Updated ${updated} driver(s).`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
