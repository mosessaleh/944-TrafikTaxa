import Stripe from 'stripe';

let stripe: Stripe | null = null;

function getStripe() {
  if (!stripe) {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) {
      throw new Error('STRIPE_SECRET_KEY environment variable is required');
    }
    // Use Stripe client with a pinned API version to avoid breaking changes
    stripe = new Stripe(secretKey, { apiVersion: '2025-09-30.clover' });
  }
  return stripe;
}

export { getStripe as stripe };

export async function createPaymentIntent(
  amount: number,
  currency: string = 'dkk',
  metadata?: Record<string, string>,
  idempotencyKey?: string,
  options?: { captureMethod?: 'manual' | 'automatic' }
) {
  const stripe = getStripe();

  const params: Stripe.PaymentIntentCreateParams = {
    amount: Math.round(amount * 100), // Convert to smallest currency unit (øre for DKK)
    currency,
    metadata,
    // قاعدة العمل: حجز المبلغ عند الحجز (Authorization) والتحصيل بعد اكتمال
    // الرحلة (Manual Capture) — لا تحصيل عند تأكيد الحجز.
    capture_method: options?.captureMethod === 'automatic' ? 'automatic' : 'manual',
    automatic_payment_methods: {
      enabled: true,
    },
  };

  // Enable idempotency so repeated client calls for the same booking/invoice
  // cannot create multiple different PaymentIntents with different amounts.
  const requestOptions: Stripe.RequestOptions | undefined = idempotencyKey
    ? { idempotencyKey }
    : undefined;

  return await stripe.paymentIntents.create(params, requestOptions);
}

/** إلغاء تفويض غير محصّل (تحرير المبلغ المحجوز على البطاقة) — best-effort. */
export async function releaseAuthorization(paymentIntentId: string) {
  const stripe = getStripe();
  try {
    return await stripe.paymentIntents.cancel(paymentIntentId);
  } catch (error: any) {
    // تم التحصيل/الإلغاء مسبقاً أو انتهت صلاحيته — لا اعتبار لفشل الإلغاء
    console.warn('[Stripe] release authorization failed (ignored):', error?.message);
    return null;
  }
}

export async function confirmPaymentIntent(paymentIntentId: string) {
  const stripe = getStripe();
  return await stripe.paymentIntents.confirm(paymentIntentId);
}

export async function retrievePaymentIntent(paymentIntentId: string) {
  const stripe = getStripe();
  return await stripe.paymentIntents.retrieve(paymentIntentId);
}

export async function createCheckoutSession(params: {
  amount: number;
  currency?: string;
  successUrl: string;
  cancelUrl: string;
  metadata?: Record<string, string>;
}) {
  const { amount, currency = 'dkk', successUrl, cancelUrl, metadata } = params;
  const stripe = getStripe();

  return await stripe.checkout.sessions.create({
    payment_method_types: ['card'],
    // قاعدة العمل: Authorization عند الحجز — التحصيل (Capture) بعد اكتمال
    // الرحلة عبر عامل التسوية، وليس عند إتمام الدفع في صفحة Stripe.
    payment_intent_data: {
      capture_method: 'manual',
      metadata,
    },
    line_items: [
      {
        price_data: {
          currency,
          product_data: {
            name: '944 Trafik Taxi Booking',
            description: 'Professional taxi service payment',
          },
          unit_amount: Math.round(amount * 100),
        },
        quantity: 1,
      },
    ],
    mode: 'payment',
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata,
  });
}

export async function createWhatsAppPaymentSession(params: {
  bookingId: number;
  amount: number;
  userId: number;
  userPhone?: string;
  baseUrl: string;
}): Promise<{ url: string; sessionId: string }> {
  const { bookingId, amount, userId, userPhone, baseUrl } = params;

  // توكن مقيد النطاق مرتبط بالحجز نفسه — يصل مع إعادة التوجيه من Stripe
  // ويُشترط في confirm-whatsapp حتى لا يُؤكَّد الدفع بلا مصادقة.
  const { signToken } = await import('@/lib/auth');
  const confirmToken = signToken(
    { type: 'user', id: userId, bookingId, scope: 'wa_payment' },
    { expiresIn: '24h' }
  );

  const session = await createCheckoutSession({
    amount,
    currency: 'dkk',
    successUrl: `${baseUrl}/booking-confirmed?id=${bookingId}&session_id={CHECKOUT_SESSION_ID}&token=${encodeURIComponent(confirmToken)}`,
    cancelUrl: `${baseUrl}/booking-cancelled?id=${bookingId}`,
    metadata: {
      bookingId: String(bookingId),
      source: 'whatsapp',
      userId: String(userId),
      userPhone: userPhone || '',
    },
  });

  return { url: session.url || '', sessionId: session.id };
}

export async function retrieveCheckoutSession(sessionId: string) {
  const stripe = getStripe();
  return await stripe.checkout.sessions.retrieve(sessionId);
}

export function constructWebhookEvent(payload: Buffer, signature: string) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET not configured');
  const stripe = getStripe();
  return stripe.webhooks.constructEvent(payload, signature, secret);
}