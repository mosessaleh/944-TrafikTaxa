import { Redis } from 'ioredis';
import { LRUCache } from 'lru-cache';

let redisClient: Redis | null = null;

function getRedisUrl(): string | undefined {
  return process.env.REDIS_URL || undefined;
}

export function isRedisAvailable(): boolean {
  return !!getRedisUrl();
}

export async function initRedis(): Promise<Redis | null> {
  if (redisClient) return redisClient;

  const url = getRedisUrl();
  if (!url) {
    console.log('[Redis] REDIS_URL not configured — using in-memory fallback');
    return null;
  }

  try {
    redisClient = new Redis(url, {
      maxRetriesPerRequest: 2,
      // إعادة محاولة مستمرة بتراجع تدريجي حتى عودة Redis:
      // لا نتخلى عن Redis نهائياً بعد انقطاع مؤقت — عند العودة يستأنف
      // العميل الاتصال تلقائياً وتعود كل الميزات (جلسات WA/الأقفال...).
      retryStrategy(times) {
        return Math.min(times * 500, 5000);
      },
      lazyConnect: true,
      enableOfflineQueue: false,
    });

    redisClient.on('error', (err) => {
      console.error('[Redis] Connection error:', err.message);
    });

    redisClient.on('connect', () => {
      console.log('[Redis] Connected successfully');
    });

    try {
      await redisClient.connect();
    } catch (err: any) {
      // Redis غير متاح عند الإقلاع: يُترك العميل لإعادة المحاولة في الخلفية
      // (retryStrategy) — الميزات تعتمد على الذاكرة الاحتياطية مؤقتاً.
      console.error('[Redis] Initial connection failed — will retry in background:', err?.message);
    }
    console.log('[Redis] Client initialized (auto-reconnecting)');
    return redisClient;
  } catch (err) {
    console.error('[Redis] Failed to initialize:', err);
    redisClient?.disconnect();
    redisClient = null;
    return null;
  }
}

export function getRedis(): Redis | null {
  return redisClient;
}

export async function closeRedis(): Promise<void> {
  if (redisClient) {
    await redisClient.quit();
    redisClient = null;
  }
}

const MAX_SESSIONS = 10000;
const SESSION_TTL_MS = 30 * 60 * 1000;

export const memoryStore = new LRUCache<string, string>({
  max: MAX_SESSIONS,
  ttl: SESSION_TTL_MS,
  updateAgeOnGet: true,
  updateAgeOnHas: false,
});
