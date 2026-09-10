import { NextRequest, NextResponse } from 'next/server';
import { retrieveCheckoutSession } from '@/lib/stripe';
import { prisma } from '@/lib/db';
import { sendWAButtons } from '@/lib/wa-client';
import { MSG, CANCEL_BUTTON_LABEL } from '@/lib/wa-messages';

// Confirms a WhatsApp card payment from the browser success page.
// This is a fallback for the Stripe webhook: if the webhook is delayed or
// missed, returning from checkout to /booking-confirmed records the payment
// here so the ride is dispatched and the customer is notified.
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const bookingId = Number(body?.bookingId);
    const sessionId = String(body?.sessionId || '').trim();

    if (!Number.isFinite(bookingId) || bookingId <= 0 || !sessionId) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }

    const booking = await (prisma as any).ride.findUnique({
      where: { id: bookingId },
      select: { id: true, status: true, price: true, userId: true, paymentStatus: true },
    });

    if (!booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
    }

    // Idempotency: if already paid, nothing more to do.
    if (booking.paymentStatus === 'PAID') {
      return NextResponse.json({ ok: true, alreadyPaid: true });
    }

    let session: any;
    try {
      session = await retrieveCheckoutSession(sessionId);
    } catch (e) {
      console.error('[WA Confirm] Could not retrieve checkout session', e);
      return NextResponse.json({ error: 'Invalid session' }, { status: 400 });
    }

    // The session must belong to this booking.
    if (String(session?.metadata?.bookingId) !== String(bookingId)) {
      console.error(`[WA Confirm] Session ${sessionId} does not match booking ${bookingId}`);
      return NextResponse.json({ error: 'Session does not match booking' }, { status: 400 });
    }

    if (session.payment_status !== 'paid') {
      return NextResponse.json(
        { ok: false, paymentStatus: session.payment_status },
        { status: 402 }
      );
    }

    if (session.currency !== 'dkk') {
      console.error(`[WA Confirm] Booking #${bookingId}: unexpected currency ${session.currency}`);
      return NextResponse.json({ error: 'Unexpected currency' }, { status: 400 });
    }

    // Never trust the checkout amount without cross-checking the DB price.
    const expectedAmountOre = Math.round(Number(booking.price) * 100);
    const paidAmountOre = Number(session.amount_total);
    if (!Number.isFinite(paidAmountOre) || paidAmountOre !== expectedAmountOre) {
      console.error(
        `[WA Confirm] Booking #${bookingId}: amount mismatch (expected ${expectedAmountOre} øre, paid ${paidAmountOre} øre)`
      );
      return NextResponse.json({ error: 'Payment amount mismatch' }, { status: 400 });
    }

    await (prisma as any).ride.update({
      where: { id: bookingId },
      data: {
        status: 'CONFIRMED',
        paymentStatus: 'PAID',
        paymentMethod: 'card',
        paymentRef: sessionId,
        explanation: 'Paid via WhatsApp - Stripe checkout',
      },
    });

    // Notify the customer on WhatsApp.
    const userPhone = session?.metadata?.userPhone;
    if (userPhone) {
      sendWAButtons(userPhone, MSG.paymentConfirmed.en(bookingId), [
        { id: `cancel_ride_${bookingId}`, title: CANCEL_BUTTON_LABEL.en }
      ]).catch(() => {});
    }

    // Trigger driver assignment.
    if ((global as any).checkForNewRides) {
      (global as any).checkForNewRides();
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('[WA Confirm] Error:', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
