import { timingSafeEqual, createHash } from 'crypto';

/**
 * مفتاح التطوير مُشتق من AUTH_SECRET (SHA-256) — غير قابل للتخمين من خارج
 * الخادم وثابت بين عمليات الإقلاع، فلا يمكن انتحال أي مستخدم عبر
 * /api/bookings/whatsapp بمفتاح معلوم للعموم.
 */
function getDevInternalKey(): string {
  const secret = process.env.AUTH_SECRET || process.env.JWT_SECRET || 'dev-insecure-secret';
  return `dev-${createHash('sha256').update(secret).digest('hex').slice(0, 24)}`;
}

export function getInternalApiKey(): string {
  const key = process.env.INTERNAL_API_KEY;
  if (!key) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('INTERNAL_API_KEY is required in production');
    }
    return getDevInternalKey();
  }
  return key;
}

export function isInternalApiKeyValid(provided: string | null | undefined): boolean {
  const expected = process.env.INTERNAL_API_KEY;
  if (!expected) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('INTERNAL_API_KEY is required in production');
    }
    if (!provided) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(getDevInternalKey());
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
