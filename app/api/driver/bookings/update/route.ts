import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { sendEmail } from '@/lib/email';
import { requireDriverByApiKey } from '@/lib/auth';
import { validateDriverApiOrigin } from '@/lib/security-headers';
import { normalizeLang } from '@/lib/lang';
import { emailRideStatus } from '@/lib/customer-i18n';
import { completeRide } from '@/lib/ride-completion';

const Schema = z.object({ id: z.number().int(), action: z.enum(['DELIVERED']) });

export async function POST(req: NextRequest) {
  const originCheck = validateDriverApiOrigin(req);
  if (!originCheck.ok) {
    console.warn('driver/bookings/update: invalid request origin', { reason: originCheck.reason });
    return NextResponse.json({ ok: false, error: 'Invalid request origin' }, { status: 403 });
  }

  let me;
  try {
    me = await requireDriverByApiKey(req);
  } catch (e: any) {
    console.warn('driver/bookings/update: driver authentication failed', { message: e?.message });
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  try {
    const { id, action } = Schema.parse(await req.json());

    if (!me) {
      return NextResponse.json({ ok: false, error: 'Driver not found' }, { status: 401 });
    }

    const ride = await prisma.ride.findUnique({
      where: { id },
      include: {
        user: true,
        invoices: {
          where: { status: 1 },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!ride) {
      return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
    }

    let updatedRide;
    let finalRideData;

    if (action === 'DELIVERED') {
      if (ride.driverId !== me.id) {
        console.warn('driver/bookings/update: access denied for ride delivery', {
          rideId: id,
          driverId: me.id,
        });
        return NextResponse.json(
          { ok: false, error: 'Access denied - you are not assigned to this ride' },
          { status: 403 }
        );
      }

      try {
        const rideWithPayment = await prisma.ride.findUnique({
          where: { id },
          include: {
            savedPaymentMethod: true,
            user: true,
          },
        });

        if (!rideWithPayment) {
          return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
        }

        if (!(rideWithPayment as any).savedPaymentMethod || rideWithPayment.paymentMethod !== 'card') {
          return NextResponse.json(
            { ok: false, error: 'No valid card payment method found for this ride' },
            { status: 400 }
          );
        }

        // الخدمة المركزية الموحدة: إكمال تشغيلي فوري + مهمة تسوية Outbox —
        // التحصيل ببطاقة العميل ينفذ لاحقاً في عامل التسوية بمفتاح
        // Idempotency ثابت (لا تحصيل أولاً هنا، ولا تحصيل مزدوج).
        const completion = await completeRide({
          rideId: id,
          driver: { id: me.id },
          invoiceNumber: `TUR-${id.toString().padStart(6, '0')}`,
        });

        if (!completion.ok) {
          const statusMap: Record<string, number> = {
            invalid_ride: 400,
            invalid_driver: 401,
            not_found: 404,
            not_assigned: 403,
            concurrent_state_change: 409,
            internal_error: 500,
          };
          const httpStatus = completion.reason.startsWith('invalid_transition_from_')
            ? 409
            : statusMap[completion.reason] || 500;
          return NextResponse.json({ ok: false, error: completion.reason }, { status: httpStatus });
        }

        updatedRide = completion.ride;
        finalRideData = completion.ride;
        console.log('driver/bookings/update: ride delivered', { rideId: id, driverId: me.id });
      } catch (error: any) {
        console.error('driver/bookings/update: failed to complete delivered action', {
          message: error?.message,
          rideId: id,
          driverId: me.id,
        });

        const errorMessage = error?.message || 'General error in processing';
        const truncatedMessage =
          errorMessage.length > 150 ? `${errorMessage.substring(0, 150)}...` : errorMessage;

        await prisma.ride.update({
          where: { id },
          data: {
            explanation: `Ride delivery failed - ${truncatedMessage}`,
          },
        });

        return NextResponse.json({ ok: false, error: 'Failed to complete ride delivery' }, { status: 500 });
      }
    }

    const email = ride.user.email;

    try {
      if (action === 'DELIVERED') {
        const invoiceLink = `${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/account?tab=invoices`;
        const lang = normalizeLang(ride.user.language);
        const firstName = ride.user.firstName || ride.user.lastName || 'Customer';
        const { subject, html } = emailRideStatus(lang, 'DELIVERED', firstName, ride.id, undefined, invoiceLink);
        await sendEmail(email, subject, html);
      }
    } catch (e) {
      console.warn('[mail] driver update email failed', e);
    }

    console.log('driver/bookings/update: success', { rideId: id, action, driverId: me.id });
    return NextResponse.json({
      ok: true,
      ride: finalRideData || updatedRide,
      message: 'Ride delivered and invoice created successfully',
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || 'Invalid' }, { status: 400 });
  }
}
