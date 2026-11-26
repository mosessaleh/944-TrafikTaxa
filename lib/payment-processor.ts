import { prisma } from './db';
import { stripe, releaseAuthorization } from './stripe';
import { decryptPaymentToken } from './crypto';
import { computePrice } from '@/lib/price';

/**
 * Payment Processor Service
 * Handles post-trip payment processing for completed rides
 */

export interface PaymentResult {
  success: boolean;
  transactionId?: string;
  error?: string;
  requiresAction?: boolean;
  actionUrl?: string;
  refundId?: string;
  refundedAmountDkk?: number;
  canceledAuthorization?: boolean;
  // فارق غير محصَّل عندما يكون المبلغ النهائي أعلى من التفويض (بالـøre)
  shortfallOre?: number;
  // المبلغ المحصَّل فعلياً في Capture (amount_received بالـøre)
  capturedOre?: number;
  // كود آلي لتصنيف الفشل (AUTH_EXPIRED / AUTH_CANCELED ...)
  code?: string;
  additionalChargeAmountDkk?: number;
}

/**
 * Process payments for completed but unpaid rides
 */
export async function processCompletedTripPayments(): Promise<{
  processed: number;
  successful: number;
  failed: number;
  errors: string[];
}> {
  const results = {
    processed: 0,
    successful: 0,
    failed: 0,
    errors: [] as string[]
  };

  const now = new Date();

  try {
    // المسار القديم (إداري يدوي/كروب) يعمل الآن فقط للرحلات القديمة التي
    // لا تملك مهمة تسوية Outbox — الرحلات الجديدة تُحصَّل عبر ride-settlement
    // بمفتاح Idempotency ثابت، ولا يجوز تحصيلها من مسارين.
    const completedUnpaidTrips = await (prisma as any).ride.findMany({
      where: {
        status: 'COMPLETED',
        RideSettlement: { is: null },
        OR: [
          { paymentStatus: 'PENDING_PAYMENT' },
          { paymentStatus: 'UNPAID' },
          { paymentStatus: 'AUTHORIZED' }, // Authorized payments that need to be captured
          {
            paymentStatus: 'PENDING_PAYMENT',
            paymentRetryCount: { lt: 5 },
            paymentNextRetry: { lte: now }
          },
          {
            paymentStatus: 'UNPAID',
            paymentRetryCount: { lt: 5 },
            paymentNextRetry: { lte: now }
          }
        ],
        savedPaymentMethodId: { not: null }
      },
      include: {
        savedPaymentMethod: true,
        user: true
      }
    });

    console.log(`Found ${completedUnpaidTrips.length} completed trips pending payment`);

    for (const trip of completedUnpaidTrips) {
      results.processed++;

      try {
        const paymentResult = await chargeSavedPaymentMethod(trip);

        if (paymentResult.success) {
          results.successful++;
          console.log(`✅ Payment successful for trip ${trip.id}, transaction: ${paymentResult.transactionId}`);
        } else {
          results.failed++;
          const errorMsg = `❌ Payment failed for trip ${trip.id}: ${paymentResult.error}`;
          results.errors.push(errorMsg);
          console.error(errorMsg);

          // Handle specific error types
          await handlePaymentFailure(trip, paymentResult);
        }
      } catch (error: any) {
        results.failed++;
        const errorMsg = `💥 Exception processing trip ${trip.id}: ${error.message}`;
        results.errors.push(errorMsg);
        console.error(errorMsg);
      }
    }

  } catch (error: any) {
    console.error('Error in payment processor:', error);
    results.errors.push(`Payment processor error: ${error.message}`);
  }

  return results;
}

/**
 * Authorize and capture card payment (for booking confirmation)
 */
export async function authorizeCardPayment(booking: any, paymentMethod: any): Promise<PaymentResult> {
  console.log(`[DEBUG] authorizeCardPayment called for booking ${booking.id}, paymentMethod:`, {
    id: paymentMethod?.id,
    provider: paymentMethod?.provider,
    type: paymentMethod?.type
  });

  if (!paymentMethod || paymentMethod.provider !== 'stripe') {
    return {
      success: false,
      error: 'Only Stripe card payments are supported for authorization'
    };
  }

  const stripeClient = stripe();
  const paymentMethodToken = decryptPaymentToken(paymentMethod.token);

  try {
    // Get the user's Stripe customer ID from database
    const user = await prisma.user.findUnique({
      where: { id: booking.userId },
      select: { stripeCustomerId: true }
    });

    console.log(`[DEBUG] User stripeCustomerId:`, user?.stripeCustomerId);

    if (!user?.stripeCustomerId) {
      return {
        success: false,
        error: 'User does not have a Stripe customer account. Please add a payment method first.'
      };
    }

    // Ensure the payment method is attached to the customer
    try {
      await stripeClient.paymentMethods.attach(paymentMethodToken, { customer: user.stripeCustomerId });
    } catch (attachError: any) {
      // Ignore if already attached
      if (!attachError.message?.includes('already attached')) {
        console.log(`[DEBUG] Attach error (non-critical):`, attachError.message);
      }
    }

    // Recalculate price to prevent tampering
    const recalculatedBookingPrice = await computePrice(
      booking.distanceKm || 0,
      booking.durationMin || 0,
      new Date(),
      booking.vehicleTypeId,
    );
    const bookingAmountOre = Math.round(recalculatedBookingPrice * 100);

    // Create payment intent with manual capture (authorize only)
    const paymentIntent = await stripeClient.paymentIntents.create({
      amount: bookingAmountOre,
      currency: 'dkk',
      customer: user.stripeCustomerId, // Required for payment methods from setup intents
      payment_method_types: ['card'],
      confirm: false, // Don't confirm yet
      capture_method: 'manual' // Authorize only, capture later
    });

    // Confirm the payment intent with the specific payment method
    const confirmedIntent = await stripeClient.paymentIntents.confirm(paymentIntent.id, {
      payment_method: paymentMethodToken
    });

    if (confirmedIntent.status === 'requires_capture') {
      // Payment authorized successfully - save Payment Intent ID for later capture
      await (prisma as any).ride.update({
        where: { id: booking.id },
        data: {
          paymentStatus: 'AUTHORIZED', // Payment is authorized but not captured yet
          paymentRef: confirmedIntent.id // Store Payment Intent ID
        }
      });

      return {
        success: true,
        transactionId: confirmedIntent.id
      };
    } else if (confirmedIntent.status === 'succeeded') {
      // Payment captured successfully (unexpected for manual capture, but handle it)
      await (prisma as any).ride.update({
        where: { id: booking.id },
        data: {
          paymentRef: confirmedIntent.id // Store Payment Intent ID
        }
      });

      return {
        success: true,
        transactionId: confirmedIntent.id
      };
    } else if (confirmedIntent.status === 'requires_action') {
      // Handle 3D Secure or other authentication requirements
      return {
        success: false,
        requiresAction: true,
        actionUrl: confirmedIntent.next_action?.redirect_to_url?.url || undefined,
        error: 'Customer authentication required'
      };
    } else {
      // Payment failed
      return {
        success: false,
        error: `Payment ${confirmedIntent.status}: ${confirmedIntent.last_payment_error?.message || 'Unknown error'}`
      };
    }

  } catch (error: any) {
    // Handle Stripe-specific errors
    if (error.type === 'card_error') {
      return {
        success: false,
        error: `Card error: ${error.message}`
      };
    }

    return {
      success: false,
      error: `Stripe error: ${error.message}`
    };
  }
}

export interface ChargeOptions {
  // مفتاح Idempotency ثابت لكل عملية مالية — لا يُنشأ مفتاح جديد عند إعادة
  // المحاولة لنفس العملية (يمنع تحصيلاً مزدوجاً عند تعطل الخادم بين نجاح
  // Stripe وفشل تحديث MySQL).
  idempotencyKey?: string;
}

// =============================================================================
// خطة التقاط التفويض (Authorization → Capture) — دالة نقية قابلة للاختبار
// =============================================================================

export type StripeCapturePlan =
  | { action: 'no_op'; reason: 'already_captured' | 'nothing_to_capture' }
  | { action: 'capture_full'; captureOre: number }
  | { action: 'capture_partial'; captureOre: number; releaseOre: number }
  | { action: 'capture_with_shortfall'; captureOre: number; shortfallOre: number };

/**
 * يقرر كيف يُحصَّل تفويض موجود:
 *   - المبلغ النهائي == التفويض → Capture كامل.
 *   - المبلغ النهائي < التفويض → Partial Capture + تحرير الباقي.
 *   - المبلغ النهائي > التفويض → Capture كامل للتفويض + فارق غير محصَّل
 *     (يُسجَّل كالتزام إضافي موثق — لا تحصيل غير مصرح).
 * المبالغ بالـøre (أعداد صحيحة — بلا أخطاء فاصلة عشرية).
 */
export function planStripeCapture(
  authorizedAmountOre: number,
  finalAmountOre: number
): StripeCapturePlan {
  const authorized = Math.max(0, Math.round(authorizedAmountOre));
  const final = Math.max(0, Math.round(finalAmountOre));

  if (authorized <= 0) return { action: 'no_op', reason: 'nothing_to_capture' };
  if (final <= 0) return { action: 'no_op', reason: 'nothing_to_capture' };

  if (final === authorized) return { action: 'capture_full', captureOre: authorized };
  if (final < authorized) {
    return { action: 'capture_partial', captureOre: final, releaseOre: authorized - final };
  }
  return { action: 'capture_with_shortfall', captureOre: authorized, shortfallOre: final - authorized };
}

/**
 * Charge a saved payment method for a completed trip
 */
export async function chargeSavedPaymentMethod(trip: any, options?: ChargeOptions): Promise<PaymentResult> {
  console.log(`💳 chargeSavedPaymentMethod called for trip ${trip.id}`);
  console.log(`Trip data:`, {
    savedPaymentMethodId: trip.savedPaymentMethodId,
    paymentMethod: trip.paymentMethod,
    paymentStatus: trip.paymentStatus,
    paymentRef: trip.paymentRef,
    price: trip.price,
    captureAmount: trip.captureAmount,
    hasUserPaymentMethod: !!trip.userpaymentmethod
  });

  const paymentMethod = trip.savedPaymentMethod;

  if (!paymentMethod) {
    console.log(`❌ No saved payment method found for trip ${trip.id}`);
    return {
      success: false,
      error: 'No saved payment method found'
    };
  }

  console.log(`✅ Found payment method: ${paymentMethod.provider} for trip ${trip.id}`);

  try {
    switch (paymentMethod.provider) {
      case 'stripe':
        return await chargeStripePaymentMethod(trip, paymentMethod, options);

      case 'paypal':
        return await chargePayPalPaymentMethod(trip, paymentMethod);

      case 'revolut':
        return await chargeRevolutPaymentMethod(trip, paymentMethod);

      default:
        return {
          success: false,
          error: `Unsupported payment provider: ${paymentMethod.provider}`
        };
    }
  } catch (error: any) {
    return {
      success: false,
      error: `Payment processing error: ${error.message}`
    };
  }
}

/**
 * يحوّل مرجع دفع قد يكون Checkout Session (cs_) إلى معرف PaymentIntent (pi_):
 *   - cs_ → جلب الجلسة من Stripe وإرجاع payment_intent المرتبط بها (قد يكون
 *     null إذا لم يكمل العميل الدفع بعد) — لا يُمرَّر cs_ لأي PaymentIntent API.
 *   - pi_ → المرجع نفسه.
 *   - أي شكل آخر (PayPal/Revolut/يدوي) → null (غير Stripe).
 */
export async function resolvePaymentIntentRef(
  paymentRef: string | null | undefined,
  stripeClient: any
): Promise<{ intentId: string | null; session: any | null; retrieveFailed: boolean }> {
  if (!paymentRef) return { intentId: null, session: null, retrieveFailed: false };
  if (paymentRef.startsWith('pi_')) return { intentId: paymentRef, session: null, retrieveFailed: false };
  if (paymentRef.startsWith('cs_')) {
    try {
      const session = await stripeClient.checkout.sessions.retrieve(paymentRef);
      return { intentId: session?.payment_intent || null, session, retrieveFailed: false };
    } catch (error: any) {
      console.warn(`[Payment] Could not resolve checkout session ${paymentRef}:`, error?.message);
      return { intentId: null, session: null, retrieveFailed: true };
    }
  }
  return { intentId: null, session: null, retrieveFailed: false };
}

/**
 * استرداد مبلغ محصَّل فعلاً عند الإلغاء (captured - fee) بمفتاح Idempotency
 * ثابت لكل رحلة — لا Refund مكرر عند إعادة المحاولة.
 */
async function refundCapturedForCancellation(
  stripeClient: any,
  rideId: number,
  intentId: string,
  capturedDkk: number,
  feeDkk: number
): Promise<PaymentResult> {
  const refundDkk = Math.max(0, Math.round((capturedDkk - feeDkk) * 100) / 100);
  if (refundDkk <= 0) {
    return { success: true, transactionId: intentId, refundedAmountDkk: 0 };
  }
  try {
    const refund = await stripeClient.refunds.create(
      { payment_intent: intentId, amount: Math.round(refundDkk * 100) },
      { idempotencyKey: `ride-${rideId}-cancel-refund` }
    );
    return {
      success: true,
      transactionId: intentId,
      refundId: refund.id,
      refundedAmountDkk: refundDkk
    };
  } catch (error: any) {
    return { success: false, error: `Refund failed: ${error?.message || 'unknown error'}` };
  }
}

/**
 * Charge a fixed cancellation fee with proper authorization cancel/refund handling.
 * `feeDkk` is the cancellation fee amount in DKK (0 = full refund, no fee).
 *
 * المسار مدفوع بالحالة الفعلية لدى Stripe (retrieve) وليس بالحالة المحلية:
 *   - cs_ بلا PI → إنهاء صلاحية الجلسة (منع إتمام دفع غير مرغوب بعد الإلغاء)
 *   - requires_capture → إلغاء التفويض (تحرير المبلغ) ثم رسوم الإلغاء إن وجدت
 *   - succeeded → استرداد (المحصَّل − الرسوم) بمفتاح Idempotency ثابت
 *   - canceled → التفويض أُلغي مسبقاً (نتيجة الإلغاء نفسها)
 *   - unexpected_state → إعادة استرجاع الحالة والتصرف وفقها — لا افتراض
 *   - تعذر الاستعلام → فشل قابل لإعادة المحاولة — لا تحصيل تخميني
 */
export async function chargeCancellationFee(trip: any, feeDkk: number = 0): Promise<PaymentResult> {
  const stripeClient = stripe();
  const paymentMethod = trip.savedPaymentMethod;
  const rawRef = trip.paymentRef;

  const fee = Math.max(0, Math.round(feeDkk));

  const { intentId, session, retrieveFailed } = await resolvePaymentIntentRef(rawRef, stripeClient);

  // جلسة Checkout لم تكتمل (لا PI بعد): إنهاء صلاحيتها يمنع إتمام دفع
  // غير مرغوب بعد إلغاء الحجز — ولا يُعتبر إنهاؤها ناجحاً إلا بعد التحقق
  // من الحالة الفعلية للجلسة لدى Stripe.
  if (rawRef?.startsWith('cs_') && !intentId) {
    // تعذر جلب الجلسة أصلاً → لا يمكن التحقق من حالة الدفع → فشل قابل لإعادة المحاولة
    if (retrieveFailed || !session) {
      return {
        success: false,
        code: 'SESSION_RETRIEVE_FAILED',
        error: 'Could not verify checkout session state — will retry'
      };
    }

    const sessionStatus = String(session.status || '');
    if (sessionStatus === 'open') {
      let expired = false;
      try {
        await stripeClient.checkout.sessions.expire(rawRef);
        expired = true;
      } catch (expireError: any) {
        console.warn(`[Cancel] Could not expire checkout session ${rawRef}:`, expireError?.message);
      }
      // التحقق الفعلي: الجلسة لا تعتبر منتهية إلا إذا أكدتها Stripe
      if (!expired) {
        let verified: any = null;
        try {
          verified = await stripeClient.checkout.sessions.retrieve(rawRef);
        } catch (verifyError: any) {
          console.warn(`[Cancel] Could not verify session ${rawRef} after expire:`, verifyError?.message);
        }
        if (!verified || verified.status === 'open') {
          return {
            success: false,
            code: 'SESSION_EXPIRE_FAILED',
            error: 'Checkout session still open — will retry'
          };
        }
        // الجلسة انتهت/اكتملت أثناء المحاولة — النتيجة الفعلية معتمدة
      }
    } else if (sessionStatus === 'complete') {
      // العميل أكمل الدفع ولم يظهر PI بعد — حالة عابرة يُعيد فحصها
      // Webhook لاحقاً؛ لا نجاح متوهَّم هنا
      return {
        success: false,
        code: 'SESSION_COMPLETE_NO_INTENT',
        error: 'Checkout session completed but no Payment Intent yet — will retry'
      };
    } else if (sessionStatus !== 'expired') {
      // حالة غير متوقعة — لا نجاح دون تحقق
      return {
        success: false,
        code: 'SESSION_UNEXPECTED_STATE',
        error: `Checkout session in unexpected state: ${sessionStatus}`
      };
    }

    if (fee > 0) {
      return await chargeCancellationAmount(trip, paymentMethod, fee);
    }
    return { success: true, transactionId: rawRef };
  }

  // لا مرجع Stripe صالح (PayPal/Revolut/يدوي) — السلوك السابق كما هو
  if (!intentId) {
    if (fee > 0) {
      return await chargeCancellationAmount(trip, paymentMethod, fee);
    }
    return { success: true, transactionId: rawRef };
  }

  console.log(`💳 chargeCancellationFee for trip ${trip.id}`, {
    intentId,
    fee,
  });

  let intent: any = null;
  try {
    intent = await stripeClient.paymentIntents.retrieve(intentId);
  } catch (retrieveError: any) {
    console.error(`[Cancel] Could not retrieve PaymentIntent ${intentId}:`, retrieveError?.message);
    return {
      success: false,
      code: 'AUTH_RETRIEVE_FAILED',
      error: 'Could not verify payment state — will retry'
    };
  }

  // 1) المبلغ محصَّل فعلاً → استرداد (المحصَّل − الرسوم) — لا مساس برسوم بلا أساس
  if (intent.status === 'succeeded') {
    const capturedDkk = (Number(intent.amount_received ?? intent.amount ?? 0)) / 100;
    return await refundCapturedForCancellation(stripeClient, trip.id, intentId, capturedDkk, fee);
  }

  // 2) تفويض نشط (أو قيد المعالجة) → إلغاؤه، ثم رسوم الإلغاء إن وُجدت
  if (intent.status === 'requires_capture' || intent.status === 'processing') {
    let cancelOutcome: 'canceled' | 'succeeded' | null = null;
    try {
      await stripeClient.paymentIntents.cancel(intentId);
      cancelOutcome = 'canceled';
    } catch (cancelError: any) {
      if (cancelError?.code === 'payment_intent_unexpected_state') {
        // لا افتراض: التحقق من الحالة الفعلية بعد رفض الإلغاء
        let current: any = null;
        try {
          current = await stripeClient.paymentIntents.retrieve(intentId);
        } catch (recheckError: any) {
          return {
            success: false,
            code: 'AUTH_RETRIEVE_FAILED',
            error: 'Could not verify payment state after cancel conflict — will retry'
          };
        }
        if (current?.status === 'canceled') {
          cancelOutcome = 'canceled';
        } else if (current?.status === 'succeeded') {
          cancelOutcome = 'succeeded';
        } else if (current?.status === 'requires_capture') {
          // سباق مع عملية أخرى — إعادة محاولة إلغاء واحدة
          try {
            await stripeClient.paymentIntents.cancel(intentId);
            cancelOutcome = 'canceled';
          } catch (retryError: any) {
            return {
              success: false,
              code: 'AUTH_UNEXPECTED_STATE',
              error: `Failed to cancel authorization: ${retryError?.message || 'unknown error'}`
            };
          }
        } else {
          return {
            success: false,
            code: 'AUTH_UNSUPPORTED_STATE',
            error: `Payment Intent in unexpected state: ${current?.status}`
          };
        }
      } else {
        return {
          success: false,
          error: `Failed to cancel authorization: ${cancelError?.message || 'unknown error'}`
        };
      }
    }

    // حُصِّل المبلغ أثناء السباق (Capture فاز بالإلغاء) → استرداد وفق القاعدة
    if (cancelOutcome === 'succeeded') {
      let current: any = null;
      try {
        current = await stripeClient.paymentIntents.retrieve(intentId);
      } catch {
        return { success: false, code: 'AUTH_RETRIEVE_FAILED', error: 'Could not verify captured amount — will retry' };
      }
      const capturedDkk = (Number(current.amount_received ?? current.amount ?? 0)) / 100;
      return await refundCapturedForCancellation(stripeClient, trip.id, intentId, capturedDkk, fee);
    }

    if (fee > 0) {
      return await chargeCancellationAmount(trip, paymentMethod, fee);
    }
    return { success: true, transactionId: intentId, canceledAuthorization: true };
  }

  // 3) التفويض أُلغي مسبقاً (إعادة طلب بعد انهيار جزئي) — النتيجة نفسها
  if (intent.status === 'canceled') {
    if (fee > 0) {
      return await chargeCancellationAmount(trip, paymentMethod, fee);
    }
    return { success: true, transactionId: intentId, canceledAuthorization: true };
  }

  // requires_payment_method / requires_action / حالات أخرى: لا نجاح دون تحقق
  return {
    success: false,
    code: 'AUTH_UNSUPPORTED_STATE',
    error: `Payment Intent in unexpected state: ${intent.status}`
  };
}

/**
 * Charge the cancellation fee amount to the customer's saved payment method.
 */
async function chargeCancellationAmount(trip: any, paymentMethod: any, amountDkk: number): Promise<PaymentResult> {
  if (amountDkk <= 0) {
    return { success: true, transactionId: trip.paymentRef };
  }

  if (!paymentMethod) {
    return { success: false, error: 'No saved payment method found' };
  }

  if (paymentMethod.provider !== 'stripe') {
    return { success: false, error: `Unsupported payment provider: ${paymentMethod.provider}` };
  }

  const stripeClient = stripe();
  const paymentMethodToken = decryptPaymentToken(paymentMethod.token);

  const user = await prisma.user.findUnique({
    where: { id: trip.userId },
    select: { stripeCustomerId: true }
  });

  if (!user?.stripeCustomerId) {
    return { success: false, error: 'User does not have a Stripe customer account' };
  }

  try {
    const paymentIntent = await stripeClient.paymentIntents.create(
      {
        amount: Math.round(amountDkk * 100),
        currency: 'dkk',
        payment_method: paymentMethodToken,
        customer: user.stripeCustomerId,
        confirm: true,
        automatic_payment_methods: {
          enabled: true,
          allow_redirects: 'never'
        }
      },
      // مفتاح Idempotency ثابت لكل رحلة: لا رسوم إلغاء مكررة عند إعادة المحاولة
      { idempotencyKey: `ride-${trip.id}-cancel-fee` }
    );

    if (paymentIntent.status === 'succeeded') {
      return {
        success: true,
        transactionId: paymentIntent.id
      };
    }

    if (paymentIntent.status === 'requires_action') {
      return {
        success: false,
        requiresAction: true,
        actionUrl: paymentIntent.next_action?.redirect_to_url?.url || undefined,
        error: 'Customer authentication required'
      };
    }

    return {
      success: false,
      error: `Payment ${paymentIntent.status}: ${paymentIntent.last_payment_error?.message || 'Unknown error'}`
    };
  } catch (error: any) {
    if (error.type === 'card_error') {
      return {
        success: false,
        error: `Card error: ${error.message}`
      };
    }

    return {
      success: false,
      error: `Stripe error: ${error.message}`
    };
  }
}

export type CancellationPaymentResult = {
  success: boolean;
  refunded: boolean;
  chargedFeeDkk: number;
  error?: string;
};

/**
 * Apply cancellation money movement based on the ride's payment method.
 * - 'card': refund (price - fee) via Stripe, or charge the fee after cancelling an authorization.
 * - 'invoice': cancel/refund the active invoice(s); a fee becomes a new unpaid invoice.
 * - 'meter' / 'cash' / other: no automatic refund or charge.
 */
export async function applyCancellationPayment(
  ride: any,
  feeDkk: number = 0
): Promise<CancellationPaymentResult> {
  const method = ride.paymentMethod;
  const fee = Math.max(0, Math.round(feeDkk));

  if (method === 'card') {
    if (!ride.paymentRef) {
      // لا تفويض/تحصيل سابق — إن وُجدت رسوم وبطاقة محفوظة تُحصَّل الرسوم
      // مباشرة بمفتاح Idempotency ثابت (لا تُهمل الرسوم بصمت).
      if (fee > 0 && ride.savedPaymentMethod) {
        const feeResult = await chargeCancellationAmount(ride, ride.savedPaymentMethod, fee);
        if (!feeResult.success) {
          return { success: false, refunded: false, chargedFeeDkk: 0, error: feeResult.error };
        }
        return { success: true, refunded: false, chargedFeeDkk: fee };
      }
      return { success: true, refunded: false, chargedFeeDkk: 0 };
    }
    const result = await chargeCancellationFee({ ...ride }, fee);
    if (!result.success) {
      return { success: false, refunded: false, chargedFeeDkk: 0, error: result.error };
    }
    const refunded = Boolean(result.refundId || result.canceledAuthorization);
    return { success: true, refunded, chargedFeeDkk: fee };
  }

  if (method === 'invoice') {
    const activeInvoices = await prisma.invoice.findMany({
      where: { rideId: ride.id, status: 1 }
    });

    for (const inv of activeInvoices) {
      await prisma.invoice.update({
        where: { id: inv.id },
        data: {
          status: 0,
          paymentStatus: inv.paymentStatus === 'PAID' ? 'REFUNDED' : 'CANCELED',
          paymentNotes: fee > 0 ? `Cancellation fee ${fee} DKK applied` : 'Cancelled - no charge'
        }
      });
    }

    if (fee > 0) {
      // رقم فاتورة حتمي لكل رحلة + فحص وجود مسبق: إعادة المحاولة لا تُنشئ
      // فاتورتي رسوم مكررتين (Idempotent).
      const feeInvoiceNumber = `CANCEL-${ride.id}`;
      const existingFeeInvoice = await prisma.invoice.findFirst({
        where: { invoiceNumber: feeInvoiceNumber }
      });
      if (!existingFeeInvoice) {
        await prisma.invoice.create({
          data: {
            invoiceNumber: feeInvoiceNumber,
            userId: ride.userId,
            rideId: ride.id,
            dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            paymentStatus: 'UNPAID',
            status: 1,
            paymentMethod: 'invoice',
            paymentAmount: fee
          }
        });
      }
    }

    return { success: true, refunded: activeInvoices.length > 0, chargedFeeDkk: fee };
  }

  return { success: true, refunded: false, chargedFeeDkk: 0 };
}

/**
 * المبلغ المعتمد للتحصيل بالـøre: السعر النهائي (finalPrice/finalPriceOre)
 * أولاً — لا يُعاد حساب السعر وقت التحصيل — ثم سعر الرحلة الكامل بالكرون،
 * والحساب القديم يبقى فقط كمسار ارتجاعي للصفوف القديمة بلا سعر.
 */
export async function resolveChargeAmountOre(trip: any): Promise<number> {
  const agreedDkk =
    typeof trip.finalPrice === 'number' && Number.isFinite(trip.finalPrice) && trip.finalPrice >= 0
      ? trip.finalPrice
      : typeof trip.finalPriceOre === 'number' && trip.finalPriceOre >= 0
        ? trip.finalPriceOre / 100
        : null;

  let safeAmountDkk: number;
  if (agreedDkk !== null) {
    safeAmountDkk = Math.round(agreedDkk * 100) / 100;
  } else if (typeof trip.price === 'number' && Number.isFinite(trip.price) && trip.price >= 0) {
    safeAmountDkk = Math.round(trip.price);
  } else {
    const recalculatedPrice = await computePrice(
      trip.distanceKm || 0,
      trip.durationMin || 0,
      new Date(),
      trip.vehicleTypeId,
    );
    safeAmountDkk = Math.max(0, Math.round(recalculatedPrice));
  }
  return Math.round(safeAmountDkk * 100);
}

/**
 * تحصيل تفويض قائم مرتبط بالرحلة (Authorization عند الحجز → Capture بعد
 * اكتمال الرحلة) — يعمل حتى بدون بطاقة محفوظة (بطاقة جديدة بلا حفظ)،
 * ويتحقق من ربط العملية بالرحلة قبل التنفيذ:
 *   - succeeded → محصَّل مسبقاً (تعافٍ من انهيار) — لا Capture ثانٍ.
 *   - requires_capture → Capture وفق الخطة (كامل/جزئي/بفارق).
 *   - canceled → التفويض أُلغي/انتهت صلاحيته — لا تحصيل غير مصرح.
 *   - تعذر الاستعلام → فشل قابل لإعادة المحاولة (لا تحصيل تخميني).
 * المبلغ المسجل محلياً = المبلغ المحصَّل فعلياً (amount_received)، وليس
 * مبلغ التفويض الأصلي — مهم في Partial Capture.
 */
export async function captureAuthorizedPaymentIntent(
  trip: any,
  options?: ChargeOptions
): Promise<PaymentResult> {
  const amountOre = await resolveChargeAmountOre(trip);
  const rawRef = trip.paymentRef;

  if (!rawRef) {
    return { success: false, code: 'NO_AUTHORIZATION', error: 'No authorization to capture' };
  }
  if (amountOre <= 0) {
    return { success: false, error: 'Invalid capture amount' };
  }

  let stripeClient: any = null;
  try {
    stripeClient = stripe();
  } catch (stripeInitError: any) {
    // Stripe غير متاح (بيئة اختبار/تهيئة ناقصة) — فشل قابل لإعادة المحاولة
    return {
      success: false,
      code: 'AUTH_RETRIEVE_FAILED',
      error: 'Could not verify authorization state — will retry',
    };
  }

  // مرجع Checkout Session (cs_) يُحوَّل إلى PaymentIntent الفعلي (pi_):
  // لا يُمرَّر cs_ لأي PaymentIntent API، وجلسة لم تكتمل بلا تفويض
  // تعني عدم وجود ما يُحصَّل.
  const resolved = await resolvePaymentIntentRef(rawRef, stripeClient);
  if (resolved.retrieveFailed) {
    return {
      success: false,
      code: 'AUTH_RETRIEVE_FAILED',
      error: 'Could not resolve payment reference — will retry',
    };
  }
  const paymentIntentId = resolved.intentId;
  if (!paymentIntentId) {
    return { success: false, code: 'NO_AUTHORIZATION', error: 'No authorization to capture' };
  }

  // التحقق من الربط: إن وُجد ربط موثوق لغير هذه الرحلة → رفض التحصيل
  try {
    const binding = await (prisma as any).cardPayment.findUnique({
      where: { paymentIntentId },
      select: { rideId: true },
    });
    if (binding?.rideId && Number(binding.rideId) !== Number(trip.id)) {
      console.error(`[Capture] Payment Intent ${paymentIntentId} is bound to ride ${binding.rideId}, not ${trip.id}`);
      return { success: false, code: 'AUTH_BOUND_TO_OTHER', error: 'Authorization is bound to another booking' };
    }
  } catch (bindingError: any) {
    console.warn('[Capture] binding check failed (proceeding with Stripe state check):', bindingError?.message);
  }

  let existingIntent: any = null;
  try {
    existingIntent = await stripeClient.paymentIntents.retrieve(paymentIntentId);
  } catch (retrieveError: any) {
    console.log(`⚠️ Could not retrieve Payment Intent ${paymentIntentId}: ${retrieveError.message}`);
  }

  if (!existingIntent) {
    return {
      success: false,
      code: 'AUTH_RETRIEVE_FAILED',
      error: 'Could not verify authorization state — will retry',
    };
  }

  if (existingIntent.status === 'succeeded') {
    // انهيار سابق بعد Capture ناجح — تأكيد الحالة محلياً بلا Capture ثانٍ،
    // وتسجيل المبلغ المحصَّل فعلياً (amount_received).
    await updateTripPaymentSuccess(trip.id, {
      transactionId: existingIntent.id,
      provider: 'stripe',
      amount: (existingIntent.amount_received ?? existingIntent.amount) / 100,
    });
    return { success: true, transactionId: existingIntent.id };
  }

  if (existingIntent.status === 'requires_capture') {
    const plan = planStripeCapture(existingIntent.amount, amountOre);

    if (plan.action === 'no_op') {
      return { success: false, error: 'Nothing to capture', code: 'NOTHING_TO_CAPTURE' };
    }

    const captureRequest: any = {};
    if (plan.action === 'capture_partial') {
      captureRequest.amount_to_capture = plan.captureOre;
    }

    const captured = await stripeClient.paymentIntents.capture(
      paymentIntentId,
      captureRequest,
      options?.idempotencyKey ? { idempotencyKey: `${options.idempotencyKey}_capture` } : undefined
    );

    if (captured.status === 'succeeded') {
      // المبلغ المحصَّل فعلياً (amount_received) — ليس مبلغ التفويض الأصلي
      await updateTripPaymentSuccess(trip.id, {
        transactionId: captured.id,
        provider: 'stripe',
        amount: (captured.amount_received ?? captured.amount) / 100,
      });

      // Partial Capture: في Manual Capture للبطاقات يبقى الباقي محجوزاً
      // حتى يُلغى الـPaymentIntent — الإلغاء هنا يحرر الباقي فقط ولا يمس
      // الجزء المحصَّل، ولا يُستدعى إطلاقاً عند Capture كامل.
      if (plan.action === 'capture_partial' && plan.releaseOre > 0) {
        await releaseAuthorization(paymentIntentId);
      }

      return {
        success: true,
        transactionId: captured.id,
        capturedOre: captured.amount_received ?? captured.amount,
        ...(plan.action === 'capture_with_shortfall' ? { shortfallOre: plan.shortfallOre } : {}),
      };
    }

    return {
      success: false,
      error: `Capture failed: ${captured.last_payment_error?.message || captured.status}`,
    };
  }

  if (existingIntent.status === 'canceled') {
    return {
      success: false,
      code: 'AUTH_EXPIRED',
      error: 'Payment authorization was canceled or expired',
    };
  }

  return {
    success: false,
    code: 'AUTH_UNSUPPORTED_STATE',
    error: `Payment Intent in unexpected state: ${existingIntent.status}`,
  };
}

/**
 * Charge using Stripe saved payment method
 */
async function chargeStripePaymentMethod(trip: any, paymentMethod: any, options?: ChargeOptions): Promise<PaymentResult> {
  const stripeClient = stripe();
  const paymentMethodToken = decryptPaymentToken(paymentMethod.token);
  const amountOre = await resolveChargeAmountOre(trip);

  console.log(`🔄 Processing Stripe payment for trip ${trip.id}, paymentMethod:`, {
    id: paymentMethod.id,
    provider: paymentMethod.provider,
    type: paymentMethod.type
  });

  try {
    // Check if payment was already captured
    if (trip.paymentStatus === 'PAID' && trip.paymentRef) {
      console.log(`✅ Payment already captured for trip ${trip.id}, transaction: ${trip.paymentRef}`);
      return {
        success: true,
        transactionId: trip.paymentRef
      };
    }

    // تفويض قائم مرتبط بالرحلة → تحصيله مباشرة (بلا عملية جديدة)
    if (trip.paymentRef) {
      return await captureAuthorizedPaymentIntent(trip, options);
    }

    // Fallback: Create new payment intent
    console.log(`💳 Creating new payment intent for trip ${trip.id}`);

    if (amountOre <= 0) {
      return {
        success: false,
        error: 'Invalid capture amount'
      };
    }

    // Get the user's Stripe customer ID from database
    const user = await prisma.user.findUnique({
      where: { id: trip.userId },
      select: { stripeCustomerId: true }
    });

    console.log(`User stripeCustomerId for trip ${trip.id}:`, user?.stripeCustomerId);

    if (!user?.stripeCustomerId) {
      console.log(`❌ No Stripe customer ID found for user ${trip.userId} in trip ${trip.id}`);
      return {
        success: false,
        error: 'User does not have a Stripe customer account'
      };
    }

    // Create payment intent with saved payment method
    const paymentIntent = await stripeClient.paymentIntents.create({
      amount: amountOre, // Convert to øre
      currency: 'dkk',
      payment_method: paymentMethodToken, // Stripe payment method ID
      customer: user.stripeCustomerId, // Required for payment methods from setup intents
      confirm: true, // Confirm immediately
      automatic_payment_methods: {
        enabled: true,
        allow_redirects: 'never' // Prevent redirect-based payment methods
      }
    }, options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined);

    if (paymentIntent.status === 'succeeded') {
      // Update trip payment status
      await updateTripPaymentSuccess(trip.id, {
        transactionId: paymentIntent.id,
        provider: 'stripe',
        amount: (paymentIntent.amount_received ?? paymentIntent.amount) / 100,
      });

      return {
        success: true,
        transactionId: paymentIntent.id
      };
    } else if (paymentIntent.status === 'requires_action') {
      // Handle 3D Secure or other authentication requirements
      await updateTripPaymentRequiresAction(trip.id, paymentIntent);

      return {
        success: false,
        requiresAction: true,
        actionUrl: paymentIntent.next_action?.redirect_to_url?.url || undefined,
        error: 'Customer authentication required'
      };
    } else {
      // Payment failed
      return {
        success: false,
        error: `Payment ${paymentIntent.status}: ${paymentIntent.last_payment_error?.message || 'Unknown error'}`
      };
    }

  } catch (error: any) {
    // Handle Stripe-specific errors
    if (error.type === 'card_error') {
      return {
        success: false,
        error: `Card error: ${error.message}`
      };
    }

    return {
      success: false,
      error: `Stripe error: ${error.message}`
    };
  }
}

/**
 * Charge using PayPal (placeholder - needs PayPal SDK integration)
 */
async function chargePayPalPaymentMethod(trip: any, paymentMethod: any): Promise<PaymentResult> {
  // TODO: Implement PayPal payment processing
  // This would require PayPal SDK and proper integration

  return {
    success: false,
    error: 'PayPal payment processing not yet implemented'
  };
}

/**
 * Charge using Revolut (placeholder - needs Revolut API integration)
 */
async function chargeRevolutPaymentMethod(trip: any, paymentMethod: any): Promise<PaymentResult> {
  // TODO: Implement Revolut payment processing
  // This would require Revolut API integration

  return {
    success: false,
    error: 'Revolut payment processing not yet implemented'
  };
}

/**
 * Update trip when payment succeeds
 */
async function updateTripPaymentSuccess(
  tripId: number,
  paymentData: { transactionId: string; provider: string; amount: number }
) {
  // Get current ride to check existing paymentMethod
  const currentRide = await (prisma as any).ride.findUnique({
    where: { id: tripId },
    select: { paymentMethod: true, paymentStatus: true, userId: true }
  });

  const updateData: any = {
    paymentStatus: 'PAID',
    // الربط الصريح: الـPaymentIntent يُسجَّل كمرجع الدفع للرحلة — بدونه
    // يبقى PI غير مربوط (لا استرداد ممكن لاحقاً ولا ربط في CardPayment).
    paymentRef: paymentData.transactionId,
    explanation: `Payment collected after trip completion - Transaction: ${paymentData.transactionId}`,
  };

  // Only update paymentMethod if it's not already set (to preserve 'card', 'invoice', etc.)
  if (!currentRide?.paymentMethod) {
    updateData.paymentMethod = paymentData.provider;
  }

  // تحديث شرطي ذري: لا كتابة فوق حالة دفع نهائية (PAID/REFUNDED/REFUNDING)
  // ولا فوق رحلة ملغاة/مستردة — الدفع لا يفعّل رحلة ملغاة.
  await (prisma as any).ride.updateMany({
    where: {
      id: tripId,
      status: { notIn: ['CANCELED', 'REFUNDING', 'REFUNDED'] },
      paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] }
    },
    data: updateData
  });

  console.log(`✅ Updated ride ${tripId} payment status to PAID, method: ${updateData.paymentMethod || currentRide?.paymentMethod}`);

  // Record the payment in CardPayment table for card transactions
  if (paymentData.provider === 'stripe') {
    try {
      // الربط الكامل (paymentIntentId + rideId + userId) — upsert آمن عند
      // إعادة المحاولة بنفس المفتاح: لا سجل مكرر ولا فقدان للربط.
      await prisma.cardPayment.upsert({
        where: { paymentIntentId: paymentData.transactionId },
        update: {},
        create: {
          paymentIntentId: paymentData.transactionId,
          userId: currentRide?.userId != null ? String(currentRide.userId) : null,
          rideId: tripId,
          amountDkk: paymentData.amount,
          status: 'paid'
        }
      });
      console.log(`✅ Recorded card payment for ride ${tripId} in CardPayment table`);
    } catch (cardPaymentError: any) {
      console.error(`❌ Failed to record card payment for ride ${tripId}:`, cardPaymentError);
    }
  }
}

/**
 * Update trip when payment requires action
 */
async function updateTripPaymentRequiresAction(tripId: number, paymentIntent: any) {
  // تحديث شرطي: لا كتابة فوق حالة دفع نهائية ولا فوق رحلة ملغاة/مستردة
  await (prisma as any).ride.updateMany({
    where: {
      id: tripId,
      status: { notIn: ['CANCELED', 'REFUNDING', 'REFUNDED'] },
      paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] }
    },
    data: {
      paymentStatus: 'REQUIRES_AUTH',
      explanation: `Payment requires customer authentication - ${paymentIntent.id}`,
      // TODO: Store authentication URL and expiry
    }
  });

  // TODO: Send notification to customer requesting authentication
}

/**
 * Handle payment failure scenarios
 */
async function handlePaymentFailure(trip: any, paymentResult: PaymentResult) {
  const now = new Date();
  const retryCount = (trip.paymentRetryCount || 0) + 1;
  const nextRetry = calculateNextRetryTime(retryCount);

  // تحديث شرطي: لا جدولة إعادة محاولة لرحلة ملغاة/مستردة، ولا كتابة
  // فوق حالة دفع نهائية.
  const claimed = await (prisma as any).ride.updateMany({
    where: {
      id: trip.id,
      status: { notIn: ['CANCELED', 'REFUNDING', 'REFUNDED'] },
      paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] }
    },
    data: {
      explanation: `Payment failed (attempt ${retryCount}): ${paymentResult.error}`,
      paymentRetryCount: retryCount,
      paymentNextRetry: retryCount < 5 ? nextRetry : null, // Stop retrying after 5 attempts
      paymentLastAttempt: now,
      paymentFailureReason: paymentResult.error
    }
  });

  if (claimed.count !== 1) return;

  // If max retries reached, mark as permanently failed
  if (retryCount >= 5) {
    await (prisma as any).ride.updateMany({
      where: {
        id: trip.id,
        status: { notIn: ['CANCELED', 'REFUNDING', 'REFUNDED'] },
        paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] }
      },
      data: {
        paymentStatus: 'PAYMENT_FAILED',
        explanation: `Payment permanently failed after ${retryCount} attempts: ${paymentResult.error}`
      }
    });

    // TODO: Send final failure notification
    // TODO: Create invoice for manual collection
    console.log(`💀 Payment permanently failed for trip ${trip.id} after ${retryCount} attempts`);
  }

  // TODO: Send retry notification to customer/admin
}

/**
 * Retry failed payments with exponential backoff
 */
export async function retryFailedPayments(): Promise<{
  retried: number;
  successful: number;
  stillFailed: number;
}> {
  const results = {
    retried: 0,
    successful: 0,
    stillFailed: 0
  };

  try {
    const now = new Date();

    // Find trips eligible for retry — الرحلات المكتملة فقط: رحلة ملغاة
    // لا تُحصَّل أبداً حتى لو بقيت حقول إعادة المحاولة معلقة.
    // والرحلات ذات مهمة تسوية Outbox تُستثنى: مسار واحد فقط للتحصيل
    // (التكافؤ مع processCompletedTripPayments — لا تحصيل من مسارين).
    const eligibleForRetry = await (prisma as any).ride.findMany({
      where: {
        status: 'COMPLETED',
        RideSettlement: { is: null },
        OR: [
          {
            paymentStatus: 'PENDING_PAYMENT',
            paymentRetryCount: { lt: 5 }, // Max 5 retries
            paymentNextRetry: { lte: now },
            savedPaymentMethodId: { not: null }
          },
          {
            paymentStatus: 'UNPAID',
            paymentRetryCount: { lt: 5 }, // Max 5 retries
            paymentNextRetry: { lte: now },
            savedPaymentMethodId: { not: null }
          }
        ]
      },
      include: {
        savedPaymentMethod: true,
        user: true
      }
    });

    console.log(`Found ${eligibleForRetry.length} trips eligible for payment retry`);

    for (const trip of eligibleForRetry) {
      results.retried++;

      try {
        const paymentResult = await chargeSavedPaymentMethod(trip);

        if (paymentResult.success) {
          results.successful++;
          console.log(`✅ Retry successful for trip ${trip.id}`);

          // Clear retry fields on success
          await (prisma as any).ride.update({
            where: { id: trip.id },
            data: {
              paymentRetryCount: 0,
              paymentNextRetry: null,
              paymentLastAttempt: null,
              paymentFailureReason: null
            }
          });

        } else {
          results.stillFailed++;
          console.log(`❌ Retry failed for trip ${trip.id}: ${paymentResult.error}`);

          // Update retry information
          const retryCount = (trip.paymentRetryCount || 0) + 1;
          const nextRetry = calculateNextRetryTime(retryCount);

          await (prisma as any).ride.update({
            where: { id: trip.id },
            data: {
              paymentRetryCount: retryCount,
              paymentNextRetry: nextRetry,
              paymentLastAttempt: now,
              paymentFailureReason: paymentResult.error
            }
          });
        }
      } catch (error: any) {
        results.stillFailed++;
        console.error(`💥 Exception during retry for trip ${trip.id}:`, error);
      }
    }

  } catch (error: any) {
    console.error('Error in retry payment processor:', error);
  }

  return results;
}

/**
 * Calculate next retry time using exponential backoff
 * Retry schedule: 1 hour, 4 hours, 12 hours, 24 hours, 48 hours
 */
function calculateNextRetryTime(retryCount: number): Date {
  const baseDelayHours = [1, 4, 12, 24, 48]; // Hours
  const delayHours = baseDelayHours[Math.min(retryCount - 1, baseDelayHours.length - 1)] || 48;

  const nextRetry = new Date();
  nextRetry.setHours(nextRetry.getHours() + delayHours);

  return nextRetry;
}
