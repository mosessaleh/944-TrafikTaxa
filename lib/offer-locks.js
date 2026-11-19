// =============================================================================
// offer-locks.js — أقفال عروض الرحلات الفورية (منع العروض المتعارضة)
// -----------------------------------------------------------------------------
// يضمن عبر نسخ الخادم المتعددة (عبر Redis) أنه لا يمكن أن يصل إلى السائق
// الواحد عرضان متعارضان في اللحظة نفسها، ولا يمكن تقديم نفس الرحلة لعرضين.
//
// التصميم:
//   - قفلان لكل عرض: قفل سائق (driverId) وقفل رحلة (rideId)
//   - قيمة كل قفل تحمل معرّفاً فريداً (token) لكل محاولة عرض — التحرير لا
//     يحذف القفل إلا إذا تطابق الـ token، فلا يمس حدث قديم قفلاً أحدث
//   - TTL قصير (افتراضي 45 ثانية = مهلة العرض 30 ثانية + هامش)
//   - اكتساب ذري عبر سكربت Lua (SET NX لكليهما في عملية واحدة)
//
// سلوك انقطاع Redis (آمن افتراضياً):
//   - إذا كان Redis مُهيأً ثم انقطع → نمنع إنشاء عروض جديدة مؤقتاً
//     (fail-closed) — أقفال الذاكرة لا تكفي للحماية عبر نسخ متعددة.
//     الرحلات النشطة (التتبع والقبول) لا تتأثر: حماية قاعدة البيانات
//     (updateMany الشرطي) تبقى السلطة النهائية عند القبول.
//   - إذا لم يكن Redis مُهيأً أصلاً (نشر بنسخة واحدة) → أقفال الذاكرة
//     كافية وآمنة داخل العملية الواحدة.
// =============================================================================

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const CONFIG = {
  offerTtlMs: envNumber('OFFER_LOCK_TTL_MS', 45 * 1000),
  redisHealthCheckMs: envNumber('OFFER_LOCK_REDIS_HEALTH_CHECK_MS', 10 * 1000),
  keyPrefix: process.env.OFFER_LOCK_REDIS_PREFIX || 'offerl',
  // مدة صلاحية العرض الفوري كما تظهر في تطبيق السائق (30 ثانية)
  expiryMs: envNumber('OFFER_EXPIRY_MS', 30 * 1000),
  // هامش تسليم الشبكة: عداد التطبيق يبدأ عند الاستلام، لذلك يبدأ انتهاء
  // الخادم بعد (30 ثانية + الهامش) من الإرسال حتى يكتمل العد دائماً
  deliveryMarginMs: envNumber('OFFER_EXPIRY_DELIVERY_MARGIN_MS', 5 * 1000),
  // فترة عمل مجدول الانتهاء المركزي (لا مؤقتات لكل عرض)
  sweepIntervalMs: envNumber('OFFER_EXPIRY_SWEEP_INTERVAL_MS', 5 * 1000),
  // أقصى عدد عروض تعالجها جولة المجدول
  sweepBatch: envNumber('OFFER_EXPIRY_SWEEP_BATCH', 50),
  // مدة عقد المهمة قيد المعالجة (in-flight lease): إن ماتت النسخة قبل
  // إتمامها، تستعيدها نسخة أخرى بعد انتهاء العقد وتعيد المحاولة
  inflightLeaseMs: envNumber('OFFER_EXPIRY_LEASE_MS', 30 * 1000),
};

const GLOBAL_KEY = '__944trafik_offer_locks__';

function getState() {
  const g = global;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      redis: null,
      redisHealthy: false,
      strictMode: false, // true عند وجود REDIS_URL (حماية موزعة مطلوبة)
      healthTimer: null,
      sweeperTimer: null,
      sweeperRunning: false,
      onExpired: null, // معالج انتهاء العرض (يسجله الخادم)
      lastHealthState: null, // لتسجيل انتقالات الانقطاع/العودة فقط
      // أقفال داخل الذاكرة — تُستخدم فقط في وضع النسخة الواحدة
      memoryDriverLocks: new Map(), // driverId -> { rideId, token, expiresAt }
      memoryRideLocks: new Map(),   // rideId -> { driverId, token, expiresAt }
      // سجلات العروض المعلقة (انتهاء من جهة الخادم)
      memoryPending: new Map(),     // rideId -> { driverId, token, expiresAt }
    };
  }
  return g[GLOBAL_KEY];
}

const driverKey = (id) => `${CONFIG.keyPrefix}:driver:${Number(id)}`;
const rideKey = (id) => `${CONFIG.keyPrefix}:ride:${Number(id)}`;
const pendingKey = (id) => `${CONFIG.keyPrefix}:pend:${Number(id)}`;
const expiryZSetKey = () => `${CONFIG.keyPrefix}:expiry`;
const inflightZSetKey = () => `${CONFIG.keyPrefix}:inflight`;
const memberFor = (rideId, token) => `${Number(rideId)}:${token}`;

function makeToken() {
  return require('crypto').randomBytes(16).toString('hex');
}

// اكتساب ذري واحد: قفلا العرض + سجل العرض المعلق + الجدولة — كلها في
// عملية Lua واحدة. لا يُرسل عرض أبداً قبل تسجيل حالته بشكل موثوق.
// العضو في ZSET بصيغة "rideId:token" حتى لا تتعارض عروض متعاقبة لنفس الرحلة.
const ACQUIRE_LUA = `-- ACQUIRE_LUA_V2
local dk = KEYS[1]
local rk = KEYS[2]
local pk = KEYS[3]
local zk = KEYS[4]
local driverVal = ARGV[1]
local rideVal = ARGV[2]
local pendVal = ARGV[3]
local member = ARGV[4]
local expiresAt = ARGV[5]
local lockTtl = ARGV[6]
local pendTtl = ARGV[7]
if redis.call('EXISTS', dk) == 1 then return 1 end
if redis.call('EXISTS', rk) == 1 then return 2 end
redis.call('SET', dk, driverVal, 'NX', 'EX', lockTtl)
redis.call('SET', rk, rideVal, 'NX', 'EX', lockTtl)
redis.call('SET', pk, pendVal, 'EX', pendTtl)
redis.call('ZADD', zk, expiresAt, member)
return 0
`;

// سحب ذري للمستحقات فقط (لا تُسحب عروض مستقبلية إطلاقاً):
// ينقل الأعضاء المستحقة من ZSET الانتهاء إلى ZSET المعالجة مع عقد زمني.
const CLAIM_DUE_LUA = `-- CLAIM_DUE
local zk = KEYS[1]
local inflightKey = KEYS[2]
local now = ARGV[1]
local lease = ARGV[2]
local limit = ARGV[3]
local due = redis.call('ZRANGEBYSCORE', zk, 0, now, 'LIMIT', 0, limit)
for i, member in ipairs(due) do
  redis.call('ZREM', zk, member)
  redis.call('ZADD', inflightKey, now + lease, member)
end
return due
`;

// استعادة المهام اليتيمة: أي عضو في المعالجة انتهى عقده (ماتت نسخة قبل
// إتمامه) يُعاد إلى جدول الانتهاء فوراً (score=0) ليُعالج من أي نسخة.
const RECOVER_INFLIGHT_LUA = `-- RECOVER_INFLIGHT
local inflightKey = KEYS[1]
local zk = KEYS[2]
local now = ARGV[1]
local expired = redis.call('ZRANGEBYSCORE', inflightKey, 0, now)
for i, member in ipairs(expired) do
  redis.call('ZREM', inflightKey, member)
  redis.call('ZADD', zk, 0, member)
end
return expired
`;

// سكربت تحرير بالـ token: يحذف القفلين فقط إذا تطابقت القيمة الكاملة
// (driverId|token و rideId|token) — حدث قديم لا يمس قفلاً أحدث.
const RELEASE_LUA = `
local dk = KEYS[1]
local rk = KEYS[2]
local driverVal = ARGV[1]
local rideVal = ARGV[2]
if driverVal ~= '' and redis.call('GET', dk) == driverVal then redis.call('DEL', dk) end
if rideVal ~= '' and redis.call('GET', rk) == rideVal then redis.call('DEL', rk) end
return 1
`;

// علامة "عولج" بمقارنة token (CAS): لا تكتب فوق سجل عرض أحدث استبدل القديم
// أثناء المعالجة (إعادة التوزيع تنشئ سجلاً جديداً قبل عودة المعالج).
const MARK_PROCESSED_LUA = `-- MARK_PROCESSED_CAS
local pk = KEYS[1]
local token = ARGV[1]
local value = ARGV[2]
local ttl = ARGV[3]
local current = redis.call('GET', pk)
if current and string.find(current, '"t":"' .. token .. '"', 1, true) then
  redis.call('SET', pk, value, 'EX', ttl)
  return 1
end
return 0
`;

function setRedisClient(client) {
  const state = getState();
  state.redis = client;
  state.redisHealthy = !!client && (client.status === 'ready' || client.status === 'connect');
  startHealthCheck();
}

function startHealthCheck() {
  const state = getState();
  if (state.healthTimer) return;
  state.healthTimer = setInterval(async () => {
    if (!state.redis) return;
    const wasHealthy = state.redisHealthy;
    try {
      await state.redis.ping();
      state.redisHealthy = true;
    } catch (err) {
      state.redisHealthy = false;
    }
    // تسجيل انتقالات الحالة فقط (مراقبة الانقطاع دون ضجيج)
    if (wasHealthy !== state.redisHealthy) {
      if (!state.redisHealthy) {
        console.warn('[OfferLocks] ⚠ Redis connection lost — new ride offers are paused (fail-closed); active rides unaffected');
      } else {
        console.log('[OfferLocks] ✓ Redis connection restored — new ride offers resumed');
      }
    }
  }, CONFIG.redisHealthCheckMs);
  if (state.healthTimer.unref) state.healthTimer.unref();
}

function init(options = {}) {
  const state = getState();
  state.strictMode = Boolean(options.redisUrl);
  if (options.redisUrl && !state.redis) {
    try {
      const Redis = require('ioredis');
      const client = new Redis(options.redisUrl, {
        maxRetriesPerRequest: 2,
        enableOfflineQueue: false,
        lazyConnect: true,
      });
      client.on('error', () => {
        state.redisHealthy = false;
      });
      client
        .connect()
        .then(() => {
          state.redisHealthy = true;
        })
        .catch((err) => {
          state.redisHealthy = false;
          console.error('[OfferLocks] Redis init failed — new offers will be blocked (fail-closed):', err.message);
        });
      state.redis = client;
      startHealthCheck();
    } catch (err) {
      console.error('[OfferLocks] Failed to create Redis client:', err.message);
    }
  }
  startSweeper();
  return getController();
}

function memoryCleanup(state, now) {
  for (const [id, entry] of state.memoryDriverLocks) {
    if (entry.expiresAt <= now) state.memoryDriverLocks.delete(id);
  }
  for (const [id, entry] of state.memoryRideLocks) {
    if (entry.expiresAt <= now) state.memoryRideLocks.delete(id);
  }
  for (const [id, entry] of state.memoryPending) {
    // إبقاء السجل لمهلة سماح 120 ثانية بعد الانتهاء (لقبولات متأخرة → offer_expired)
    if (entry.expiresAt + 120000 <= now) state.memoryPending.delete(id);
  }
}

// ---------------------------------------------------------------------------
// سجل العرض المعلق (انتهاء من جهة الخادم)
// ---------------------------------------------------------------------------

// في وضع Redis: التسجيل يتم داخل ACQUIRE_LUA الذرية — لا مسار منفصل يفشل
// بعد نجاح القفل. هذه الدالة تبقى لوضع النسخة الواحدة (الذاكرة) فقط.
function writePendingRecordMemory(rideId, driverId, token, expiresAt) {
  const state = getState();
  state.memoryPending.set(Number(rideId), { driverId: Number(driverId), token, expiresAt });
}

async function readPendingRecord(rideId) {
  const state = getState();
  const rid = Number(rideId);
  if (state.redis && state.redisHealthy) {
    try {
      const raw = await state.redis.get(pendingKey(rid));
      if (raw == null) return null;
      const parsed = parsePendingValue(raw);
      return parsed;
    } catch (err) {
      state.redisHealthy = false;
    }
  }
  const memory = state.memoryPending.get(rid);
  if (!memory) return null;
  return {
    driverId: memory.driverId,
    token: memory.token,
    expiresAt: memory.expiresAt,
    processed: memory.processed === true
  };
}

function parsePendingValue(raw) {
  try {
    const obj = JSON.parse(raw);
    const d = Number(obj?.d);
    const expiresAt = Number(obj?.expiresAt);
    if (!Number.isFinite(d) || d <= 0 || !obj?.t || !Number.isFinite(expiresAt)) return null;
    return { driverId: d, token: obj.t, expiresAt, processed: obj?.p === true };
  } catch (err) {
    return null;
  }
}

async function removeOfferRecord(rideId) {
  const state = getState();
  const rid = Number(rideId);
  if (!Number.isFinite(rid) || rid <= 0) return;

  if (state.redis && state.redisHealthy) {
    try {
      // قراءة الـ token الحالي لإزالة عضو الجدولة الصحيح
      const raw = await state.redis.get(pendingKey(rid));
      const parsed = parsePendingValue(raw);
      if (parsed && parsed.token) {
        await state.redis
          .multi()
          .del(pendingKey(rid))
          .zrem(expiryZSetKey(), memberFor(rid, parsed.token))
          .zrem(inflightZSetKey(), memberFor(rid, parsed.token))
          .exec();
      } else {
        await state.redis.del(pendingKey(rid));
      }
    } catch (err) {
      state.redisHealthy = false;
    }
  }
  state.memoryPending.delete(rid);
}

/**
 * فحص صلاحية عرض معلق قبل قبول السائق:
 * - سجل موجود: صلاحية token/time كما في السابق.
 * - سجل غائب:
 *     strictMissing=false (المسارات القديمة): يُسمح — قاعدة البيانات حكم نهائي.
 *     strictMissing=true (العرض الفوري الموجه): يُرفض no_active_offer —
 *       لا يُقبل عرض لم تُسجَّل حالته أو انتهى تسجيله.
 *     انقطاع Redis في الوضع الصارم: يُرفض offer_state_unavailable (fail-closed).
 */
async function checkPendingOffer(rideId, driverId, opts = {}) {
  const state = getState();
  const record = await readPendingRecord(rideId);
  if (!record) {
    if (opts?.strictMissing) {
      if (state.strictMode && !state.redisHealthy) {
        return { ok: false, reason: 'offer_state_unavailable' };
      }
      return { ok: false, reason: 'no_active_offer' };
    }
    return { ok: true, noRecord: true };
  }
  if (record.driverId !== Number(driverId)) {
    return { ok: false, reason: 'offered_to_another_driver' };
  }
  if (record.expiresAt <= Date.now()) {
    return { ok: false, reason: 'offer_expired' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// مجدول انتهاء العروض المركزي
// يعتمد على ZSET في Redis (أو خريطة الذاكرة في وضع النسخة الواحدة) وليس على
// مؤقتات محلية، لذا ينجو من إعادة تشغيل أي نسخة: النسخة الباقية تتولى المعالجة.
// ---------------------------------------------------------------------------

async function sweepExpiredOffers() {
  const state = getState();
  if (state.sweeperRunning) return;
  state.sweeperRunning = true;
  try {
    const now = Date.now();

    if (state.redis && state.redisHealthy) {
      try {
        // 1) استعادة المهام اليتيمة: عقد انتهى في قائمة المعالجة (نسخة ماتت
        //    قبل الإتمام) → إعادة جدولة فورية (score=0).
        await state.redis.eval(
          RECOVER_INFLIGHT_LUA,
          2,
          inflightZSetKey(),
          expiryZSetKey(),
          String(now)
        );

        // 2) سحب ذري للمستحقات فقط: لا تُسحب عروض مستقبلية إطلاقاً،
        //    وكل عضو يُحجز بعقد زمني في قائمة المعالجة.
        const members = await state.redis.eval(
          CLAIM_DUE_LUA,
          2,
          expiryZSetKey(),
          inflightZSetKey(),
          String(now),
          String(CONFIG.inflightLeaseMs),
          String(CONFIG.sweepBatch)
        );

        if (Array.isArray(members)) {
          for (const member of members) {
            // صيغة العضو "rideId:token" — الـ token يفصل عروضاً متعاقبة لنفس الرحلة
            const idx = String(member).lastIndexOf(':');
            const rideId = Number(String(member).slice(0, idx));
            const memberToken = String(member).slice(idx + 1);
            if (!Number.isFinite(rideId) || rideId <= 0 || !memberToken) continue;
            await processClaimedExpiry(rideId, memberToken, now, member);
          }
        }
      } catch (err) {
        state.redisHealthy = false;
      }
    }

    // وضع النسخة الواحدة (بدون Redis)
    const dueIds = [];
    for (const [rideId, entry] of state.memoryPending) {
      if (entry.expiresAt <= now && entry.processed !== true) dueIds.push(rideId);
    }
    for (const rideId of dueIds) {
      await processMemoryExpiry(rideId, now);
    }
  } catch (err) {
    console.error('[OfferLocks] expiry sweeper error:', err.message);
  } finally {
    state.sweeperRunning = false;
  }
}

/**
 * معالجة عضو مستحق (وضع Redis). قابلة للاستعادة:
 * - لا تُعلَّم المهمة مكتملة (processed) إلا بعد نجاح المعالج بالكامل.
 * - إن أُلقي خطأ من المعالج تبقى المهمة في قائمة المعالجة حتى ينتهي عقدها
 *   فتستعيدها نسخة (أو جولة) أخرى وتعيد المحاولة — والمعالج نفسه آمن
 *   للتكرار (إعادة التوزيع محمية بأقفال العرض ومعاملة قاعدة البيانات).
 * - القفل المحرر سابقاً وسجل غير معالج → يُعاد تشغيل المعالج (تعافٍ
 *   بعد انقطاع Redis أطول من TTL القفل أو موت نسخة بعد التحرير).
 */
async function processClaimedExpiry(rideId, memberToken, now, member) {
  const state = getState();

  const record = await readPendingRecord(rideId);
  if (!record) {
    // لا سجل: تنظيف عضو المعالجة
    await state.redis.zrem(inflightZSetKey(), member).catch(() => {});
    return;
  }

  if (record.token !== memberToken) {
    // هذا العضو يعود لعرض قديم استُبدل بعرض أحدث (سجل الآن لأحدث عرض)
    await state.redis.zrem(inflightZSetKey(), member).catch(() => {});
    return;
  }

  if (record.processed) {
    // عولجت سابقاً بنجاح (نسخة أخرى أو جولة سابقة)
    await state.redis.zrem(inflightZSetKey(), member).catch(() => {});
    return;
  }

  if (record.expiresAt > now) {
    // سباق نادر (سُحب بخطأ ترتيب) — أعد الجدولة
    await state.redis
      .multi()
      .zrem(inflightZSetKey(), member)
      .zadd(expiryZSetKey(), record.expiresAt, member)
      .exec()
      .catch(() => {});
    return;
  }

  // تحرير القفل إن كان ما زال قائماً (لا يعتبر إتماماً للمهمة)
  const lockMatches = await verifyLockToken(rideId, record);
  if (lockMatches) {
    await releaseOffer(rideId, record.driverId, record.token);
  }

  try {
    if (typeof state.onExpired === 'function') {
      await state.onExpired(rideId, record.driverId, record.token);
    }
    // المهمة مكتملة فقط الآن: علامة processed ثم إزالة عضو المعالجة
    await markRecordProcessed(rideId, record);
    await state.redis.zrem(inflightZSetKey(), member).catch(() => {});
  } catch (err) {
    console.error('[OfferLocks] expiry handler error (will retry after lease):', err.message);
    // تُترك المهمة في قائمة المعالجة — عقدها ينتهي فتُعاد المحاولة
  }
}

/**
 * معالجة انتهاء في وضع النسخة الواحدة (الذاكرة) — بنفس دلالات الاستعادة.
 */
async function processMemoryExpiry(rideId, now) {
  const state = getState();
  const record = await readPendingRecord(rideId);
  if (!record) return;
  if (record.processed) return;
  if (record.expiresAt > now) return;

  const lockMatches = verifyMemoryLockToken(rideId, record);
  if (lockMatches) {
    await releaseOffer(rideId, record.driverId, record.token);
  }

  try {
    if (typeof state.onExpired === 'function') {
      await state.onExpired(rideId, record.driverId, record.token);
    }
    await markRecordProcessed(rideId, record);
  } catch (err) {
    console.error('[OfferLocks] expiry handler error (memory mode, will retry):', err.message);
  }
}

async function markRecordProcessed(rideId, record) {
  const state = getState();
  if (state.redis && state.redisHealthy) {
    try {
      const value = JSON.stringify({
        d: record.driverId,
        t: record.token,
        expiresAt: record.expiresAt,
        p: true
      });
      // CAS بالـ token: إن استُبدل السجل بعرض أحدث أثناء المعالجة لا نكتب فوقه
      await state.redis.eval(
        MARK_PROCESSED_LUA,
        1,
        pendingKey(rideId),
        record.token,
        value,
        String(Math.ceil((record.expiresAt - Date.now() + 120000) / 1000))
      );
    } catch (err) {
      state.redisHealthy = false;
    }
  } else {
    const memory = state.memoryPending.get(Number(rideId));
    if (memory && memory.token === record.token) {
      memory.processed = true;
    }
  }
}

async function verifyLockToken(rideId, record) {
  const state = getState();
  try {
    const raw = await state.redis.get(rideKey(rideId));
    if (raw == null) return false;
    const parsed = parseValue(raw);
    return Boolean(parsed && parsed.token === record.token && parsed.driverId === record.driverId);
  } catch (err) {
    state.redisHealthy = false;
    return false;
  }
}

function verifyMemoryLockToken(rideId, record) {
  const state = getState();
  const lock = state.memoryRideLocks.get(Number(rideId));
  return Boolean(lock && lock.token === record.token && lock.driverId === record.driverId);
}

function registerExpiryHandler(fn) {
  const state = getState();
  state.onExpired = typeof fn === 'function' ? fn : null;
}

function startSweeper() {
  const state = getState();
  if (state.sweeperTimer) return;
  state.sweeperTimer = setInterval(() => {
    sweepExpiredOffers().catch(() => {});
  }, CONFIG.sweepIntervalMs);
  if (state.sweeperTimer.unref) state.sweeperTimer.unref();
}

function parseValue(value) {
  // القيم بصيغة JSON: قفل السائق { r: rideId, t: token } — قفل الرحلة { d: driverId, t: token }
  if (typeof value !== 'string') return null;
  try {
    const obj = JSON.parse(value);
    if (!obj || typeof obj.t !== 'string') return null;
    const d = Number(obj?.d);
    const r = Number(obj?.r);
    return {
      driverId: Number.isFinite(d) && d > 0 ? d : null,
      rideId: Number.isFinite(r) && r > 0 ? r : null,
      token: obj.t
    };
  } catch (err) {
    return null;
  }
}

function driverLockValue(rideId, token) {
  return JSON.stringify({ r: Number(rideId), t: token });
}
function rideLockValue(driverId, token) {
  return JSON.stringify({ d: Number(driverId), t: token });
}

/**
 * هل يمكن إنشاء عروض جديدة بأمان الآن؟
 * في الوضع الصارم (Redis مُهيأ) وانقطاع Redis → false (إيقاف مؤقت).
 */
function canOfferSafely() {
  const state = getState();
  if (!state.strictMode) return true; // نسخة واحدة: الذاكرة كافية
  return state.redisHealthy;
}

/**
 * حالة الوحدة الحالية (للتشخيص واتخاذ القرار في المتصلين).
 */
function getStatus() {
  const state = getState();
  return {
    mode: !state.strictMode ? 'memory-single-instance' : state.redisHealthy ? 'redis' : 'redis-down',
    strictMode: state.strictMode,
    redisHealthy: state.redisHealthy,
  };
}

/**
 * محاولة اكتساب قفلي العرض (سائق + رحلة) + تسجيل حالة العرض + جدولة انتهائه
 * — كلها في عملية Lua ذرية واحدة. لا يُرسل عرض أبداً قبل تسجيل حالته.
 * @returns {Promise<{ ok: boolean, reason?: string, token?: string }>}
 */
async function acquireOffer(rideId, driverId, ttlMs = CONFIG.offerTtlMs) {
  const state = getState();
  const now = Date.now();
  memoryCleanup(state, now);

  const token = makeToken();
  const expiresAt = now + CONFIG.expiryMs + CONFIG.deliveryMarginMs;

  if (state.redis && state.redisHealthy) {
    try {
      const pendVal = JSON.stringify({ d: Number(driverId), t: token, expiresAt });
      const result = await state.redis.eval(
        ACQUIRE_LUA,
        4,
        driverKey(driverId),
        rideKey(rideId),
        pendingKey(rideId),
        expiryZSetKey(),
        driverLockValue(rideId, token),
        rideLockValue(driverId, token),
        pendVal,
        memberFor(rideId, token),
        String(expiresAt),
        String(Math.ceil(ttlMs / 1000)),
        String(Math.ceil((expiresAt - now + 120000) / 1000))
      );
      if (result === 0) return { ok: true, token };
      if (result === 1) return { ok: false, reason: 'driver_has_pending_offer' };
      return { ok: false, reason: 'ride_already_offered' };
    } catch (err) {
      state.redisHealthy = false;
      // فشل الاتصال/الكتابة: الوضع الصارم يمنع العروض الجديدة (fail-closed)
      if (state.strictMode) {
        return { ok: false, reason: 'redis_unavailable' };
      }
      // بدون Redis مُهيأ أصلاً: ذاكرة العملية
    }
  } else if (state.strictMode) {
    // Redis مُهيأ لكنه منقطع حالياً
    return { ok: false, reason: 'redis_unavailable' };
  }

  // وضع النسخة الواحدة (بدون Redis مُهيأ)
  const driverLock = state.memoryDriverLocks.get(Number(driverId));
  if (driverLock && driverLock.expiresAt > now) {
    return { ok: false, reason: 'driver_has_pending_offer' };
  }
  const rideLock = state.memoryRideLocks.get(Number(rideId));
  if (rideLock && rideLock.expiresAt > now) {
    return { ok: false, reason: 'ride_already_offered' };
  }
  const lockExpiresAt = now + ttlMs;
  state.memoryDriverLocks.set(Number(driverId), { rideId: Number(rideId), token, expiresAt: lockExpiresAt });
  state.memoryRideLocks.set(Number(rideId), { driverId: Number(driverId), token, expiresAt: lockExpiresAt });
  writePendingRecordMemory(rideId, driverId, token, expiresAt);
  return { ok: true, token };
}

/**
 * تحرير قفلَي العرض بالـ token بعد القبول/الرفض/المهلة.
 * بدون token: يقرأ الـ token الحالي من القفل ويحرره فقط إذا تطابق السائق —
 * يستخدم لمسارات التنظيف على مستوى الرحلة (إلغاء/إعادة إسناد).
 */
async function releaseOffer(rideId, driverId, token) {
  const state = getState();
  const rid = Number(rideId);
  const did = Number(driverId);

  if (state.redis && state.redisHealthy) {
    try {
      let effectiveToken = token || null;
      if (!effectiveToken) {
        // قراءة قفل الرحلة الحالي واستخلاص السائق والـ token
        const raw = await state.redis.get(rideKey(rid));
        const parsed = parseValue(raw);
        if (parsed && parsed.driverId === did && parsed.token) {
          effectiveToken = parsed.token;
        }
      }
      if (effectiveToken) {
        await state.redis.eval(
          RELEASE_LUA,
          2,
          driverKey(did),
          rideKey(rid),
          driverLockValue(rid, effectiveToken),
          rideLockValue(did, effectiveToken)
        );
      }
    } catch (err) {
      state.redisHealthy = false;
    }
  }

  // الذاكرة (وضع النسخة الواحدة) — مع تحقق الـ token أيضاً
  const memoryRide = state.memoryRideLocks.get(rid);
  if (memoryRide) {
    const tokenMatches = !token || memoryRide.token === token;
    if (tokenMatches && memoryRide.driverId === did) {
      state.memoryRideLocks.delete(rid);
      const memoryDriver = state.memoryDriverLocks.get(did);
      if (memoryDriver && memoryDriver.rideId === rid) state.memoryDriverLocks.delete(did);
    }
  }
}

/**
 * تحرير قفل الرحلة (مسارات الإلغاء/التنظيف على مستوى الرحلة).
 * يقرأ السائق والـ token الحاليين من القفل ويحرر القفلين معاً.
 */
async function releaseOfferByRide(rideId) {
  const state = getState();
  const rid = Number(rideId);
  if (!Number.isFinite(rid) || rid <= 0) return;

  if (state.redis && state.redisHealthy) {
    try {
      const raw = await state.redis.get(rideKey(rid));
      if (raw != null) {
        const parsed = parseValue(raw);
        if (parsed && parsed.driverId && parsed.token) {
          await releaseOffer(rid, parsed.driverId, parsed.token);
          return;
        }
      }
      // لا قيمة — حذف مباشر للسلامة
      await state.redis.del(rideKey(rid));
    } catch (err) {
      state.redisHealthy = false;
    }
  }

  const memoryRide = state.memoryRideLocks.get(rid);
  if (memoryRide && Number.isFinite(memoryRide.driverId)) {
    state.memoryDriverLocks.delete(memoryRide.driverId);
  }
  state.memoryRideLocks.delete(rid);
  // تنظيف سجل العرض المعلق (مسارات الإلغاء على مستوى الرحلة)
  await removeOfferRecord(rid);
}

/**
 * هل للسائق عرض معلق حالياً؟
 */
async function hasPendingOfferForDriver(driverId) {
  const state = getState();
  const now = Date.now();
  memoryCleanup(state, now);
  const did = Number(driverId);

  if (state.redis && state.redisHealthy) {
    try {
      const value = await state.redis.get(driverKey(did));
      if (value != null) return true;
    } catch (err) {
      state.redisHealthy = false;
    }
  }
  const memory = state.memoryDriverLocks.get(did);
  return Boolean(memory && memory.expiresAt > now);
}

async function hasPendingOfferForRide(rideId) {
  const state = getState();
  const now = Date.now();
  memoryCleanup(state, now);
  const rid = Number(rideId);

  if (state.redis && state.redisHealthy) {
    try {
      const value = await state.redis.get(rideKey(rid));
      if (value != null) return true;
    } catch (err) {
      state.redisHealthy = false;
    }
  }
  const memory = state.memoryRideLocks.get(rid);
  return Boolean(memory && memory.expiresAt > now);
}

function getController() {
  return {
    init,
    acquireOffer,
    releaseOffer,
    releaseOfferByRide,
    hasPendingOfferForDriver,
    hasPendingOfferForRide,
    canOfferSafely,
    getStatus,
    checkPendingOffer,
    removeOfferRecord,
    registerExpiryHandler,
    getConfig: () => ({ ...CONFIG }),
  };
}

const g = global;
g.offerLocks = g.offerLocks || getController();

module.exports = g.offerLocks;
