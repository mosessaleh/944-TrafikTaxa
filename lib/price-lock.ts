// =============================================================================
// price-lock.ts — قفل سعر معروض بصلاحية زمنية محددة
// -----------------------------------------------------------------------------
// عند عرض السعر للعميل (quote/واتسآب) يوقّع الخادم عرضاً يشمل: المسافة/المدة/
// السعر/نوع المركبة/نوع الحجز/العناوين المطابقة/الإحداثيات المتحقق منها —
// بتوقيع HMAC لا يستطيع العميل تزويره.
// عند تأكيد الحجز خلال الصلاحية (افتراضياً 5 دقائق) تُعتمد قيم العرض كما هي
// دون إعادة استدعاء محركات المسافة/التسعير (توفير استدعاءات Google المدفوعة
// في ساعات الذروة). بعد انتهاء الصلاحية أو أي عدم تطابق → يُحسب من جديد.
// =============================================================================

import { createHmac, timingSafeEqual } from 'crypto';
import { getAuthSecret } from '@/lib/auth';

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const PRICE_LOCK_TTL_SEC = envNumber('PRICE_LOCK_TTL_SEC', 300);
const MAX_TOKEN_LENGTH = 4000;

export interface PriceQuotePayload {
  distanceKm: number;
  durationMin: number;
  price: number;
  vehicleTypeId: number;
  isScheduled: boolean;
  pickupTime: string; // ISO
  pickupAddress: string;
  dropoffAddress: string;
  stopAddress?: string | null;
  pickupLat: number;
  pickupLon: number;
  dropoffLat: number;
  dropoffLon: number;
  stopLat?: number | null;
  stopLon?: number | null;
  issuedAt: number;
  expiresAt: number;
}

export function signPriceQuote(payload: Omit<PriceQuotePayload, 'issuedAt' | 'expiresAt'>): string {
  const issuedAt = Date.now();
  const full: PriceQuotePayload = {
    ...payload,
    issuedAt,
    expiresAt: issuedAt + PRICE_LOCK_TTL_SEC * 1000,
  };
  const payloadB64 = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = createHmac('sha256', getAuthSecret()).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function verifyPriceQuote(token: string | null | undefined): PriceQuotePayload | null {
  if (!token || typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', getAuthSecret()).update(payloadB64).digest('base64url');
  if (!safeEqual(sig, expected)) return null;

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as PriceQuotePayload;
    const now = Date.now();
    if (!Number.isFinite(payload.issuedAt) || !Number.isFinite(payload.expiresAt)) return null;
    if (payload.issuedAt > now + 60_000) return null; // مستقبل مريب
    if (payload.expiresAt < now) return null; // منتهي
    if (!Number.isFinite(payload.price) || payload.price <= 0) return null;
    if (!Number.isFinite(payload.distanceKm) || payload.distanceKm < 0) return null;
    if (!Number.isFinite(payload.durationMin) || payload.durationMin < 0) return null;
    if (!Number.isFinite(payload.vehicleTypeId)) return null;
    // الإحداثيات الموقّعة تُستخدم مباشرة كمواقع الرحلة — تحقق نطاقاتها
    const coords = [
      payload.pickupLat, payload.pickupLon, payload.dropoffLat, payload.dropoffLon,
      payload.stopLat, payload.stopLon
    ];
    for (const c of coords) {
      if (c == null) continue;
      if (!Number.isFinite(c)) return null;
    }
    if (Math.abs(payload.pickupLat) > 90 || Math.abs(payload.dropoffLat) > 90) return null;
    if (Math.abs(payload.pickupLon) > 180 || Math.abs(payload.dropoffLon) > 180) return null;
    return payload;
  } catch {
    return null;
  }
}

export function normalizeAddressForMatch(value: string | null | undefined): string {
  return (value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}
