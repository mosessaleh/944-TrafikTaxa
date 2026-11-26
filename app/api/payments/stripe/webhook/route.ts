import { NextRequest, NextResponse } from 'next/server';
import { constructWebhookEvent } from '@/lib/stripe';
import { handleStripePaymentEvent } from '@/lib/stripe-webhook-events';

export async function POST(request: NextRequest) {
  try {
    const body = await request.text();
    const signature = request.headers.get('stripe-signature') || '';

    let event;
    try {
      event = constructWebhookEvent(Buffer.from(body), signature);
    } catch (err) {
      console.error('[Stripe Webhook] Invalid signature');
      return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
    }

    // المعالجة الموحدة لأحداث الدفع (Idempotent، وتعالج تأكيد الدفع
    // المتأخر بعد إلغاء الحجز باسترداد المبلغ أو إلغاء التفويض).
    // received=false → تسوية مالية غير مكتملة: نعيد 5xx ليعيد Stripe
    // إرسال الحدث — لا نؤكد استلام ما لم يكتمل.
    const result = await handleStripePaymentEvent(event);
    if (!result.received) {
      return NextResponse.json({ error: 'Payment settlement incomplete — will retry' }, { status: 500 });
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('[Stripe Webhook] Error:', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}