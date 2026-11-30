const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');
const prisma = new PrismaClient();

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'trafik@944.dk';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'U4p5rZxaTMNQ6ALv';

async function main() {
  // 1) Admin user (SUPER_ADMIN)
  console.log('Seeding admin user...');
  const hashedPassword = await bcrypt.hash(ADMIN_PASSWORD, 12);
  await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: {},
    create: {
      email: ADMIN_EMAIL,
      hashedPassword,
      firstName: 'Admin',
      lastName: '944',
      phone: '26444944',
      address: 'Frederikssund, Denmark',
      role: 'SUPER_ADMIN',
      emailVerified: true,
    },
  });

  // 2) Settings (id = 1)
  console.log('Seeding settings...');
  await prisma.settings.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1 },
  });

  // 3) Vehicle types
  console.log('Seeding vehicle types...');
  const vehicleTypes = [
    { key: 'SEDAN5', title: 'Sedan (4 seats)', capacity: 4, multiplier: 1.0 },
    { key: 'SEVEN_NO_BAG', title: '7-seater', capacity: 7, multiplier: 1.3 },
    { key: 'VAN', title: 'Van', capacity: 8, multiplier: 1.5 },
    { key: 'LIMO', title: 'Limousine', capacity: 4, multiplier: 2.0 },
  ];
  for (const vt of vehicleTypes) {
    await prisma.vehicleType.upsert({
      where: { key: vt.key },
      update: {},
      create: vt,
    });
  }

  // 4) Payment methods
  console.log('Seeding payment methods...');
  const paymentMethods = [
    { key: 'card', title: 'Credit/Debit Card', description: 'Pay securely with your credit or debit card' },
    { key: 'crypto', title: 'Cryptocurrency', description: 'Pay with Bitcoin, USDT, USDC, or Pi Network' },
    { key: 'paypal', title: 'PayPal', description: 'Pay with your PayPal account' },
    { key: 'revolut', title: 'Revolut', description: 'Pay with your Revolut account' },
    { key: 'invoice', title: 'Invoice', description: 'Pay by invoice (available for approved customers)' },
  ];
  for (const pm of paymentMethods) {
    await prisma.paymentMethod.upsert({
      where: { key: pm.key },
      update: { title: pm.title, description: pm.description, isActive: true },
      create: { ...pm, isActive: true },
    });
  }

  console.log('Seed completed successfully!');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
