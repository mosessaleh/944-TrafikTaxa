// =============================================================================
// live-locations.js — وحدة إدارة المواقع الحية للسائقين
// -----------------------------------------------------------------------------
// الهدف:
//   - Redis (GEO + meta hash) كمصدر أساسي للمواقع الحية فور وصول تحديث GPS.
//   - MySQL فقط للحفظ الدوري (كل ~5 دقائق) وعند الأحداث المهمة.
//   - In-memory map كطبقة سريعة داخل العملية + كبديل آمن عند انقطاع Redis.
//
// ملاحظات التصميم:
//   - لا نستخدم مؤقتاً لكل سائق؛ بل ماسح مركزي واحد (sweeper) يوزع الكتابات.
//   - عند تعطل Redis نفشل بسرعة (enableOfflineQueue=false) ولا نغرق MySQL.
//   - عند عودة Redis نعيد مزامنة كل المواقع الحية دون استخدام مواقع قديمة.
// =============================================================================

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const CONFIG = {
  // الفاصل الزمني الأدنى بين حفظين متتاليين لنفس السائق في MySQL (مللي ثانية)
  flushIntervalMs: envNumber('LOCATION_FLUSH_INTERVAL_MS', 5 * 60 * 1000),
  // فترة عمل الماسح المركزي (مللي ثانية)
  sweepIntervalMs: envNumber('LOCATION_FLUSH_SWEEP_INTERVAL_MS', 30 * 1000),
  // أقصى عدد كتابات في الجولة الواحدة من الماسح (توزيع الدفعات)
  flushBatchSize: envNumber('LOCATION_FLUSH_BATCH_SIZE', 100),
  // بعد هذا العمر يعتبر الموقع قديماً ولا يُستخدم في الاختيار/التتبع
  freshMs: envNumber('LOCATION_FRESH_MS', 3 * 60 * 1000),
  // الحد الأقصى المقبول لانحراف ساعة الهاتف نحو المستقبل: طابع زمني أبعد
  // من ذلك يُرفض (يمنع موقعاً "حديثاً" مزيفاً يبقى شاباً مدة طويلة ويمنع
  // وصول التحديثات الأحدث فعلياً). قابل للتعديل.
  maxFutureSkewMs: envNumber('LOCATION_FUTURE_SKEW_MS', 5 * 60 * 1000),
  // فترة فحص صحة اتصال Redis (مللي ثانية)
  redisHealthCheckMs: envNumber('LOCATION_REDIS_HEALTH_CHECK_MS', 10 * 1000),
  // مفاتيح Redis
  geoKey: process.env.LOCATION_REDIS_GEO_KEY || 'driver:locations',
  metaKey: process.env.LOCATION_REDIS_META_KEY || 'driver:location:meta',
  // صلاحية سجل meta في Redis (يُحذف تلقائياً إن انقطع السائق دون disconnect)
  metaTtlSeconds: envNumber('LOCATION_REDIS_META_TTL_SEC', 24 * 60 * 60),
};

// -----------------------------------------------------------------------------
// الحالة المشتركة (عبر global لدعم الوصول من مسارات API داخل نفس العملية)
// -----------------------------------------------------------------------------
const GLOBAL_KEY = '__944trafik_live_locations__';

function getState() {
  const g = global;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      // driverId -> { lat, lng, ts, vehicleTypeId, car, currentRideId, driverInfo, lastFlushedAt }
      live: new Map(),
      stats: {
        startedAt: Date.now(),
        updatesAccepted: 0,
        updatesRejected: 0,
        staleOrdered: 0,
        redisWrites: 0,
        redisErrors: 0,
        mysqlLocationWrites: 0,
        mysqlFlushRuns: 0,
        mysqlFlushErrors: 0,
        forcedFlushes: 0,
        sweeperRuns: 0,
      },
      redis: null, // عميل Redis (ioredis)
      redisHealthy: false,
      redisHealthTimer: null,
      sweeperTimer: null,
      sweeperRunning: false,
      prisma: null,
      sweeping: false,
    };
  }
  return g[GLOBAL_KEY];
}

function isValidDriverId(driverId) {
  const id = Number(driverId);
  return Number.isFinite(id) && id > 0 && Math.floor(id) === id;
}

function isValidLocation(location) {
  if (!location || typeof location !== 'object') return false;
  const lat = Number(location.lat);
  const lng = Number(location.lng ?? location.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  // استبعاد إحداثيات "جزيرة العدم" (0,0) الناتجة عن أجهزة GPS معطوبة
  if (lat === 0 && lng === 0) return false;
  return { lat, lng };
}

function normalizeTs(ts, now = Date.now()) {
  const value = Number(ts);
  if (Number.isFinite(value) && value > 0) {
    // رفض الطوابع المستقبلية غير المنطقية (انحراف ساعة الهاتف)
    if (value > now + CONFIG.maxFutureSkewMs) return null;
    return value;
  }
  return now;
}

function isLocationFresh(ts, now = Date.now()) {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return false;
  // طابع مستقبلي لا يُعتبر "حديثاً" أبداً — يمنع بقاء موقع مزيف شاباً
  if (value > now) return false;
  return now - value <= CONFIG.freshMs;
}

// -----------------------------------------------------------------------------
// Redis
// -----------------------------------------------------------------------------
function setRedisClient(client) {
  const state = getState();
  state.redis = client;
  state.redisHealthy = !!client && (client.status === 'ready' || client.status === 'connect');
  startRedisHealthCheck();
}

async function writeToRedis(driverId, entry) {
  const state = getState();
  const redis = state.redis;
  if (!redis || !state.redisHealthy) return false;
  try {
    const meta = JSON.stringify({
      lat: entry.lat,
      lng: entry.lng,
      ts: entry.ts,
      vehicleTypeId: entry.vehicleTypeId ?? null,
    });
    await redis
      .multi()
      .geoadd(CONFIG.geoKey, entry.lng, entry.lat, String(driverId))
      .hset(CONFIG.metaKey, String(driverId), meta)
      .expire(CONFIG.metaKey, CONFIG.metaTtlSeconds)
      .exec();
    state.stats.redisWrites += 1;
    return true;
  } catch (err) {
    state.stats.redisErrors += 1;
    state.redisHealthy = false;
    return false;
  }
}

async function removeFromRedis(driverId) {
  const state = getState();
  const redis = state.redis;
  if (!redis || !state.redisHealthy) return;
  try {
    await redis
      .multi()
      .zrem(CONFIG.geoKey, String(driverId))
      .hdel(CONFIG.metaKey, String(driverId))
      .exec();
  } catch (err) {
    state.stats.redisErrors += 1;
    state.redisHealthy = false;
  }
}

async function readFromRedis(driverIds) {
  const state = getState();
  const redis = state.redis;
  const result = new Map();
  if (!redis || !state.redisHealthy || !driverIds || driverIds.length === 0) return result;
  try {
    const fields = driverIds.map((id) => String(id));
    const values = await redis.hmget(CONFIG.metaKey, ...fields);
    fields.forEach((field, index) => {
      const raw = values[index];
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        const lat = Number(parsed?.lat);
        const lng = Number(parsed?.lng);
        const ts = Number(parsed?.ts);
        if (
          Number.isFinite(lat) &&
          Number.isFinite(lng) &&
          Number.isFinite(ts) &&
          isLocationFresh(ts)
        ) {
          result.set(Number(field), {
            lat,
            lng,
            ts,
            vehicleTypeId: parsed?.vehicleTypeId ?? null,
          });
        }
      } catch {
        // تجاهل سجلات meta التالفة
      }
    });
  } catch (err) {
    state.stats.redisErrors += 1;
    state.redisHealthy = false;
  }
  return result;
}

async function resyncToRedis() {
  const state = getState();
  const redis = state.redis;
  if (!redis || !state.redisHealthy) return;
  try {
    const pipeline = redis.multi();
    for (const [driverId, entry] of state.live.entries()) {
      const meta = JSON.stringify({
        lat: entry.lat,
        lng: entry.lng,
        ts: entry.ts,
        vehicleTypeId: entry.vehicleTypeId ?? null,
      });
      pipeline.geoadd(CONFIG.geoKey, entry.lng, entry.lat, String(driverId));
      pipeline.hset(CONFIG.metaKey, String(driverId), meta);
    }
    pipeline.expire(CONFIG.metaKey, CONFIG.metaTtlSeconds);
    await pipeline.exec();
    state.stats.redisWrites += state.live.size;
  } catch (err) {
    state.stats.redisErrors += 1;
    state.redisHealthy = false;
  }
}

function startRedisHealthCheck() {
  const state = getState();
  if (state.redisHealthTimer) return;
  state.redisHealthTimer = setInterval(async () => {
    const redis = state.redis;
    if (!redis) return;
    const wasHealthy = state.redisHealthy;
    try {
      await redis.ping();
      if (!wasHealthy) {
        state.redisHealthy = true;
        await resyncToRedis();
        console.log('[LiveLocations] ✓ Redis connection restored — live locations re-synced');
      } else {
        state.redisHealthy = true;
      }
    } catch (err) {
      state.redisHealthy = false;
      // تسجيل انتقال الانقطاع مرة واحدة فقط (مراقبة دون ضجيج)
      if (wasHealthy) {
        console.warn('[LiveLocations] ⚠ Redis connection lost — live tracking continues via in-memory fallback; MySQL writes unaffected');
      }
    }
  }, CONFIG.redisHealthCheckMs);
  if (state.redisHealthTimer.unref) state.redisHealthTimer.unref();
}

// -----------------------------------------------------------------------------
// MySQL flush
// -----------------------------------------------------------------------------

// يكتب موقع السائق إلى MySQL (مركبة + سائق). يتحقق من نجاح العملية قبل
// تحديث lastFlushedAt حتى لا نفقد آخر موقع مهم عند خطأ مؤقت.
async function flushDriverLocation(driverId, options = {}) {
  const state = getState();
  const entry = state.live.get(Number(driverId));
  if (!entry || !state.prisma) return false;

  const now = Date.now();
  const force = Boolean(options?.force);
  if (!force && now - (entry.lastFlushedAt || 0) < CONFIG.flushIntervalMs) return false;

  let car = entry.car;
  if (!car) {
    try {
      const driver = await state.prisma.comDriver.findUnique({
        where: { id: Number(driverId) },
        select: { car: true },
      });
      car = driver?.car || null;
      entry.car = car;
    } catch (err) {
      state.stats.mysqlFlushErrors += 1;
      return false;
    }
  }

  try {
    const writes = [];
    if (car) {
      writes.push(
        state.prisma.comVehicles.updateMany({
          where: { regNumber: car },
          data: {
            lastLat: entry.lat,
            lastLon: entry.lng,
            lastLocationUpdate: new Date(entry.ts),
          },
        })
      );
    }
    writes.push(
      state.prisma.comDriver.update({
        where: { id: Number(driverId) },
        data: { lastLocation: [entry.lat, entry.lng] },
      })
    );
    await Promise.all(writes);
    entry.lastFlushedAt = now;
    state.stats.mysqlLocationWrites += 1;
    if (force) state.stats.forcedFlushes += 1;
    if (process.env.PERF_COUNTERS === '1') {
      console.log(`[LiveLocations] flushed driver=${driverId} force=${force} car=${car || '-'} lat=${entry.lat} lng=${entry.lng}`);
    }
    return true;
  } catch (err) {
    state.stats.mysqlFlushErrors += 1;
    if (process.env.PERF_COUNTERS === '1') {
      console.error(`[LiveLocations] flush FAILED driver=${driverId}:`, err.message);
    }
    return false;
  }
}

// الماسح المركزي: يوزع الكتابات على جولات صغيرة دون دفعات كبيرة دفعة واحدة.
async function flushDueDrivers() {
  const state = getState();
  if (state.sweeperRunning || !state.prisma) return 0;
  state.sweeperRunning = true;
  let flushed = 0;
  try {
    state.stats.sweeperRuns += 1;
    const now = Date.now();
    const due = [];
    for (const [driverId, entry] of state.live.entries()) {
      if (now - (entry.lastFlushedAt || 0) >= CONFIG.flushIntervalMs) {
        due.push({ driverId, lastFlushedAt: entry.lastFlushedAt || 0 });
      }
    }
    // الأقدم أولاً، وبحد أقصى flushBatchSize في الجولة
    due.sort((a, b) => a.lastFlushedAt - b.lastFlushedAt);
    const batch = due.slice(0, CONFIG.flushBatchSize);
    for (const item of batch) {
      const ok = await flushDriverLocation(item.driverId);
      if (ok) flushed += 1;
    }
    if (batch.length > 0) state.stats.mysqlFlushRuns += 1;
  } catch (err) {
    state.stats.mysqlFlushErrors += 1;
    console.error('[LiveLocations] Sweeper error:', err.message);
  } finally {
    state.sweeperRunning = false;
  }
  return flushed;
}

async function flushAllDrivers() {
  const state = getState();
  let flushed = 0;
  for (const driverId of Array.from(state.live.keys())) {
    const ok = await flushDriverLocation(driverId, { force: true });
    if (ok) flushed += 1;
  }
  return flushed;
}

// -----------------------------------------------------------------------------
// الواجهة العامة
// -----------------------------------------------------------------------------

/**
 * تهيئة الوحدة من الخادم.
 * @param {{ prisma: object, redisUrl?: string|null }} options
 */
function init(options = {}) {
  const state = getState();
  if (options.prisma) state.prisma = options.prisma;

  if (options.redisUrl && !state.redis) {
    try {
      const Redis = require('ioredis');
      const client = new Redis(options.redisUrl, {
        maxRetriesPerRequest: 2,
        enableOfflineQueue: false,
        lazyConnect: true,
      });
      client.on('error', (err) => {
        state.redisHealthy = false;
        state.stats.redisErrors += 1;
      });
      client
        .connect()
        .then(() => {
          state.redisHealthy = true;
        })
        .catch((err) => {
          state.redisHealthy = false;
          console.error('[LiveLocations] Redis init failed, using in-memory fallback:', err.message);
        });
      state.redis = client;
      startRedisHealthCheck();
    } catch (err) {
      console.error('[LiveLocations] Failed to create Redis client:', err.message);
    }
  }

  if (!state.sweeperTimer) {
    state.sweeperTimer = setInterval(() => {
      flushDueDrivers().catch((err) => {
        state.stats.mysqlFlushErrors += 1;
      });
    }, CONFIG.sweepIntervalMs);
    if (state.sweeperTimer.unref) state.sweeperTimer.unref();
  }

  return getController();
}

/**
 * تسجيل موقع حي جديد بعد التحقق من صحة الإحداثيات والهوية والترتيب الزمني.
 * @returns {{ accepted: boolean, reason?: string }}
 */
async function recordLiveLocation(driverId, location, extra = {}) {
  const state = getState();
  if (!isValidDriverId(driverId)) {
    state.stats.updatesRejected += 1;
    return { accepted: false, reason: 'invalid_driver_id' };
  }
  const parsed = isValidLocation(location);
  if (!parsed) {
    state.stats.updatesRejected += 1;
    return { accepted: false, reason: 'invalid_location' };
  }

  const id = Number(driverId);
  const ts = normalizeTs(extra?.ts, Date.now());
  if (ts === null) {
    state.stats.updatesRejected += 1;
    return { accepted: false, reason: 'future_timestamp' };
  }

  // تجاهل التحديثات المتأخرة (ترتيب غير صحيح) حتى لا نرجع بالموقع للخلف
  const existing = state.live.get(id);
  if (existing && ts < existing.ts) {
    state.stats.staleOrdered += 1;
    return { accepted: false, reason: 'out_of_order' };
  }

  const entry = {
    lat: parsed.lat,
    lng: parsed.lng,
    ts,
    vehicleTypeId: extra?.vehicleTypeId ?? existing?.vehicleTypeId ?? null,
    car: extra?.car ?? existing?.car ?? null,
    currentRideId: extra?.currentRideId ?? existing?.currentRideId ?? null,
    driverInfo: extra?.driverInfo ?? existing?.driverInfo ?? null,
    lastFlushedAt: existing?.lastFlushedAt || 0,
  };
  state.live.set(id, entry);
  state.stats.updatesAccepted += 1;

  // كتابة Redis بشكل غير معطّل لمسار المعالجة
  writeToRedis(id, entry).catch(() => {});
  return { accepted: true };
}

/**
 * جلب موقع حي واحد (ذاكرة العملية أولاً، ثم Redis، دون MySQL هنا).
 */
async function getLiveLocation(driverId) {
  const state = getState();
  const id = Number(driverId);
  if (!isValidDriverId(id)) return null;
  const entry = state.live.get(id);
  if (entry && isLocationFresh(entry.ts)) {
    return { lat: entry.lat, lng: entry.lng, ts: entry.ts, source: 'memory' };
  }
  const fromRedis = await readFromRedis([id]);
  const redisEntry = fromRedis.get(id);
  if (redisEntry) return { ...redisEntry, source: 'redis' };
  return null;
}

/**
 * جلب مواقع حية لعدة سائقين (ذاكرة العملية + Redis معاً، مع فلترة القديم).
 */
async function getLiveLocations(driverIds) {
  const state = getState();
  const result = new Map();
  if (!Array.isArray(driverIds) || driverIds.length === 0) return result;

  const missing = [];
  for (const rawId of driverIds) {
    const id = Number(rawId);
    if (!isValidDriverId(id)) continue;
    const entry = state.live.get(id);
    if (entry && isLocationFresh(entry.ts)) {
      result.set(id, { lat: entry.lat, lng: entry.lng, ts: entry.ts, source: 'memory' });
    } else {
      missing.push(id);
    }
  }

  const fromRedis = await readFromRedis(missing);
  for (const [id, entry] of fromRedis.entries()) {
    result.set(id, { ...entry, source: 'redis' });
  }
  return result;
}

/**
 * تحديث سياق السائق (السيارة، الرحلة الحالية، معلومات العرض)
 * دون تغيير الإحداثيات. يستخدمه الخادم عند join وعند تحديث الحالة.
 */
function setDriverContext(driverId, context = {}) {
  const state = getState();
  const id = Number(driverId);
  if (!isValidDriverId(id)) return;
  const existing = state.live.get(id);
  if (!existing) return; // لا ننشئ موقعاً بدون إحداثيات
  if (context.car !== undefined) existing.car = context.car;
  if (context.currentRideId !== undefined) existing.currentRideId = context.currentRideId;
  if (context.vehicleTypeId !== undefined) existing.vehicleTypeId = context.vehicleTypeId;
  if (context.driverInfo !== undefined) existing.driverInfo = context.driverInfo;
}

/**
 * إنهاء تتبع سائق (انقطاع/تسجيل خروج): حفظ فوري + إزالة من Redis والذاكرة.
 */
async function markDriverOffline(driverId) {
  const state = getState();
  const id = Number(driverId);
  if (!isValidDriverId(id)) return false;
  await flushDriverLocation(id, { force: true });
  state.live.delete(id);
  await removeFromRedis(id);
  return true;
}

function getStats() {
  const state = getState();
  return {
    ...state.stats,
    liveCount: state.live.size,
    redisHealthy: state.redisHealthy,
    redisConnected: !!state.redis,
    config: { ...CONFIG },
  };
}

function getController() {
  return {
    init,
    recordLiveLocation,
    getLiveLocation,
    getLiveLocations,
    setDriverContext,
    flushDriverLocation,
    flushDueDrivers,
    flushAllDrivers,
    markDriverOffline,
    isLocationFresh,
    getStats,
    getConfig: () => ({ ...CONFIG }),
  };
}

// كشف الوحدة عبر global حتى تستخدمها مسارات API في نفس العملية
const g = global;
g.liveLocations = g.liveLocations || getController();

module.exports = g.liveLocations;
