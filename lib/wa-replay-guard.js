// =============================================================================
// wa-replay-guard.js — حماية إعادة إرسال رسائل WhatsApp Webhook
// -----------------------------------------------------------------------------
// Meta لا ترسل ترويسة طابع زمني، والتوقيع (X-Hub-Signature-256) لا يمنع
// إعادة الإرسال بعد إعادة تشغيل الخادم. هذا الحارس يعلّم كل معرّف رسالة
// عولج بنجاح:
//   - Redis (SET NX EX 24h) عند توفره — يبقى عبر عمليات الإقلاع والنسخ.
//   - ذاكرة العملية كاحتياط عند غياب Redis (نفس سلوك الوحدات الأخرى).
// checkAndMark(msgId) → true إذا كانت الرسالة مكررة (سبق معالجتها).
// =============================================================================

const KEY_PREFIX = 'wa:msg:';
const TTL_SECONDS = 24 * 60 * 60;
const MEM_MAX = 5000;
// فاصل فحص الصحة الكسول — لا ping في الحالة السليمة إطلاقاً
const HEALTH_CHECK_MS = 30 * 1000;
const GLOBAL_KEY = '__944trafik_wa_replay_guard__';

function getState() {
  const g = global;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      mem: new Map(), // msgId -> ts
      redis: null,
      redisHealthy: false,
      healthTimer: null,
    };
  }
  return g[GLOBAL_KEY];
}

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
          console.error('[WaReplayGuard] Redis init failed, using in-memory fallback:', err.message);
        });
      state.redis = client;
      startHealthCheck();
    } catch (err) {
      console.error('[WaReplayGuard] Failed to create Redis client:', err.message);
    }
  }

  return getGuard();
}

// فحص كسول: يعمل فقط بعد فقدان الصحة — ping واحد كل 30 ثانية حتى التعافي.
function startHealthCheck() {
  const state = getState();
  if (state.healthTimer) return;
  state.healthTimer = setInterval(async () => {
    const redis = state.redis;
    if (!redis || state.redisHealthy) return; // صفر عبء في الحالة الطبيعية
    try {
      await redis.ping();
      state.redisHealthy = true;
      console.log('[WaReplayGuard] ✓ Redis connection restored');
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
  for (const [id, ts] of state.mem) {
    const ageMs = now - ts;
    if (ageMs >= TTL_SECONDS * 1000) continue;
    const ttl = Math.max(1, Math.ceil((TTL_SECONDS * 1000 - ageMs) / 1000));
    pipeline.set(KEY_PREFIX + id, String(ts), 'EX', ttl, 'NX');
    count += 1;
    if (count % 500 === 0) {
      await pipeline.exec().catch(() => {});
    }
  }
  await pipeline.exec().catch(() => {});
}

/**
 * يعيد true إذا كان معرّف الرسالة معالجاً سابقاً (إعادة إرسال — يجب تجاهلها).
 * وإلا يعلّم الرسالة كمعالجة ويعيد false.
 */
async function checkAndMark(msgId) {
  if (!msgId || typeof msgId !== 'string') return false;
  const id = msgId.trim();
  if (!id || id.length > 128) return false;

  const state = getState();
  const now = Date.now();

  // ذاكرة العملية — الخط الأول (تعمل دائماً)
  if (state.mem.has(id)) return true;
  if (state.mem.size >= MEM_MAX) {
    // إخلاء النصف الأقدم فقط — لا مسح كامل يفتح نافذة إعادة إرسال
    // (عملية O(n log n) نادرة: مرة واحدة لكل 5000 رسالة جديدة)
    const sorted = Array.from(state.mem.entries()).sort((a, b) => a[1] - b[1]);
    const expiredCount = sorted.filter(([, ts]) => now - ts > TTL_SECONDS * 1000).length;
    const removeCount = Math.max(Math.floor(sorted.length / 2), expiredCount);
    for (let i = 0; i < removeCount && i < sorted.length; i++) {
      state.mem.delete(sorted[i][0]);
    }
  }
  state.mem.set(id, now);

  // Redis — دائم عبر الإقلاع والنسخ (best effort)
  if (state.redis && state.redisHealthy) {
    try {
      const result = await state.redis.set(KEY_PREFIX + id, String(now), 'EX', TTL_SECONDS, 'NX');
      if (result === null) {
        // المفتاح موجود مسبقاً: رسالة عولجت في عملية أخرى أو قبل إعادة تشغيل
        return true;
      }
    } catch (err) {
      state.redisHealthy = false;
    }
  }

  return false;
}

function getGuard() {
  return { init, checkAndMark };
}

const g = global;
g.waReplayGuard = g.waReplayGuard || getGuard();

module.exports = g.waReplayGuard;
