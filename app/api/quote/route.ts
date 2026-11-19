import { NextResponse } from 'next/server';
import { z } from 'zod';
import { safeEstimateDistance, safeEstimateDistanceFinal } from '@/lib/geocode-safe';
import { computePriceWithDetails } from '@/lib/price';
import { clientIpKey, limitOrThrow } from '@/lib/rate-limit';
import { prisma } from '@/lib/db';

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
  vehicleTypeId: z.number().int().optional(),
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

    const legs = hasStop
      ? [
          { a: { address: parsed.pickupAddress, lat: parsed.pickupLat || null, lon: parsed.pickupLon || null }, b: { address: parsed.stopAddress as string, lat: parsed.stopLat || null, lon: parsed.stopLon || null } },
          { a: { address: parsed.stopAddress as string, lat: parsed.stopLat || null, lon: parsed.stopLon || null }, b: { address: parsed.dropoffAddress, lat: parsed.dropoffLat || null, lon: parsed.dropoffLon || null } }
        ]
      : [
          { a: { address: parsed.pickupAddress, lat: parsed.pickupLat || null, lon: parsed.pickupLon || null }, b: { address: parsed.dropoffAddress, lat: parsed.dropoffLat || null, lon: parsed.dropoffLon || null } }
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

    return NextResponse.json({
      ok: true,
      distanceKm,
      durationMin,
      price: priceDetails.finalPrice,
      originalPrice: priceDetails.originalPrice,
      discountAmount: priceDetails.discountAmount,
      basePrice: basePriceDetails.finalPrice,
      trafficSurcharge: Math.max(0, Math.round(priceDetails.finalPrice - basePriceDetails.finalPrice))
    });
  }catch(e:any){
    return NextResponse.json({ ok:false, error:'Invalid request or addresses could not be geocoded.' }, { status:400 });
  }
}
