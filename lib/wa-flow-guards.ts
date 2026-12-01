// =============================================================================
// wa-flow-guards.ts — قرارات حماية تدفق واتسآب (نقية وقابلة للاختبار)
// -----------------------------------------------------------------------------
// - selectRidesToCancel: نطاق الإلغاء عند ورود زر مرتبط برحلة محددة.
// - canConfirmRideEdit: إعادة التحقق من أهلية تعديل العنوان لحظة التأكيد
//   (منع فجوة TOCTOU بين اختيار الحقل والتأكيد بعد إسناد سائق).
// - resolveWaUser: توحيد حل المستخدم (رقم الواتسآب أولاً ثم جلسة العميل).
// - needsScheduledTimePrompt: جدولة "لاحقاً" بدون وقت لا تتحول صامتة إلى "الآن".
// =============================================================================

export interface ActiveRideLike {
  id: number;
  status: string;
  paymentMethod?: string | null;
  driverId?: number | null;
  scheduled?: boolean;
  pickupTime?: Date | string | null;
  acceptedAt?: Date | string | null;
}

export interface EditRideCandidate {
  id: number;
  userId: number | null;
  driverId?: number | null;
  status?: string;
  pickupTime?: Date | string | null;
}

/**
 * اختيار الرحلات التي سيُلغيها runCancelFlow:
 * - بدون رقم رحلة: السلوك التاريخي — كل الرحلات النشطة (يشمل المسودات اليتيمة).
 * - مع رقم رحلة (زر cancel_ride_N): الرحلة الهدف فقط + المسودات اليتيمة
 *   (PENDING بلا وسيلة دفع وبلا سائق) حتى لا يلغي الزر رحلات أخرى للسائق
 *   (مثل رحلة مجدولة لليوم التالي أو رحلة يملك فيها سائق).
 */
export function selectRidesToCancel<T extends ActiveRideLike>(
  activeRides: T[],
  specificRideId?: number | null,
): { rides: T[]; primary: T | null } {
  if (!activeRides.length) return { rides: [], primary: null };

  if (!specificRideId) {
    return { rides: activeRides, primary: activeRides[0] };
  }

  const target = activeRides.find((ride) => ride.id === specificRideId);
  if (!target) return { rides: [], primary: null };

  const orphans = activeRides.filter(
    (ride) =>
      ride.id !== target.id &&
      ride.status === 'PENDING' &&
      !ride.paymentMethod &&
      !ride.driverId,
  );

  return { rides: [target, ...orphans], primary: target };
}

export type EditRejectReason =
  | 'NOT_FOUND'
  | 'NOT_YOURS'
  | 'DRIVER_ASSIGNED'
  | 'INVALID_STATUS'
  | 'TOO_CLOSE_TO_PICKUP';

/**
 * إعادة التحقق لحظة التأكيد: نفس شروط بدء التعديل (handleEditRideAddress)
 * حتى لا يُعدَّل عنوان/سعر رحلة تغيرت حالتها بين الاختيار والتأكيد.
 */
export function canConfirmRideEdit(
  ride: EditRideCandidate | null,
  userId: number,
  now: Date,
): { ok: boolean; reason: EditRejectReason | null } {
  if (!ride) return { ok: false, reason: 'NOT_FOUND' };
  if (ride.userId !== userId) return { ok: false, reason: 'NOT_YOURS' };
  if (ride.driverId) return { ok: false, reason: 'DRIVER_ASSIGNED' };
  if (!['CONFIRMED', 'PENDING'].includes(ride.status || '')) {
    return { ok: false, reason: 'INVALID_STATUS' };
  }
  const minutesToPickup = (new Date(ride.pickupTime || 0).getTime() - now.getTime()) / 60000;
  if (!Number.isFinite(minutesToPickup) || minutesToPickup < 60) {
    return { ok: false, reason: 'TOO_CLOSE_TO_PICKUP' };
  }
  return { ok: true, reason: null };
}

/**
 * تطبيع رقم الهاتف للبحث الموحد: يزيل الرموز، ويوحّد الأرقام الدنماركية
 * إلى صيغة E.164 (45 + 8 أرقام) حتى يتطابق 26444944 مع 4526444944.
 */
function normalizePhoneForLookup(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 8 && /^[2-9]/.test(digits)) {
    return '45' + digits;
  }
  return digits;
}

/**
 * حل مستخدم واتسآب: رقم الواتسآب أولاً (مطبَّعاً)، ثم معرف الجلسة (قد يكون
 * العميل مسجلاً في التطبيق برقم مختلف عن رقم الواتسآب — وإلا ضاع القرار صامتاً).
 */
export async function resolveWaUser(
  prisma: any,
  phone: string,
  sessionUserId?: number | null,
): Promise<any> {
  try {
    const normalized = normalizePhoneForLookup(phone);
    const byPhone = await prisma.user.findFirst({ where: { phone: normalized } });
    if (byPhone) return byPhone;
    // تراجع: البحث بالصيغة الخام (قاعدة البيانات قد تحتفظ بصيغة مختلفة)
    const trimmed = phone.trim();
    if (trimmed !== normalized) {
      const byRaw = await prisma.user.findFirst({ where: { phone: trimmed } });
      if (byRaw) return byRaw;
    }
  } catch {}
  if (sessionUserId) {
    try {
      const byId = await prisma.user.findUnique({ where: { id: sessionUserId } });
      if (byId) return byId;
    } catch {}
  }
  return null;
}

/**
 * "جدولة لاحقاً" بدون وقت: يجب سؤال العميل عن الموعد بدلاً من تحويل الطلب
 * صامتاً إلى رحلة فورية.
 */
export function needsScheduledTimePrompt(whenRaw: string, scheduledTimeRaw: string): boolean {
  const when = String(whenRaw || '').trim().toLowerCase();
  const scheduledTime = String(scheduledTimeRaw || '').trim();
  const isScheduleRequest =
    when === 'schedule' || when === 'later' || when === 'جدولة' ||
    when === 'لاحقاً' || when === 'لاحقا' || when === 'senere';
  if (!isScheduleRequest) return false;
  // أي وقت مُدخل (بما فيه "الآن" — يعامل كفوري) يُعالج في مسار التدفق؛
  // السؤال مطلوب فقط عندما يكون حقل الوقت فارغاً.
  return !scheduledTime;
}

/**
 * تطبيع مفتاح طريقة الدفع القادم من أزرار واتسآب:
 * الزر "fixed" يقابل مفتاح "card" في جدول طرق الدفع (المصدر الوحيد للحقيقة).
 */
export function normalizeWaPaymentKey(methodKey: string): string | null {
  if (!methodKey) return null;
  const key = String(methodKey).trim().toLowerCase();
  if (key === 'fixed') return 'card';
  return key;
}

/**
 * اعتماد طريقة الدفع فقط إذا كانت ضمن القائمة المتاحة والنشطة للعميل —
 * أي مفتاح مكتوب يدوياً وغير معروض يُرفض.
 */
export function isPaymentMethodAvailable(availableKeys: string[], methodKey: string): boolean {
  if (!Array.isArray(availableKeys)) return false;
  const normalized = normalizeWaPaymentKey(methodKey);
  if (!normalized) return false;
  return availableKeys.some((key) => String(key).toLowerCase() === normalized);
}
