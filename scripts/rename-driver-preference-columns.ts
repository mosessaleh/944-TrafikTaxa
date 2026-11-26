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

  const columns = await prisma.$queryRawUnsafe(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'driver_ride_preferences'`
  );
  const names = (columns as any[]).map((c: any) => c.COLUMN_NAME);
  console.log('existing columns:', JSON.stringify(names));

  const renames: [string, string][] = [
    ['minDistanceKm', 'maxPickupDistanceKm'],
    ['minTimeMinutes', 'maxPickupTimeMinutes'],
  ];

  for (const [oldName, newName] of renames) {
    if (names.includes(newName)) {
      console.log(`${newName} exists — skip`);
      continue;
    }
    if (names.includes(oldName)) {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE driver_ride_preferences RENAME COLUMN \`${oldName}\` TO \`${newName}\``
      );
      console.log(`renamed ${oldName} → ${newName}`);
    } else {
      console.log(`${oldName} missing — skip`);
    }
  }

  await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
