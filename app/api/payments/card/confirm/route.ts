import { NextResponse } from "next/server";
import { getUserFromCookie } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { retrievePaymentIntent, stripe as getStripe } from "@/lib/stripe";
import { ConfirmCardPaymentSchema } from "@/lib/validation";
import { notifyAdmin } from "@/lib/notify";
import { notifyBookingConfirmedUnified, notifyPaymentReceivedUnified } from "@/lib/notification-service";
import { validateRequestOrigin } from "@/lib/security-headers";
import { resolvePaymentIntentBinding } from "@/lib/payment-confirmation";

function toOre(amountDkk: unknown): number {
  const n = Number(amountDkk);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

/** السعر النهائي المعتمد بالكرون — finalPriceOre ثم سعر الرحلة. */
function finalAmountDkk(ride: any): number {
  if (typeof ride?.finalPriceOre === "number" && ride.finalPriceOre >= 0) {
    return ride.finalPriceOre / 100;
  }
  return Math.round(Number(ride?.price || 0) * 100) / 100;
}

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

    const parsed = ConfirmCardPaymentSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid payload", details: parsed.error.flatten() }, { status: 400 });
    }

    const { paymentIntentId, bookingId, invoiceId } = parsed.data;

    // =========================================================================
    // الربط الموثوق: معرّف العملية المالية فريد في قاعدة البيانات — لا يمكن
    // إعادة استخدام PaymentIntent ناجح لتسوية استحقاق مالي آخر.
    // =========================================================================
    const existingBinding = await (prisma as any).cardPayment.findUnique({
      where: { paymentIntentId },
    });

    // استرجاع دفع سابق مؤكد لنفس العملية → نتيجة Idempotent بلا آثار جانبية
    if (existingBinding && existingBinding.status === "paid") {
      return NextResponse.json({
        ok: true,
        alreadyPaid: true,
        paymentId: existingBinding.id,
        bookingId: existingBinding.rideId ?? null,
        invoiceId: existingBinding.invoiceId ?? null,
        amount: existingBinding.amountDkk,
      });
    }

    let amountDkk = 0;
    let booking: any = null;
    let invoiceForAmount: any = null;
    // تفويض فقط (requires_capture) مقابل تحصيل فعلي (succeeded)
    let isAuthorizedOnly = false;

    // Handle mock payments for admin users (development flow)
    if (paymentIntentId.startsWith('pi_mock_')) {
      if (process.env.NODE_ENV !== 'development') {
        return NextResponse.json({ error: "Not available" }, { status: 404 });
      }

      if ((me as any).role !== 'ADMIN') {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }

      let invoice: any = null;

      if (invoiceId) {
        invoice = await prisma.invoice.findUnique({
          where: { id: invoiceId },
          include: { ride: { include: { user: true, vehicleType: true } } }
        });
        if (invoice) {
          booking = invoice.ride;
        } else {
          return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
        }
      } else if (bookingId) {
        booking = await prisma.ride.findUnique({
          where: { id: bookingId },
          include: { user: true, vehicleType: true }
        });
      } else {
        booking = await prisma.ride.findFirst({
          where: { userId: me.id, paymentStatus: 'UNPAID' },
          orderBy: { createdAt: 'desc' },
          include: { user: true, vehicleType: true }
        });
      }

      if (!booking) {
        return NextResponse.json({ error: "No unpaid booking found" }, { status: 400 });
      }

      // المبلغ المعتمد: السعر النهائي أولاً ثم التقدير (للفواتير: مجموع الرسوم)
      if (invoice) {
        const baseAmount = invoice.paymentAmount || finalAmountDkk(booking);
        const lateFee1 = invoice.lateFee1 || 0;
        const lateFee2 = invoice.lateFee2 || 0;
        amountDkk = Math.round((baseAmount + lateFee1 + lateFee2) * 100) / 100;
      } else {
        amountDkk = finalAmountDkk(booking);
      }

      try {
        const stripeClient = getStripe();

        const stripeIntent = await stripeClient.paymentIntents.create({
          amount: Math.round(amountDkk * 100),
          currency: 'dkk',
          payment_method_types: ['card'],
          payment_method: 'pm_card_visa',
          confirm: true,
          metadata: {
            userId: me.id.toString(),
            bookingId: booking.id.toString(),
            userEmail: (me as any).email || '',
            mock: 'true'
          }
        });

        if (stripeIntent.status !== 'succeeded') {
          return NextResponse.json({ error: "Stripe test payment not completed" }, { status: 400 });
        }

        amountDkk = stripeIntent.amount / 100;
        // الربط الموثوق للمعرف الفريد (حتى للمسار الوهمي)
        await (prisma as any).cardPayment.upsert({
          where: { paymentIntentId: paymentIntentId },
          update: {},
          create: {
            paymentIntentId,
            userId: me.id.toString(),
            amountDkk,
            status: "pending",
            rideId: booking.id,
            invoiceId: invoice?.id ?? null,
          },
        });
      } catch (stripeError: any) {
        console.error("card/confirm: Stripe test payment failed", stripeError);
        return NextResponse.json(
          { error: "Stripe test payment failed", details: stripeError?.message },
          { status: 500 }
        );
      }

    } else {
      // Real Stripe payment processing
      const paymentIntent = await retrievePaymentIntent(paymentIntentId);

      // التفويض فقط (Manual Capture): يقبل requires_capture ولا يعتبره دفعاً.
      // إسناد للمتغير الخارجي (let) — وليس تعريفاً محلياً — حتى تبقى الحالة
      // صحيحة في المعاملة والفاتورة والإشعارات خارج هذا النطاق.
      isAuthorizedOnly = paymentIntent.status === 'requires_capture';
      if (paymentIntent.status !== 'succeeded' && !isAuthorizedOnly) {
        return NextResponse.json({ error: "Payment not completed" }, { status: 400 });
      }

      const metadata = (paymentIntent as any).metadata || {};

      const isAdmin = me.type === 'user' && (me as any).role === 'ADMIN';
      if (!isAdmin && metadata.userId && String(metadata.userId) !== String(me.id)) {
        return NextResponse.json({ error: "Access denied" }, { status: 403 });
      }

      // =========================================================================
      // ربط موثوق أولاً (قاعدة البيانات) — ثم Metadata كاحتياط للعمليات القديمة.
      // لا يُعتمد معرّف الحجز القادم من العميل وحده كدليل ملكية.
      // =========================================================================
      let boundRideId: number | null = null;
      let boundInvoiceId: number | null = null;

      const binding = await resolvePaymentIntentBinding(paymentIntentId, {
        userId: String(me.id),
        isAdmin,
        claimedBookingId: bookingId,
        claimedInvoiceId: invoiceId,
      });

      if (binding.ok) {
        boundRideId = binding.rideId ?? null;
        boundInvoiceId = binding.invoiceId ?? null;
      } else if (binding.reason === 'not_owner' || binding.reason === 'bound_to_different_target') {
        return NextResponse.json({ error: "Access denied" }, { status: 403 });
      } else {
        // 'no_binding': احتياط Metadata (عمليات أُنشئت قبل الربط الموثوق) — بشرط الملكية
        const metaBookingId = metadata.bookingId ? Number(metadata.bookingId) : undefined;
        const metaInvoiceId = metadata.invoiceId ? Number(metadata.invoiceId) : undefined;
        if (metaBookingId && metaBookingId > 0) boundRideId = metaBookingId;
        if (metaInvoiceId && metaInvoiceId > 0) boundInvoiceId = metaInvoiceId;
      }

      // إذا لم يتوفر ربط موثوق ولا Metadata كافية → رفض (لا ثقة بمعرفات العميل)
      if (!boundRideId && !boundInvoiceId) {
        return NextResponse.json(
          { error: "Unable to link payment to booking/invoice" },
          { status: 400 }
        );
      }

      if (boundRideId) {
        booking = await prisma.ride.findUnique({
          where: { id: boundRideId },
          include: { user: true, vehicleType: true }
        });
        if (!booking) {
          return NextResponse.json({ error: "Booking not found" }, { status: 404 });
        }
      } else if (boundInvoiceId) {
        invoiceForAmount = await prisma.invoice.findUnique({
          where: { id: boundInvoiceId },
          include: { ride: { include: { user: true, vehicleType: true } } }
        });
        if (!invoiceForAmount) {
          return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
        }
        booking = invoiceForAmount.ride;
        if (!booking) {
          return NextResponse.json({ error: "Invoice has no associated ride" }, { status: 500 });
        }
      }

      // المبلغ المعتمد من قاعدة البيانات — السعر النهائي أولاً
      let dbAmountDkk = finalAmountDkk(booking);

      if (invoiceForAmount) {
        const baseAmount = invoiceForAmount.paymentAmount || finalAmountDkk(booking);
        const lateFee1 = invoiceForAmount.lateFee1 || 0;
        const lateFee2 = invoiceForAmount.lateFee2 || 0;
        dbAmountDkk = Math.round((baseAmount + lateFee1 + lateFee2) * 100) / 100;
      }

      const amountFromGatewayDkk = paymentIntent.amount / 100;

      if (toOre(dbAmountDkk) !== paymentIntent.amount) {
        console.error("card/confirm: Amount mismatch between DB and Stripe", {
          dbAmountOre: toOre(dbAmountDkk),
          stripeAmountOre: paymentIntent.amount,
        });
        return NextResponse.json(
          { error: "Payment amount mismatch. Please contact support." },
          { status: 400 }
        );
      }

      amountDkk = amountFromGatewayDkk;
    }

    if (!booking) {
      return NextResponse.json({ error: "Booking not found" }, { status: 400 });
    }

    // Check authorization
    if (booking.userId !== me.id && !(me.type === 'user' && (me as any).role === 'ADMIN')) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    // =========================================================================
    // معاملة ذرية واحدة: سجل الدفع (Idempotent) + الرحلة + الفاتورة + التسوية.
    //   - تفويض فقط (requires_capture): AUTHORIZED — لا PAID ولا تحصيل هنا.
    //   - محصَّل (succeeded): PAID بعد إثبات التحصيل الفعلي من Stripe.
    // الحالة التشغيلية لا تُرجع للخلف: فقط PENDING → CONFIRMED (حجز مؤكد
    // بتفويض أو دفع)؛ أي حالة أخرى تبقى كما هي.
    // =========================================================================
    let payment: any;
    let receiptInvoice: any;

    try {
      await prisma.$transaction(async (tx: any) => {
        // سجل الدفع: فريد بمعرف العملية — تكرار التأكيد لا يُنشئ سجلاً ثانياً
        const bindingStatus = isAuthorizedOnly ? 'authorized' : 'paid';

        payment = await tx.cardPayment.upsert({
          where: { paymentIntentId },
          update: { status: bindingStatus },
          create: {
            paymentIntentId,
            userId: me.id.toString(),
            amountDkk,
            status: bindingStatus,
            rideId: booking.id,
            invoiceId: invoiceForAmount?.id ?? null,
          },
        });

        const currentStatus = String(booking.status || '').toUpperCase();

        if (isAuthorizedOnly) {
          // تفويض فقط: المبلغ محجوز وليس محصَّلاً — AUTHORIZED وليس PAID
          if (currentStatus === 'PENDING') {
            await tx.ride.updateMany({
              where: { id: booking.id, status: 'PENDING' },
              data: {
                status: 'CONFIRMED',
                paymentStatus: 'AUTHORIZED',
                paymentMethod: 'card',
                paymentRef: paymentIntentId,
              },
            });
          } else {
            await tx.ride.updateMany({
              where: { id: booking.id, paymentStatus: { not: 'PAID' } },
              data: {
                paymentStatus: 'AUTHORIZED',
                paymentMethod: booking.paymentMethod || 'card',
                paymentRef: paymentIntentId,
              },
            });
          }
          // لا فاتورة مدفوعة ولا مزامنة تسوية هنا — التحصيل بعد اكتمال الرحلة
          return;
        }

        // محصَّل فعلياً (succeeded): PAID + فاتورة + تسوية
        if (currentStatus === 'PENDING') {
          await tx.ride.updateMany({
            where: { id: booking.id, status: 'PENDING' },
            data: {
              status: 'CONFIRMED',
              paymentStatus: 'PAID',
              paymentMethod: 'card',
              paymentRef: paymentIntentId,
            },
          });
        } else {
          // دفع متأخر/مكرر: لا تراجع تشغيلي — الدفع فقط
          await tx.ride.updateMany({
            where: { id: booking.id, paymentStatus: { not: 'PAID' } },
            data: {
              paymentStatus: 'PAID',
              paymentMethod: booking.paymentMethod || 'card',
              paymentRef: paymentIntentId,
            },
          });
        }

        // الفاتورة: تحديث شرطي ذري أو إنشاء إيصال حتمي — بمبلغ صحيح دائماً
        const existingInvoice = await tx.invoice.findFirst({
          where: { rideId: booking.id, status: 1 },
          orderBy: { createdAt: 'desc' },
        });

        if (existingInvoice) {
          const paidClaim = await tx.invoice.updateMany({
            where: { id: existingInvoice.id, paymentStatus: { not: 'PAID' } },
            data: {
              paymentStatus: 'PAID',
              ...(Number(existingInvoice.paymentAmount) > 0 ? {} : { paymentAmount: amountDkk }),
              paymentRef: existingInvoice.paymentRef || paymentIntentId,
              paymentDate: new Date(),
            },
          });
          receiptInvoice = paidClaim.count === 1
            ? await tx.invoice.findUnique({ where: { id: existingInvoice.id } })
            : existingInvoice;
        } else {
          const invoiceNumber = `REC${booking.id.toString().padStart(6, '0')}`;
          const dueDate = new Date();
          dueDate.setDate(dueDate.getDate() + 8);
          try {
            receiptInvoice = await tx.invoice.create({
              data: {
                invoiceNumber,
                userId: booking.userId,
                rideId: booking.id,
                dueDate,
                paymentStatus: 'PAID',
                status: 1,
                paymentAmount: amountDkk,
                paymentMethod: 'card',
                paymentRef: paymentIntentId,
                paymentDate: new Date(),
              },
            });
          } catch (createError: any) {
            if (createError?.code === 'P2002') {
              receiptInvoice = await tx.invoice.findUnique({ where: { invoiceNumber } });
            } else {
              throw createError;
            }
          }
        }

        // مهمة التسوية المرتبطة: مزامنة متسقة
        await tx.rideSettlement.updateMany({
          where: { rideId: booking.id, status: { in: ['PENDING', 'FAILED', 'INVOICED'] } },
          data: { status: 'PAID', completedAt: new Date(), lastError: null, nextRetryAt: null },
        });
      });
    } catch (e: any) {
      console.error("card/confirm: DB transaction failed", e?.message || e);
      return NextResponse.json(
        { error: "Internal error", details: process.env.NODE_ENV === 'development' ? e?.message : undefined },
        { status: 500 }
      );
    }

    // إطلاق الموزع لبدء عروض السائقين (حجز مدفوع مسبقاً)
    try {
      const dispatcher = (global as any).checkForNewRides;
      if (typeof dispatcher === 'function') {
        dispatcher();
      }
    } catch (dispatchError) {
      console.warn('card/confirm: Failed to trigger ride dispatcher:', dispatchError);
    }

    // الإشعارات خارج المعاملة (فشلها لا يلغي الدفع)
    const bookingDetails = {
      pickupAddress: booking.pickupAddress,
      dropoffAddress: booking.dropoffAddress,
      pickupTime: booking.pickupTime,
      passengers: booking.passengers,
      vehicleType: booking.vehicleType?.title || 'Standard',
      price: booking.price,
      id: booking.id
    };

    try {
      await notifyBookingConfirmedUnified(
        { id: booking.userId, email: booking.user.email, firstName: booking.user.firstName },
        bookingDetails
      );
    } catch (e) {
      console.error("card/confirm: Failed to send booking confirmation notification", e);
    }

    // إشعار استلام المال فقط عند التحصيل الفعلي — التفويض وحده ليس دفعاً
    if (!isAuthorizedOnly) {
      const paymentDetailsForNotify = {
        amount: amountDkk,
        method: paymentIntentId.startsWith('pi_mock_') ? 'Mock Card Payment' : 'Credit/Debit Card',
        transactionId: paymentIntentId,
        bookingId: booking.id.toString(),
        invoiceId: receiptInvoice?.id?.toString() || '',
      };

      try {
        await notifyPaymentReceivedUnified(
          { id: booking.userId, email: booking.user.email, firstName: booking.user.firstName },
          paymentDetailsForNotify
        );
      } catch (e) {
        console.error("card/confirm: Failed to send payment confirmation notification", e);
      }
    }

    try {
      await notifyAdmin(`New Booking Payment`, `
        <p>A new booking has been created with successful payment:</p>
        <ul>
          <li><strong>User:</strong> ${(me as any).firstName} ${(me as any).lastName} (${(me as any).email})</li>
          <li><strong>Booking ID:</strong> ${booking.id}</li>
          <li><strong>Amount:</strong> ${amountDkk} DKK</li>
          <li><strong>Payment Method:</strong> ${paymentIntentId.startsWith('pi_mock_') ? 'Mock Card Payment' : 'Card Payment'}</li>
          <li><strong>Transaction ID:</strong> ${paymentIntentId}</li>
        </ul>
      `);
    } catch (e) {
      console.error("card/confirm: Failed to send admin notification", e);
    }

    return NextResponse.json({
      ok: true,
      paymentId: payment.id,
      invoiceId: receiptInvoice?.id ?? null,
      amount: amountDkk,
      bookingId: booking.id,
      authorized: isAuthorizedOnly,
      paymentStatus: isAuthorizedOnly ? 'AUTHORIZED' : 'PAID',
    });
  } catch (e: any) {
    console.error("card/confirm failed:", e?.message || e);
    return NextResponse.json({
      error: "Internal error",
      details: process.env.NODE_ENV === 'development' ? e?.message : undefined
    }, { status: 500 });
  }
}
