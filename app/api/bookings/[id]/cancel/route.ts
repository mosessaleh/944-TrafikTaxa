import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';
import { validateCSRFMiddleware } from '@/lib/csrf';
import { clientIpKey, limitCSRFValidationFailures } from '@/lib/rate-limit';
import { sendEmail } from '@/lib/email';
import { getSocketServer } from '@/lib/socket-server';
import { applyCancellationPayment } from '@/lib/payment-processor';
import { releaseOfferLock } from '@/lib/location-flush';
import { sendPushToDriver } from '@/lib/notification-service';
import { sendWAText } from '@/lib/wa-client';
import { resolveUserLanguage } from '@/lib/lang';
import { emailCancelConfirmation } from '@/lib/customer-i18n';
import {
  resolveCancellationFeeDkk,
  IMMEDIATE_CANCEL_WINDOW_SEC,
  claimRideCancellation,
  releaseDriverAndRequeueQueuedRide,
} from '@/lib/ride-cancellation';

/**
 * POST /api/bookings/[id]/cancel - Cancel a booking
 *
 * New rules:
 * - Immediate rides: cancel within 3 minutes of the DRIVER ACCEPTING the ride
 *   (not of booking). If no driver has accepted yet, cancellation is always allowed.
 * - Scheduled rides: cancel anytime before pickup; within the last 30 minutes a
 *   flat 50 DKK cancellation fee is applied and the remainder is refunded.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const user = await getUserFromCookie();
    if (!user) {
      return NextResponse.json(
        { ok: false, error: 'Authentication required' },
        { status: 401 }
      );
    }

    if (user.type === 'user' && !(user as any).emailVerified) {
      return NextResponse.json(
        { ok: false, error: 'Email verification required' },
        { status: 403 }
      );
    }

    const isValidCSRF = await validateCSRFMiddleware(request, user.id);
    if (!isValidCSRF) {
      const clientKey = clientIpKey(request);
      try {
        await limitCSRFValidationFailures(clientKey);
      } catch (rateLimitError: any) {
        return NextResponse.json(
          { ok: false, error: 'Too many failed requests. Please try again later.' },
          { status: 429, headers: { 'Retry-After': rateLimitError.retryAfter?.toString() || '900' } }
        );
      }
      return NextResponse.json({ ok: false, error: 'Invalid CSRF token' }, { status: 403 });
    }

    const bookingId = parseInt(params.id);
    if (isNaN(bookingId)) {
      return NextResponse.json(
        { ok: false, error: 'Invalid booking ID' },
        { status: 400 }
      );
    }

    const booking = await prisma.ride.findUnique({
      where: { id: bookingId },
      include: {
        vehicleType: {
          select: { title: true, capacity: true }
        },
        savedPaymentMethod: true
      }
    });

    if (!booking) {
      return NextResponse.json(
        { ok: false, error: 'Booking not found' },
        { status: 404 }
      );
    }

    if (booking.userId !== user.id) {
      return NextResponse.json(
        { ok: false, error: 'Unauthorized to cancel this booking' },
        { status: 403 }
      );
    }

    if (booking.status === 'COMPLETED') {
      return NextResponse.json(
        { ok: false, error: 'Cannot cancel a completed booking' },
        { status: 400 }
      );
    }

    let cancelReason: string | undefined;
    try {
      const body = await request.json().catch(() => null);
      if (body && typeof body.reason === 'string') {
        cancelReason = body.reason.slice(0, 255);
      }
    } catch (e) {
      // ignore body parse errors (backward compatible)
    }

    const now = new Date();
    let cancellationFee = resolveCancellationFeeDkk(booking, now);

    if (booking.scheduled) {
      // Scheduled rides: cancel anytime before pickup; 50 DKK within last 30 minutes.
      const pickupTime = new Date(booking.pickupTime);
      const minutesUntilPickup = (pickupTime.getTime() - now.getTime()) / 60000;

      if (minutesUntilPickup < 0) {
        return NextResponse.json(
          { ok: false, error: 'Cannot cancel booking after pickup time' },
          { status: 400 }
        );
      }
    } else {
      // Immediate rides: cancel within 3 minutes of the DRIVER ACCEPTING the ride
      // (not of booking). If no driver has accepted yet, cancellation is always allowed.
      if (booking.acceptedAt) {
        const elapsedSec = (now.getTime() - new Date(booking.acceptedAt).getTime()) / 1000;
        if (elapsedSec > IMMEDIATE_CANCEL_WINDOW_SEC) {
          return NextResponse.json(
            {
              ok: false,
              error: 'Cannot cancel after 3 minutes of driver acceptance. Please contact support to cancel this ride.'
            },
            { status: 400 }
          );
        }
      }
    }

    const refundAmount = Math.max(0, booking.price - cancellationFee);

    // =========================================================================
    // استئناف المعالجة المالية الناقصة لإلغاء سابق (تعافٍ من انهيار جزئي):
    // يعمل فقط إذا كانت الرحلة ملغاة من قبل نفس العميل ولم تستكمل تسويتها
    // المالية — ولا يمس رحلة ملغاة اكتملت تسويتها أو أُلغيَت من قناة أخرى.
    // =========================================================================
    const healCancellationPayment = async (): Promise<boolean> => {
      const currentBooking = await prisma.ride.findUnique({
        where: { id: bookingId },
        select: {
          id: true,
          status: true,
          canceledBy: true,
          paymentMethod: true,
          paymentStatus: true,
          paymentRef: true,
          price: true,
          scheduled: true,
          pickupTime: true,
          acceptedAt: true,
          cancellationFeeOre: true,
        },
      });

      if (!currentBooking || currentBooking.status !== 'CANCELED') return false;

      const needsHeal =
        currentBooking.canceledBy === 'user' &&
        currentBooking.paymentMethod === 'card' &&
        !!currentBooking.paymentRef &&
        ['PAID', 'AUTHORIZED', 'PENDING_PAYMENT'].includes(String(currentBooking.paymentStatus || ''));

      if (!needsHeal) return false;

      // الرسوم المسجلة مع المطالبة الذرية — المصدر الوحيد لقرار مبلغ
      // الاسترداد (وليس إعادة الاشتقاق الزمني عند الشفاء).
      const storedFee = Number.isFinite(currentBooking.cancellationFeeOre)
        ? (currentBooking.cancellationFeeOre as number) / 100
        : cancellationFee;
      const healResult = await applyCancellationPayment(
        { ...currentBooking, savedPaymentMethod: booking.savedPaymentMethod },
        storedFee
      );
      let healedStatus: string | null = null;
      let healedExplanation: string | null = null;
      if (healResult.success && healResult.refunded) {
        healedStatus = 'REFUNDED';
        healedExplanation = healResult.chargedFeeDkk > 0
          ? `Cancellation fee ${healResult.chargedFeeDkk} DKK retained`
          : 'Refunded - no cancellation fee';
      } else if (healResult.success && healResult.chargedFeeDkk > 0) {
        healedStatus = 'PAID';
        healedExplanation = `Cancellation fee ${healResult.chargedFeeDkk} DKK charged`;
      } else if (!healResult.success) {
        healedStatus = storedFee > 0 ? 'UNPAID' : String(currentBooking.paymentStatus);
        healedExplanation = `Cancellation payment handling failed: ${healResult.error || 'unknown error'}`;
      }
      if (healedStatus) {
        // لا نكتب نتيجة قديمة فوق تسوية أحدث (PAID/REFUNDED/REFUNDING)
        await prisma.ride.updateMany({
          where: {
            id: bookingId,
            status: 'CANCELED',
            canceledBy: 'user',
            paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] },
          },
          data: {
            paymentStatus: healedStatus,
            explanation: healedExplanation || undefined,
          },
        });
      }
      return true;
    };

    // طلب مكرر: الرحلة ملغاة مسبقاً — نحاول فقط استئناف المعالجة المالية
    // الناقصة (بمفاتيح Idempotency) دون أي تعديل آخر.
    if (booking.status === 'CANCELED') {
      await healCancellationPayment();
      return NextResponse.json(
        { ok: false, error: 'Booking is already cancelled' },
        { status: 400 }
      );
    }

    // =========================================================================
    // المطالبة الذرية: فائز واحد فقط ينقل الرحلة إلى CANCELED — يمنع طلبين
    // متزامنين (إلغاء+إلغاء أو إلغاء+إكمال) من تنفيذ التأثيرات المالية
    // (Refund/رسوم) مرتين، ويحمي الحالات الطرفية (REFUNDING/REFUNDED) من
    // المساس بها. رسوم الإلغاء تُسجَّل مع المطالبة لتقرأها مسارات التسوية
    // المتأخرة. Stripe وMySQL لا يشتركان في معاملة — لذلك تُنفَّذ عمليات
    // Stripe بمفاتيح Idempotency ثابتة لكل رحلة (payment-processor).
    // =========================================================================
    const claimed = await claimRideCancellation(prisma, bookingId, {
      canceledBy: 'user',
      cancellationReason: cancelReason || null,
      cancellationFeeOre: Math.round(cancellationFee * 100),
    });

    if (!claimed.claimed) {
      // طلب مكرر (أو حالة تشغيلية أحدث): لا آثار مالية إضافية — مع محاولة
      // استئناف المعالجة المالية الناقصة عبر المسار نفسه أعلاه.
      const healed = await healCancellationPayment();
      if (healed) {
        return NextResponse.json(
          { ok: false, error: 'Booking is already cancelled' },
          { status: 400 }
        );
      }
      return NextResponse.json(
        { ok: false, error: 'Booking state changed - cannot cancel' },
        { status: 400 }
      );
    }

    let paymentStatus: string | null = booking.paymentStatus;
    let paymentRef: string | null | undefined = booking.paymentRef;
    let paymentExplanation: string | null = booking.explanation;
    let refundId: string | undefined;

    // Apply cancellation payment based on the payment method.
    // Card -> Stripe refund/charge. Invoice -> cancel invoice. Meter/cash -> nothing.
    const paymentResult = await applyCancellationPayment(
      { ...booking, savedPaymentMethod: booking.savedPaymentMethod },
      cancellationFee
    );

    if (!paymentResult.success) {
      paymentStatus = cancellationFee > 0 ? 'UNPAID' : booking.paymentStatus;
      paymentExplanation = `Cancellation payment handling failed: ${paymentResult.error || 'unknown error'}`;
    } else if (paymentResult.refunded) {
      paymentStatus = 'REFUNDED';
      paymentExplanation = paymentResult.chargedFeeDkk > 0
        ? `Cancellation fee ${paymentResult.chargedFeeDkk} DKK retained`
        : 'Refunded - no cancellation fee';
    } else if (paymentResult.chargedFeeDkk > 0) {
      paymentStatus = 'PAID';
      paymentExplanation = `Cancellation fee ${paymentResult.chargedFeeDkk} DKK charged`;
    } else {
      paymentStatus = booking.paymentStatus;
      paymentExplanation = booking.explanation;
    }

    // Update booking status to cancelled and persist payment updates.
    // (الانتقال الذري للحالة تم في المطالبة أعلاه — هنا تحديث شرطي لنتائج
    // الدفع على الرحلة التي أُلغيَت بهذا الطلب فقط، ولا يكتب نتيجة قديمة
    // فوق تسوية أحدث سجلها Webhook متزامن.)
    await prisma.ride.updateMany({
      where: {
        id: bookingId,
        status: 'CANCELED',
        canceledBy: 'user',
        paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] }
      },
      data: {
        paymentStatus: paymentStatus || undefined,
        paymentRef: paymentRef || undefined,
        explanation: paymentExplanation || undefined
      }
    });

    const updatedBooking = { id: bookingId, status: 'CANCELED' };

    const io = getSocketServer();

    // Clean up any pending scheduled offer for this ride.
    const scheduledOffers = (global as any).scheduledOffers as Map<number, any> | undefined;
    if (scheduledOffers?.has(bookingId)) {
      const offerState = scheduledOffers.get(bookingId);
      if (offerState?.timerId) {
        clearTimeout(offerState.timerId);
      }
      scheduledOffers.delete(bookingId);
      if (io && offerState?.candidates?.length) {
        offerState.candidates.forEach((candidate: any) => {
          io.to(`driver_${candidate.driverId}`).emit('rideCancelled', { rideId: bookingId });
        });
      }
    }

    if (io && booking.driverId) {
      io.to(`driver_${booking.driverId}`).emit('rideCancelled', {
        rideId: bookingId
      });
    }

    // Push notification for the assigned driver, so they are notified even
    // when the app is in the background (e.g. navigating with Google Maps).
    if (booking.driverId) {
      await sendPushToDriver(
        booking.driverId,
        'Ride Cancelled',
        'The customer has cancelled the ride. Open the app for more details.',
        { type: 'ride_cancelled', rideId: bookingId }
      ).catch((error: any) => {
        console.error('[Cancel] Failed to send push notification to driver:', error);
      });
    }

    if (booking.driverId) {
      const driverRecord = await prisma.comDriver.findUnique({
        where: { id: booking.driverId },
        select: { currentRideId: true, queuedRideId: true, drPhone: true }
      });

      if (driverRecord?.currentRideId === bookingId) {
        await prisma.comDriver.update({
          where: { id: booking.driverId },
          data: {
            currentRideId: null,
            isBusy: false,
            rideAccepted: 0
          }
        });
        // الرحلة المكدسة (سلسلة) لهذا السائق تعود للتوزيع بدل البقاء يتيمة
        await releaseDriverAndRequeueQueuedRide(prisma, booking.driverId);
      }

      // If this booking was queued (chained) to a busy driver, release the queue.
      if (driverRecord?.queuedRideId === bookingId) {
        await prisma.comDriver.update({
          where: { id: booking.driverId },
          data: { queuedRideId: null }
        });
      }

      // WhatsApp fallback: the driver must be notified even when the app is in
      // the background or they are navigating with Google Maps. Push notifications
      // are unavailable in Expo Go, so WhatsApp covers every environment.
      if (driverRecord?.drPhone) {
        sendWAText(
          driverRecord.drPhone,
          `🚕 Din tur #${bookingId} er blevet annulleret af kunden. Åbn appen for detaljer. / Your ride #${bookingId} has been cancelled by the customer. Open the app for details.`,
          false
        ).catch((error: any) => {
          console.error('[Cancel] Failed to send WhatsApp notification to driver:', error);
        });
      }
    }

    if (io && (global as any).activeOffers?.has(bookingId)) {
      const driverId = (global as any).activeOffers.get(bookingId);
      io.to(`driver_${driverId}`).emit('rideCancelled', {
        rideId: bookingId
      });
      (global as any).activeOffers.delete(bookingId);
      releaseOfferLock(bookingId, driverId);
    }

    // تنظيف الحالات المؤقتة للرحلة (عروض مفتوحة/سلاسل) وتحديث قوائم السائقين
    (global as any).clearPendingDispatchState?.(bookingId);
    (global as any).emitScheduledUpcomingOffersUpdate?.();

    if (typeof (global as any).checkForNewRides === 'function') {
      (global as any).checkForNewRides().catch((error: any) => {
        console.error('[API] Failed to refresh ride offers after cancellation:', error);
      });
    }

    // Notify admin by email.
    const adminEmail = process.env.ADMIN_EMAIL || process.env.CONTACT_EMAIL;
    if (adminEmail) {
      try {
        await sendEmail(
          adminEmail,
          `Booking Cancellation #${booking.id}`,
          `<p>A customer has cancelled their booking:</p>
          <ul>
            <li><strong>Booking ID:</strong> ${booking.id}</li>
            <li><strong>Customer:</strong> ${(user as any).firstName} ${(user as any).lastName} (${(user as any).email})</li>
            <li><strong>Rider:</strong> ${booking.riderName}</li>
            <li><strong>Vehicle:</strong> ${booking.vehicleType.title}</li>
            <li><strong>Pickup:</strong> ${booking.pickupAddress}</li>
            <li><strong>Dropoff:</strong> ${booking.dropoffAddress}</li>
            <li><strong>Time:</strong> ${new Date(booking.pickupTime).toISOString()}</li>
            <li><strong>Original Price:</strong> ${booking.price} DKK</li>
            <li><strong>Cancellation Fee:</strong> ${cancellationFee} DKK</li>
            <li><strong>Refund Amount:</strong> ${refundAmount} DKK</li>
          </ul>`
        );
      } catch (emailError) {
        console.error('[API] Failed to send cancellation email to admin:', emailError);
      }
    }

    // Send confirmation email to user in their own language.
    try {
      const lang = await resolveUserLanguage(user.id);
      const { subject, html } = emailCancelConfirmation(lang, (user as any).firstName, {
        id: booking.id,
        pickupAddress: booking.pickupAddress,
        dropoffAddress: booking.dropoffAddress,
        pickupTime: new Date(booking.pickupTime).toISOString(),
        price: booking.price,
        cancellationFee,
        refundAmount,
      });
      await sendEmail((user as any).email, subject, html);
    } catch (emailError) {
      console.error('[API] Failed to send confirmation email to user:', emailError);
    }

    return NextResponse.json({
      ok: true,
      message: 'Booking cancelled successfully',
      booking: {
        id: updatedBooking.id,
        status: updatedBooking.status,
        cancellationFee,
        refundAmount,
        paymentStatus: paymentStatus || booking.paymentStatus,
        paymentRef,
        refundId,
        canceledBy: 'user',
        cancellationReason: cancelReason || null
      }
    });

  } catch (error) {
    console.error('[API] Error cancelling booking:', error);
    return NextResponse.json(
      { ok: false, error: 'Failed to cancel booking' },
      { status: 500 }
    );
  }
}
