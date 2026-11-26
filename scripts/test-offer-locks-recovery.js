// =============================================================================
// test-offer-locks-recovery.js — اختبار استعادة مهام انتهاء العروض
// -----------------------------------------------------------------------------
// يختبر وحدة offer-locks مباشرة ضد Redis حقيقي:
//   R1  فشل مؤقت لمعالج الانتهاء لا يعلّم المهمة processed — وتُعاد المحاولة
//   R2  بعد نجاح المعالج تُعلَّم المهمة processed وتُزال من قائمة المعالجة
//   R3  تعافي مهمة يتيمة (نسخة خادم "ماتت" أثناء المعالجة): نسخة أخرى
//       تستعيدها من قائمة المعالجة بعد انتهاء العقد وتعالجها بنجاح
//   R4  سجل العرض المعلق لا يُحذف من Redis قبل نجاح المعالجة الكامل
//
// التشغيل:  node scripts/test-offer-locks-recovery.js
// يتطلب:    REDIS_URL (افتراضي redis://localhost:6390)
// =============================================================================

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6390';

// ضبط بيئة قصيرة الأمد قبل تحميل الوحدة
process.env.OFFER_EXPIRY_MS = String(process.env.OFFER_EXPIRY_MS || 1500);
process.env.OFFER_EXPIRY_DELIVERY_MARGIN_MS = '0';
process.env.OFFER_EXPIRY_SWEEP_INTERVAL_MS = String(process.env.OFFER_EXPIRY_SWEEP_INTERVAL_MS || 400);
process.env.OFFER_EXPIRY_LEASE_MS = String(process.env.OFFER_EXPIRY_LEASE_MS || 900);
process.env.OFFER_LOCK_TTL_MS = '60000';
process.env.OFFER_LOCK_REDIS_PREFIX = `sec_${Date.now()}`;

const { spawn } = require('child_process');
const path = require('path');
const Redis = require('ioredis');

const offerLocks = require('../lib/offer-locks');

const redisClient = new Redis(REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 1 });
const prefix = process.env.OFFER_LOCK_REDIS_PREFIX;
const pendingKey = (id) => `${prefix}:pend:${Number(id)}`;
const inflightKey = () => `${prefix}:inflight`;

const results = [];
let failures = 0;
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  if (!pass) failures++;
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readPending(rideId) {
  const raw = await redisClient.get(pendingKey(rideId));
  if (raw == null) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function waitFor(cond, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await cond();
    if (v) return v;
    await sleep(200);
  }
  console.log(`   (مهلة انتظار: ${label})`);
  return null;
}

(async () => {
  const rideFailThenOk = 910001;
  const rideOrphan = 910002;
  const calls = { [rideFailThenOk]: 0, [rideOrphan]: 0 };

  offerLocks.init({ redisUrl: REDIS_URL });

  // انتظار اكتمال الاتصال البطيء بـ Redis (init يعمل lazyConnect)
  const healthy = await waitFor(async () => offerLocks.getStatus().redisHealthy, 10000, 'Redis health');
  if (!healthy) {
    record('R0 اتصال Redis', false, 'لم يكتمل الاتصال');
    const passed = results.filter((r) => r.pass).length;
    console.log(`\nالنتيجة: ${passed}/${results.length} ناجح — ${failures} فاشل`);
    try { await redisClient.quit(); } catch {}
    process.exit(1);
  }

  // معالج انتهاء اصطناعي:
  // - الرحلة الأولى تفشل مرتين ثم تنجح (فشل مؤقت قابل للاستعادة)
  // - الرحلة الثانية تفشل دائماً في هذه العملية (تحاكي تعطل النسخة)
  offerLocks.registerExpiryHandler(async (rideId, driverId, token) => {
    calls[Number(rideId)] = (calls[Number(rideId)] || 0) + 1;
    if (Number(rideId) === rideFailThenOk && calls[rideFailThenOk] <= 2) {
      throw new Error(`temporary failure #${calls[rideFailThenOk]}`);
    }
    if (Number(rideId) === rideOrphan) {
      throw new Error('orphan handler keeps failing (simulated crashed instance)');
    }
    // نجاح
  });

  const a1 = await offerLocks.acquireOffer(rideFailThenOk, 9001);
  const a2 = await offerLocks.acquireOffer(rideOrphan, 9002);  record('R0 إنشاء عرضين معلقين في Redis', Boolean(a1.ok && a2.ok), `${a1.reason || 'ok'}/${a2.reason || 'ok'}`);

  // R1/R2: فشل مؤقت → إعادة محاولة → نجاح → processed
  const processedOk = await waitFor(async () => {
    const rec = await readPending(rideFailThenOk);
    return rec && rec.p === true ? rec : null;
  }, 20000, 'معالجة العرض الأول بعد إعادة المحاولة');
  record('R1 إعادة المحاولة بعد فشل مؤقت (3+ محاولات)', calls[rideFailThenOk] >= 3, `محاولات=${calls[rideFailThenOk]}`);
  record('R2 علامة processed فقط بعد نجاح المعالج', Boolean(processedOk && processedOk.p === true));

  // أثناء المحاولات الفاشلة كان يجب ألا تُحذف المهمة — نتحقق أن قائمة المعالجة نظيفة بعد النجاح
  const inflightAfterOk = await redisClient.zrange(inflightKey(), 0, -1);
  record('R3 قائمة المعالجة خالية من المهمة المكتملة', !inflightAfterOk.some((m) => m.startsWith(`${rideFailThenOk}:`)), `inflight=${inflightAfterOk.length}`);

  // R4/R5: المهمة اليتيمة — انتظار أول محاولة في هذه العملية ثم إطلاق نسخة ثانية
  await waitFor(() => calls[rideOrphan] >= 1, 15000, 'أول مطالبة للمهمة اليتيمة');
  record('R4 المهمة اليتيمة طُولبت في هذه العملية', calls[rideOrphan] >= 1, `محاولات=${calls[rideOrphan]}`);

  const child = spawn(process.execPath, [path.join(__dirname, 'test-offer-locks-recovery-child.js')], {
    env: {
      ...process.env,
      REDIS_URL,
      OFFER_LOCK_REDIS_PREFIX: prefix,
      CHILD_RIDE: String(rideOrphan),
      OFFER_EXPIRY_MS: process.env.OFFER_EXPIRY_MS,
      OFFER_EXPIRY_DELIVERY_MARGIN_MS: '0',
      OFFER_EXPIRY_SWEEP_INTERVAL_MS: '400',
      OFFER_EXPIRY_LEASE_MS: process.env.OFFER_EXPIRY_LEASE_MS,
      OFFER_LOCK_TTL_MS: '60000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let childOut = '';
  let childErr = '';
  child.stdout.on('data', (d) => { childOut += d.toString(); });
  child.stderr.on('data', (d) => { childErr += d.toString(); });

  const childExit = await new Promise((resolve) => {
    const t = setTimeout(() => { child.kill(); resolve({ code: 'timeout' }); }, 30000);
    child.on('exit', (code) => { clearTimeout(t); resolve({ code }); });
  });

  const childResult = (() => {
    try { return JSON.parse(childOut.trim().split('\n').pop() || 'null'); } catch { return null; }
  })();
  record('R5 نسخة ثانية تستعيد المهمة اليتيمة وتعالجها', Boolean(childResult && childResult.ok === true), childResult ? JSON.stringify(childResult) : `exit=${childExit.code} ${childErr.slice(-200)}`);

  const finalRec = await readPending(rideOrphan);
  record('R6 السجل اليتيم أصبح processed نهائياً', Boolean(finalRec && finalRec.p === true), finalRec ? 'p=true' : 'لا سجل');

  // تنظيف مفاتيح الاختبار
  const scanAndDel = async (pattern) => {
    const keys = await redisClient.keys(pattern);
    if (keys.length) await redisClient.del(...keys);
  };
  await scanAndDel(`${prefix}:*`);

  const passed = results.filter((r) => r.pass).length;
  console.log(`\nالنتيجة: ${passed}/${results.length} ناجح — ${failures} فاشل`);
  try { await redisClient.quit(); } catch {}
  process.exit(failures > 0 ? 1 : 0);
})().catch((e) => {
  console.error('خطأ غير متوقع:', e);
  process.exit(1);
});
