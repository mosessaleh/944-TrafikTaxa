// فحص CSP الإنتاجية: هل أي سكربت inline بلا nonce في صفحاتنا الأساسية؟
const BASE = 'http://localhost:3100';

const pages = ['/', '/login', '/register', '/pricing', '/terms', '/admin', '/admin/login', '/pay', '/pay/card', '/pay/card/success', '/pay/crypto', '/pay/paypal', '/booking-confirmed', '/waiting-for-driver', '/profile', '/verify', '/reset', '/track', '/contact', '/about'];

async function scanPage(path) {
  try {
    const res = await fetch(BASE + path, { redirect: 'manual' });
    const csp = res.headers.get('content-security-policy') || '';
    const html = await res.text();

    const scriptSrc = (csp.match(/script-src[^;]*/)?.[0] || '');
    const unsafeInline = scriptSrc.includes('unsafe-inline');
    const hasNonce = /nonce-[A-Za-z0-9+/=]+/.test(scriptSrc);

    // كل وسم <script> بلا src وبلا nonce → سيمنعه المتصفح
    const inlineScripts = [...html.matchAll(/<script([^>]*)>/g)]
      .map((m) => m[1] || '')
      .filter((attrs) => !/\bsrc\s*=/.test(attrs));

    const blocked = inlineScripts.filter((attrs) => !/\snonce\s*=/.test(attrs));
    const nonceOk = inlineScripts.filter((attrs) => /\snonce\s*=/.test(attrs)).length;

    return {
      path,
      status: res.status,
      scriptSrc: scriptSrc.trim().slice(0, 120),
      unsafeInline,
      hasNonce,
      totalInline: inlineScripts.length,
      nonceOk,
      blockedCount: blocked.length,
      blockedSamples: blocked.map((a) => a.trim().slice(0, 90)).slice(0, 3),
    };
  } catch (e) {
    return { path, error: e.message };
  }
}

(async () => {
  const results = [];
  for (const p of pages) {
    results.push(await scanPage(p));
  }
  console.table(results.map((r) => ({
    path: r.path,
    status: r.status ?? 'ERR',
    unsafeInline: r.unsafeInline,
    inline: r.totalInline,
    nonceOk: r.nonceOk,
    blocked: r.blockedCount,
  })));
  console.log('');
  let problems = 0;
  for (const r of results) {
    if (r.error) { console.log(`ERR ${r.path}: ${r.error}`); problems++; continue; }
    if (r.status >= 300 && r.status < 400) { console.log(`REDIRECT ${r.path} → ${r.status} (متوقع لصفحات محمية)`); continue; }
    if (r.unsafeInline) { console.log(`WARN ${r.path}: CSP ما زالت تحوي unsafe-inline`); problems++; }
    if (r.blockedCount > 0) {
      console.log(`BLOCKED ${r.path}: ${r.blockedCount} سكربت inline بلا nonce سيُمنع`);
      for (const s of r.blockedSamples) console.log(`   … ${s}`);
      problems++;
    }
  }
  if (!problems) console.log('لا مشاكل: كل السكربتات المضمنة تحمل nonce وscript-src صارمة.');
  console.log('');
  console.log('script-src عينة:', results.find((r) => r.status === 200)?.scriptSrc);
})().catch((e) => { console.error(e); process.exit(1); });
