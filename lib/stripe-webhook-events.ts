// =============================================================================
// stripe-webhook-events.ts — المعالجة الموحدة لأحداث دفع Stripe
// -----------------------------------------------------------------------------
// تستخدمها: webhook (بعد التحقق من التوقيع) و confirm-whatsapp (بعد جلب
// الجلسة من Stripe). الهدف:
//   - حجز ملغى لا يُعاد تفعيله أبداً بتأكيد دفع متأخر، ولا يبقى بلا معالجة
//     مالية: التفويض يُلغى (تحرير المبلغ) والمحصَّل يُسترد بمفتاح Idempotency.
//   - قرار مبلغ الاسترداد موحد مع مسار الإلغاء: (المحصَّل − رسوم الإلغاء
//     المسجلة مع المطالبة الذرية cancellationFeeOre).
//   - لا يُمرَّر Checkout Session ID (cs_) لأي PaymentIntent API.
//   - كل التحديثات شرطية ذرية — لا مساس بحالة دفع نهائية ولا برحلة ملغاة
//     اكتملت تسويتها. PAID على رحلة ملغاة يُتحقق منه لدى Stripe (قد يكون
//     انهياراً قبل الاسترداد) — التحقق بمفتاح Idempotency بلا أثر مكرر.
// =============================================================================

import { prisma } from '@/lib/db';
import { stripe } from '@/lib/stripe';
import { recordPlatformPaymentCaptured } from '@/lib/payment-confirmation';
import { notifyBookingConfirmedUnified } from '@/lib/notification-service';
import { resolveCancellationFeeDkk } from '@/lib/ride-cancellation';

const prismaAny = prisma as any;

// حالات لا يُكتب فوقها من مسارات الإلغاء (نتائج قديمة)
const SETTLED_PAYMENT_STATUSES = ['PAID', 'REFUNDED', 'REFUNDING'];
// الحالات النهائية التي توقف التسوية المتأخرة — PAID مستثنى لأنه قد يخفي
// تسوية ناقصة (انهيار قبل الاسترداد): يُتحقق من Stripe بمفتاح Idempotency.
const FINAL_PAYMENT_STATUSES = ['REFUNDED', 'REFUNDING'];

export interface SettleResult {
  ok: boolean;
  action: string;
  retryable?: boolean;
  refundId?: string;
}

/**
 * معالجة دفع متأخر وصل بعد إلغاء الحجز — قرار مبلغ الاسترداد موحد مع
 * مسار الإلغاء: (المحصَّل − رسوم الإلغاء المسجلة مع المطالبة الذرية).
 *   - لا ربط PI (جلسة لم تكتمل) → لا شيء (لا مال محجوز).
 *   - captured > 0 → استرداد (المحصَّل − الرسوم) بمفتاح Idempotency ثابت.
 *   - captured ≤ الرسوم → المبلغ كله رسوم محتجزة (PAID) بلا استرداد.
 *   - تفويض (requires_capture) → إلغاؤه مع تحقق فعلي؛ إن استمر قائماً
 *     بعد المحاولات → فشل قابل لإعادة المحاولة (ليس نجاحاً متوهَّماً).
 *   - حالة دفع نهائية (REFUNDED/REFUNDING) → لا مساس.
 */
export async function settleLatePaymentOnCancelledRide(
  bookingId: number,
  paymentIntentId: string | null,
  capturedOre: number = 0
): Promise<SettleResult> {
  const booking = await prismaAny.ride.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      status: true,
      paymentStatus: true,
      scheduled: true,
      pickupTime: true,
      acceptedAt: true,
      cancellationFeeOre: true,
    },
  });
  if (!booking || booking.status !== 'CANCELED') {
    return { ok: false, action: 'not_cancelled' };
  }
  if (FINAL_PAYMENT_STATUSES.includes(String(booking.paymentStatus || ''))) {
    return { ok: true, action: 'already_settled' };
  }
  if (!paymentIntentId) {
    return { ok: true, action: 'none' };
  }

  // الرسوم المسجلة مع المطالبة الذرية — المصدر الوحيد لقرار مبلغ الاسترداد.
  // (اشتقاق ارتجاعي فقط للصفوف القديمة التي أُلغيَت قبل إضافة العمود.)
  const feeOre = Number.isFinite(booking.cancellationFeeOre)
    ? (booking.cancellationFeeOre as number)
    : Math.round(resolveCancellationFeeDkk(booking, new Date()) * 100);

  const stripeClient = stripe();
  const captured = Math.round(capturedOre);

  if (captured > 0) {
    const refundOre = Math.max(0, captured - feeOre);
    if (refundOre > 0) {
      try {
        const refund = await stripeClient.refunds.create(
          { payment_intent: paymentIntentId, amount: refundOre },
          { idempotencyKey: `ride-${bookingId}-cancel-refund` }
        );
        await prismaAny.ride.updateMany({
          where: {
            id: bookingId,
            status: 'CANCELED',
            paymentStatus: { notIn: FINAL_PAYMENT_STATUSES },
          },
          data: {
            paymentStatus: 'REFUNDED',
            explanation:
              feeOre > 0
                ? `Cancellation fee ${(feeOre / 100).toFixed(2)} DKK retained`
                : 'Refunded - no cancellation fee',
          },
        });
        return { ok: true, action: 'refunded', refundId: refund.id };
      } catch (error: any) {
        console.error(
          `[StripeEvents] refund for cancelled ride ${bookingId} failed (will retry on next event):`,
          error?.message
        );
        return { ok: false, action: 'refund_failed', retryable: true };
      }
    }

    // المبلغ المحصَّل ≤ الرسوم: لا استرداد — الرصيد كله رسوم إلغاء
    await prismaAny.ride.updateMany({
      where: {
        id: bookingId,
        status: 'CANCELED',
        paymentStatus: { notIn: FINAL_PAYMENT_STATUSES },
      },
      data: {
        paymentStatus: 'PAID',
        explanation: `Cancellation fee ${(feeOre / 100).toFixed(2)} DKK retained`,
      },
    });
    return { ok: true, action: 'fee_retained' };
  }

  // تفويض فقط — إلغاؤه (مع تحقق فعلي عند التعارض، واسترداد إن حُصِّل أثناء السباق)
  try {
    let canceled = false;
    try {
      await stripeClient.paymentIntents.cancel(paymentIntentId);
      canceled = true;
    } catch (cancelError: any) {
      let current: any = null;
      try {
        current = await stripeClient.paymentIntents.retrieve(paymentIntentId);
      } catch {
        // تعذر التحقق — فشل قابل لإعادة المحاولة وليس نجاحاً
      }
      if (current?.status === 'canceled') {
        canceled = true;
      } else if (current?.status === 'succeeded') {
        const capturedNow = Number(current.amount_received ?? current.amount ?? 0);
        const refundOre = Math.max(0, Math.round(capturedNow) - feeOre);
        if (refundOre > 0) {
          const refund = await stripeClient.refunds.create(
            { payment_intent: paymentIntentId, amount: refundOre },
            { idempotencyKey: `ride-${bookingId}-cancel-refund` }
          );
          await prismaAny.ride.updateMany({
            where: {
              id: bookingId,
              status: 'CANCELED',
              paymentStatus: { notIn: FINAL_PAYMENT_STATUSES },
            },
            data: {
              paymentStatus: 'REFUNDED',
              explanation:
                feeOre > 0
                  ? `Cancellation fee ${(feeOre / 100).toFixed(2)} DKK retained`
                  : 'Refunded - no cancellation fee',
            },
          });
          return { ok: true, action: 'refunded', refundId: refund.id };
        }
        await prismaAny.ride.updateMany({
          where: {
            id: bookingId,
            status: 'CANCELED',
            paymentStatus: { notIn: FINAL_PAYMENT_STATUSES },
          },
          data: {
            paymentStatus: 'PAID',
            explanation: `Cancellation fee ${(feeOre / 100).toFixed(2)} DKK retained`,
          },
        });
        return { ok: true, action: 'fee_retained' };
      } else if (current?.status === 'requires_capture') {
        try {
          await stripeClient.paymentIntents.cancel(paymentIntentId);
          canceled = true;
        } catch {
          canceled = false;
        }
      }
    }
    if (!canceled) {
      // التفويض ما زال قائماً — لا نجاح متوهَّم: فشل قابل لإعادة المحاولة
      // (Stripe ستعيد إرسال الحدث، والحجز الملغى لن يحصّله عامل التسوية).
      console.warn(
        `[StripeEvents] authorization ${paymentIntentId} for cancelled ride ${bookingId} still active after cancel attempts`
      );
      return { ok: false, action: 'cancel_failed', retryable: true };
    }
    return { ok: true, action: 'authorization_cancelled' };
  } catch (error: any) {
    console.error(
      `[StripeEvents] authorization handling for cancelled ride ${bookingId} failed:`,
      error?.message
    );
    return { ok: false, action: 'cancel_failed', retryable: true };
  }
}

/**
 * معالجة حدث Stripe بعد التحقق من توقيعه.
 * received=false → تسوية مالية غير مكتملة: يعيد المسار 5xx ليعيد Stripe
 * إرسال الحدث — لا يُؤكد استلام ما لم يكتمل.
 */
export async function handleStripePaymentEvent(event: any): Promise<{ received: boolean }> {
  // ---------------------------------------------------------------------------
  // payment_intent.succeeded — إثبات نجاح Capture (خدمة مركزية Idempotent
  // تعالج حالة الرحلة الملغاة بالاسترداد بدل PAID).
  // ---------------------------------------------------------------------------
  if (event?.type === 'payment_intent.succeeded') {
    const paymentIntent: any = event.data.object;
    const result = await recordPlatformPaymentCaptured(paymentIntent.id);
    console.log(
      `[Stripe Webhook] payment_intent.succeeded ${paymentIntent.id} → ${result.ok ? 'recorded' : result.retryable ? 'retryable failure' : 'unbound'}`
    );
    if (!result.ok && result.retryable) {
      return { received: false };
    }
    return { received: true };
  }

  // ---------------------------------------------------------------------------
  // payment_intent.payment_failed — فشل تفويض/تحصيل: لا تغيير تشغيلي، ولا
  // إفساد حالة دفع أحدث (PAID/REFUNDED/REFUNDING).
  // ---------------------------------------------------------------------------
  if (event?.type === 'payment_intent.payment_failed') {
    const paymentIntent: any = event.data.object;
    await prismaAny.ride.updateMany({
      where: {
        paymentRef: paymentIntent.id,
        paymentStatus: { notIn: SETTLED_PAYMENT_STATUSES },
      },
      data: {
        paymentStatus: 'PAYMENT_FAILED',
        explanation: `Card payment failed: ${paymentIntent.last_payment_error?.message || 'payment_failed'}`,
      },
    });
    return { received: true };
  }

  // ---------------------------------------------------------------------------
  // checkout.session.completed — حجوزات واتسآب
  // ---------------------------------------------------------------------------
  if (event?.type === 'checkout.session.completed') {
    const session: any = event.data.object;
    const bookingId = session.metadata?.bookingId;
    const source = session.metadata?.source;

    if (!bookingId || source !== 'whatsapp') {
      return { received: true };
    }

    console.log(`[Stripe Webhook] WhatsApp booking #${bookingId} checkout completed`);

    const booking = await prismaAny.ride.findUnique({
      where: { id: parseInt(bookingId) },
      select: {
        id: true,
        status: true,
        price: true,
        userId: true,
        paymentMethod: true,
        paymentStatus: true,
        paymentRef: true,
      },
    });

    if (!booking) {
      console.error(`[Stripe Webhook] Booking #${bookingId} not found`);
      return { received: true };
    }

    if (session.currency !== 'dkk') {
      console.error(`[Stripe Webhook] Booking #${bookingId}: unexpected currency ${session.currency}`);
      return { received: true };
    }

    const expectedAmountOre = Math.round(Number(booking.price) * 100);
    const paidAmountOre = Number(session.amount_total);
    if (!Number.isFinite(paidAmountOre) || paidAmountOre !== expectedAmountOre) {
      console.error(
        `[Stripe Webhook] Booking #${bookingId}: amount mismatch (expected ${expectedAmountOre} øre, paid ${paidAmountOre} øre)`
      );
      return { received: true };
    }

    // Manual Capture: الجلسة تكتمل بحالة 'unpaid' والتفويض مسجل (requires_capture)
    const isAuthorizedOnly = session.payment_status === 'unpaid' && session.payment_intent;
    // معرّف PaymentIntent فقط — لا يُخزَّن cs_ ولا يُمرَّر لأي PaymentIntent API
    const paymentIntentId: string | null = session.payment_intent || null;

    // حجز ملغى: معالجة المال المتأخر — لا تفعيل ولا حالة مالية غير متسقة
    if (booking.status === 'CANCELED') {
      if (!FINAL_PAYMENT_STATUSES.includes(String(booking.paymentStatus || ''))) {
        const settled = await settleLatePaymentOnCancelledRide(
          booking.id,
          paymentIntentId,
          isAuthorizedOnly ? 0 : paidAmountOre
        );
        // تسوية غير مكتملة → 5xx ليعيد Stripe إرسال الحدث (إعادة محاولة آمنة)
        if (!settled.ok) {
          return { received: false };
        }
      }
      return { received: true };
    }

    // تكرار آمن (نفس العملية مسجلة مسبقاً)
    if (paymentIntentId && booking.paymentStatus === 'AUTHORIZED' && booking.paymentRef === paymentIntentId) {
      return { received: true };
    }
    if (paymentIntentId && booking.paymentStatus === 'PAID' && booking.paymentRef === paymentIntentId) {
      return { received: true };
    }

    const claimed = await prismaAny.ride.updateMany({
      where: { id: booking.id, status: 'PENDING' },
      data: {
        status: 'CONFIRMED',
        paymentStatus: isAuthorizedOnly ? 'AUTHORIZED' : 'PAID',
        paymentMethod: 'card',
        paymentRef: paymentIntentId || undefined,
        explanation: isAuthorizedOnly
          ? 'Card amount reserved via WhatsApp - Stripe checkout (captured after ride)'
          : 'Paid via WhatsApp - Stripe checkout',
      },
    });

    if (claimed.count === 0) {
      // حالة تشغيلية متقدمة: نضمن حالة الدفع فقط دون تراجع تشغيلي،
      // ودون استبدال مرجع دفع أحدث بمرجع جلسة قديمة، ودون مساس برحلة ملغاة
      // أو بحالة دفع نهائية.
      await prismaAny.ride.updateMany({
        where: {
          id: booking.id,
          status: { notIn: ['CANCELED', 'REFUNDING', 'REFUNDED'] },
          paymentStatus: { notIn: SETTLED_PAYMENT_STATUSES },
        },
        data: {
          paymentStatus: isAuthorizedOnly ? 'AUTHORIZED' : 'PAID',
          paymentMethod: 'card',
          paymentRef: paymentIntentId || undefined,
        },
      });
      return { received: true };
    }

    // Get user for notification
    const user = await prisma.user.findUnique({
      where: { id: booking.userId },
      select: { email: true, firstName: true },
    });

    if (user) {
      notifyBookingConfirmedUnified(
        { id: booking.userId, email: user.email, firstName: user.firstName },
        {
          id: booking.id,
          pickupTime: new Date().toISOString(),
          riderName: user.firstName,
          pickupAddress: '',
          dropoffAddress: '',
          price: booking.price,
          vehicleTypeId: 1,
        }
      ).catch(() => {});
    }

    // Send WhatsApp confirmation
    const userPhone = session.metadata?.userPhone;
    if (userPhone) {
      try {
        const { sendWAButtons } = await import('@/lib/wa-client');
        const { MSG, CANCEL_BUTTON_LABEL } = await import('@/lib/wa-messages');
        sendWAButtons(userPhone, MSG.paymentConfirmed.en(booking.id), [
          { id: `cancel_ride_${booking.id}`, title: CANCEL_BUTTON_LABEL.en },
        ]).catch(() => {});
      } catch {}
    }

    // Trigger driver assignment
    if ((global as any).checkForNewRides) {
      (global as any).checkForNewRides();
    }
  }

  return { received: true };
}

export interface ConfirmWhatsAppCheckoutResult {
  status: number;
  ok: boolean;
  authorized?: boolean;
  alreadyPaid?: boolean;
  paymentStatus?: string;
  error?: string;
}

/**
 * تأكيد دفع واتسآب من صفحة نجاح المتصفح (Fallback للـ Webhook):
 * تأخذ الجلسة بعد جلبها من Stripe وتنفذ نفس المنطق الموحد:
 *   - التحقق من ملكية/ربط الجلسة بالحجز قبل أي اعتبار للتكرار أو الدفع.
 *   - حجز ملغى → معالجة المال المتأخر (استرداد/إلغاء تفويض) بلا تفعيل.
 *   - كل التحديثات شرطية ذرية — لا استبدال مرجع أحدث ولا مساس بحالة نهائية.
 */
export async function confirmWhatsAppCheckout(
  bookingId: number,
  session: any
): Promise<ConfirmWhatsAppCheckoutResult> {
  const booking = await prismaAny.ride.findUnique({
    where: { id: bookingId },
    select: { id: true, status: true, price: true, userId: true, paymentStatus: true, paymentRef: true },
  });

  if (!booking) {
    return { status: 404, ok: false, error: 'Booking not found' };
  }

  // التحقق من ملكية/ربط الجلسة بالحجز قبل أي اعتبار للتكرار أو الدفع:
  // جلسة لا تنتمي لهذا الحجز لا تُرجع alreadyPaid ولا تؤكد أي شيء.
  if (String(session?.metadata?.bookingId) !== String(bookingId)) {
    console.error(`[WA Confirm] Session does not match booking ${bookingId}`);
    return { status: 400, ok: false, error: 'Session does not match booking' };
  }

  // Idempotency: if already paid, nothing more to do.
  if (booking.paymentStatus === 'PAID') {
    return { status: 200, ok: true, alreadyPaid: true };
  }

  // Manual Capture: الجلسة تكتمل بحالة 'unpaid' والتفويض مسجل (requires_capture)
  const isAuthorizedOnly = session.payment_status === 'unpaid' && session.payment_intent;
  if (session.payment_status !== 'paid' && !isAuthorizedOnly) {
    return { status: 402, ok: false, paymentStatus: session.payment_status };
  }

  if (session.currency !== 'dkk') {
    console.error(`[WA Confirm] Booking #${bookingId}: unexpected currency ${session.currency}`);
    return { status: 400, ok: false, error: 'Unexpected currency' };
  }

  // Never trust the checkout amount without cross-checking the DB price.
  const expectedAmountOre = Math.round(Number(booking.price) * 100);
  const paidAmountOre = Number(session.amount_total);
  if (!Number.isFinite(paidAmountOre) || paidAmountOre !== expectedAmountOre) {
    console.error(`[WA Confirm] Booking #${bookingId}: amount mismatch`);
    return { status: 400, ok: false, error: 'Payment amount mismatch' };
  }

  // معرّف PaymentIntent فقط — لا يُخزَّن cs_ ولا يُمرَّر لأي PaymentIntent API
  const paymentIntentId: string | null = session.payment_intent || null;

  // حجز ملغى: معالجة المال المتأخر — لا تفعيل ولا حالة مالية غير متسقة.
  // تسوية غير مكتملة → 500 (إعادة محاولة من العميل أو من Webhook Stripe).
  if (booking.status === 'CANCELED') {
    if (!FINAL_PAYMENT_STATUSES.includes(String(booking.paymentStatus || ''))) {
      const settled = await settleLatePaymentOnCancelledRide(
        booking.id,
        paymentIntentId,
        isAuthorizedOnly ? 0 : paidAmountOre
      );
      if (!settled.ok) {
        return { status: 500, ok: false, error: 'Payment settlement pending — please retry' };
      }
    }
    return { status: 200, ok: true };
  }

  // تكرار آمن (نفس العملية مسجلة مسبقاً)
  if (paymentIntentId && booking.paymentStatus === 'AUTHORIZED' && booking.paymentRef === paymentIntentId) {
    return { status: 200, ok: true, authorized: true };
  }

  // الانتقال الذري من PENDING إلى CONFIRMED — التفويض AUTHORIZED والتحصيل بعد الرحلة
  const claimed = await prismaAny.ride.updateMany({
    where: { id: bookingId, status: 'PENDING' },
    data: {
      status: 'CONFIRMED',
      paymentStatus: isAuthorizedOnly ? 'AUTHORIZED' : 'PAID',
      paymentMethod: 'card',
      paymentRef: paymentIntentId || undefined,
      explanation: isAuthorizedOnly
        ? 'Card amount reserved via WhatsApp - Stripe checkout (captured after ride)'
        : 'Paid via WhatsApp - Stripe checkout',
    },
  });

  if (claimed.count === 0) {
    // تكرار آمن أو حالة تشغيلية متقدمة — الدفع فقط بلا تراجع، دون استبدال
    // مرجع أحدث ودون مساس برحلة ملغاة أو بحالة دفع نهائية.
    await prismaAny.ride.updateMany({
      where: {
        id: bookingId,
        status: { notIn: ['CANCELED', 'REFUNDING', 'REFUNDED'] },
        paymentStatus: { notIn: SETTLED_PAYMENT_STATUSES },
      },
      data: {
        paymentStatus: isAuthorizedOnly ? 'AUTHORIZED' : 'PAID',
        paymentMethod: 'card',
        paymentRef: paymentIntentId || undefined,
      },
    });
  }

  // Notify the customer on WhatsApp.
  const userPhone = session?.metadata?.userPhone;
  if (userPhone) {
    try {
      const { sendWAButtons } = await import('@/lib/wa-client');
      const { MSG, CANCEL_BUTTON_LABEL } = await import('@/lib/wa-messages');
      sendWAButtons(userPhone, MSG.paymentConfirmed.en(bookingId), [
        { id: `cancel_ride_${bookingId}`, title: CANCEL_BUTTON_LABEL.en },
      ]).catch(() => {});
    } catch {}
  }

  // Trigger driver assignment.
  if ((global as any).checkForNewRides) {
    (global as any).checkForNewRides();
  }

  return { status: 200, ok: true };
}
