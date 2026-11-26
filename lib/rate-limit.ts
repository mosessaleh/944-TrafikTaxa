import { LRUCache } from 'lru-cache';

// Very simple in-memory rate limiter (per-process). For production, back with Redis.
// TODO: For multi-instance production deployments, migrate to Redis-based rate limiting
// Current in-memory LRU cache works for single-instance deployments only.
// Usage: await limitOrThrow(key, { points:5, durationSec:60 })

type Opts = { points: number; durationSec: number };

const buckets = new LRUCache<string, { count: number; resetAt: number }>({ max: 5000 });

export async function limitOrThrow(key: string, opts: Opts){
  const now = Date.now();
  const cur = buckets.get(key);
  if (!cur || now >= cur.resetAt){
    buckets.set(key, { count: 1, resetAt: now + opts.durationSec * 1000 });
    return;
  }
  if (cur.count >= opts.points){
    const retryAfter = Math.max(1, Math.ceil((cur.resetAt - now)/1000));
    const err: any = new Error('Too many requests');
    err.status = 429; err.retryAfter = retryAfter;
    throw err;
  }
  cur.count += 1; buckets.set(key, cur);
}

export function clientIpKey(req: Request) {
  // سلسلة البروكسيات: كل بروكسي موثوق يُلحق IP العميل في نهاية القائمة —
  // لذلك نأخذ آخر قيمة وليس الأولى (الأولى قد تكون مزورة من العميل مباشرة).
  // في بيئة التطوير دون بروكسي موثوق يبقى حدّ الـIP مجرد خط دفاع أول،
  // والحماية الحاسمة للخدمات المدفوعة هي السقف العام (global cap) في
  // واجهة المسارات — لا يمكن تجاوزه بتدوير عناوين IP.
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  const cf = req.headers.get('cf-connecting-ip');
  if (cf) return cf.trim();
  return 'local';
}

// Rate limiting for CSRF token requests and failed validations
export async function limitCSRFAttempts(key: string) {
  // Allow 10 CSRF token requests per minute per IP
  await limitOrThrow(`csrf:${key}`, { points: 10, durationSec: 60 });
}

export async function limitCSRFValidationFailures(key: string) {
  // Allow only 5 CSRF validation failures per 15 minutes per IP
  await limitOrThrow(`csrf-fail:${key}`, { points: 5, durationSec: 900 });
}
