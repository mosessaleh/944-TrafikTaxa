import { NextRequest, NextResponse } from 'next/server';
import { verify } from 'jsonwebtoken';
import { retrieveCheckoutSession } from '@/lib/stripe';
import { confirmWhatsAppCheckout } from '@/lib/stripe-webhook-events';
import { getUserFromCookie, getAuthSecret } from '@/lib/auth';
import { prisma } from '@/lib/db';

/**
 * مصادقة طلب تأكيد الدفع — لا تأكيد مجهول المصدر:
 *   - توكن wa_payment مقيد النطاق ومربوط بالحجز نفسه (bookingId claim)، أو
 *   - جلسة مستخدم مسجلة يملك الحجز نفسه.
 */
async function authorizeConfirmCaller(request: NextRequest, bookingId: number): Promise<boolean> {
  const authHeader = request.headers.get('authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    try {
      const decoded = verify(authHeader.substring(7), getAuthSecret(), {
        algorithms: ['HS256'],
      }) as any;
      if (
        decoded?.type === 'user' &&
        decoded?.scope === 'wa_payment' &&
        Number(decoded?.bookingId) === bookingId
      ) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  const cookieUser = await getUserFromCookie();
  if (cookieUser?.type === 'user') {
    const booking = await (prisma as any).ride.findUnique({
      where: { id: bookingId },
      select: { userId: true },
    });
    return booking?.userId === cookieUser.id;
  }
  return false;
}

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

    // المصادقة قبل أي معالجة — توكن الدفع المرتبط بالحجز أو جلسة المالك
    if (!(await authorizeConfirmCaller(request, bookingId))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let session: any;
    try {
      session = await retrieveCheckoutSession(sessionId);
    } catch (e) {
      console.error('[WA Confirm] Could not retrieve checkout session', e);
      return NextResponse.json({ error: 'Invalid session' }, { status: 400 });
    }

    // المعالجة الموحدة: حجز ملغى يُعالَج ماله المتأخر (استرداد/إلغاء تفويض)
    // بلا تفعيل، وكل التحديثات شرطية ذرية — بلا استبدال مرجع أحدث.
    const result = await confirmWhatsAppCheckout(bookingId, session);

    if (result.status !== 200 || !result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error, paymentStatus: result.paymentStatus },
        { status: result.status }
      );
    }

    return NextResponse.json({
      ok: true,
      alreadyPaid: result.alreadyPaid,
      authorized: result.authorized,
    });
  } catch (error) {
    console.error('[WA Confirm] Error:', error);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
