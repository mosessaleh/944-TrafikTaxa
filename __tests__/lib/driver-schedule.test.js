// =============================================================================
// اختبارات وحدة لوحدة الجداول والشيفتات lib/driver-schedule.js
// تغطي:
//   C1  كاش الأهلية: عدم تسريب نتيجة رحلة سابقة إلى فحص لاحق (مدة مختلفة)
//   C2  كاش الأهلية: عدم تسريب نتيجة رحلة سابقة إلى فحص لاحق (بدون رحلة)
//   C3  كاش الأهلية: تمييز allowEmergencyOverride في مفتاح الكاش
//   W1  التحقق من التداخل عبر الأيام (نافذة ليلية تتجاوز اليوم التالي)
//   W2  التحقق من التداخل: حالات سليمة تمر
//   W3  التحقق من التداخل: نوافذ ليلية متداخلة في اليوم نفسه
//   X1  استثناء CUSTOM خارج النطاق يُرفض على مستوى المكتبة
//   X2  استثناء CUSTOM صالح يُقبل
//   T1  checkScheduledRideTimeConflict: تعارض زمني يُكشف
//   T2  checkScheduledRideTimeConflict: استثناء الرحلة نفسها لا يُحتسب
// =============================================================================

const {
  getDriverScheduleEligibility,
  invalidateAllDriverScheduleCache,
  upsertDriverScheduleException,
  checkScheduledRideTimeConflict,
  validateWeeklyScheduleNoOverlap,
} = require('../../lib/driver-schedule');

const ADMIN_POLICY_ROW = {
  id: 1,
  maxDailyMinutes: 660,
  maxWeeklyMinutes: 3360,
  minRestMinutes: 660,
  lockMinutesBeforeStart: 30,
  allowEmergencyOverride: 1,
};

function makeFakePrisma({ templateRows = [], exceptionRows = [], shifts = [], lastEndedShift = null, rides = [] }) {
  return {
    $executeRawUnsafe: jest.fn(async () => []),
    $queryRawUnsafe: jest.fn(async (sql, ...params) => {
      const text = String(sql || '');
      if (text.includes('driver_schedule_admin_policy')) {
        return [ADMIN_POLICY_ROW];
      }
      if (text.includes('driver_work_schedule_template')) {
        return templateRows.filter((row) => row.driverId === params[0]);
      }
      if (text.includes('driver_work_schedule_exception')) {
        return exceptionRows.filter((row) => row.driverId === params[0] && row.exceptionDate === params[1]);
      }
      return [];
    }),
    driversvagt: {
      findMany: jest.fn(async () => shifts),
      findFirst: jest.fn(async () => lastEndedShift),
    },
    ride: {
      findMany: jest.fn(async () => rides),
    },
  };
}

function localDateAt(hour, minute, dayOffset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + dayOffset);
  date.setHours(hour, minute, 0, 0);
  return date;
}

function sameTime(d) {
  return new Date(d.getTime());
}

function templateRow(dayOfWeek, startMinute, endMinute, driverId = 1, id = 1) {
  return {
    id,
    driverId,
    dayOfWeek,
    startMinute,
    endMinute,
    isActive: 1,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

beforeEach(() => {
  invalidateAllDriverScheduleCache();
});

describe('driver-schedule: كاش الأهلية (C1–C3)', () => {
  test('C1: رحلة بلا مدة تسمم فحص رحلة لاحقة بمدة تتجاوز الحد اليومي', async () => {
    const now = localDateAt(10, 0); // الاثنين 10:00
    const dayOfWeek = now.getDay();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const shiftStart = new Date(startOfDay.getTime() + 30 * 60000); // 00:30 → عمل 570 دقيقة

    const prisma = makeFakePrisma({
      templateRows: [templateRow(dayOfWeek, 6 * 60, 14 * 60)],
      shifts: [{ startVagt: shiftStart, endVagt: null }],
    });

    // الفحص الأول (تسجيل دخول مثلاً): بدون مدة رحلة → مؤهل
    const first = await getDriverScheduleEligibility(prisma, 1, {
      strict: true,
      now: sameTime(now),
    });
    expect(first.eligible).toBe(true);

    // الفحص الثاني في نفس الدقيقة: رحلة بمدة 120 دقيقة → 570 + 120 = 690 > 660
    const rideStart = sameTime(now);
    const rideEnd = new Date(rideStart.getTime() + 120 * 60000);
    const second = await getDriverScheduleEligibility(prisma, 1, {
      strict: true,
      now: sameTime(now),
      rideStart,
      rideEnd,
      rideDurationMin: 120,
    });

    expect(second.eligible).toBe(false);
    expect(second.reason).toBe('DAILY_LIMIT');
  });

  test('C2: نتيجة مرفوضة (DAILY_LIMIT) لا تتسرب لفحص لاحق بدون رحلة', async () => {
    const now = localDateAt(10, 0);
    const dayOfWeek = now.getDay();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const shiftStart = new Date(startOfDay.getTime() + 30 * 60000);

    const prisma = makeFakePrisma({
      templateRows: [templateRow(dayOfWeek, 6 * 60, 14 * 60)],
      shifts: [{ startVagt: shiftStart, endVagt: null }],
    });

    const rideStart = sameTime(now);
    const rideEnd = new Date(rideStart.getTime() + 120 * 60000);
    const first = await getDriverScheduleEligibility(prisma, 1, {
      strict: true,
      now: sameTime(now),
      rideStart,
      rideEnd,
      rideDurationMin: 120,
    });
    expect(first.eligible).toBe(false);
    expect(first.reason).toBe('DAILY_LIMIT');

    const second = await getDriverScheduleEligibility(prisma, 1, {
      strict: true,
      now: sameTime(now),
    });
    expect(second.eligible).toBe(true);
  });

  test('C3: allowEmergencyOverride مختلف في نفس الدقيقة لا يتشارك الكاش', async () => {
    const now = localDateAt(10, 0); // يوم بلا قالب عمل → خارج الجدول
    const otherDay = (now.getDay() + 1) % 7;
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    const prisma = makeFakePrisma({
      templateRows: [templateRow(otherDay, 6 * 60, 14 * 60)],
      exceptionRows: [
        {
          id: 1,
          driverId: 1,
          exceptionDate: today,
          type: 'EMERGENCY',
          startMinute: null,
          endMinute: null,
          note: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      shifts: [],
    });

    const withoutOverride = await getDriverScheduleEligibility(prisma, 1, {
      strict: true,
      now: sameTime(now),
      allowEmergencyOverride: false,
    });
    expect(withoutOverride.eligible).toBe(false);
    expect(withoutOverride.reason).toBe('OUTSIDE_SCHEDULE');

    const withOverride = await getDriverScheduleEligibility(prisma, 1, {
      strict: true,
      now: sameTime(now),
      allowEmergencyOverride: true,
    });
    expect(withOverride.eligible).toBe(true);
    expect(withOverride.reason).toBe('EMERGENCY_OVERRIDE');
  });
});

describe('driver-schedule: التحقق من التداخل عبر الأيام (W1–W3)', () => {
  test('W1: نافذة ليلية تتجاوز اليوم التالي وتتداخل مع نافذة صباحية → مرفوض', () => {
    const result = validateWeeklyScheduleNoOverlap([
      { dayOfWeek: 1, startMinute: 22 * 60, endMinute: 2 * 60 }, // الاثنين 22:00–02:00
      { dayOfWeek: 2, startMinute: 30, endMinute: 3 * 60 }, // الثلاثاء 00:30–03:00
    ]);
    expect(result.ok).toBe(false);
  });

  test('W2: نافذة ليلية تنتهي عند بداية نافذة اليوم التالي → مقبول', () => {
    const result = validateWeeklyScheduleNoOverlap([
      { dayOfWeek: 1, startMinute: 22 * 60, endMinute: 2 * 60 }, // 22:00–02:00
      { dayOfWeek: 2, startMinute: 2 * 60, endMinute: 8 * 60 }, // 02:00–08:00
    ]);
    expect(result.ok).toBe(true);
  });

  test('W3: نافذتان ليليتان متداخلتان في اليوم نفسه → مرفوض', () => {
    const result = validateWeeklyScheduleNoOverlap([
      { dayOfWeek: 2, startMinute: 23 * 60, endMinute: 60 }, // 23:00–01:00
      { dayOfWeek: 2, startMinute: 22 * 60, endMinute: 2 * 60 }, // 22:00–02:00
    ]);
    expect(result.ok).toBe(false);
  });

  test('W4: أسبوع سليم متعدد الأيام يمر', () => {
    const result = validateWeeklyScheduleNoOverlap([
      { dayOfWeek: 0, startMinute: 8 * 60, endMinute: 16 * 60 },
      { dayOfWeek: 5, startMinute: 22 * 60, endMinute: 2 * 60 }, // ليل الجمعة → السبت
      { dayOfWeek: 6, startMinute: 2 * 60, endMinute: 8 * 60 }, // السبت من 02:00
    ]);
    expect(result.ok).toBe(true);
  });

  test('W5: النوافذ غير النشطة لا تُحتسب في التداخل', () => {
    const result = validateWeeklyScheduleNoOverlap([
      { dayOfWeek: 1, startMinute: 22 * 60, endMinute: 2 * 60, isActive: true }, // ليل الاثنين
      { dayOfWeek: 2, startMinute: 60, endMinute: 2 * 60, isActive: false }, // معطلة (تتداخل لو كانت نشطة)
      { dayOfWeek: 2, startMinute: 2 * 60, endMinute: 8 * 60, isActive: true },
    ]);
    expect(result.ok).toBe(true);
  });
});

describe('driver-schedule: استثناءات CUSTOM (X1–X2)', () => {
  test('X1: startMinute خارج النطاق يُرفض على مستوى المكتبة', async () => {
    const prisma = makeFakePrisma({});
    await expect(
      upsertDriverScheduleException(prisma, 1, {
        date: '2026-01-05',
        type: 'CUSTOM',
        startMinute: 2000,
        endMinute: 100,
      })
    ).rejects.toThrow(/valid startMinute and endMinute/i);
  });

  test('X2: استثناء CUSTOM صالح يُقبل ويُكتب بمعاملات', async () => {
    const prisma = makeFakePrisma({});
    await expect(
      upsertDriverScheduleException(prisma, 1, {
        date: '2026-01-05',
        type: 'CUSTOM',
        startMinute: 8 * 60,
        endMinute: 16 * 60,
      })
    ).resolves.toBeUndefined();
    expect(prisma.$executeRawUnsafe).toHaveBeenCalled();
  });
});

describe('driver-schedule: checkScheduledRideTimeConflict (T1–T2)', () => {
  test('T1: رحلة متداخلة زمنياً تُكتشف', async () => {
    const pickup = localDateAt(14, 0);
    const prisma = makeFakePrisma({
      rides: [
        {
          id: 500,
          pickupTime: new Date(pickup.getTime() + 15 * 60000),
          durationMin: 60,
          distanceKm: 5,
          status: 'CONFIRMED',
          scheduled: true,
        },
      ],
    });

    const result = await checkScheduledRideTimeConflict(prisma, 1, {
      pickupTime: pickup,
      durationMin: 60,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('TIME_CONFLICT');
    expect(result.conflictingRideId).toBe(500);
  });

  test('T2: استثناء الرحلة نفسها يمنع التضارب الذاتي', async () => {
    const pickup = localDateAt(14, 0);
    const prisma = makeFakePrisma({
      rides: [
        {
          id: 900,
          pickupTime: pickup,
          durationMin: 45,
          distanceKm: 8,
          status: 'CONFIRMED',
          scheduled: true,
        },
      ],
    });

    const result = await checkScheduledRideTimeConflict(prisma, 1, {
      pickupTime: pickup,
      durationMin: 45,
      excludeRideId: 900,
    });
    expect(result.ok).toBe(true);
  });
});
