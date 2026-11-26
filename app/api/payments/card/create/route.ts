import { NextResponse } from "next/server";
import { getUserFromCookie } from "@/lib/auth";
import { createPaymentIntent } from "@/lib/stripe";
import { CardPaymentIntentSchema } from "@/lib/validation";
import { prisma } from "@/lib/db";
import { validateRequestOrigin } from "@/lib/security-headers";

export async function POST(request: Request) {
  try {
    const originCheck = validateRequestOrigin(request);
    if (!originCheck.ok) {
      return NextResponse.json(
        { error: "Invalid request origin" },
        { status: 403 }
      );
    }

    const me = await getUserFromCookie();
    if (!me) {
      return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
    }

    const raw = await request.json().catch(() => ({}));

    const parsed = CardPaymentIntentSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid payload", details: parsed.error.flatten() }, { status: 400 });
    }

    const { bookingId, invoiceId } = parsed.data;

    // ===== Derive amount server-side from DB (ignore any client-provided amount) =====
    let booking: any = null;
    let invoice: any = null;
    let amountDkk: number;

    if (bookingId) {
      booking = await prisma.ride.findUnique({
        where: { id: bookingId },
        include: { user: true },
      });

      if (!booking) {
        return NextResponse.json({ error: "Booking not found" }, { status: 404 });
      }

      // Authorization: ensure current user owns the booking or is admin
      if (booking.userId !== me.id && (me.type !== 'user' || (me as any).role !== "ADMIN")) {
        return NextResponse.json({ error: "Access denied" }, { status: 403 });
      }

      // منع إنشاء تفويض جديد لاستحقاق مسدد أو لتفويض صالح قائم
      if (booking.paymentStatus === 'PAID') {
        return NextResponse.json({ error: "Booking already paid" }, { status: 409 });
      }
      if (booking.paymentStatus === 'AUTHORIZED' && booking.paymentRef) {
        return NextResponse.json({ error: "Booking already has a valid authorization" }, { status: 409 });
      }

      // المبلغ المعتمد: السعر النهائي أولاً ثم التقدير
      amountDkk =
        typeof booking.finalPriceOre === "number" && booking.finalPriceOre >= 0
          ? booking.finalPriceOre / 100
          : Math.round(Number(booking.price || 0) * 100) / 100;
    } else if (invoiceId) {
      invoice = await prisma.invoice.findUnique({
        where: { id: invoiceId },
        include: { ride: { include: { user: true } } },
      });

      if (!invoice) {
        return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
      }

      if (invoice.userId !== me.id && (me.type !== 'user' || (me as any).role !== "ADMIN")) {
        return NextResponse.json({ error: "Access denied" }, { status: 403 });
      }

      booking = invoice.ride;
      if (!booking) {
        return NextResponse.json({ error: "Invoice has no associated ride" }, { status: 500 });
      }

      if (invoice.paymentStatus === 'PAID') {
        return NextResponse.json({ error: "Invoice already paid" }, { status: 409 });
      }
      if (booking.paymentStatus === 'AUTHORIZED' && booking.paymentRef) {
        return NextResponse.json({ error: "Booking already has a valid authorization" }, { status: 409 });
      }

      // مبلغ الفاتورة المعتمد هو مصدر المبلغ (وليس سعر الرحلة التقديري)
      amountDkk =
        typeof invoice.paymentAmount === "number" && invoice.paymentAmount > 0
          ? invoice.paymentAmount
          : typeof booking.finalPriceOre === "number" && booking.finalPriceOre >= 0
            ? booking.finalPriceOre / 100
            : Math.round(Number(booking.price || 0) * 100) / 100;
    } else {
      return NextResponse.json(
        { error: "bookingId or invoiceId must be provided" },
        { status: 400 }
      );
    }

    // Build idempotency key based on user + booking/invoice — ثابت عند
    // إعادة المحاولة لنفس الطلب (لا تفويضات متعددة لنفس الاستحقاق)
    const idempotencyKeyParts = ["user", String(me.id)];
    if (booking?.id) idempotencyKeyParts.push("booking", String(booking.id));
    if (invoice?.id) idempotencyKeyParts.push("invoice", String(invoice.id));
    const idempotencyKey = idempotencyKeyParts.join(":");

    // إعادة محاولة شرعية لطلب سابق: إن وُجد ربط معلق بنفس الاستحقاق نُعيد
    // نفس العملية (نفس المفتاح الثابت) بدل إنشاء تفويض ثانٍ.
    const existingPendingBinding = await (prisma as any).cardPayment.findFirst({
      where: {
        rideId: booking?.id ?? null,
        invoiceId: invoice?.id ?? null,
        status: 'pending',
      },
      orderBy: { createdAt: 'desc' },
    });

    if (existingPendingBinding?.paymentIntentId) {
      try {
        const { retrievePaymentIntent } = await import("@/lib/stripe");
        const existingIntent = await retrievePaymentIntent(existingPendingBinding.paymentIntentId);
        return NextResponse.json({
          ok: true,
          clientSecret: existingIntent.client_secret,
          paymentIntentId: existingIntent.id,
          reused: true,
        });
      } catch {
        // العملية القديمة لم تعد صالحة — نتابع إنشاء تفويض جديد
      }
    }

    // Create Stripe PaymentIntent — Manual Capture: حجز المبلغ فقط عند الحجز
    // (التحصيل بعد اكتمال الرحلة عبر عامل التسوية).
    const paymentIntent = await createPaymentIntent(amountDkk, "dkk", {
      userId: me.id.toString(),
      bookingId: booking ? booking.id.toString() : "",
      invoiceId: invoice ? invoice.id.toString() : "",
      userEmail: (me as any).email || "",
      expectedAmountDkk: amountDkk.toFixed(2),
    }, idempotencyKey, { captureMethod: 'manual' });

    // الربط الموثوق إلزامي: فشل حفظه يعني عدم إرجاع clientSecret للعميل
    // (إلا إذا كان فشل التكرار P2002 بمعنى أن الربط موجود مسبقاً — نفس
    // العملية بنفس المفتاح الثابت).
    try {
      await (prisma as any).cardPayment.create({
        data: {
          paymentIntentId: paymentIntent.id,
          userId: me.id.toString(),
          amountDkk,
          status: "pending",
          rideId: booking?.id ?? null,
          invoiceId: invoice?.id ?? null,
        },
      });
    } catch (bindError: any) {
      if (bindError?.code === 'P2002') {
        // الربط موجود (إعادة محاولة بنفس المفتاح) — نفس العملية آمنة
        return NextResponse.json({
          ok: true,
          clientSecret: paymentIntent.client_secret,
          paymentIntentId: paymentIntent.id,
        });
      }
      // لا نترك تفويضاً غير مرتبط: نلغي العملية لدى Stripe (best-effort)
      console.error("card/create: failed to persist payment binding", bindError?.message);
      try {
        const { releaseAuthorization } = await import("@/lib/stripe");
        await releaseAuthorization(paymentIntent.id);
      } catch {}
      return NextResponse.json(
        { error: "Failed to register payment — please retry" },
        { status: 500 }
      );
    }

    return NextResponse.json({
      ok: true,
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
    });
  } catch (e: any) {
    console.error("card/create failed:", e?.message || e);
    // Return more specific error for debugging
    return NextResponse.json(
      {
        error: "Internal error",
        details: process.env.NODE_ENV === "development" ? e?.message : undefined,
      },
      { status: 500 }
    );
  }
}

// For testing purposes - mock payment without Stripe in development
export async function GET() {
  if (process.env.NODE_ENV !== 'development') {
    return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  }

  // Mock payment intent for testing without Stripe keys
  const mockClientSecret = `pi_mock_${Date.now()}_secret_test`;
  const mockPaymentIntentId = `pi_mock_${Date.now()}`;

  return NextResponse.json({
    ok: true,
    clientSecret: mockClientSecret,
    paymentIntentId: mockPaymentIntentId,
    mock: true, // Indicate this is a mock response
  });
}
