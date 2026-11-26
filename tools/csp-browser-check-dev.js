const puppeteer = require('puppeteer');

(async () => {
  let browser;
  try {
    browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  } catch (e) {
    console.log('SKIP: Ù…ØªØµÙØ­ Puppeteer ØºÙŠØ± Ù…Ø«Ø¨Øª Ø¹Ù„Ù‰ Ø§Ù„Ø¬Ù‡Ø§Ø² â€”', e.message.slice(0, 120));
    process.exit(0);
  }

  const pages = ['/', '/login', '/register', '/pricing', '/pay', '/booking-confirmed'];
  let violations = 0;
  let pageErrors = 0;

  for (const p of pages) {
    const page = await browser.newPage();
    const cspLog = [];
    const errLog = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (/Content Security Policy|Refused to (execute|load|apply)/.test(text)) {
        cspLog.push(text.slice(0, 160));
      }
    });
    page.on('pageerror', (err) => {
      pageErrors++;
      errLog.push(String(err).slice(0, 160));
    });

    try {
      await page.goto(`http://localhost:3000${p}`, { waitUntil: 'networkidle0', timeout: 30000 });
    } catch (e) {
      cspLog.push(`NAV-ERR: ${e.message.slice(0, 120)}`);
    }
    const title = await page.title().catch(() => '');
    if (cspLog.length) {
      violations += cspLog.length;
      console.log(`VIOLATION ${p}:`);
      cspLog.forEach((l) => console.log(`   ${l}`));
    } else {
      console.log(`OK ${p} (title: ${title.slice(0, 40)})`);
    }
    if (errLog.length) {
      console.log(`PAGE-ERROR ${p}:`);
      errLog.forEach((l) => console.log(`   ${l}`));
    }
    await page.close();
  }

  console.log('');
  console.log(`Ø§Ù†ØªÙ‡Ø§ÙƒØ§Øª CSP: ${violations} | Ø£Ø®Ø·Ø§Ø¡ ØµÙØ­Ø©: ${pageErrors}`);
  await browser.close();
  process.exit(violations || pageErrors ? 1 : 0);
})();

