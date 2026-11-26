// =============================================================================
// ride-settlement.ts — التسوية المالية المستقلة عن إكمال الرحلة
// -----------------------------------------------------------------------------
// تصميم Transactional Outbox موثوق:
//   1) إكمال الرحلة (COMPLETED + تحرير السائق) يسجّل مهمة تسوية دائمة
//      (RideSettlement) ضمن معاملة MySQL نفسها — ثم يعود للسائق فوراً.
//   2) عامل التسوية يقرأ المهام ويحصّل/يصدر الفاتورة بصورة مستقلة:
//        - PENDING/FAILED (قابلة للإعادة) → PROCESSING → PAID / FAILED
//        - مهمة عالقة في PROCESSING بعد Lease → تُستعاد تلقائياً
//        - مفتاح Idempotency ثابت (settlementKey = settle_<rideId>) لكل
//          عملية مالية — لا مفتاح جديد عند إعادة المحاولة، ولا تحصيل مزدوج.
//   3) التعافي بعد إعادة تشغيل الخادم: المهام دائمة في قاعدة البيانات،
//      والمجدول الدوري في server.js يلتقطها — لا اعتماد على ذاكرة فقط.
//   4) فشل إرسال الإشعارات/البريد لا يعيد إنشاء الفاتورة — الإنشاء منفصل
//      عن الإرسال، والفاتورة تُنشأ مرة واحدة لكل رحلة.
// =============================================================================

import { prisma } from '@/lib/db';
import { chargeSavedPaymentMethod, captureAuthorizedPaymentIntent, PaymentResult } from '@/lib/payment-processor';
import { notifyUserInvoiceReady } from '@/lib/notify';
import { notifyCustomerCompleted } from '@/lib/whatsapp-notify';
import { sendRatingButtons } from '@/lib/wa-rating';
import { normalizeLang } from '@/lib/lang';

const prismaAny = prisma as any;

const SETTLEMENT_STATUS = {
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  // PAID: استُلم المبلغ فعلياً (بطاقة نجحت / نقد مستلم / مدفوع مسبقاً)
  PAID: 'PAID',
  // INVOICED: اكتملت معالجة التسوية بإصدار فاتورة غير مدفوعة
  // (لا بطاقة محفوظة ولا نقد) — الفاتورة UNPAID والمهمة نهائية بمعنى
  // "صدرت الفاتورة" وليس "استُلم المال".
  INVOICED: 'INVOICED',
  FAILED: 'FAILED',
  CANCELED: 'CANCELED',
} as const;

const MAX_ATTEMPTS = 5;
const PROCESSING_LEASE_MS = 10 * 60 * 1000;

function backoffMs(attempts: number): number {
  return Math.min(30_000 * Math.pow(2, Math.max(0, attempts - 1)), 30 * 60 * 1000);
}

function truncateError(message: unknown): string {
  const text = String(message || 'unknown error');
  return text.length > 1500 ? `${text.substring(0, 1500)}...` : text;
}

/**
 * إنشاء مهمة التسوية ضمن معاملة إكمال الرحلة نفسها (Outbox).
 * آمن للاستدعاء المتكرر: upsert — مهمة واحدة لكل رحلة.
 */
export async function createSettlementTaskInTx(
  tx: any,
  opts: {
    rideId: number;
    status?: string;
    invoiceNumberPref?: string | null;
    completedByAdminId?: number | null;
    adminNote?: string | null;
    closedByAdmin?: boolean;
    closedByAdminId?: number | null;
    closeReason?: string | null;
  }
): Promise<any> {
  const settlementKey = `settle_${opts.rideId}`;

  const existing = await tx.rideSettlement.findUnique({ where: { rideId: opts.rideId } });
  if (existing) {
    return tx.rideSettlement.update({
      where: { id: existing.id },
      data: {
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.status === 'CANCELED'
          ? {
              closedByAdmin: opts.closedByAdmin ?? true,
              closedByAdminId: opts.closedByAdminId ?? null,
              closeReason: opts.closeReason ?? null,
              lastError: null,
              nextRetryAt: null,
            }
          : {}),
      },
    });
  }

  return tx.rideSettlement.create({
    data: {
      rideId: opts.rideId,
      status: opts.status ?? SETTLEMENT_STATUS.PENDING,
      settlementKey,
      invoiceNumberPref: opts.invoiceNumberPref ?? null,
      completedByAdminId: opts.completedByAdminId ?? null,
      adminNote: opts.adminNote ?? null,
      closedByAdmin: opts.closedByAdmin ?? false,
      closedByAdminId: opts.closedByAdminId ?? null,
      closeReason: opts.closeReason ?? null,
    },
  });
}

/** ضمان وجود مهمة تسوية لرحلة مكتملة قديمة (ترحيل سلس). */
export async function ensureSettlementTaskExists(rideId: number): Promise<any> {
  return prismaAny.rideSettlement.upsert({
    where: { rideId },
    update: {},
    create: {
      rideId,
      status: SETTLEMENT_STATUS.PENDING,
      settlementKey: `settle_${rideId}`,
    },
  });
}

// =============================================================================
// العامل: تسوية المهام المستحقة
// =============================================================================

let sweepRunning = false;

export async function settlePendingSettlements(): Promise<{ processed: number; succeeded: number; failed: number }> {
  if (sweepRunning) return { processed: 0, succeeded: 0, failed: 0 };
  sweepRunning = true;

  const summary = { processed: 0, succeeded: 0, failed: 0 };

  try {
    const now = new Date();

    // استعادة المهام العالقة في PROCESSING بعد انتهاء Lease (تعطل عملية سابقة)
    await prismaAny.rideSettlement.updateMany({
      where: {
        status: SETTLEMENT_STATUS.PROCESSING,
        startedAt: { lt: new Date(now.getTime() - PROCESSING_LEASE_MS) },
      },
      data: { status: SETTLEMENT_STATUS.PENDING, startedAt: null },
    });

    const due = await prismaAny.rideSettlement.findMany({
      where: {
        OR: [
          { status: SETTLEMENT_STATUS.PENDING, OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }] },
          {
            status: SETTLEMENT_STATUS.FAILED,
            attempts: { lt: MAX_ATTEMPTS },
            nextRetryAt: { lte: now },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 25,
    });

    for (const task of due) {
      summary.processed++;
      try {
        const result = await settleTask(task.id);
        if (result === 'paid' || result === 'invoiced') summary.succeeded++;
        else if (result === 'failed') summary.failed++;
      } catch (error: any) {
        summary.failed++;
        console.error('[RideSettlement] task crashed', { taskId: task.id, message: error?.message });
      }
    }
  } catch (error: any) {
    console.error('[RideSettlement] sweep failed:', error?.message);
  } finally {
    sweepRunning = false;
  }

  return summary;
}

async function settleTask(taskId: number): Promise<'paid' | 'invoiced' | 'failed' | 'skipped'> {
  // المطالبة الذرية بالمهمة — نسخة خادم واحدة فقط تعالجها
  const claim = await prismaAny.rideSettlement.updateMany({
    where: { id: taskId, status: { in: [SETTLEMENT_STATUS.PENDING, SETTLEMENT_STATUS.FAILED] } },
    data: { status: SETTLEMENT_STATUS.PROCESSING, startedAt: new Date() },
  });
  if (claim.count !== 1) return 'skipped';

  const task = await prismaAny.rideSettlement.findUnique({ where: { id: taskId } });
  if (!task || task.status === SETTLEMENT_STATUS.CANCELED) return 'skipped';

  try {
    const ride = await prismaAny.ride.findUnique({
      where: { id: task.rideId },
      include: { savedPaymentMethod: true, user: true },
    });

    if (!ride || ride.status !== 'COMPLETED') {
      // الرحلة لم تعد مكتملة — لا تسوية مالية لرحلة غير مكتملة
      await prismaAny.rideSettlement.update({
        where: { id: task.id },
        data: { status: SETTLEMENT_STATUS.CANCELED, completedAt: new Date(), closeReason: 'ride not completed' },
      });
      return 'skipped';
    }

    // -------------------------------------------------------------------------
    // 1) التحصيل حسب طريقة الدفع — بمفتاح Idempotency ثابت
    //    المبلغ = السعر النهائي المعتمد (finalPrice) إن وجد، وإلا المقدر.
    // -------------------------------------------------------------------------
    let payment: PaymentResult | null = null;

    // منطق الدفع داخل السيارة (كاش/عداد): قرار مبلغ العداد يُحسم قبل
    // التسوية — أنظر resolveCashMeterDecision أدناه. بعد الحسم نعيد قراءة
    // الرحلة من قاعدة البيانات (حالة القرار النهائية والسعر المعتمد) حتى
    // لا تصدر الفاتورة بقيمة قديمة قرئت قبل قرار العميل.
    //
    // قاعدة العمل: الدفع داخل السيارة يتم بين العميل والسائق (نقداً أو بجهاز
    // بطاقة السائق) — لا يمر عبر Stripe المنصة، ولا يُسجَّل كدفعة وصلت إلى
    // حساب الشركة؛ تسوية مستحقات الشركة مع السائق مسار منفصل (شهري).
    let rideData = ride;
    const isInCarPayment = ride.paymentMethod === 'cash' || ride.paymentMethod === 'meter';
    const hasDriverAmount = typeof ride.meterPriceDriver === 'number' && ride.meterPriceDriver > 0;

    if (isInCarPayment && hasDriverAmount) {
      const decision = await resolveCashMeterDecision(ride, task);
      if (decision === 'deferred') return 'skipped';
      if (decision === 'failed') {
        // فشل حفظ القرار (خطأ داخلي) — لا فاتورة ولا اعتماد دفع على قرار
        // لم يُحفظ؛ المهمة تبقى قابلة لإعادة المحاولة.
        await markTaskRetryableFailed(task.id, 'meter decision not persisted');
        return 'failed';
      }
      // إعادة قراءة الحالة النهائية والسعر المعتمد بعد القرار
      const refreshed = await prismaAny.ride.findUnique({
        where: { id: task.rideId },
        include: { savedPaymentMethod: true, user: true },
      });
      if (!refreshed || refreshed.status !== 'COMPLETED') {
        await prismaAny.rideSettlement.update({
          where: { id: task.id },
          data: { status: SETTLEMENT_STATUS.CANCELED, completedAt: new Date(), closeReason: 'ride not completed' },
        });
        return 'skipped';
      }
      rideData = refreshed;
    }

    if (rideData.paymentStatus === 'PAID' && rideData.paymentRef) {
      // مدفوعة فعلياً (حجز مسبق أو Webhook سبق التسجيل) — لا تحصيل ثانٍ
      payment = { success: true, transactionId: rideData.paymentRef };
    } else if (
      rideData.paymentRef &&
      rideData.paymentStatus !== 'PAID' &&
      rideData.paymentMethod !== 'cash' &&
      rideData.paymentMethod !== 'meter'
    ) {
      // تفويض قائم مرتبط بالرحلة (Authorization عند الحجز) — يُحصَّل حتى
      // بدون بطاقة محفوظة (عميل دفع ببطاقة جديدة دون حفظها): التحقق من
      // ملكية العملية وربطها وحالتها يتم داخل captureAuthorizedPaymentIntent.
      payment = await captureAuthorizedPaymentIntent(rideData, {
        idempotencyKey: task.settlementKey,
      });

      const failure = await finalizePlatformPaymentFailure(payment, rideData, task);
      if (failure) return 'failed';

      // فارق غير محصَّل (النهائي أعلى من التفويض): التزام إضافي موثق
      if (typeof payment.shortfallOre === 'number' && payment.shortfallOre > 0) {
        await recordCaptureShortfall(rideData, task, payment.shortfallOre);
      }
    } else if (rideData.savedPaymentMethodId && rideData.paymentMethod !== 'cash' && rideData.paymentMethod !== 'meter') {
      payment = await chargeSavedPaymentMethod(rideData, {
        idempotencyKey: task.settlementKey,
      });

      const failure = await finalizePlatformPaymentFailure(payment, rideData, task);
      if (failure) return 'failed';

      // فارق غير محصَّل (المبلغ النهائي أعلى من التفويض): التزام إضافي موثق
      // بلا تحصيل تلقائي — عبر نفس آلية التصحيحات (منصة → PENDING_CHARGE).
      if (typeof payment.shortfallOre === 'number' && payment.shortfallOre > 0) {
        await recordCaptureShortfall(rideData, task, payment.shortfallOre);
      }
    } else if (isInCarPayment) {
      // الدفع داخل السيارة: إثبات الدفع = تصريح السائق بالمبلغ الذي دفعه
      // العميل فعلاً (cashReceivedOre أو meterPriceDriver كدليل الادخال).
      // موافقة العميل على السعر ليست إثباتاً مستقلاً لدفع العميل.
      // ملاحظة: هذا يوثق أن العميل دفع داخل السيارة — وليس وصول المبلغ
      // إلى حساب الشركة (تسوية السائق منفصلة).
      const receiptOre =
        typeof rideData.cashReceivedOre === 'number' && rideData.cashReceivedOre >= 0
          ? rideData.cashReceivedOre
          : hasDriverAmount
            ? toOre(rideData.meterPriceDriver)
            : null;

      if (receiptOre === null) {
        // لا إثبات دفع داخل السيارة: لا يُسجل PAID — فاتورة غير مدفوعة
        // ومهمة INVOICED (معالجة واضحة دون افتراض أن المبلغ دُفع).
        // لرحلات العداد: أزل حالة "مدفوعة" المبكرة (PAID كانت تُضبط عند
        // الحجز رغم أن الدفع الفعلي لم يُوثق) — لا تناقض مدفوع/غير مدفوع.
        console.warn(`[RideSettlement] in-car ride ${rideData.id} has no documented payment receipt — invoice remains UNPAID`);
        if (rideData.paymentMethod === 'meter') {
          await prismaAny.ride.updateMany({
            where: { id: rideData.id, paymentStatus: 'PAID' },
            data: {
              paymentStatus: 'UNPAID',
              explanation: 'Meter payment not documented by driver — invoice issued',
            },
          });
        }
      } else {
        const explanation =
          rideData.paymentMethod === 'meter'
            ? 'Customer paid in vehicle (meter fare) — driver/company settlement handled separately'
            : 'Payment collected in cash by driver';
        await prismaAny.ride.updateMany({
          where: { id: rideData.id, paymentStatus: { not: 'PAID' } },
          data: { paymentStatus: 'PAID', explanation },
        });
        payment = { success: true };
      }
    }

    // -------------------------------------------------------------------------
    // 2) الفاتورة الأصلية — واحدة فقط لكل رحلة (إنشاء منفصل عن الإرسال)
    //    تستخدم بيانات ما بعد القرار (rideData) — السعر النهائي الصحيح.
    //    عند Partial Capture/فارق: تسجل الفاتورة المبلغ المحصَّل فعلياً،
    //    والفارق معلق في سجل PriceAdjustment منفصل (لا يظهر كأنه محصَّل).
    // -------------------------------------------------------------------------
    let invoiceAmountOverride: number | undefined;
    if (typeof payment?.shortfallOre === 'number' && payment.shortfallOre > 0) {
      const fields = computeCaptureShortfallFields(rideData.finalPriceOre, rideData.price, payment.shortfallOre);
      invoiceAmountOverride = fields.collectedOre / 100;
    }
    const invoice = await ensureOriginalInvoice(rideData, task, payment, invoiceAmountOverride);

    // -------------------------------------------------------------------------
    // 3) الإشعارات — فشلها لا يؤثر على التسوية ولا يعيد إنشاء الفاتورة
    // -------------------------------------------------------------------------
    await notifyAfterSettlement(rideData, invoice, payment);

    // -------------------------------------------------------------------------
    // 4) إنهاء المهمة بحالة مالية دقيقة:
    //    PAID     = استُلم المبلغ فعلياً (دفع إلكتروني نجح / نقد / مدفوع مسبق)
    //    INVOICED = اكتملت المعالجة والفاتورة صدرت لكنها غير مدفوعة
    //    (لا يعتبر INVOICED أبداً بمعنى "مدفوعة").
    // -------------------------------------------------------------------------
    const moneyReceived = Boolean(payment?.success);

    await prismaAny.rideSettlement.update({
      where: { id: task.id },
      data: {
        status: moneyReceived ? SETTLEMENT_STATUS.PAID : SETTLEMENT_STATUS.INVOICED,
        completedAt: new Date(),
        lastError: null,
        nextRetryAt: null,
      },
    });

    return moneyReceived ? 'paid' : 'invoiced';
  } catch (error: any) {
    console.error('[RideSettlement] settlement failed', { taskId: task.id, rideId: task.rideId, message: error?.message });
    await markTaskRetryableFailed(task.id, error?.message);
    return 'failed';
  }
}

/**
 * توحيد معالجة فشل التحصيل عبر المنصة (Charge محفوظ أو Capture تفويض):
 *   - requiresAction → فشل نهائي (توثيق العميل) بلا إعادة محاولة.
 *   - AUTH_EXPIRED / AUTH_UNSUPPORTED_STATE → مهمة نهائية للمراجعة الإدارية
 *     + حالة دفع PAYMENT_FAILED (الرحلة التشغيلية تبقى كما هي).
 *   - غير ذلك → فشل مؤقت قابل لإعادة المحاولة.
 * يعيد 'failed' عند معالجة الفشل، وnull عند نجاح الدفع.
 */
async function finalizePlatformPaymentFailure(
  payment: PaymentResult,
  rideData: any,
  task: any
): Promise<'failed' | null> {
  if (payment.success) return null;

  if (payment.requiresAction) {
    await markTaskTerminalFailed(task.id, payment.error);
    return 'failed';
  }

  if (payment.code === 'AUTH_EXPIRED' || payment.code === 'AUTH_UNSUPPORTED_STATE') {
    // التفويض أُلغي/انتهت صلاحيته: لا تحصيل غير مصرح — مهمة نهائية
    // للمراجعة الإدارية وحالة الدفع FAILED (الرحلة تبقى COMPLETED)
    await markTaskTerminalFailed(task.id, payment.error);
    await prismaAny.ride.updateMany({
      where: { id: rideData.id, paymentStatus: { not: 'PAID' } },
      data: {
        paymentStatus: 'PAYMENT_FAILED',
        explanation: `Card authorization unavailable: ${payment.error}`,
      },
    });
    return 'failed';
  }

  // فشل مؤقت (تعذر التحقق من الحالة/فشل Capture مؤقت) — إعادة محاولة
  await markTaskRetryableFailed(task.id, payment.error);
  return 'failed';
}

/**
 * حقول فرق التحصيل بالـøre — دالة نقية قابلة للاختبار:
 * finalPriceOre مستخدمة مباشرة (øre)، وride.price تُحوَّل من DKK إلى øre
 * مرة واحدة فقط. لا مضاعفة للوحدات.
 */
export function computeCaptureShortfallFields(
  finalPriceOre: number | null | undefined,
  priceDkk: unknown,
  shortfallOre: number
): { finalOre: number; collectedOre: number; newAmountOre: number; differenceOre: number } {
  const finalOre =
    typeof finalPriceOre === 'number' && finalPriceOre >= 0
      ? finalPriceOre
      : Math.round(Number(priceDkk || 0) * 100);
  const shortfall = Math.max(0, Math.round(shortfallOre));
  const collectedOre = Math.max(0, finalOre - shortfall);
  return { finalOre, collectedOre, newAmountOre: finalOre, differenceOre: shortfall };
}

/**
 * تسجيل فارق غير محصَّل بعد Capture (النهائي أعلى من التفويض):
 * التزام إضافي موثق للمراجعة — بلا تحصيل تلقائي وبلا مطالبة غير مصرح بها.
 */
async function recordCaptureShortfall(ride: any, task: any, shortfallOre: number) {
  try {
    const existing = await prismaAny.priceAdjustment.findFirst({
      where: { rideId: ride.id, kind: 'ADDITIONAL', status: { in: ['PENDING_CHARGE', 'SETTLED', 'WAIVED'] } },
    });
    if (existing) return; // لا التزام مكرر

    const fields = computeCaptureShortfallFields(ride.finalPriceOre, ride.price, shortfallOre);

    await prismaAny.priceAdjustment.create({
      data: {
        rideId: ride.id,
        previousAmountOre: fields.collectedOre,
        newAmountOre: fields.newAmountOre,
        differenceOre: fields.differenceOre,
        kind: 'ADDITIONAL',
        status: 'PENDING_CHARGE',
        reason: 'Final amount exceeded card authorization — shortfall recorded for review',
      },
    });
  } catch (error: any) {
    console.error('[RideSettlement] shortfall recording failed', { rideId: ride.id, message: error?.message });
  }
}

async function markTaskRetryableFailed(taskId: number, error?: string) {
  const task = await prismaAny.rideSettlement.findUnique({ where: { id: taskId }, select: { attempts: true } });
  const attempts = (task?.attempts ?? 0) + 1;
  const terminal = attempts >= MAX_ATTEMPTS;

  await prismaAny.rideSettlement.update({
    where: { id: taskId },
    data: {
      status: SETTLEMENT_STATUS.FAILED,
      attempts,
      lastError: truncateError(error),
      nextRetryAt: terminal ? null : new Date(Date.now() + backoffMs(attempts)),
      completedAt: terminal ? new Date() : null,
    },
  });

  if (terminal) {
    console.error(`[RideSettlement] task ${taskId} reached max attempts — requires admin attention`);
    // إشعار فعلي للإدارة (بريد) — لا يبقى فشل التسوية النهائي في السجل فقط
    notifyAdminSettlementFailed(taskId).catch(() => {});
  }
}

/**
 * إشعار الإدارة بمهمة تسوية وصلت للفشل النهائي (بلا حجب لمسار المعالجة).
 */
async function notifyAdminSettlementFailed(taskId: number) {
  try {
    const adminEmail = process.env.ADMIN_EMAIL || process.env.CONTACT_EMAIL;
    if (!adminEmail) return;
    const task = await prismaAny.rideSettlement.findUnique({
      where: { id: taskId },
      select: { rideId: true, lastError: true, attempts: true },
    });
    if (!task) return;
    const { sendEmail } = await import('@/lib/email');
    await sendEmail(
      adminEmail,
      `Settlement FAILED — Ride #${task.rideId} requires attention`,
      `<p>Settlement task #${taskId} for ride <strong>#${task.rideId}</strong> reached its final attempt and failed.</p>
       <p><strong>Attempts:</strong> ${task.attempts}</p>
       <p><strong>Last error:</strong> ${String(task.lastError || 'unknown').slice(0, 500)}</p>
       <p>Please review the ride payment in the admin panel.</p>`
    );
  } catch (error) {
    console.error('[RideSettlement] admin notification failed:', error);
  }
}

async function markTaskTerminalFailed(taskId: number, error?: string) {
  const task = await prismaAny.rideSettlement.findUnique({ where: { id: taskId }, select: { attempts: true } });
  await prismaAny.rideSettlement.update({
    where: { id: taskId },
    data: {
      status: SETTLEMENT_STATUS.FAILED,
      attempts: (task?.attempts ?? 0) + 1,
      lastError: truncateError(error),
      nextRetryAt: null,
      completedAt: new Date(),
    },
  });
}

// =============================================================================
// قرار سعر العداد النقدي (ثلاث حالات) — بلا فقدان للمقارنة
// =============================================================================

const METER_DECISION_TIMEOUT_MS = Number(process.env.METER_DECISION_TIMEOUT_MS) || 2 * 60 * 60 * 1000;

function toOre(amountDkk: unknown): number {
  const n = Number(amountDkk);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

/**
 * يحسم قرار سعر العداد قبل تسوية الرحلة النقدية:
 *   - APPROVED / DISPUTED / NO_RESPONSE (مقروءة من الرحلة) → 'decided'.
 *   - PENDING ولم تنتهِ المهلة → 'deferred' (تأجيل المهمة إلى المهلة).
 *   - PENDING وانتهت المهلة → قرار NO_RESPONSE ذري مشروط:
 *       نجاح أو قرار سابق → 'decided'
 *       خطأ داخلي (فشل قاعدة البيانات/المعاملة) → 'failed'
 *         (لا يُعتبر القرار محسوماً، ولا تُصدر فاتورة على قرار لم يُحفظ،
 *         والمهمة تبقى قابلة لإعادة المحاولة).
 */
async function resolveCashMeterDecision(ride: any, task: any): Promise<'decided' | 'deferred' | 'failed'> {
  const decision = ride.meterPriceDecision;

  if (decision === 'APPROVED' || decision === 'DISPUTED' || decision === 'NO_RESPONSE') {
    return 'decided';
  }

  // بلا قرار بعد (PENDING) — مهلة عدم الاستجابة
  const droppedAt = ride.droppedAt ? new Date(ride.droppedAt).getTime() : Date.now();
  const elapsed = Date.now() - droppedAt;

  if (elapsed < METER_DECISION_TIMEOUT_MS) {
    // تأجيل آمن: لا اعتماد تلقائي ولا موافقة مفترضة — المهمة تعود عند المهلة
    await prismaAny.rideSettlement.update({
      where: { id: task.id },
      data: {
        status: SETTLEMENT_STATUS.PENDING,
        startedAt: null,
        nextRetryAt: new Date(droppedAt + METER_DECISION_TIMEOUT_MS),
      },
    });
    return 'deferred';
  }

  // الحالة الثالثة: العميل لم يجب — قرار ذري مشروط على PENDING:
  const result = await applyMeterDecision(ride.id, 'NO_RESPONSE');
  if (result.ok) return 'decided';
  if (result.reason === 'decision_already_made' || result.reason === 'no_pending_meter_price') {
    // قرار سابق فاز في اللحظة نفسها — نحترمه ('decided')
    return 'decided';
  }

  // خطأ داخلي: القرار لم يُحفظ — إعادة محاولة لاحقاً ('failed')
  console.error(`[RideSettlement] meter decision NO_RESPONSE failed for ride ${ride.id}: ${result.reason}`);
  return 'failed';
}

// =============================================================================
// قرارات سعر العداد — عملية ذرية مشروطة واحدة (Webhook + عامل التسوية)
// =============================================================================

export type MeterDecision = 'APPROVED' | 'DISPUTED' | 'NO_RESPONSE';

/**
 * القرار الذري الوحيد لسعر العداد:
 *   - يعمل فقط على PENDING (شرط updateMany) — قرار واحد فقط لكل محاولة
 *     تأكيد، وموافقة متأخرة لا تغيّر قراراً نهائياً سبق تثبيته.
 *   - APPROVED: final = مبلغ العداد الذي صرّح به السائق.
 *   - DISPUTED/NO_RESPONSE: final = المقدر مؤقتاً لحسابات النظام + قضية
 *     إدارية واحدة (سجل المراجعة) — بلا أي Refund/Charge تجاه العميل،
 *     فالدفع تم داخل السيارة بين العميل والسائق، والفرق يُراجع ضمن
 *     تسوية مستحقات الشركة مع السائق لاحقاً.
 * تستخدمه موافقة/اعتراض WhatsApp وعامل التسوية بنفس القواعد تماماً.
 * النتيجة تتضمن invoiceSync: حالة مزامنة الفاتورة — قرار العميل المحفوظ
 * لا يتراجع عند فشل المزامنة، والفشل مسجل ويُستعاد عبر المجدول الموجود.
 */
/**
 * تنبيه السائق عند اعتراض العميل على سعر العداد: Push + واتسآب بفرق المبلغ —
 * الفجوة السابقة: السائق لم يكن يعلم بوجود فرق في سجل الرحلات إطلاقاً.
 */
async function notifyDriverOfMeterDispute(
  rideId: number,
  driverId: number | null | undefined,
  driverOre: number,
  estimatedOre: number,
  riderAmountDkk?: number
) {
  if (!driverId) return;
  try {
    const diffDkk = (Math.abs(Math.round(driverOre - estimatedOre)) / 100).toFixed(2);
    const { sendPushToDriver } = await import('@/lib/notification-service');
    const { sendWAText } = await import('@/lib/wa-client');

    const title = 'Meter price disputed';
    const body = riderAmountDkk != null
      ? `Customer disputed ride #${rideId} meter price: driver ${(driverOre / 100).toFixed(2)} DKK, customer ${riderAmountDkk.toFixed(2)} DKK — difference ${diffDkk} DKK.`
      : `Customer disputed ride #${rideId} meter price: difference ${diffDkk} DKK vs the estimate.`;

    sendPushToDriver(driverId, title, body).catch(() => {});

    const driver = await prismaAny.comDriver.findUnique({
      where: { id: driverId },
      select: { drPhone: true },
    });
    if (driver?.drPhone) {
      sendWAText(
        `+${driver.drPhone}`,
        `⚠️ اعترض العميل على سعر الرحلة #${rideId} — الفرق ${diffDkk} DKK. سيراجع فريقنا القضية وسنوافيك بالنتيجة.`
      ).catch(() => {});
    }
  } catch (error) {
    console.error('[RideSettlement] driver meter-dispute notification failed', { rideId, driverId, message: String(error) });
  }
}

export async function applyMeterDecision(
  rideId: number,
  decision: MeterDecision
): Promise<{ ok: boolean; reason?: string; invoiceSync?: 'synced' | 'none' | 'failed' }> {
  const ride = await prismaAny.ride.findUnique({
    where: { id: rideId },
    select: {
      id: true, userId: true, driverId: true, meterPriceDriver: true,
      meterPriceStatus: true, meterPriceDecision: true, price: true,
      cashReceivedOre: true,
    },
  });
  if (!ride) return { ok: false, reason: 'not_found' };
  const driverPrice = Number(ride.meterPriceDriver || 0);
  if (!driverPrice || ride.meterPriceStatus !== 'PENDING' || ride.meterPriceDecision) {
    return { ok: false, reason: 'no_pending_meter_price' };
  }

  const estimatedOre = toOre(ride.price ?? 0);
  const driverOre = toOre(driverPrice);
  const now = new Date();

  const isApproval = decision === 'APPROVED';
  const finalOre = isApproval ? driverOre : estimatedOre;
  let disputeId: number | null = null;

  try {
    await prismaAny.$transaction(async (tx: any) => {
      const claimed = await tx.ride.updateMany({
        where: { id: rideId, meterPriceStatus: 'PENDING', meterPriceDecision: null },
        data: {
          meterPriceStatus: isApproval ? 'CONFIRMED' : decision,
          meterPriceDecision: decision,
          meterPriceDecidedAt: now,
          ...(isApproval ? { meterPriceConfirmedAt: now, meterPriceRider: driverPrice } : {}),
          finalPriceOre: finalOre,
          finalPrice: finalOre / 100,
          priceDifferenceOre: driverOre - estimatedOre,
        },
      });

      if (claimed.count !== 1) {
        // سباق: قرار آخر فاز في اللحظة نفسها — لا نتجاوزه
        throw Object.assign(new Error('decision_already_made'), { code: 'DECISION_ALREADY_MADE' });
      }

      if (!isApproval) {
        // قضية واحدة لكل رحلة — قيد التفرد على rideId يمنع التكرار بالسباق.
        // القضية هي سجل المراجعة: المقدر / تصريح السائق / مبلغ العميل /
        // المعتمد مؤقتاً / الفرق — تمهيداً لمراجعة حسابات السائق مع الشركة
        // (التسوية الشهرية)، وليست التزاماً مالياً على العميل.
        try {
          const dispute = await tx.priceDispute.create({
            data: {
              rideId,
              userId: ride.userId,
              driverId: ride.driverId ?? null,
              estimatedPriceOre: estimatedOre,
              driverPriceOre: driverOre,
              customerPriceOre: null,
              finalPriceOre: finalOre,
              differenceOre: driverOre - estimatedOre,
              decision,
              customerReply: decision,
            },
          });
          disputeId = dispute.id;
        } catch (e: any) {
          if (e?.code !== 'P2002') throw e;
          const existingDispute = await tx.priceDispute.findUnique({ where: { rideId } });
          disputeId = existingDispute?.id ?? null;
        }

        // قاعدة عمل: اختلاف تصريح السائق عن التقدير لا يُنشئ Refund أو
        // Charge تجاه العميل — الدفع تم داخل السيارة بين العميل والسائق.
        // لا يُنشأ أي PriceAdjustment هنا؛ الفرق يبقى داخل القضية للمراجعة،
        // وPriceAdjustment يُستخدم فقط للتصحيحات الإدارية الموثقة
        // (resolvePriceDispute).
      }
    });
  } catch (error: any) {
    if (error?.code === 'DECISION_ALREADY_MADE') {
      return { ok: false, reason: 'decision_already_made' };
    }
    console.error('[RideSettlement] meter decision failed', { rideId, decision, message: error?.message });
    return { ok: false, reason: 'internal_error' };
  }

  // مزامنة الفاتورة (لجميع القرارات) — قرار العميل لا يتراجع عند فشلها،
  // والفشل يُسجَّل وتُستعاد المزامنة عبر المجدول الموجود.
  const invoiceSync = await reconcileMeterInvoice(rideId, finalOre);

  // تنبيه السائق عند الاعتراض (بلا حجب — إشعاري)
  if (!isApproval) {
    notifyDriverOfMeterDispute(rideId, ride.driverId, driverOre, estimatedOre).catch(() => {});
  }

  triggerGlobalSweep();
  return { ok: true, invoiceSync };
}

/**
 * مزامنة الفاتورة النشطة غير المدفوعة مع السعر النهائي المعتمد:
 *   - فاتورة غير مدفوعة → تُحدَّث بالمبلغ (لا فاتورة أصلية جديدة).
 *   - فاتورة مدفوعة → لا تُمس أبداً.
 *   - فشل التحديث → تُعاد المهمة النهائية (INVOICED) إلى PENDING حتى يعيد
 *     المجدول الموجود تسويتها بالمبلغ الصحيح (استعادة آمنة بلا عامل جديد).
 * العائد: 'synced' | 'none' | 'failed'.
 */
export async function reconcileMeterInvoice(rideId: number, finalOre: number): Promise<'synced' | 'none' | 'failed'> {
  try {
    const invoice = await prismaAny.invoice.findFirst({
      where: { rideId, status: 1 },
      orderBy: { createdAt: 'desc' },
    });

    if (!invoice) return 'none';

    const targetAmount = Math.round(finalOre) / 100;

    // تحديث شرطي ذري: لا يُكتب المبلغ إلا والفااتورة ما زالت غير مدفوعة
    // لحظة الكتابة — إن تغيرت حالتها إلى PAID أثناء التنفيذ لا تُمس.
    const claim = await prismaAny.invoice.updateMany({
      where: {
        id: invoice.id,
        paymentStatus: { not: 'PAID' },
        paymentAmount: { not: targetAmount },
      },
      data: { paymentAmount: targetAmount },
    });

    if (claim.count === 1) return 'synced';

    // إعادة تقييم: لم تُحدَّث — إما مدفوعة الآن أو بالمبلغ الصحيح مسبقاً
    const fresh = await prismaAny.invoice.findUnique({
      where: { id: invoice.id },
      select: { paymentStatus: true, paymentAmount: true },
    });
    if (!fresh) return 'none';
    if (fresh.paymentStatus === 'PAID') {
      // فاتورة مدفوعة (ربما تغيرت أثناء التنفيذ): لا تُمس أبداً —
      // أي فرق يحتاج تصحيحاً إدارياً موثقاً.
      console.warn(`[RideSettlement] meter sync skipped for paid invoice on ride ${rideId} — invoice untouched`);
      return 'none';
    }
    if (Math.round(Number(fresh.paymentAmount) * 100) === Math.round(finalOre)) {
      return 'synced'; // محدثة بالفعل
    }
    return 'none';
  } catch (e: any) {
    console.error('[RideSettlement] meter invoice reconciliation failed', { rideId, message: e?.message });

    // استعادة آمنة عبر المجدول الموجود: إعادة المهمة النهائية INVOICED
    // إلى PENDING حتى تُعاد تسويتها وتُحدَّث الفاتورة بالمبلغ الصحيح
    // (ensureOriginalInvoice يحدّث الفاتورة الموجودة ولا ينشئ جديدة).
    try {
      await prismaAny.rideSettlement.updateMany({
        where: { rideId, status: SETTLEMENT_STATUS.INVOICED },
        data: {
          status: SETTLEMENT_STATUS.PENDING,
          startedAt: null,
          nextRetryAt: new Date(),
          lastError: 'meter invoice sync pending',
        },
      });
    } catch (resetError: any) {
      console.error('[RideSettlement] settlement task reset failed', { rideId, message: resetError?.message });
    }
    return 'failed';
  }
}

/**
 * موافقة العميل على مبلغ السائق (الحالة الثانية — موافقة):
 * قرار ذري مشروط — تكرار الضغط لا يعدّل قراراً نهائياً.
 */
export async function applyMeterApproval(rideId: number): Promise<{ ok: boolean; reason?: string }> {
  return applyMeterDecision(rideId, 'APPROVED');
}

/**
 * اعتراض العميل (الحالة الثانية — اعتراض):
 * يعتمد السعر المقدر فوراً + قضية إدارية DISPUTED واحدة.
 */
export async function applyMeterDispute(rideId: number): Promise<{ ok: boolean; reason?: string }> {
  return applyMeterDecision(rideId, 'DISPUTED');
}

/**
 * تسجيل مبلغ العميل على القضية — عملية ذرية موحدة (المصدر الوحيد للحقيقة):
 *   - تحديث meterPriceRider وتسجيل customerPriceOre داخل معاملة واحدة
 *     بشروط شرطية على حالة الرحلة والقضية معاً — لا ينجح إذا كانت القضية
 *     مغلقة (RESOLVED) أو تغير القرار، ولا يعدّل meterPriceStatus بعد حسم.
 *   - يتحقق من ملكية العميل للحجز عند تمرير userId.
 *   - لا يرسل الردود القديمة/المكررة ولا يعيد فتح القضية.
 * تستخدمه معالجة رسائل WhatsApp حصرياً — والنتيجة تُفحص قبل أي رسالة نجاح.
 */
export async function recordCustomerPriceOnDispute(
  rideId: number,
  customerAmountDkk: number,
  userId?: number
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const result: any = await prismaAny.$transaction(async (tx: any) => {
      const rideClaim = await tx.ride.updateMany({
        where: {
          id: rideId,
          ...(userId ? { userId } : {}),
          meterPriceStatus: 'DISPUTED',
          meterPriceDecision: 'DISPUTED',
        },
        data: { meterPriceRider: customerAmountDkk },
      });

      if (rideClaim.count !== 1) {
        const ride = await tx.ride.findUnique({
          where: { id: rideId },
          select: { id: true, userId: true, meterPriceDecision: true },
        });
        if (!ride) return { ok: false, reason: 'not_found' };
        if (userId && ride.userId !== userId) return { ok: false, reason: 'not_owner' };
        return { ok: false, reason: 'dispute_closed' };
      }

      const disputeClaim = await tx.priceDispute.updateMany({
        where: { rideId, decision: { in: ['DISPUTED', 'NO_RESPONSE'] } },
        data: { customerPriceOre: toOre(customerAmountDkk) },
      });
      if (disputeClaim.count !== 1) {
        // القضية حُسمت إدارياً في اللحظة نفسها — تراجع كامل عن تعديل الرحلة
        throw Object.assign(new Error('dispute_closed'), { code: 'DISPUTE_CLOSED' });
      }

      const rideRow = await tx.ride.findUnique({
        where: { id: rideId },
        select: { driverId: true, meterPriceDriver: true, price: true },
      });
      return {
        ok: true,
        driverId: rideRow?.driverId ?? null,
        driverOre: rideRow?.meterPriceDriver ? toOre(rideRow.meterPriceDriver) : 0,
        estimatedOre: rideRow?.price ? toOre(rideRow.price) : 0,
      };
    });

    // تنبيه السائق بمبلغ العميل المسجل (الفرق الفعلي) — إشعاري بلا حجب
    if (result?.ok && result.driverId) {
      notifyDriverOfMeterDispute(
        rideId,
        result.driverId,
        result.driverOre,
        result.estimatedOre,
        customerAmountDkk
      ).catch(() => {});
    }
    return result;
  } catch (e: any) {
    if (e?.code === 'DISPUTE_CLOSED') return { ok: false, reason: 'dispute_closed' };
    console.error('[RideSettlement] dispute customer amount update failed', { rideId, message: e?.message });
    return { ok: false, reason: 'internal_error' };
  }
}

function triggerGlobalSweep() {
  try {
    const g = global as any;
    if (typeof g.settleRideSettlements === 'function') {
      Promise.resolve(g.settleRideSettlements()).catch(() => {});
    }
  } catch {
    // تجاهل
  }
}

/**
 * المبلغ النهائي المعتمد للرحلة بالكرون (دقة عشرية) — يسقط على المقدر عند
 * عدم وجود قرار. الفاتورة والتحصيل يرتبطان دائماً بهذه القيمة.
 */
function resolveFinalAmountDkk(ride: any): number {
  if (typeof ride.finalPriceOre === 'number' && ride.finalPriceOre >= 0) {
    return ride.finalPriceOre / 100;
  }
  return Math.round(Number(ride.price || 0) * 100) / 100;
}

// =============================================================================
// واجهة إدارية موحدة فوق نظام التسوية (لا مسار تحصيل موازٍ)
// =============================================================================

/**
 * معالجة تسوية رحلة واحدة (إداري): يضمن وجود المهمة ثم يطالبها ويعالجها —
 * بنفس مفتاح Idempotency الثابت. تكرار الطلب لا يكرر التحصيل.
 */
export async function settleSingleRide(rideId: number): Promise<{
  ok: boolean;
  settlementStatus: string;
  error?: string;
}> {
  const rid = Number(rideId);
  if (!Number.isFinite(rid) || rid <= 0) return { ok: false, settlementStatus: 'INVALID', error: 'invalid_ride' };

  await ensureSettlementTaskExists(rid);

  const task = await prismaAny.rideSettlement.findUnique({ where: { rideId: rid } });
  if (!task) return { ok: false, settlementStatus: 'MISSING', error: 'task missing' };

  if (task.status === SETTLEMENT_STATUS.PAID || task.status === SETTLEMENT_STATUS.INVOICED) {
    return { ok: true, settlementStatus: task.status };
  }
  if (task.status === SETTLEMENT_STATUS.CANCELED) {
    return { ok: false, settlementStatus: task.status, error: 'settlement canceled by admin' };
  }

  const result = await settleTask(task.id);
  const after = await prismaAny.rideSettlement.findUnique({ where: { rideId: rid }, select: { status: true, lastError: true } });
  const finalStatus = after?.status ?? null;

  if (result === 'paid' || result === 'invoiced') {
    // القيمة المعادة تعكس الحالة الفعلية في قاعدة البيانات دائماً
    return {
      ok: true,
      settlementStatus:
        finalStatus === SETTLEMENT_STATUS.PAID || finalStatus === SETTLEMENT_STATUS.INVOICED
          ? finalStatus
          : result === 'paid'
            ? SETTLEMENT_STATUS.PAID
            : SETTLEMENT_STATUS.INVOICED,
    };
  }
  if (result === 'failed') return { ok: false, settlementStatus: finalStatus ?? SETTLEMENT_STATUS.FAILED, error: after?.lastError ?? 'settlement failed' };
  return { ok: false, settlementStatus: finalStatus ?? 'PENDING', error: 'not due yet' };
}

/**
 * إعادة محاولة المهام الفاشلة القابلة للإعادة فوراً (إداري) — عبر النظام
 * المركزي فقط، بلا تحصيل مباشر.
 */
export async function retryFailedSettlements(): Promise<{ retried: number }> {
  const now = new Date();
  const due = await prismaAny.rideSettlement.updateMany({
    where: { status: SETTLEMENT_STATUS.FAILED, attempts: { lt: MAX_ATTEMPTS } },
    data: { nextRetryAt: now },
  });
  await settlePendingSettlements();
  return { retried: due.count };
}

/**
 * فاتورة أصلية واحدة لكل رحلة:
 * - إن وجدت نشطة → تحديث حالة الدفع فقط (رقم الفاتورة محفوظ).
 * - إن لم توجد → إنشاء برقم حتمي (task.invoiceNumberPref أو INV-<rideId>)
 *   — تكرار الإنشاء آمن: تعارض الرقم الفريد يُعالج بالعودة للفاتورة الموجودة.
 */
async function ensureOriginalInvoice(
  ride: any,
  task: any,
  payment: PaymentResult | null,
  amountDkkOverride?: number
) {
  const existing = await prismaAny.invoice.findFirst({
    where: { rideId: ride.id, status: 1 },
    orderBy: { createdAt: 'desc' },
  });

  if (existing) {
    if (payment?.success) {
      // حماية مركزية: فاتورة مدفوعة لا يُعدَّل مبلغها ولا تُعاد الكتابة فوقها —
      // تحديث شرطي ذري على "غير مدفوعة" فقط، مع إعادة تقييم عند تغير الحالة.
      // المبلغ المسجل = المحصَّل فعلياً (Override عند الفارق) أو النهائي.
      const paidClaim = await prismaAny.invoice.updateMany({
        where: { id: existing.id, paymentStatus: { not: 'PAID' } },
        data: {
          paymentStatus: 'PAID',
          paymentMethod: ride.paymentMethod || existing.paymentMethod,
          paymentRef: payment.transactionId || existing.paymentRef,
          paymentDate: new Date(),
          paymentAmount: amountDkkOverride ?? resolveFinalAmountDkk(ride),
        },
      });

      if (paidClaim.count === 1) {
        return prismaAny.invoice.findUnique({ where: { id: existing.id } });
      }

      // أصبحت مدفوعة أثناء التنفيذ (أو كانت كذلك): لا مساس بمبلغها
      const fresh = await prismaAny.invoice.findUnique({
        where: { id: existing.id },
        select: { id: true, paymentStatus: true, paymentAmount: true },
      });
      return fresh ?? existing;
    }
    return existing;
  }

  const invoiceNumber = task.invoiceNumberPref || `INV-${ride.id}`;
  const dueDate = new Date();
  dueDate.setDate(dueDate.getDate() + 14);

  // الفاتورة ترتبط دائماً بالسعر النهائي المعتمد (قرار النقد/التصحيح) —
  // وليس أبداً بالمبلغ المختلف عليه قبل موافقة العميل. عند Partial Capture
  // يُسجَّل المبلغ المحصَّل فعلياً والفارق معلق في سجل التصحيح.
  const finalAmountDkk = amountDkkOverride ?? resolveFinalAmountDkk(ride);

  try {
    return await prismaAny.invoice.create({
      data: {
        invoiceNumber,
        userId: ride.userId,
        rideId: ride.id,
        dueDate,
        status: 1,
        paymentStatus: payment?.success ? 'PAID' : 'UNPAID',
        paymentMethod: ride.paymentMethod || 'card',
        paymentRef: payment?.transactionId || null,
        paymentDate: payment?.success ? new Date() : null,
        paymentAmount: finalAmountDkk,
        ...(task.completedByAdminId ? { confirmedBy: task.completedByAdminId, confirmedAt: new Date() } : {}),
      },
    });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      // فاتورة بنفس الرقم موجودة — Idempotency: أعدها كما هي
      const byNumber = await prismaAny.invoice.findUnique({ where: { invoiceNumber } });
      if (byNumber) return byNumber;
    }
    throw error;
  }
}

/**
 * الإشعارات المنفصلة عن الإنشاء: فشل أي إشعار لا يُبطل التسوية.
 */
async function notifyAfterSettlement(ride: any, invoice: any | null, payment: PaymentResult | null) {
  const finalAmountDkk = resolveFinalAmountDkk(ride);

  try {
    if (invoice?.id && ride.user?.email) {
      await notifyUserInvoiceReady(
        ride.user.email,
        ride.user.firstName,
        { bookingId: ride.id, price: finalAmountDkk.toFixed(2) },
        normalizeLang(ride.user.language),
        invoice.id
      );
    }
  } catch (error: any) {
    console.error('[RideSettlement] invoice email failed', { rideId: ride.id, message: error?.message });
  }

  try {
    if (invoice?.id && !(ride.meterPriceDriver > 0)) {
      await notifyCustomerCompleted(ride.id, invoice.id);
      const rider = await prismaAny.user.findUnique({
        where: { id: ride.userId },
        select: { phone: true },
      });
      if (rider?.phone) {
        sendRatingButtons(rider.phone, ride.id).catch(() => {});
      }
    }
  } catch (error: any) {
    console.error('[RideSettlement] completion notification failed', { rideId: ride.id, message: error?.message });
  }
}

// =============================================================================
// تصحيح السعر إدارياً (حل قضية) — يحافظ على السجل المحاسبي بالكامل
// =============================================================================

/**
 * حل قضية سعر إدارياً بسعر نهائي جديد:
 *   - السعر النهائي على الرحلة يُحدَّث دائماً (القرار الإداري الموثق).
 *   - فاتورة غير مدفوعة → تُحدَّث بالمبلغ الجديد (لم تُدفع بعد).
 *   - فاتورة مدفوعة → لا تُعدَّل أبداً (لا مسح للتاريخ المالي)؛ يُنشأ
 *     سجل PriceAdjustment:
 *       خفض السعر  → CREDIT + PENDING_REFUND (الفرق مستحق استرداداً — لا
 *                    Refund تلقائي، يتطلب إجراءً إدارياً مستقلاً).
 *       رفع السعر   → ADDITIONAL + PENDING_CHARGE (الفرق غير مدفوع — لا
 *                    تحصيل تلقائي).
 *   - تسجيل: السابق/الجديد/الفرق/السبب/هوية المدير/الوقت.
 */
export async function resolvePriceDispute(
  adminUserId: number,
  rideId: number,
  finalPriceDkk: number,
  reason?: string
): Promise<{
  ok: boolean;
  status?: number;
  reason?: string;
  adjustment?: any | null;
  invoiceUpdated?: boolean;
}> {
  const ore = toOre(finalPriceDkk);
  if (ore <= 0) return { ok: false, status: 400, reason: 'invalid_final_price' };

  const ride = await prismaAny.ride.findUnique({
    where: { id: rideId },
    select: { id: true, finalPriceOre: true, price: true, paymentMethod: true, meterPriceDriver: true, cashReceivedOre: true },
  });
  if (!ride) return { ok: false, status: 404, reason: 'ride_not_found' };

  const dispute = await prismaAny.priceDispute.findFirst({
    where: { rideId },
    orderBy: { createdAt: 'desc' },
  });
  if (!dispute) return { ok: false, status: 404, reason: 'no_price_dispute' };
  if (dispute.decision === 'RESOLVED') {
    return { ok: false, status: 409, reason: 'dispute_already_resolved' };
  }

  // الدفع داخل السيارة (عداد/نقد): التصحيح الإداري يصحح الإيراد المسجل
  // ويتحقق من تصريح السائق — لا ينشئ ديناً أو استرداداً على العميل.
  const isInCarPayment = ride.paymentMethod === 'meter' || ride.paymentMethod === 'cash';

  const resolvedAt = new Date();
  let adjustment: any = null;
  let invoiceUpdated = false;

  try {
    await prismaAny.$transaction(async (tx: any) => {
      // المطالبة الذرية: حسم واحد فقط — إذا سبق مسؤول آخر وحسم القضية
      // (أو وصل طلبان متزامنان) يفوز طلب واحد ويُرفض الآخر بـ already_resolved.
      const claim = await tx.priceDispute.updateMany({
        where: { id: dispute.id, decision: { in: ['DISPUTED', 'NO_RESPONSE'] } },
        data: {
          decision: 'RESOLVED',
          finalPriceOre: ore,
          adminNotes: reason || null,
          resolvedById: adminUserId,
          resolvedAt,
        },
      });
      if (claim.count !== 1) {
        throw Object.assign(new Error('dispute_already_resolved'), { code: 'DISPUTE_ALREADY_RESOLVED' });
      }

      await tx.ride.update({
        where: { id: rideId },
        data: {
          finalPrice: ore / 100,
          finalPriceOre: ore,
          meterPriceDecidedAt: resolvedAt,
        },
      });

      // قراءة الفاتورة النشطة داخل المعاملة (حالة دفع طازجة — بلا قراءة قديمة)
      const activeInvoice = await tx.invoice.findFirst({
        where: { rideId, status: 1 },
        orderBy: { createdAt: 'desc' },
      });

      if (!activeInvoice) return;

      // محاولة تحديث الفاتورة غير المدفوعة بشرط ذري — إن تغيرت حالتها إلى
      // PAID أثناء التنفيذ ننتقل فوراً إلى مسار "فاتورة مدفوعة".
      const unpaidClaim = await tx.invoice.updateMany({
        where: { id: activeInvoice.id, paymentStatus: { not: 'PAID' } },
        data: { paymentAmount: ore / 100 },
      });

      if (unpaidClaim.count === 1) {
        invoiceUpdated = true;
        return;
      }

      // الفاتورة مدفوعة (كانت كذلك أو تغيرت أثناء التنفيذ) — لا تُعدَّل أبداً:
      // يُسجَّل تصحيح منفصل يحفظ السابق/الجديد/الفرق/السبب/هوية المدير.
      const paidOre = toOre(activeInvoice.paymentAmount);
      const differenceOre = ore - paidOre;
      if (differenceOre === 0) return;

      if (isInCarPayment) {
        // تصحيح إيراد رحلة داخل السيارة: سجل محاسبي موثق فقط —
        // لا مطالبة على العميل (CREDIT/ADDITIONAL) ولا مستحقات سائق تلقائية.
        adjustment = await tx.priceAdjustment.create({
          data: {
            rideId,
            invoiceId: activeInvoice.id,
            disputeId: dispute.id,
            previousAmountOre: paidOre,
            newAmountOre: ore,
            differenceOre,
            kind: 'REVENUE_CORRECTION',
            status: 'RECORDED',
            reason: reason || 'Admin revenue correction (in-car payment ride)',
            adminId: adminUserId,
          },
        });
      } else {
        // دفع عبر المنصة: التصحيح يبقى CREDIT/ADDITIONAL كالتزام معلق شرعي
        adjustment = await tx.priceAdjustment.create({
          data: {
            rideId,
            invoiceId: activeInvoice.id,
            disputeId: dispute.id,
            previousAmountOre: paidOre,
            newAmountOre: ore,
            differenceOre,
            kind: differenceOre < 0 ? 'CREDIT' : 'ADDITIONAL',
            status: differenceOre < 0 ? 'PENDING_REFUND' : 'PENDING_CHARGE',
            reason: reason || null,
            adminId: adminUserId,
          },
        });
      }
    });
  } catch (error: any) {
    if (error?.code === 'DISPUTE_ALREADY_RESOLVED') {
      return { ok: false, status: 409, reason: 'dispute_already_resolved' };
    }
    console.error('[RideSettlement] resolve price dispute failed', { rideId, message: error?.message });
    return { ok: false, status: 500, reason: 'internal_error' };
  }

  return { ok: true, adjustment, invoiceUpdated };
}

// =============================================================================
// التسوية اليدوية الموثقة لفروقات الأسعار (تسجيل فقط — بلا تنفيذ مالي تلقائي)
// =============================================================================

/**
 * تسجيل أن فرق تصحيح السعر سُوّي يدوياً خارج النظام (استرداد نقدي/تحويل/
 * تنازل). تغيير الحالة إلى SETTLED توثيق فقط — لا Stripe Charge ولا Refund.
 * Idempotent: لا تُسجَّل التسوية مرتين (شرط updateMany على الحالة المعلقة).
 */
export async function settlePriceAdjustment(
  adminUserId: number,
  adjustmentId: number,
  method: string,
  reference?: string | null
): Promise<{ ok: boolean; status?: number; reason?: string; adjustment?: any }> {
  const id = Number(adjustmentId);
  if (!Number.isFinite(id) || id <= 0) return { ok: false, status: 400, reason: 'invalid_adjustment' };
  if (!method || String(method).trim().length === 0) return { ok: false, status: 400, reason: 'method_required' };

  const claim = await prismaAny.priceAdjustment.updateMany({
    where: { id, status: { in: ['PENDING_REFUND', 'PENDING_CHARGE'] } },
    data: {
      status: 'SETTLED',
      settlementMethod: String(method).trim().slice(0, 50),
      settlementRef: reference ? String(reference).trim().slice(0, 100) : null,
      settledById: adminUserId,
      settledAt: new Date(),
    },
  });

  if (claim.count !== 1) {
    const existing = await prismaAny.priceAdjustment.findUnique({ where: { id } });
    if (!existing) return { ok: false, status: 404, reason: 'adjustment_not_found' };
    if (existing.status === 'SETTLED') return { ok: false, status: 409, reason: 'already_settled' };
    return { ok: false, status: 409, reason: 'not_in_pending_state' };
  }

  const adjustment = await prismaAny.priceAdjustment.findUnique({ where: { id } });
  return { ok: true, adjustment };
}

export { SETTLEMENT_STATUS, MAX_ATTEMPTS };
