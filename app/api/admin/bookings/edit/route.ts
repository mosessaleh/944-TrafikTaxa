import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { requirePermission, getUserFromCookie } from '@/lib/auth';

const EditSchema = z.object({
  id: z.number().int().positive(),
  riderName: z.string().min(1).max(200).optional(),
  passengers: z.number().int().min(1).max(20).optional(),
  pickupAddress: z.string().min(1).max(500).optional(),
  dropoffAddress: z.string().min(1).max(500).optional(),
  stopAddress: z.string().max(500).nullable().optional(),
  pickupTime: z.string().optional(),
  distanceKm: z.number().nonnegative().nullable().optional(),
  durationMin: z.number().int().nonnegative().nullable().optional(),
  price: z.number().nonnegative().optional(),
  paymentMethod: z.string().max(50).nullable().optional(),
  driverNote: z.string().max(1000).nullable().optional(),
  meterPriceDriver: z.number().positive().nullable().optional(),
  meterPriceRider: z.number().positive().nullable().optional(),
  meterPriceStatus: z.enum(['PENDING', 'CONFIRMED', 'DISPUTED', 'NO_RESPONSE']).nullable().optional(),
});

export async function POST(req: NextRequest) {
  try {
    await requirePermission('bookings.manage');
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  try {
    const body = await req.json();
    const parsed = EditSchema.parse(body);
    const { id, ...fields } = parsed;

    const me = await getUserFromCookie();
    if (!me) {
      return NextResponse.json({ ok: false, error: 'Admin not found' }, { status: 401 });
    }

    const ride = await prisma.ride.findUnique({ where: { id } });
    if (!ride) {
      return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
    }

    // =========================================================================
    // حماية قرارات الأسعار: بعد قرار عميل محفوظ (APPROVED/DISPUTED/NO_RESPONSE)
    // أو قضية محسومة إدارياً، لا يُعدَّل meterPriceDriver/meterPriceRider/
    // meterPriceStatus مباشرة — التصحيح يمر عبر الإجراء الموثق
    // (RESOLVE_PRICE_DISPUTE). قبل القرار (PENDING) يُسمح بالتصحيح الإداري.
    // =========================================================================
    const meterFieldsRequested =
      fields.meterPriceDriver !== undefined ||
      fields.meterPriceRider !== undefined ||
      fields.meterPriceStatus !== undefined;

    if (meterFieldsRequested) {
      const decisionLocked =
        (ride as any).meterPriceDecision === 'APPROVED' ||
        (ride as any).meterPriceDecision === 'DISPUTED' ||
        (ride as any).meterPriceDecision === 'NO_RESPONSE';

      const disputeResolved = await prisma.priceDispute.findFirst({
        where: { rideId: id, decision: 'RESOLVED' },
        select: { id: true },
      });

      if (decisionLocked || disputeResolved) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Meter price fields are locked after a customer decision or resolved dispute — use the documented price dispute resolution instead.',
          },
          { status: 409 }
        );
      }
    }

    const updateData: any = {};

    if (fields.riderName !== undefined) updateData.riderName = fields.riderName;
    if (fields.passengers !== undefined) updateData.passengers = fields.passengers;
    if (fields.pickupAddress !== undefined) updateData.pickupAddress = fields.pickupAddress;
    if (fields.dropoffAddress !== undefined) updateData.dropoffAddress = fields.dropoffAddress;
    if (fields.stopAddress !== undefined) updateData.stopAddress = fields.stopAddress;
    if (fields.distanceKm !== undefined) updateData.distanceKm = fields.distanceKm;
    if (fields.durationMin !== undefined) updateData.durationMin = fields.durationMin;
    // Ride.price is an Int column (whole DKK); round so a verified taximeter
    // price like 187.50 doesn't fail the Prisma update with a float value.
    const roundedPrice = fields.price !== undefined ? Math.round(fields.price) : undefined;
    if (roundedPrice !== undefined) updateData.price = roundedPrice;
    if (fields.paymentMethod !== undefined) updateData.paymentMethod = fields.paymentMethod;
    if (fields.driverNote !== undefined) updateData.driverNote = fields.driverNote;
    if (fields.meterPriceDriver !== undefined) updateData.meterPriceDriver = fields.meterPriceDriver;
    if (fields.meterPriceRider !== undefined) updateData.meterPriceRider = fields.meterPriceRider;
    if (fields.meterPriceStatus !== undefined) updateData.meterPriceStatus = fields.meterPriceStatus;

    if (fields.pickupTime !== undefined) {
      const t = new Date(fields.pickupTime);
      if (isNaN(t.getTime())) {
        return NextResponse.json({ ok: false, error: 'Invalid pickupTime' }, { status: 400 });
      }
      updateData.pickupTime = t;
    }

    if (Object.keys(updateData).length === 0) {
      return NextResponse.json({ ok: false, error: 'No fields to update' }, { status: 400 });
    }

    const updatedRide = await prisma.ride.update({ where: { id }, data: updateData });

    // Keep the active invoice amount in sync when the price changes so the
    // invoice reflects the verified amount even after the ride is finished.
    // الحماية المركزية: فاتورة مدفوعة لا تُعدَّل أبداً (تحديث شرطي ذري)،
    // والمبلغ المعتمد = السعر النهائي (finalPriceOre) إن وُجد وإلا التقدير.
    if (roundedPrice !== undefined) {
      try {
        const invoice = await prisma.invoice.findFirst({
          where: { rideId: id, status: 1 },
          orderBy: { createdAt: 'desc' },
        });
        if (invoice && invoice.paymentStatus !== 'PAID') {
          const finalAmountDkk =
            typeof updatedRide.finalPriceOre === 'number' && updatedRide.finalPriceOre >= 0
              ? updatedRide.finalPriceOre / 100
              : roundedPrice;

          const claimed = await prisma.invoice.updateMany({
            where: { id: invoice.id, paymentStatus: { not: 'PAID' } },
            data: { paymentAmount: finalAmountDkk },
          });
          if (claimed.count === 0) {
            console.warn('[admin] invoice became paid during ride edit — amount untouched', { rideId: id, invoiceId: invoice.id });
          }
        } else if (invoice && invoice.paymentStatus === 'PAID') {
          // فاتورة مدفوعة: لا مساس مباشر — التصحيح عبر RESOLVE_PRICE_DISPUTE
          console.warn('[admin] skipped invoice amount sync for paid invoice on ride edit', { rideId: id, invoiceId: invoice.id });
        }
      } catch (e) {
        console.warn('[admin] failed to sync invoice amount on ride edit', e);
      }
    }

    return NextResponse.json({ ok: true, ride: updatedRide });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || 'Invalid' }, { status: 400 });
  }
}
