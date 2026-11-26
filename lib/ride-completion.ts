// =============================================================================
// ride-completion.ts — الخدمة المركزية الموحدة لإكمال الرحلات (تشغيلي فقط)
// -----------------------------------------------------------------------------
// المبدأ: إنهاء الرحلة تشغيلياً مستقل تماماً عن تحصيل المال وإصدار الفاتورة.
//
// مسار واحد للإكمال تستدعيه جميع المسارات التي تنقل رحلة إلى COMPLETED:
//   - app/api/driver/rides/[id]/status     (مسار تطبيق السائق الرئيسي)
//   - app/api/rides/[id]/deliver           (المسار القديم المحمي)
//   - app/api/bookings/[id]/end            (المسار القديم الآخر)
//   - app/api/driver/bookings/update       (DELIVERED)
//   - app/api/admin/bookings/update        (COMPLETE / DELIVERED / CLOSE_NO_CHARGE)
//
// الضمانات:
//   1. معاملة MySQL ذرية واحدة: COMPLETED + تحرير السائق + ترقية السلسلة
//      + تسجيل مهمة تسوية مالية دائمة (RideSettlement — Transactional Outbox).
//   2. النتيجة تعود للسائق فور اكتمال المعاملة — بلا انتظار Stripe أو فاتورة.
//   3. الطلب المتكرر آمن: alreadyCompleted = true ويضمن وجود مهمة التسوية.
//   4. COMPLETED لا تعني مدفوعة — حالة الدفع مستقلة في مهمة التسوية.
//   5. منطق النقد: ثلاث قيم منفصلة دائماً (المقدر price / سائق meterPriceDriver /
//      المعتمد finalPriceOre) — التطابق يُعتمد فوراً دون تأكيد، والاختلاف
//      يبقى PENDING حتى قرار العميل (موافقة/اعتراض/عدم استجابة).
// =============================================================================

import { prisma } from '@/lib/db';
import { createSettlementTaskInTx, ensureSettlementTaskExists, SETTLEMENT_STATUS } from '@/lib/ride-settlement';

const { COMPLETABLE_FROM } = require('@/lib/ride-transitions');

const prismaAny = prisma as any;

export function toOre(amountDkk: unknown): number {
  const n = Number(amountDkk);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export interface RideCompletionInput {
  rideId: number;
  // سائق موثق — أو null للإكمال الإداري لرحلة غير مسندة (يتطلب adminUserId)
  driver?: { id: number } | null;
  droppedAt?: Date | string;
  droppedOnLocation?: number[];
  meterPrice?: number;
  // تجاوز إدارة: إكمال رحلة غير مسندة — يتطلب adminUserId (لا يُمنح لعادي/سائق)
  allowUnassigned?: boolean;
  // ADMIN_COMPLETE: توثيق المدير
  adminUserId?: number | null;
  adminNote?: string | null;
  // تفضيل ترقيم فاتورة قديم (TUR-xxxxxx)
  invoiceNumber?: string | null;
  // ADMIN_CLOSE_WITHOUT_CHARGE: إغلاق تشغيلي دون أي تحصيل — سبب إلزامي
  closeWithoutCharge?: boolean;
  closeReason?: string | null;
}

export interface RideCompletionSuccess {
  ok: true;
  alreadyCompleted: boolean;
  ride: any;
  settlementStatus: string | null;
  driverReleased: boolean;
  queuedRideId: number | null;
  // قرار سعر العداد النقدي: يحتاج تأكيداً من العميل عندما يختلف المبلغ
  meterConfirmationNeeded: boolean;
  meterDecision: string | null;
  driver: { id: number; currentRideId: number | null; isBusy: boolean; rideAccepted: number; queuedRideId: number | null } | null;
}

export interface RideCompletionFailure {
  ok: false;
  status: number;
  reason: string;
}

export type RideCompletionResult = RideCompletionSuccess | RideCompletionFailure;

/** إطلاق عامل التسوية في الخلفية (إن توفر) — غير معطِّل. */
function triggerSettlementSweep() {
  try {
    const g = global as any;
    if (typeof g.settleRideSettlements === 'function') {
      Promise.resolve(g.settleRideSettlements()).catch(() => {});
    }
  } catch {
    // تجاهل
  }
}

export async function completeRide(input: RideCompletionInput): Promise<RideCompletionResult> {
  const rideId = Number(input.rideId);
  if (!Number.isFinite(rideId) || rideId <= 0) {
    return { ok: false, status: 400, reason: 'invalid_ride' };
  }

  const driverId = input.driver?.id ? Number(input.driver.id) : 0;

  // تجاوز إدارة صارم: لا يُمنح للمستخدم العادي أو السائق — يتطلب هوية إدارية
  if (input.allowUnassigned && !(input.adminUserId && input.adminUserId > 0)) {
    return { ok: false, status: 403, reason: 'admin_required_for_unassigned_completion' };
  }
  if (driverId <= 0 && !(input.allowUnassigned && input.adminUserId)) {
    return { ok: false, status: 401, reason: 'invalid_driver' };
  }

  if (input.closeWithoutCharge && (!input.closeReason || String(input.closeReason).trim().length === 0)) {
    return { ok: false, status: 400, reason: 'close_reason_required' };
  }

  const ride = await prismaAny.ride.findUnique({
    where: { id: rideId },
    include: {
      savedPaymentMethod: true,
      user: true,
      RideSettlement: true,
    },
  });

  if (!ride) return { ok: false, status: 404, reason: 'not_found' };

  const isAdminUnassigned = input.allowUnassigned && ride.driverId === null;

  if (ride.driverId !== driverId && !isAdminUnassigned) {
    return { ok: false, status: 403, reason: 'not_assigned' };
  }

  const currentStatus = String(ride.status || '').toUpperCase();

  // ---------------------------------------------------------------------------
  // إغلاق إداري دون تحصيل: تحقق أولي من عدم وجود دفعة مؤكدة أو غير محسومة
  // ---------------------------------------------------------------------------
  if (input.closeWithoutCharge) {
    if (ride.paymentStatus === 'PAID' || ride.RideSettlement?.status === SETTLEMENT_STATUS.PAID) {
      return { ok: false, status: 409, reason: 'already_paid_use_refund_flow' };
    }
    // تفويض Stripe قيد التنفيذ (لم يُلتقط بعد) — غير محسوم: منع الإغلاق
    if (
      (ride.paymentStatus === 'AUTHORIZED' || ride.paymentStatus === 'PENDING_PAYMENT') &&
      ride.paymentRef
    ) {
      return { ok: false, status: 409, reason: 'payment_authorization_in_flight' };
    }
    if (ride.RideSettlement?.status === SETTLEMENT_STATUS.PROCESSING) {
      return { ok: false, status: 409, reason: 'payment_in_progress' };
    }
  }

  // ---------------------------------------------------------------------------
  // الطلب المتكرر: الرحلة مكتملة أصلاً — Idempotent، مع ضمان وجود مهمة
  // التسوية (للاستكمال المالي للرحلات القديمة أو التي فشل تسجيل مهمتها).
  // ---------------------------------------------------------------------------
  if (currentStatus === 'COMPLETED') {
    const existingTask = ride.RideSettlement ?? null;

    if (input.closeWithoutCharge) {
      // إلغاء ذري: فقط إن كانت المهمة في حالة قابلة للإلغاء (يمنع سباق
      // الإغلاق الإداري مع عامل التسوية). INVOICED (فاتورة غير مدفوعة)
      // قابلة للإلغاء مع إبطال الفاتورة غير المدفوعة أدناه.
      const cancelClaim = await prismaAny.rideSettlement.updateMany({
        where: {
          rideId,
          status: { in: [SETTLEMENT_STATUS.PENDING, SETTLEMENT_STATUS.FAILED, SETTLEMENT_STATUS.INVOICED] },
        },
        data: {
          status: SETTLEMENT_STATUS.CANCELED,
          closedByAdmin: true,
          closedByAdminId: input.adminUserId ?? null,
          closeReason: String(input.closeReason).trim(),
          nextRetryAt: null,
          lastError: null,
          completedAt: new Date(),
        },
      });

      if (cancelClaim.count === 0) {
        if (existingTask) {
          const current = await prismaAny.rideSettlement.findUnique({ where: { rideId }, select: { status: true } });
          if (current?.status === SETTLEMENT_STATUS.PAID) {
            return { ok: false, status: 409, reason: 'already_paid_use_refund_flow' };
          }
          if (current?.status === SETTLEMENT_STATUS.PROCESSING) {
            return { ok: false, status: 409, reason: 'payment_in_progress' };
          }
        }
      }

      // إبطال الفواتير غير المدفوعة الناتجة عن التسوية (الحفاظ على السجل —
      // الفاتورة تُلغى بحالة 0 مع ملاحظة، ولا تُمحى من قاعدة البيانات)
      await prismaAny.invoice.updateMany({
        where: { rideId, status: 1, paymentStatus: { not: 'PAID' } },
        data: {
          status: 0,
          paymentNotes: `Voided by admin close without charge: ${String(input.closeReason).trim()}`,
        },
      });

      return alreadyCompletedResult(rideId, ride, 'CANCELED');
    }

    if (!existingTask) {
      await ensureSettlementTaskExists(rideId);
    }
    triggerSettlementSweep();

    return alreadyCompletedResult(rideId, ride, existingTask?.status ?? SETTLEMENT_STATUS.PENDING);
  }

  if (!COMPLETABLE_FROM.includes(currentStatus)) {
    return { ok: false, status: 409, reason: `invalid_transition_from_${currentStatus}` };
  }

  const droppedAt = input.droppedAt ? new Date(input.droppedAt) : new Date();
  const now = new Date();
  const settlementStatus = input.closeWithoutCharge ? SETTLEMENT_STATUS.CANCELED : SETTLEMENT_STATUS.PENDING;

  // ---------------------------------------------------------------------------
  // منطق سعر العداد النقدي (ثلاث قيم منفصلة — بلا فقدان للمقارنة):
  //   estimatedOre = ride.price (المقدر المعتمد)
  //   driverOre    = meterPrice الذي أدخله السائق
  //   الفرق الموقع يُسجل دائماً في priceDifferenceOre.
  //   التطابق → اعتماد فوري (APPROVED) دون طلب تأكيد.
  //   الاختلاف → PENDING حتى قرار العميل (تأكيد/اعتراض/عدم استجابة).
  // ---------------------------------------------------------------------------
  let meterConfirmationNeeded = false;
  let meterDecision: string | null = null;

  if (!input.closeWithoutCharge && input.meterPrice && input.meterPrice > 0) {
    const estimatedOre = toOre(ride.price ?? 0);
    const driverOre = toOre(input.meterPrice);

    if (driverOre === estimatedOre) {
      meterDecision = 'APPROVED';
    } else {
      meterConfirmationNeeded = true;
      meterDecision = null; // بانتظار قرار العميل
    }
  }

  // ---------------------------------------------------------------------------
  // 1) المعاملة الذرية: الانتقال + تحرير السائق + ترقية السلسلة + مهمة
  //    التسوية المالية (Outbox) — كلها معاً أو لا شيء.
  // ---------------------------------------------------------------------------
  let driverState: { id: number; currentRideId: number | null; isBusy: boolean; rideAccepted: number; queuedRideId: number | null } | null = null;
  let promotedQueuedRideId: number | null = null;

  try {
    await prismaAny.$transaction(async (tx: any) => {
      const claimWhere: any = { id: rideId, status: currentStatus };
      // حالة تجاوز الإدارة: إكمال رحلة غير مسندة (لا شرط سائق)
      if (!isAdminUnassigned) {
        claimWhere.driverId = driverId;
      }

      const rideUpdateData: any = {
        status: 'COMPLETED',
        droppedAt,
        ...(input.droppedOnLocation ? { droppedOnLocation: input.droppedOnLocation } : {}),
      };

      if (input.closeWithoutCharge) {
        rideUpdateData.explanation = `Closed by admin without charge: ${String(input.closeReason).trim()}`;
      } else if (input.meterPrice && input.meterPrice > 0) {
        const estimatedOre = toOre(ride.price ?? 0);
        const driverOre = toOre(input.meterPrice);
        rideUpdateData.meterPriceDriver = input.meterPrice;
        rideUpdateData.priceDifferenceOre = driverOre - estimatedOre;

        // تسجيل المبلغ النقدي الذي أكد السائق استلامه فعلياً (حدث الاستلام
        // المعتمد = إدخال المبلغ عند الإنهاء) — يبقى محفوظاً حتى عند اعتراض
        // العميل، فلا يضيع الفرق من سجل المقارنة.
        if (ride.paymentMethod === 'cash' || ride.paymentMethod === 'meter') {
          rideUpdateData.cashReceivedOre = driverOre;
        }

        if (driverOre === estimatedOre) {
          // الحالة الأولى: مطابق للتقدير → اعتماد فوري بلا تأكيد
          rideUpdateData.meterPriceStatus = 'CONFIRMED';
          rideUpdateData.meterPriceDecision = 'APPROVED';
          rideUpdateData.meterPriceDecidedAt = now;
          rideUpdateData.meterPriceConfirmedAt = now;
          rideUpdateData.meterPriceRider = input.meterPrice;
          rideUpdateData.finalPriceOre = driverOre;
          rideUpdateData.finalPrice = driverOre / 100;
        } else {
          // الحالة الثانية/الثالثة: مختلف → بانتظار قرار العميل
          rideUpdateData.meterPriceStatus = 'PENDING';
          rideUpdateData.meterPriceDecision = null;
          rideUpdateData.meterPriceDecidedAt = null;
        }
      }

      const rideClaim = await tx.ride.updateMany({
        where: claimWhere,
        data: rideUpdateData,
      });
      if (rideClaim.count !== 1) {
        throw Object.assign(new Error('RIDE_STATE_CHANGED'), { code: 'RIDE_STATE_CHANGED' });
      }

      // تحرير السائق — فقط عند وجود سائق فعلي (الإكمال الإداري بلا سائق يتخطاه)
      if (!isAdminUnassigned) {
        const driverRow = await tx.comDriver.findUnique({
          where: { id: driverId },
          select: { id: true, currentRideId: true, queuedRideId: true },
        });

        const queuedRideId = driverRow?.queuedRideId || null;

        if (queuedRideId) {
          const promoted = await tx.ride.updateMany({
            where: { id: queuedRideId, driverId, status: 'QUEUED' },
            data: { status: 'DISPATCHED', acceptedAt: now },
          });

          if (promoted.count === 1) {
            await tx.comDriver.update({
              where: { id: driverId },
              data: {
                currentRideId: queuedRideId,
                rideAccepted: 1,
                isBusy: true,
                queuedRideId: null,
              },
            });
            promotedQueuedRideId = queuedRideId;
          } else {
            await tx.comDriver.update({
              where: { id: driverId },
              data: {
                currentRideId: null,
                rideAccepted: 0,
                isBusy: false,
                queuedRideId: null,
              },
            });
          }
        } else {
          await tx.comDriver.updateMany({
            where: { id: driverId, currentRideId: rideId },
            data: { currentRideId: null, rideAccepted: 0, isBusy: false },
          });
        }

        driverState = await tx.comDriver.findUnique({
          where: { id: driverId },
          select: { id: true, currentRideId: true, isBusy: true, rideAccepted: true, queuedRideId: true },
        });
      }

      // مهمة التسوية المالية الدائمة — ضمن المعاملة نفسها (Transactional Outbox)
      await createSettlementTaskInTx(tx, {
        rideId,
        status: settlementStatus,
        invoiceNumberPref: input.invoiceNumber ?? null,
        completedByAdminId: input.closeWithoutCharge ? null : input.adminUserId ?? null,
        adminNote: input.closeWithoutCharge ? null : input.adminNote ?? null,
        closedByAdmin: input.closeWithoutCharge ? true : false,
        closedByAdminId: input.closeWithoutCharge ? input.adminUserId ?? null : null,
        closeReason: input.closeWithoutCharge ? String(input.closeReason).trim() : null,
      });
    });
  } catch (error: any) {
    if (error?.code === 'RIDE_STATE_CHANGED') {
      return { ok: false, status: 409, reason: 'concurrent_state_change' };
    }
    console.error('[RideCompletion] transaction failed:', error);
    return { ok: false, status: 500, reason: 'internal_error' };
  }

  // إطلاق التسوية في الخلفية (غير معطِّل)
  if (settlementStatus === SETTLEMENT_STATUS.PENDING) {
    triggerSettlementSweep();
  }

  return {
    ok: true,
    alreadyCompleted: false,
    ride,
    settlementStatus,
    driverReleased: isAdminUnassigned ? true : !promotedQueuedRideId,
    queuedRideId: promotedQueuedRideId,
    meterConfirmationNeeded,
    meterDecision,
    driver: driverState,
  };
}

async function alreadyCompletedResult(
  rideId: number,
  ride: any,
  settlementStatus: string | null
): Promise<RideCompletionSuccess> {
  const driverId = ride.driverId ?? null;
  const completedDriver = driverId
    ? await prismaAny.comDriver.findUnique({
        where: { id: driverId },
        select: { id: true, currentRideId: true, isBusy: true, rideAccepted: true, queuedRideId: true },
      })
    : null;
  return {
    ok: true,
    alreadyCompleted: true,
    ride,
    settlementStatus,
    driverReleased: false,
    queuedRideId: completedDriver?.queuedRideId ?? null,
    meterConfirmationNeeded: false,
    meterDecision: ride.meterPriceDecision ?? null,
    driver: completedDriver,
  };
}
