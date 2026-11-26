import { NextResponse } from 'next/server';
import { z } from 'zod';
import { safeEstimateDistance, safeEstimateDistanceFinal, resolveVerifiedLocation } from '@/lib/geocode-safe';
import { computePriceWithDetails } from '@/lib/price';
import { clientIpKey, limitOrThrow } from '@/lib/rate-limit';
import { prisma } from '@/lib/db';
import { signPriceQuote, PRICE_LOCK_TTL_SEC } from '@/lib/price-lock';

const Schema = z.object({
  pickupAddress: z.string().min(1),
  dropoffAddress: z.string().min(1),
  stopAddress: z.string().trim().min(1).optional().nullable(),
  when: z.string().min(1),
  passengers: z.union([z.number().int(), z.string()]).optional(),
  pickupLat: z.number().optional().nullable(),
  pickupLon: z.number().optional().nullable(),
  stopLat: z.number().optional().nullable(),
  stopLon: z.number().optional().nullable(),
  dropoffLat: z.number().optional().nullable(),
  dropoffLon: z.number().optional().nullable(),
  // نوع المركبة إلزامي: quote بلا مضاعف مركبة يُظهر سعراً لا يطابق الحجز
  // (الحجز يفرضه دائماً) — منع تضليل العميل بسعر قاعدة بلا نوع السيارة.
  vehicleTypeId: z.number().int(),
  scheduled: z.boolean().optional()
});

function normalizeBooleanFlag(value: unknown, fallback = true) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
}

export async function POST(req: Request){
  try{ await limitOrThrow('quote:'+clientIpKey(req), { points: 8, durationSec: 60 }); }
  catch(e:any){ return NextResponse.json({ ok:false, error:'Too many requests, try again later.' }, { status: e?.status||429 }); }

  try{
    const parsed = Schema.parse(await req.json());
    const hasStop = Boolean(parsed.stopAddress);

    // Same routing engine as booking creation so the displayed price
    // always matches the charged price (peak hours include live traffic).
    const at = new Date(parsed.when);

    // مواقع مُتحقق منها: إحداثيات العميل تُقبل فقط إذا كانت متسقة مع
    // ترميز العنوان الخادمي — منع خفض السعر بإحداثيات مزيفة.
    const pickupLoc = await resolveVerifiedLocation({
      address: parsed.pickupAddress,
      lat: parsed.pickupLat ?? null,
      lon: parsed.pickupLon ?? null
    });
    const dropoffLoc = await resolveVerifiedLocation({
      address: parsed.dropoffAddress,
      lat: parsed.dropoffLat ?? null,
      lon: parsed.dropoffLon ?? null
    });
    const stopLoc = hasStop
      ? await resolveVerifiedLocation({
          address: parsed.stopAddress as string,
          lat: parsed.stopLat ?? null,
          lon: parsed.stopLon ?? null
        })
      : null;

    const legs = hasStop
      ? [
          { a: { address: parsed.pickupAddress, lat: pickupLoc.lat, lon: pickupLoc.lon }, b: { address: parsed.stopAddress as string, lat: stopLoc!.lat, lon: stopLoc!.lon } },
          { a: { address: parsed.stopAddress as string, lat: stopLoc!.lat, lon: stopLoc!.lon }, b: { address: parsed.dropoffAddress, lat: dropoffLoc.lat, lon: dropoffLoc.lon } }
        ]
      : [
          { a: { address: parsed.pickupAddress, lat: pickupLoc.lat, lon: pickupLoc.lon }, b: { address: parsed.dropoffAddress, lat: dropoffLoc.lat, lon: dropoffLoc.lon } }
        ];

    // Final estimate (same engine as booking creation)
    let distanceKm = 0;
    let durationMin = 0;
    for (const leg of legs) {
      const r = await safeEstimateDistanceFinal(leg.a, leg.b, at);
      distanceKm += r.distanceKm;
      durationMin += r.durationMin;
    }

    // Base estimate WITHOUT traffic (OSRM) — for the price breakdown
    let baseDistanceKm = 0;
    let baseDurationMin = 0;
    for (const leg of legs) {
      const r = await safeEstimateDistance(leg.a, leg.b, at);
      baseDistanceKm += r.distanceKm;
      baseDurationMin += r.durationMin;
    }
    const isScheduled = Boolean(parsed.scheduled);

    // SAFE: static query, no user input
    const bookingModeRows = await prisma.$queryRawUnsafe<Array<{ allowImmediateBooking?: unknown; allowScheduledBooking?: unknown }>>(
      'SELECT `allowImmediateBooking`, `allowScheduledBooking` FROM `Settings` WHERE `id` = 1 LIMIT 1'
    ).catch(() => []);

    const bookingMode = Array.isArray(bookingModeRows) && bookingModeRows.length > 0
      ? bookingModeRows[0]
      : null;

    const allowImmediateBooking = normalizeBooleanFlag(bookingMode?.allowImmediateBooking, true);
    const allowScheduledBooking = normalizeBooleanFlag(bookingMode?.allowScheduledBooking, true);

    if (!isScheduled && !allowImmediateBooking) {
      return NextResponse.json({
        ok: false,
        error: 'Immediate booking is currently disabled by admin'
      }, { status: 403 });
    }

    if (isScheduled && !allowScheduledBooking) {
      return NextResponse.json({
        ok: false,
        error: 'Scheduled booking is currently disabled by admin'
      }, { status: 403 });
    }

    const priceDetails = await computePriceWithDetails(distanceKm, durationMin, at, parsed.vehicleTypeId, { isScheduled });
    const basePriceDetails = await computePriceWithDetails(baseDistanceKm, baseDurationMin, at, parsed.vehicleTypeId, { isScheduled });

    if (isScheduled) {
      const settings = await prisma.settings.findUnique({ where: { id: 1 } });
      const minScheduledPrice = Math.max(0, Math.round(Number((settings as any)?.minScheduledPrice || 0)));
      if (priceDetails.finalPrice < minScheduledPrice) {
        return NextResponse.json({
          ok: false,
          error: `Scheduled booking minimum fare is ${minScheduledPrice} DKK`,
          minScheduledPrice,
          calculatedPrice: priceDetails.finalPrice
        }, { status: 400 });
      }
    }

    // قفل سعر موقّع خادمياً: الحجز خلال الصلاحية يعتمد هذه القيم دون إعادة
    // حساب (توفير استدعاءات المسافة/التسعير المدفوعة في الذروة)
    const quoteToken = signPriceQuote({
      distanceKm,
      durationMin,
      price: priceDetails.finalPrice,
      vehicleTypeId: parsed.vehicleTypeId,
      isScheduled,
      pickupTime: at.toISOString(),
      pickupAddress: parsed.pickupAddress,
      dropoffAddress: parsed.dropoffAddress,
      stopAddress: parsed.stopAddress || null,
      pickupLat: pickupLoc.lat,
      pickupLon: pickupLoc.lon,
      dropoffLat: dropoffLoc.lat,
      dropoffLon: dropoffLoc.lon,
      stopLat: stopLoc?.lat ?? null,
      stopLon: stopLoc?.lon ?? null,
    });

    return NextResponse.json({
      ok: true,
      distanceKm,
      durationMin,
      price: priceDetails.finalPrice,
      originalPrice: priceDetails.originalPrice,
      discountAmount: priceDetails.discountAmount,
      basePrice: basePriceDetails.finalPrice,
      trafficSurcharge: Math.max(0, Math.round(priceDetails.finalPrice - basePriceDetails.finalPrice)),
      quoteToken,
      quoteExpiresInSec: PRICE_LOCK_TTL_SEC
    });
  }catch(e:any){
    return NextResponse.json({ ok:false, error:'Invalid request or addresses could not be geocoded.' }, { status:400 });
  }
}
