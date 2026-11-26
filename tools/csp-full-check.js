const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

function loadEnv() {
  const envPath = path.resolve(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}
loadEnv();

const BASE = process.env.CSP_CHECK_BASE_URL || 'http://localhost:3100';
const SECRET = process.env.AUTH_SECRET || process.env.JWT_SECRET;

async function checkPage(browser, path, cookie) {
  const page = await browser.newPage();
  if (cookie) {
    await page.setCookie({
      name: '__Host-session',
      value: cookie,
      url: BASE,
      secure: true,
      httpOnly: true,
      path: '/',
    });
  }
  const issues = [];
  page.on('console', (msg) => {
    const t = msg.text();
    if (/Content Security Policy|Refused to (execute|load|apply)/.test(t)) {
      issues.push(t.slice(0, 170));
    }
  });
  page.on('pageerror', (err) => issues.push(`PAGE-ERROR: ${String(err).slice(0, 150)}`));

  let navErr = null;
  try {
    // admin تراقب الحالة باستمرار — domcontentloaded كافٍ للحكم على CSP
    const waitUntil = path.startsWith('/admin') ? 'domcontentloaded' : 'networkidle0';
    await page.goto(`${BASE}${path}`, { waitUntil, timeout: 30000 });
    if (waitUntil === 'domcontentloaded') {
      await new Promise((r) => setTimeout(r, 4000));
    }
  } catch (e) {
    navErr = e.message.slice(0, 120);
  }
  const title = await page.title().catch(() => '');
  await page.close();

  const scriptBlocked = issues.filter((i) => /Refused to (execute|load)/.test(i));
  const styleBlocked = issues.filter((i) => /Refused to apply/.test(i));
  return {
    path,
    title: title.slice(0, 30),
    navErr,
    scriptBlocked: scriptBlocked.length,
    styleBlocked: styleBlocked.length,
    otherErrors: issues.length - scriptBlocked.length - styleBlocked.length,
    samples: issues.slice(0, 4),
  };
}

(async () => {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();

  const suffix = Date.now();
  const admin = await prisma.user.create({
    data: {
      email: `cspadmin-${suffix}@test.local`,
      hashedPassword: 'x'.repeat(60),
      firstName: 'A',
      lastName: 'A',
      phone: '00000000',
      address: 'x',
      role: 'ADMIN',
      emailVerified: true,
    },
  });
  const adminToken = jwt.sign({ id: admin.id, type: 'user', role: 'ADMIN' }, SECRET, { expiresIn: '1h' });

  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });

  const publicPages = ['/', '/login', '/register', '/pricing', '/pay', '/booking-confirmed'];
  const adminPages = [
    '/admin',
    '/admin/bookings',
    '/admin/partners/overview',
    '/admin/partners/drivers',
    '/admin/partners/companies',
    '/admin/complaints',
    '/admin/invoices',
    '/admin/payments',
    '/admin/users',
    '/admin/settings',
  ];

  console.log('=== الصفحات العامة ===');
  let problems = 0;
  for (const p of publicPages) {
    const r = await checkPage(browser, p, null);
    const ok = !r.navErr && r.scriptBlocked === 0 && r.styleBlocked === 0;
    if (!ok) problems++;
    console.log(`${ok ? 'OK' : 'FAIL'} ${p} (script:${r.scriptBlocked} style:${r.styleBlocked} other:${r.otherErrors})`);
    r.samples.slice(0, 2).forEach((s) => console.log(`    ${s}`));
  }

  console.log('');
  console.log('=== صفحات الإدارة (بجلسة ADMIN حقيقية) ===');
  for (const p of adminPages) {
    const r = await checkPage(browser, p, adminToken);
    const redirect = r.title === '' && !r.navErr;
    const ok = !r.navErr && !redirect && r.scriptBlocked === 0 && r.styleBlocked === 0;
    if (!ok) problems++;
    console.log(`${ok ? 'OK' : 'FAIL'} ${p} (script:${r.scriptBlocked} style:${r.styleBlocked} other:${r.otherErrors}${redirect ? ' [redirect/login]' : ''})`);
    r.samples.slice(0, 3).forEach((s) => console.log(`    ${s}`));
  }

  await browser.close();
  await prisma.ride.deleteMany({ where: { userId: admin.id } });
  await prisma.notification.deleteMany({ where: { userId: admin.id } });
  await prisma.whatsAppMessage.deleteMany({ where: { userId: admin.id } });
  await prisma.user.delete({ where: { id: admin.id } });
  await prisma.$disconnect();

  console.log('');
  console.log(problems === 0 ? 'النتيجة: كل الصفحات (عامة وإدارية) سليمة مع CSP الصارمة كاملة' : `النتيجة: ${problems} صفحة بها مشاكل`);
  process.exit(problems ? 1 : 0);
})();
