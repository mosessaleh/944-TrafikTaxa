// =============================================================================
// payment-confirmation.ts — الخدمة المركزية الموحدة لتأكيد الدفع الإداري
// -----------------------------------------------------------------------------
// وظيفتها توثيق دفع تم التحقق منه فعلاً خارج النظام — لا تنفذ أي تحصيل جديد
// (لا Stripe Charge) — وتحدّث الفاتورة والرحلة ومهمة التسوية بصورة متسقة
// داخل معاملة واحدة:
//   - لا تغيّر الحالة التشغيلية للرحلة ولا وسيلة الدفع الأصلية.
//   - تأكيد مكرر أو فاتورة مدفوعة مسبقاً → نتيجة واضحة alreadyPaid بلا
//     آثار جانبية مكررة (مع ضمان اتساق حالة الرحلة/التسوية).
//   - المبلغ: مبلغ الفاتورة المستحق يبقى كما هو؛ إن كان مفقوداً يُملأ من
//     السعر النهائي المعتمد (finalPriceOre) ثم سعر الرحلة الكامل بالكرون.
//   - توثيق: هوية المدير ووقت التأكيد ومرجع الدفع إن وُجد.
// يستخدمها: admin/invoices confirm-payment وadmin/invoices POST وMARK_PAID.
// =============================================================================

import { prisma } from '@/lib/db';
import { stripe } from '@/lib/stripe';
import { resolveCancellationFeeDkk } from '@/lib/ride-cancellation';

const prismaAny = prisma as any;

// =============================================================================
// الربط الموثوق لعملية Stripe المالية (PaymentIntent)
// =============================================================================

export interface PaymentBindingResolution {
  ok: boolean;
  reason?: string;
  rideId?: number | null;
  invoiceId?: number | null;
  binding?: any;
}

/**
 * يحسم ربط PaymentIntent بكيان مالي من قاعدة البيانات (CardPayment فريد
 * بالـpaymentIntentId) — لا ثقة بمعرفات العميل وحدها:
 *   - بلا ربط مخزن → 'no_binding' (المسار يلجأ لـ Metadata القديمة بشروطها).
 *   - العملية لمالك آخر → 'not_owner'.
 *   - العملية مربوطة بكيان مختلف عمّا يدّعيه العميل → 'bound_to_different_target'.
 *   - مطابقة → ok مع معرّفات الربط.
 * يمنع إعادة استخدام PaymentIntent ناجح لتسوية استحقاق مالي مختلف.
 */
export async function resolvePaymentIntentBinding(
  paymentIntentId: string,
  opts: { userId: string | number; isAdmin?: boolean; claimedBookingId?: number; claimedInvoiceId?: number }
): Promise<PaymentBindingResolution> {
  if (!paymentIntentId) return { ok: false, reason: 'invalid_intent' };

  const binding = await prismaAny.cardPayment.findUnique({
    where: { paymentIntentId },
  });

  if (!binding) return { ok: false, reason: 'no_binding' };

  if (!opts.isAdmin && binding.userId && String(binding.userId) !== String(opts.userId)) {
    return { ok: false, reason: 'not_owner', binding };
  }

  if (opts.claimedBookingId && binding.rideId && Number(opts.claimedBookingId) !== binding.rideId) {
    return { ok: false, reason: 'bound_to_different_target', binding };
  }
  if (opts.claimedInvoiceId && binding.invoiceId && Number(opts.claimedInvoiceId) !== binding.invoiceId) {
    return { ok: false, reason: 'bound_to_different_target', binding };
  }

  return {
    ok: true,
    rideId: binding.rideId ?? null,
    invoiceId: binding.invoiceId ?? null,
    binding,
  };
}

/**
 * تسجيل نجاح Capture من منصة الدفع (Webhook payment_intent.succeeded أو
 * استعلام الحالة): يحدّث الرحلة والفاتورة ومهمة التسوية بصورة متسقة
 * وIdempotent — لا يُسجَّل PAID قبل إثبات نجاح التحصيل، ولا يُحصَّل مرتين.
 */
export async function recordPlatformPaymentCaptured(
  paymentIntentId: string
): Promise<{ ok: boolean; rideId?: number | null; already?: boolean; retryable?: boolean }> {
  if (!paymentIntentId) return { ok: false };

  const binding = await prismaAny.cardPayment.findUnique({
    where: { paymentIntentId },
  });

  const targetRideId = binding?.rideId ?? null;
  if (!targetRideId) {
    // ربط مفقود: نحاول عبر paymentRef في الرحلة (تدفقات قديمة)
    const rideByRef = await prismaAny.ride.findFirst({
      where: { paymentRef: paymentIntentId },
      select: { id: true },
    });
    if (!rideByRef) return { ok: false };
    return recordCapturedForRide(rideByRef.id, paymentIntentId);
  }

  return recordCapturedForRide(targetRideId, paymentIntentId);
}

async function recordCapturedForRide(
  rideId: number,
  paymentIntentId: string
): Promise<{ ok: boolean; rideId?: number | null; already?: boolean; retryable?: boolean }> {
  const now = new Date();

  // =========================================================================
  // حجز ملغى: تأكيد تحصيل متأخر لا يفعّل الرحلة — المال المحصَّل يُسترد
  // (Idempotent) والتفويض النشط يُلغى. لا PAID لرحلة ملغاة أبداً.
  // =========================================================================
  const rideStatus = await prismaAny.ride.findUnique({
    where: { id: rideId },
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

  if (rideStatus?.status === 'CANCELED') {
    if (['PAID', 'REFUNDED', 'REFUNDING'].includes(String(rideStatus.paymentStatus || ''))) {
      return { ok: true, rideId, already: true };
    }

    // الرسوم المسجلة مع المطالبة الذرية — قرار استرداد موحد
    const feeOre = Number.isFinite(rideStatus.cancellationFeeOre)
      ? (rideStatus.cancellationFeeOre as number)
      : Math.round(resolveCancellationFeeDkk(rideStatus, new Date()) * 100);

    try {
      const stripeClient = stripe();
      let intent: any = null;
      try {
        intent = await stripeClient.paymentIntents.retrieve(paymentIntentId);
      } catch (retrieveError: any) {
        console.warn(
          `[PaymentConfirmation] could not retrieve ${paymentIntentId} for cancelled ride ${rideId}:`,
          retrieveError?.message
        );
        // تعذر التحقق من الحالة الفعلية → قابل لإعادة المحاولة (لن يؤكد الحدث)
        return { ok: false, rideId, retryable: true };
      }

      let refunded = false;
      let feeRetained = false;
      if (intent?.status === 'succeeded') {
        const capturedOre = Number(intent.amount_received ?? intent.amount ?? 0);
        const refundOre = Math.max(0, Math.round(capturedOre) - feeOre);
        if (refundOre > 0) {
          await stripeClient.refunds.create(
            { payment_intent: paymentIntentId, amount: refundOre },
            { idempotencyKey: `ride-${rideId}-cancel-refund` }
          );
          refunded = true;
        } else if (capturedOre > 0) {
          feeRetained = true;
        }
      } else if (intent?.status === 'requires_capture' || intent?.status === 'processing') {
        let canceled = false;
        try {
          await stripeClient.paymentIntents.cancel(paymentIntentId);
          canceled = true;
        } catch (cancelError: any) {
          let current: any = null;
          try {
            current = await stripeClient.paymentIntents.retrieve(paymentIntentId);
          } catch {}
          if (current?.status === 'canceled') canceled = true;
          if (!canceled) {
            // التفويض ما زال قائماً — قابل لإعادة المحاولة وليس نجاحاً
            console.warn(
              `[PaymentConfirmation] could not cancel authorization ${paymentIntentId} for cancelled ride ${rideId}`
            );
            return { ok: false, rideId, retryable: true };
          }
        }
      }

      if (refunded) {
        await prismaAny.ride.updateMany({
          where: {
            id: rideId,
            status: 'CANCELED',
            paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] },
          },
          data: {
            paymentStatus: 'REFUNDED',
            explanation:
              feeOre > 0
                ? `Cancellation fee ${(feeOre / 100).toFixed(2)} DKK retained`
                : 'Refunded - no cancellation fee',
          },
        });
      } else if (feeRetained) {
        await prismaAny.ride.updateMany({
          where: {
            id: rideId,
            status: 'CANCELED',
            paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] },
          },
          data: {
            paymentStatus: 'PAID',
            explanation: `Cancellation fee ${(feeOre / 100).toFixed(2)} DKK retained`,
          },
        });
      }
      return { ok: true, rideId };
    } catch (error: any) {
      console.error('[PaymentConfirmation] late-capture handling for cancelled ride failed', {
        rideId,
        message: error?.message,
      });
      return { ok: false, rideId, retryable: true };
    }
  }

  try {
    await prismaAny.$transaction(async (tx: any) => {
      const ride = await tx.ride.findUnique({
        where: { id: rideId },
        select: { id: true, paymentStatus: true, paymentRef: true, userId: true },
      });
      if (!ride) throw Object.assign(new Error('RIDE_NOT_FOUND'), { code: 'RIDE_NOT_FOUND' });

      const already = ride.paymentStatus === 'PAID' && ride.paymentRef === paymentIntentId;

      // الرحلة: PAID فقط عند إثبات التحصيل — بلا تراجع تشغيلي وبلا مساس
      // بملاحظات الرحلة التشغيلية (explanation تبقى كما هي). حدث قديم/متأخر
      // لا يفسد حالة أحدث: REFUNDED/REFUNDING لا تُستبدل بـ PAID.
      if (!already) {
        await tx.ride.updateMany({
          where: { id: rideId, paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] } },
          data: {
            paymentStatus: 'PAID',
            paymentRef: paymentIntentId,
            paymentMethod: 'card',
          },
        });
      }

      // الفاتورة النشطة: تحديث شرطي ذري (بلا مساس بفاتورة مدفوعة/مستردة)
      const invoice = await tx.invoice.findFirst({
        where: { rideId, status: 1 },
        orderBy: { createdAt: 'desc' },
      });
      if (invoice && !['PAID', 'REFUNDED', 'REFUNDING'].includes(String(invoice.paymentStatus || ''))) {
        await tx.invoice.updateMany({
          where: { id: invoice.id, paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] } },
          data: {
            paymentStatus: 'PAID',
            paymentRef: invoice.paymentRef || paymentIntentId,
            paymentDate: now,
          },
        });
      }

      // مهمة التسوية: مزامنة متسقة
      await tx.rideSettlement.updateMany({
        where: { rideId, status: { in: ['PENDING', 'FAILED', 'INVOICED'] } },
        data: { status: 'PAID', completedAt: now, lastError: null, nextRetryAt: null },
      });
    });

    return { ok: true, rideId, already: false };
  } catch (error: any) {
    if (error?.code === 'RIDE_NOT_FOUND') return { ok: false };
    console.error('[PaymentConfirmation] recordPlatformPaymentCaptured failed', { rideId, message: error?.message });
    return { ok: false };
  }
}

export interface AdminPaymentConfirmationInput {
  admin: { id: number; firstName?: string; lastName?: string };
  invoiceId?: number | null;
  rideId?: number | null;
  reference?: string | null;
  // MARK_PAID: إنشاء إيصال عند غياب الفاتورة (سياسة المشروع)
  createInvoiceIfMissing?: boolean;
  // بادئة ترقيم الإيصال الجديد (TUR- لمسار الحجز)
  invoiceNumberPrefix?: string;
}

export interface AdminPaymentConfirmationResult {
  ok: boolean;
  alreadyPaid?: boolean;
  invoiceId?: number | null;
  rideId?: number | null;
  status?: number;
  reason?: string;
}

function toOre(amountDkk: unknown): number {
  const n = Number(amountDkk);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

/** السعر النهائي المعتمد بالكرون — finalPriceOre ثم سعر الرحلة. */
function finalAmountDkk(ride: any): number {
  if (typeof ride?.finalPriceOre === 'number' && ride.finalPriceOre >= 0) {
    return ride.finalPriceOre / 100;
  }
  return Math.round(Number(ride?.price || 0) * 100) / 100;
}

/**
 * تأكيد الدفع الإداري المركزي — معاملة ذرية واحدة لكل السجلات المرتبطة.
 */
export async function confirmAdminPayment(
  input: AdminPaymentConfirmationInput
): Promise<AdminPaymentConfirmationResult> {
  const adminId = Number(input.admin?.id);
  if (!Number.isFinite(adminId) || adminId <= 0) {
    return { ok: false, status: 401, reason: 'invalid_admin' };
  }

  const invoiceId = input.invoiceId ? Number(input.invoiceId) : null;
  const rideId = input.rideId ? Number(input.rideId) : null;

  if (!invoiceId && !rideId) {
    return { ok: false, status: 400, reason: 'invoice_or_ride_required' };
  }

  const adminName = `${input.admin.firstName || ''} ${input.admin.lastName || ''}`.trim();
  const paymentRef = input.reference || `ADM-${adminId}-${Date.now()}`;
  const now = new Date();

  try {
    return await prismaAny.$transaction(async (tx: any) => {
      // -----------------------------------------------------------------------
      // 1) الفاتورة: البحث عنها ثم التأكيد الشرطي الذري (فائز واحد فقط)
      // -----------------------------------------------------------------------
      let invoice = null;
      if (invoiceId) {
        invoice = await tx.invoice.findUnique({ where: { id: invoiceId } });
      } else {
        invoice = await tx.invoice.findFirst({
          where: { rideId, status: 1 },
          orderBy: { createdAt: 'desc' },
        });
      }

      if (!invoice && !input.createInvoiceIfMissing) {
        return { ok: false, status: 404, reason: 'invoice_not_found' };
      }

      if (!invoice && input.createInvoiceIfMissing && rideId) {
        const rideForInvoice = await tx.ride.findUnique({
          where: { id: rideId },
          select: { id: true, userId: true, price: true, finalPriceOre: true, paymentMethod: true },
        });
        if (!rideForInvoice) return { ok: false, status: 404, reason: 'ride_not_found' };

        // حارس فاتورة واحدة نشطة: إن أُنشئت فاتورة لهذه الرحلة بين القراءة
        // والكتابة (عامل التسوية) نستخدمها بدل إنشاء ثانية بترقيم مختلف.
        const concurrentActive = await tx.invoice.findFirst({
          where: { rideId, status: 1 },
          orderBy: { createdAt: 'desc' },
        });
        if (concurrentActive) {
          invoice = concurrentActive;
        } else {
          const invoiceNumber = `${input.invoiceNumberPrefix || 'TUR-'}${rideId.toString().padStart(6, '0')}`;
          try {
            invoice = await tx.invoice.create({
              data: {
                invoiceNumber,
                userId: rideForInvoice.userId,
                rideId,
                dueDate: now,
                status: 1,
                paymentStatus: 'PAID',
                paymentAmount: finalAmountDkk(rideForInvoice),
                paymentMethod: rideForInvoice.paymentMethod || 'cash',
                paymentRef,
                paymentDate: now,
                paymentNotes: `Payment manually confirmed by admin (ID: ${adminId})`,
                confirmedBy: adminId,
                confirmedAt: now,
              },
            });
          } catch (createError: any) {
            if (createError?.code === 'P2002') {
              invoice = await tx.invoice.findUnique({ where: { invoiceNumber } });
            } else {
              throw createError;
            }
          }
        }
      }

      if (!invoice) {
        return { ok: false, status: 404, reason: 'invoice_not_found' };
      }

      const alreadyPaid = invoice.paymentStatus === 'PAID';

      if (!alreadyPaid) {
        // مبلغ تعبئة للفواتير القديمة بلا مبلغ: السعر النهائي المعتمد ثم التقدير
        let amountFallback = 0;
        if (Number(invoice.paymentAmount) <= 0 && invoice.rideId) {
          const amountRide = await tx.ride.findUnique({
            where: { id: invoice.rideId },
            select: { price: true, finalPriceOre: true },
          });
          amountFallback = finalAmountDkk(amountRide ?? {});
        }

        // تأكيد شرطي ذري: الفائز الوحيد يقلب الحالة من غير مدفوعة —
        // مبلغ فاتورة مدفوعة لا يُمس إطلاقاً في هذا المسار.
        const paidClaim = await tx.invoice.updateMany({
          where: { id: invoice.id, paymentStatus: { not: 'PAID' }, status: 1 },
          data: {
            paymentStatus: 'PAID',
            ...(Number(invoice.paymentAmount) > 0 ? {} : { paymentAmount: amountFallback }),
            paymentMethod: invoice.paymentMethod,
            paymentRef: invoice.paymentRef || paymentRef,
            paymentDate: now,
            paymentNotes: `Payment manually confirmed by admin ${adminName || ''} (ID: ${adminId})`.trim(),
            confirmedBy: adminId,
            confirmedAt: now,
          },
        });
        if (paidClaim.count !== 1) {
          // تغيرت الحالة أثناء التنفيذ — أصبحت مدفوعة
          invoice = await tx.invoice.findUnique({ where: { id: invoice.id } });
        }
      }

      const targetRideId = rideId ?? invoice.rideId;

      // -----------------------------------------------------------------------
      // 2) الرحلة: حالة الدفع فقط — الحالة التشغيلية ووسيلة الدفع لا تُمس
      // -----------------------------------------------------------------------
      if (targetRideId) {
        await tx.ride.updateMany({
          where: { id: targetRideId, paymentStatus: { not: 'PAID' } },
          data: {
            paymentStatus: 'PAID',
            explanation: `Payment confirmed by admin (ID: ${adminId})`,
          },
        });
      }

      // -----------------------------------------------------------------------
      // 3) مهمة التسوية المرتبطة: مزامنة متسقة (إن وُجدت وبحالة قابلة)
      // -----------------------------------------------------------------------
      if (targetRideId) {
        await tx.rideSettlement.updateMany({
          where: { rideId: targetRideId, status: { in: ['PENDING', 'FAILED', 'INVOICED'] } },
          data: { status: 'PAID', completedAt: now, lastError: null, nextRetryAt: null },
        });
      }

      return {
        ok: true,
        alreadyPaid,
        invoiceId: invoice.id,
        rideId: targetRideId ?? null,
      };
    });
  } catch (error: any) {
    console.error('[PaymentConfirmation] transaction failed', { invoiceId, rideId, message: error?.message });
    return { ok: false, status: 500, reason: 'internal_error' };
  }
}
