// =============================================================================
// ride-transitions.js — الخريطة القانونية الموحدة لانتقالات حالات الرحلة
// -----------------------------------------------------------------------------
// مصدر واحد للحقيقة تستخدمه كل المسارات (REST + Socket.IO) قبل أي تغيير حالة.
// الخريطة مشتقة من الاستخدام الفعلي في المشروع (راجع routes/handlers):
//   - PENDING   → CONFIRMED (تأكيد الإدارة) / CANCELED
//   - CONFIRMED → DISPATCHED (قبول فوري/مجدول) / ONGOING (قبول مسند مسبقاً)
//                 / QUEUED (قبول سلسلة) / CANCELED
//   - QUEUED    → DISPATCHED (ترقية السلسلة عند إنهاء الرحلة السابقة) / CANCELED
//   - DISPATCHED→ PICKED_UP / COMPLETED (إنهاء قديم مباشر) / CANCELED
//   - ONGOING   → PICKED_UP / IN_PROGRESS (بدء الرحلة) / COMPLETED / CANCELED
//   - PICKED_UP → COMPLETED / CANCELED
//   - IN_PROGRESS → COMPLETED / CANCELED
//   - COMPLETED/CANCELED → لا انتقالات (نهائية)
//
// ملاحظة: المسارات قد تسمح بمجموعة فرعية أضيق حسب عقدها الخاص، لكن لا يجوز
// لأي مسار استخدام انتقال خارج هذه الخريطة (يمنع الرجوع غير المقصود مثل
// ONGOING → DISPATCHED).
// =============================================================================

const RIDE_TRANSITIONS = {
  PENDING: ['CONFIRMED', 'CANCELED'],
  CONFIRMED: ['DISPATCHED', 'ONGOING', 'QUEUED', 'CANCELED'],
  QUEUED: ['DISPATCHED', 'CANCELED'],
  DISPATCHED: ['PICKED_UP', 'COMPLETED', 'CANCELED'],
  ONGOING: ['PICKED_UP', 'IN_PROGRESS', 'COMPLETED', 'CANCELED'],
  PICKED_UP: ['COMPLETED', 'CANCELED'],
  IN_PROGRESS: ['COMPLETED', 'CANCELED'],
  COMPLETED: [],
  CANCELED: [],
};

// الحالات التي يمكن إنهاء الرحلة منها مباشرة (COMPLETED)
const COMPLETABLE_FROM = ['DISPATCHED', 'ONGOING', 'PICKED_UP', 'IN_PROGRESS'];

/**
 * هل الانتقال قانوني؟
 * @param {string|null|undefined} from الحالة الحالية
 * @param {string} to الحالة المطلوبة
 */
function canTransition(from, to) {
  const current = String(from || '').toUpperCase();
  const next = String(to || '').toUpperCase();
  const allowed = RIDE_TRANSITIONS[current] || [];
  return allowed.includes(next);
}

module.exports = { RIDE_TRANSITIONS, COMPLETABLE_FROM, canTransition };
