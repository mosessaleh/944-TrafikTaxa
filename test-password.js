const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');

const prisma = new PrismaClient();

async function testPassword() {
  try {
    const username = process.argv[2];
    const plainPassword = process.argv[3] || process.env.TEST_PARTNER_PASSWORD;

    if (!username || !plainPassword) {
      console.error('Usage: node test-password.js <username> <password>');
      console.error('Or set TEST_PARTNER_PASSWORD env var.');
      process.exitCode = 1;
      return;
    }

    const partner = await prisma.partnerCompany.findFirst({ where: { comUserName: username } });
    if (!partner) {
      console.log('Partner not found');
      return;
    }

    const isValid = await bcrypt.compare(plainPassword, partner.comPass);

    console.log('Password valid:', isValid);
    console.log('Plain password:', plainPassword);
    console.log('Hashed password:', partner.comPass);
  } catch (error) {
    console.error('Error:', error);
  } finally {
    await prisma.$disconnect();
  }
}

testPassword();
