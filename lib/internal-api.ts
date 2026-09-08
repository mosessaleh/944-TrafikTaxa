import { timingSafeEqual } from 'crypto';

const DEV_INTERNAL_KEY = 'dev-internal-key';

export function getInternalApiKey(): string {
  const key = process.env.INTERNAL_API_KEY;
  if (!key) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('INTERNAL_API_KEY is required in production');
    }
    return DEV_INTERNAL_KEY;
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
    const b = Buffer.from(DEV_INTERNAL_KEY);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
