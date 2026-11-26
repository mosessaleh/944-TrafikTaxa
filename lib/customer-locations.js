// =============================================================================
// customer-locations.js — وحدة المواقع الحية للعميل أثناء مرحلة التقاط العميل
// -----------------------------------------------------------------------------
// الهدف:
//   - إتاحة موقع العميل الفعلي للسائق عندما يكون في طريقه لالتقاطه
//     (DISPATCHED / ONGOING) حتى يعرف مكان العميل الصحيح إذا أخطأ العميل
//     بتحديد نقطة الانطلاق على الخريطة.
//   - Redis فقط (SET مع TTL قصير) — لا يُكتب موقع العميل في MySQL أبداً.
//   - ذاكرة العملية كطبقة احتياطية سريعة عند غياب Redis.
//   - انتهاء صلاحية تلقائي: ينتهي المفتاح ذاتياً بعد TTL ولا يبقى أثر.
// =============================================================================

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const CONFIG = {
  // مدة بقاء موقع العميل في Redis قبل الحذف التلقائي (ثوانٍ)
  ttlSeconds: envNumber('CUSTOMER_LOCATION_TTL_SEC', 30 * 60),
  // بعد هذا العمر يعتبر الموقع قديماً ولا يُعرض للسائق
  freshMs: envNumber('CUSTOMER_LOCATION_FRESH_MS', 3 * 60 * 1000),
  // الحد الأقصى المقبول لانحراف ساعة الهاتف نحو المستقبل
  maxFutureSkewMs: envNumber('LOCATION_FUTURE_SKEW_MS', 5 * 60 * 1000),
  keyPrefix: 'customer:location:',
};

const GLOBAL_KEY = '__944trafik_customer_locations__';

// فاصل فحص الصحة الكسول (ms) — لا ping إطلاقاً في الحالة السليمة؛
// فقط عند فقدان الصحة يُرسل ping واحد كل HEALTH_CHECK_MS (عبء شبه صفري).
const HEALTH_CHECK_MS = 30 * 1000;

function getState() {
  const g = global;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      mem: new Map(), // rideId -> { lat, lng, ts, userId }
      redis: null,
      redisHealthy: false,
      healthTimer: null,
      stats: {
        writes: 0,
        reads: 0,
        deletes: 0,
        redisErrors: 0,
      },
    };
  }
  return g[GLOBAL_KEY];
}

function isValidRideId(rideId) {
  const id = Number(rideId);
  return Number.isFinite(id) && id > 0 && Math.floor(id) === id;
}

function isValidLocation(location) {
  if (!location || typeof location !== 'object') return null;
  const lat = Number(location.lat);
  const lng = Number(location.lng ?? location.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

function normalizeTs(ts, now = Date.now()) {
  const value = Number(ts);
  if (Number.isFinite(value) && value > 0) {
    if (value > now + CONFIG.maxFutureSkewMs) return null;
    return value;
  }
  return now;
}

function isLocationFresh(ts, now = Date.now()) {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return false;
  if (value > now) return false;
  return now - value <= CONFIG.freshMs;
}

// -----------------------------------------------------------------------------
// Redis
// -----------------------------------------------------------------------------
async function writeToRedis(rideId, payload) {
  const state = getState();
  const redis = state.redis;
  if (!redis || !state.redisHealthy) return false;
  try {
    await redis.set(CONFIG.keyPrefix + rideId, payload, 'EX', CONFIG.ttlSeconds);
    return true;
  } catch (err) {
    state.stats.redisErrors += 1;
    state.redisHealthy = false;
    return false;
  }
}

async function readFromRedis(rideId) {
  const state = getState();
  const redis = state.redis;
  if (!redis || !state.redisHealthy) return null;
  try {
    return await redis.get(CONFIG.keyPrefix + rideId);
  } catch (err) {
    state.stats.redisErrors += 1;
    state.redisHealthy = false;
    return null;
  }
}

async function removeFromRedis(rideId) {
  const state = getState();
  const redis = state.redis;
  if (!redis || !state.redisHealthy) return;
  try {
    await redis.del(CONFIG.keyPrefix + rideId);
  } catch (err) {
    state.stats.redisErrors += 1;
    state.redisHealthy = false;
  }
}

// -----------------------------------------------------------------------------
// الواجهة العامة
// -----------------------------------------------------------------------------

function init(options = {}) {
  const state = getState();

  if (options.redisUrl && !state.redis) {
    try {
      const Redis = require('ioredis');
      const client = new Redis(options.redisUrl, {
        maxRetriesPerSecond: 20,
        maxRetriesPerRequest: 2,
        enableOfflineQueue: false,
        lazyConnect: true,
      });
      client.on('error', () => {
        state.redisHealthy = false;
        state.stats.redisErrors += 1;
      });
      // إعادة تعليم الصحة فور عودة الاتصال + إعادة مزامنة سجل الذاكرة
      client.on('ready', () => {
        state.redisHealthy = true;
        resyncToRedis().catch(() => {});
      });
      client
        .connect()
        .then(() => {
          state.redisHealthy = true;
        })
        .catch((err) => {
          state.redisHealthy = false;
          console.error('[CustomerLocations] Redis init failed, using in-memory fallback:', err.message);
        });
      state.redis = client;
      startHealthCheck();
    } catch (err) {
      console.error('[CustomerLocations] Failed to create Redis client:', err.message);
    }
  }

  return getController();
}

// فحص كسول: لا يعمل إطلاقاً إلا بعد فقدان الصحة — ping واحد كل 30 ثانية
// حتى التعافي (حدث ready يعيد التعليم فوراً في معظم الحالات).
function startHealthCheck() {
  const state = getState();
  if (state.healthTimer) return;
  state.healthTimer = setInterval(async () => {
    const redis = state.redis;
    if (!redis || state.redisHealthy) return; // صفر عبء في الحالة الطبيعية
    try {
      await redis.ping();
      state.redisHealthy = true;
      console.log('[CustomerLocations] ✓ Redis connection restored');
      await resyncToRedis();
    } catch {
      // يبقى false — إعادة المحاولة في الدورة التالية
    }
  }, HEALTH_CHECK_MS);
  if (state.healthTimer.unref) state.healthTimer.unref();
}

// إعادة مزامنة سجل الذاكرة إلى Redis عند التعافي (دفعة واحدة، حدث نادر):
// SET NX مع TTL المتبقي — لا يكتب فوق حالة أحدث من نسخة أخرى.
async function resyncToRedis() {
  const state = getState();
  const redis = state.redis;
  if (!redis || !state.redisHealthy || state.mem.size === 0) return;
  const now = Date.now();
  const pipeline = redis.pipeline();
  let count = 0;
  for (const [rideId, entry] of state.mem) {
    const ageMs = now - entry.ts;
    if (ageMs >= CONFIG.ttlSeconds * 1000) continue;
    const ttl = Math.max(1, Math.ceil((CONFIG.ttlSeconds * 1000 - ageMs) / 1000));
    const payload = JSON.stringify({ lat: entry.lat, lng: entry.lng, ts: entry.ts, userId: entry.userId });
    pipeline.set(CONFIG.keyPrefix + rideId, payload, 'EX', ttl, 'NX');
    count += 1;
    if (count % 500 === 0) {
      await pipeline.exec().catch(() => {});
    }
  }
  await pipeline.exec().catch(() => {});
}

async function recordCustomerLocation(rideId, location, extra = {}) {
  const state = getState();
  if (!isValidRideId(rideId)) {
    return { accepted: false, reason: 'invalid_ride_id' };
  }
  const parsed = isValidLocation(location);
  if (!parsed) {
    return { accepted: false, reason: 'invalid_location' };
  }
  const ts = normalizeTs(extra?.ts, Date.now());
  if (ts === null) {
    return { accepted: false, reason: 'future_timestamp' };
  }

  const id = Number(rideId);
  const entry = {
    lat: parsed.lat,
    lng: parsed.lng,
    ts,
    userId: extra?.userId ?? null,
  };

  state.mem.set(id, entry);
  state.stats.writes += 1;

  const payload = JSON.stringify(entry);
  writeToRedis(id, payload).catch(() => {});

  return { accepted: true, lat: entry.lat, lng: entry.lng, ts: entry.ts };
}

async function getCustomerLocation(rideId) {
  const state = getState();
  const id = Number(rideId);
  if (!isValidRideId(id)) return null;

  const memEntry = state.mem.get(id);
  if (memEntry && isLocationFresh(memEntry.ts)) {
    return { lat: memEntry.lat, lng: memEntry.lng, ts: memEntry.ts, source: 'memory' };
  }
  if (memEntry) state.mem.delete(id);

  const raw = await readFromRedis(id);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const lat = Number(parsed?.lat);
    const lng = Number(parsed?.lng);
    const ts = Number(parsed?.ts);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Number.isFinite(ts) && isLocationFresh(ts)) {
      return { lat, lng, ts, source: 'redis' };
    }
  } catch {
    // تجاهل سجلات تالفة
  }
  return null;
}

async function deleteCustomerLocation(rideId) {
  const state = getState();
  const id = Number(rideId);
  if (!isValidRideId(id)) return false;
  state.mem.delete(id);
  state.stats.deletes += 1;
  await removeFromRedis(id);
  return true;
}

function getStats() {
  const state = getState();
  return {
    ...state.stats,
    memCount: state.mem.size,
    redisConnected: !!state.redis,
    redisHealthy: state.redisHealthy,
    config: { ...CONFIG },
  };
}

function getController() {
  return {
    init,
    recordCustomerLocation,
    getCustomerLocation,
    deleteCustomerLocation,
    isLocationFresh,
    getStats,
    getConfig: () => ({ ...CONFIG }),
  };
}

const g = global;
g.customerLocations = g.customerLocations || getController();

module.exports = g.customerLocations;
