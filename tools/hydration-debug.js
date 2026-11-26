const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const envPath = path.resolve(__dirname, '..', '.env');
const raw = fs.readFileSync(envPath, 'utf8');
const secretMatch = raw.match(/AUTH_SECRET\s*=\s*(.*)/);
const secret = secretMatch ? secretMatch[1].trim() : 'x'.repeat(48);

(async () => {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  let admin = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
  if (!admin) {
    admin = await prisma.user.create({
      data: {
        email: `hyddebug-${Date.now()}@test.local`,
        hashedPassword: 'x'.repeat(60),
        firstName: 'A', lastName: 'A', phone: '00000000', address: 'x',
        role: 'ADMIN', emailVerified: true,
      },
    });
  }
  const token = jwt.sign({ id: admin.id, type: 'user', role: 'ADMIN' }, secret, { expiresIn: '1h' });
  await prisma.$disconnect();

  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setCookie({ name: 'session', value: token, url: 'http://localhost:3000', path: '/' });

  page.on('console', (msg) => {
    const t = msg.text();
    if (msg.type() === 'error' && /hydrat|425|did not match|Expected server HTML|Warning: Text content/i.test(t)) {
      console.log('CONSOLE-ERR:', t.slice(0, 2000));
      console.log('-----');
    }
  });
  page.on('pageerror', (err) => console.log('PAGE-ERROR:', String(err).slice(0, 2000)));

  await page.goto('http://localhost:3000/admin/partners/drivers', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 8000));

  await browser.close();
  console.log('done');
})().catch((e) => { console.error(e); process.exit(1); });
