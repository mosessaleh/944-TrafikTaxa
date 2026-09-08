import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';

export function ensureDevelopmentOnly() {
  // Allow ONLY explicit local development. Any other value (production,
  // test, undefined) is blocked. Never enable dev routes in a deployed build.
  if (process.env.NODE_ENV === 'development' && process.env.VERCEL_ENV !== 'production') {
    return null;
  }

  return NextResponse.json({ ok: false, error: 'Not available' }, { status: 404 });
}

export function isDevTokenValid(token: unknown): boolean {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected || typeof token !== 'string') return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
