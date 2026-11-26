// =============================================================================
// اختبارات وحدة lib/wa-flow-guards.ts — حمايات تدفق واتسآب
// =============================================================================

const {
  selectRidesToCancel,
  canConfirmRideEdit,
  resolveWaUser,
  needsScheduledTimePrompt,
  normalizeWaPaymentKey,
  isPaymentMethodAvailable,
} = require('../../lib/wa-flow-guards');

describe('selectRidesToCancel — نطاق الإلغاء', () => {
  const rides = [
    { id: 1, status: 'CONFIRMED', driverId: 7, paymentMethod: 'meter', scheduled: false },
    { id: 2, status: 'CONFIRMED', driverId: null, paymentMethod: 'meter', scheduled: true },
    { id: 3, status: 'PENDING', driverId: null, paymentMethod: null, scheduled: false },
  ];

  test('بدون رقم رحلة: كل الرحلات النشطة (سلوك تاريخي)', () => {
    const { rides: selected, primary } = selectRidesToCancel(rides, null);
    expect(selected).toHaveLength(3);
    expect(primary.id).toBe(1);
  });

  test('زر مرتبط برحلة: الرحلة الهدف فقط + المسودات اليتيمة', () => {
    const { rides: selected, primary } = selectRidesToCancel(rides, 2);
    expect(selected.map((r) => r.id).sort()).toEqual([2, 3]);
    expect(primary.id).toBe(2);
  });

  test('رحلة محددة غير موجودة بين النشطة → لا إلغاء', () => {
    const { rides: selected, primary } = selectRidesToCancel(rides, 999);
    expect(selected).toHaveLength(0);
    expect(primary).toBeNull();
  });

  test('لا توجد رحلات → لا إلغاء', () => {
    const { rides: selected, primary } = selectRidesToCancel([], 1);
    expect(selected).toHaveLength(0);
    expect(primary).toBeNull();
  });
});

describe('canConfirmRideEdit — إعادة التحقق لحظة التأكيد', () => {
  const now = new Date('2026-07-21T10:00:00');
  const base = {
    id: 10,
    userId: 5,
    driverId: null,
    status: 'CONFIRMED',
    pickupTime: new Date('2026-07-22T09:00:00'),
  };

  test('رحلة سليمة (بلا سائق، بعد أكثر من ساعة) → موافقة', () => {
    expect(canConfirmRideEdit(base, 5, now)).toEqual({ ok: true, reason: null });
  });

  test('سائق أُسند بين الاختيار والتأكيد → رفض', () => {
    const result = canConfirmRideEdit({ ...base, driverId: 12 }, 5, now);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('DRIVER_ASSIGNED');
  });

  test('ملكية مختلفة → رفض', () => {
    const result = canConfirmRideEdit(base, 99, now);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('NOT_YOURS');
  });

  test('حالة لا تقبل التعديل (CANCELED) → رفض', () => {
    const result = canConfirmRideEdit({ ...base, status: 'CANCELED' }, 5, now);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('INVALID_STATUS');
  });

  test('أقل من ساعة للانطلاق → رفض', () => {
    const soon = new Date(now.getTime() + 30 * 60000);
    const result = canConfirmRideEdit({ ...base, pickupTime: soon }, 5, now);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('TOO_CLOSE_TO_PICKUP');
  });

  test('رحلة غير موجودة → رفض', () => {
    const result = canConfirmRideEdit(null, 5, now);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('NOT_FOUND');
  });
});

describe('resolveWaUser — حل المستخدم (هاتف ثم جلسة)', () => {
  const phoneUser = { id: 1 };
  const sessionUser = { id: 2 };

  test('رقم الواتسآب يطابق مستخدماً → يعيده', async () => {
    const prisma = {
      user: {
        findFirst: jest.fn(async () => phoneUser),
        findUnique: jest.fn(async () => sessionUser),
      },
    };
    const result = await resolveWaUser(prisma, '+45 1234 5678', 2);
    expect(result.id).toBe(1);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  test('رقم مختلف (تسجيل من التطبيق) → يقع على الجلسة', async () => {
    const prisma = {
      user: {
        findFirst: jest.fn(async () => null),
        findUnique: jest.fn(async () => sessionUser),
      },
    };
    const result = await resolveWaUser(prisma, '+45 9999', 2);
    expect(result.id).toBe(2);
  });

  test('لا يوجد مستخدم إطلاقاً → null', async () => {
    const prisma = {
      user: {
        findFirst: jest.fn(async () => null),
        findUnique: jest.fn(async () => null),
      },
    };
    const result = await resolveWaUser(prisma, '+45 9999', null);
    expect(result).toBeNull();
  });
});

describe('needsScheduledTimePrompt — جدولة بدون وقت', () => {
  test('جدولة لاحقاً بدون وقت → يحتاج سؤالاً', () => {
    expect(needsScheduledTimePrompt('schedule', '')).toBe(true);
    expect(needsScheduledTimePrompt('لاحقاً', '')).toBe(true);
    expect(needsScheduledTimePrompt('senere', '  ')).toBe(true);
  });

  test('جدولة مع وقت حقيقي → لا حاجة للسؤال', () => {
    expect(needsScheduledTimePrompt('schedule', 'tomorrow 08:00')).toBe(false);
    expect(needsScheduledTimePrompt('جدولة', 'غداً 08:00')).toBe(false);
  });

  test('وقت "الآن" ضمن جدولة → يعامل كفوري بلا سؤال', () => {
    expect(needsScheduledTimePrompt('schedule', 'now')).toBe(false);
    expect(needsScheduledTimePrompt('schedule', 'الآن')).toBe(false);
  });

  test('حجز فوري أصلاً → لا سؤال', () => {
    expect(needsScheduledTimePrompt('now', '')).toBe(false);
  });
});

describe('isPaymentMethodAvailable — اعتماد طرق الدفع المتاحة فقط', () => {
  test('تطبيع زر fixed إلى مفتاح card في الجدول', () => {
    expect(normalizeWaPaymentKey('fixed')).toBe('card');
    expect(normalizeWaPaymentKey('card')).toBe('card');
    expect(normalizeWaPaymentKey('PayPal')).toBe('paypal');
  });

  test('طريقة متاحة ونشطة → مقبولة', () => {
    expect(isPaymentMethodAvailable(['meter', 'card', 'invoice'], 'fixed')).toBe(true);
    expect(isPaymentMethodAvailable(['meter', 'paypal'], 'paypal')).toBe(true);
  });

  test('طريقة غير معروضة في القائمة → مرفوضة', () => {
    expect(isPaymentMethodAvailable(['meter', 'card'], 'paypal')).toBe(false);
    expect(isPaymentMethodAvailable(['meter', 'card'], 'invoice')).toBe(false);
  });

  test('قائمة فارغة أو مدخل فارغ → مرفوض', () => {
    expect(isPaymentMethodAvailable([], 'meter')).toBe(false);
    expect(isPaymentMethodAvailable(['meter'], '')).toBe(false);
    expect(isPaymentMethodAvailable(null, 'meter')).toBe(false);
  });
});
