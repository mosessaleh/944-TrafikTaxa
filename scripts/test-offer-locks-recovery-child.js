// =============================================================================
// test-offer-locks-recovery-child.js — نسخة خادم ثانية (عملية مستقلة)
// -----------------------------------------------------------------------------
// تتصل بنفس Redis وتبدأ مجدول الانتهاء الخاص بها. مهمتها: استعادة المهمة
// اليتيمة (التي "ماتت" نسختها الأولى أثناء المعالجة) ومعالجتها بنجاح.
// المخرجات: سطر JSON أخير { ok: true, handled: N } عند النجاح.
// =============================================================================

const REDIS_URL = process.env.REDIS_URL;
const PREFIX = process.env.OFFER_LOCK_REDIS_PREFIX;
const RIDE_ID = Number(process.env.CHILD_RIDE);

const Redis = require('ioredis');
const redisClient = new Redis(REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 1 });
const pendingKey = `${PREFIX}:pend:${RIDE_ID}`;

const offerLocks = require('../lib/offer-locks');

offerLocks.init({ redisUrl: REDIS_URL });

let handled = 0;
offerLocks.registerExpiryHandler(async (rideId) => {
  if (Number(rideId) === RIDE_ID) {
    handled++;
    // نجاح — لا يُرمى أي خطأ
  }
});

(async () => {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const raw = await redisClient.get(pendingKey);
    if (raw != null) {
      try {
        const rec = JSON.parse(raw);
        if (rec && rec.p === true) {
          console.log(JSON.stringify({ ok: true, handled }));
          await redisClient.quit();
          process.exit(0);
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  console.log(JSON.stringify({ ok: false, handled, reason: 'timeout' }));
  await redisClient.quit().catch(() => {});
  process.exit(1);
})().catch((e) => {
  console.log(JSON.stringify({ ok: false, reason: String(e && e.message) }));
  process.exit(1);
});
