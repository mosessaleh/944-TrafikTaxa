// =============================================================================
// ride-cancellation.ts — منطق إلغاء رحلة السائق (منطق نقي قابل للاختبار)
// -----------------------------------------------------------------------------
// نوع الإلغاء (early/late) لا يُؤخذ من العميل أبداً — يُشتق من بيانات موثوقة
// على الخادم: سجل عدّاد الالتقاط (5 دقائق) في pickupProximitySent
// (countdownStart + countdownDuration + expiredAt).
// =============================================================================

export const PICKUP_COUNTDOWN_SECONDS = 300;

export type PickupProximityRecord = {
  countdownStart?: unknown;
  countdownDuration?: unknown;
  expiredAt?: unknown;
};

/**
 * دالة نقية لاشتقاق نوع إلغاء السائق من سجل عدّاد الالتقاط:
 * - السجل منتهٍ (expiredAt) أو انقضت المدة → 'late' (رسوم الإلغاء تنطبق)
 * - لا سجل (إعادة تشغيل الخادم / عدم وصول السائق للمدى) → 'early' (متساهل:
 *   لا رسوم على العميل بلا إثبات — والتشدد بلا دليل قد يظلمه مالياً)
 */
export function resolveDriverCancelType(
  proximity: PickupProximityRecord | null | undefined,
  now: number = Date.now()
): 'early' | 'late' {
  if (!proximity) return 'early';
  if (proximity.expiredAt) return 'late';

  const countdownStart = Number(proximity.countdownStart);
  const countdownDuration = Number(proximity.countdownDuration) || PICKUP_COUNTDOWN_SECONDS;
  if (!Number.isFinite(countdownStart)) return 'early';

  return now >= countdownStart + countdownDuration * 1000 ? 'late' : 'early';
}

// =============================================================================
// المطالبة الذرية المشتركة للإلغاء (ويب + واتسآب)
// -----------------------------------------------------------------------------
// فائز واحد فقط ينقل الرحلة إلى CANCELED — لا إلغاء مزدوج ولا عمليات مالية
// مكررة ولا مساس بالحالات الطرفية (COMPLETED/REFUNDING/REFUNDED).
// تُستخدم من مسار إلغاء العميل على الويب ومن runCancelFlow في واتسآب.
// =============================================================================

export const CANCELLATION_TERMINAL_STATUSES = ['CANCELED', 'COMPLETED', 'REFUNDING', 'REFUNDED'];

// ثوابت قواعد رسوم الإلغاء الحالية (لا تُغيَّر)
export const SCHEDULED_LATE_CANCEL_WINDOW_MIN = 30;
export const SCHEDULED_LATE_CANCEL_FEE_DKK = 50;
export const IMMEDIATE_CANCEL_WINDOW_SEC = 180;

/**
 * رسوم إلغاء الحجز وفق القواعد التجارية الحالية (دالة نقية مشتركة):
 *   - مجدولة: 50 DKK إذا كان الإلغاء ضمن آخر 30 دقيقة قبل موعد الانطلاق،
 *     وإلا صفر (الإلغاء قبل ذلك مسموح بلا رسوم).
 *   - فورية: صفر دائماً (الإلغاء مسموح فقط ضمن 3 دقائق من قبول السائق).
 * تُستخدم في مسار الإلغاء وفي مسارات التسوية المتأخرة (Webhook) لضمان
 * مبلغ استرداد موحد: (المحصَّل − الرسوم).
 */
export function resolveCancellationFeeDkk(
  ride: { scheduled?: boolean; pickupTime?: unknown; acceptedAt?: unknown } | null | undefined,
  at: Date = new Date()
): number {
  if (!ride) return 0;
  if (ride.scheduled) {
    const pickupMs = new Date(ride.pickupTime as any).getTime();
    if (!Number.isFinite(pickupMs)) return 0;
    const minutesUntilPickup = (pickupMs - at.getTime()) / 60000;
    return minutesUntilPickup <= SCHEDULED_LATE_CANCEL_WINDOW_MIN ? SCHEDULED_LATE_CANCEL_FEE_DKK : 0;
  }
  return 0;
}

export interface RideCancellationClaimResult {
  /** فاز هذا الطلب بالمطالبة ويجب أن يكمل معالجة الدفع والإشعارات */
  claimed: boolean;
  /** الرحلة كانت ملغاة مسبقاً (طلب مكرر) */
  alreadyCancelled: boolean;
  /** الرحلة في حالة تمنع الإلغاء */
  blocked: boolean;
}

/**
 * مطالبة ذرية بإلغاء رحلة: شرط الحالة يُطبَّق داخل UPDATE نفسه،
 * فطلبان متزامنان لا يمكن أن يفوزا معاً أبداً. رسوم الإلغاء المحسوبة
 * تُسجَّل مع المطالبة (cancellationFeeOre) لتقرأها مسارات التسوية
 * المتأخرة — قرار مبلغ الاسترداد موحد في كل القنوات.
 */
export async function claimRideCancellation(
  prisma: any,
  rideId: number,
  data: { canceledBy: string; cancellationReason?: string | null; cancellationFeeOre?: number | null }
): Promise<RideCancellationClaimResult> {
  const claimed = await prisma.ride.updateMany({
    where: {
      id: rideId,
      status: { notIn: CANCELLATION_TERMINAL_STATUSES },
    },
    data: {
      status: 'CANCELED',
      canceledBy: data.canceledBy,
      cancellationReason: data.cancellationReason || null,
      cancellationFeeOre: Number.isFinite(data.cancellationFeeOre) ? Math.max(0, Math.round(data.cancellationFeeOre!)) : null,
    },
  });

  if (claimed.count === 1) {
    return { claimed: true, alreadyCancelled: false, blocked: false };
  }

  const current = await prisma.ride.findUnique({
    where: { id: rideId },
    select: { status: true },
  });

  if (current?.status === 'CANCELED') {
    return { claimed: false, alreadyCancelled: true, blocked: false };
  }
  return { claimed: false, alreadyCancelled: false, blocked: true };
}

/**
 * تحرير سائق عند إلغاء رحلته الحالية، مع إعادة الرحلة المكدسة (سلسلة)
 * للتوزيع إن وُجدت — وإلا تبقى الرحلة QUEUED يتيمة والسائق عالقاً
 * بـqueuedRideId فيتجمد عن قبول سلاسل جديدة.
 */
export async function releaseDriverAndRequeueQueuedRide(prismaAny: any, driverId: number) {
  try {
    const driver = await prismaAny.comDriver.findUnique({
      where: { id: driverId },
      select: { queuedRideId: true },
    });
    if (driver?.queuedRideId) {
      await prismaAny.ride.updateMany({
        where: { id: driver.queuedRideId, status: 'QUEUED' },
        data: {
          status: 'CONFIRMED',
          driverId: null,
          car: null,
          acceptedAt: null,
          cancellationReason: 'driver_released_current_ride',
        },
      });
      await prismaAny.comDriver.update({
        where: { id: driverId },
        data: { queuedRideId: null },
      });
    }
  } catch (error) {
    console.error('[ride-cancellation] failed to requeue queued ride:', error);
  }
}
