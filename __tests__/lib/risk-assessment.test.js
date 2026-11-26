// =============================================================================
// اختبارات وحدة lib/risk-assessment.ts — تقييم مخاطر الحجز (بمخزن وهمي)
// =============================================================================

let mockState;

jest.mock('@/lib/db', () => {
  const state = {
    userBookings: [],
    patternRides: [],
  };
  mockState = state;
  const prisma = {
    ride: {
      findMany: jest.fn(async ({ where }) => {
        // تقييم المستخدم: حيث userId فقط وtake=20
        if (where.userId !== undefined && where.pickupAddress === undefined) {
          return state.userBookings;
        }
        // أنماط الحجز
        return state.patternRides;
      }),
      update: jest.fn(async ({ data }) => ({ id: 1, ...data })),
    },
  };
  return { prisma };
});

const { assessBookingRisk } = require('../../lib/risk-assessment');

const BASE = {
  userId: 1,
  pickupAddress: 'Copenhagen Central Station',
  dropoffAddress: 'Tivoli Gardens',
  pickupTime: new Date('2026-07-21T14:00:00'),
  price: 300,
  passengers: 2,
  paymentMethod: 'card',
  distanceKm: 10,
};

beforeEach(() => {
  mockState.userBookings = [];
  mockState.patternRides = [];
  jest.clearAllMocks();
});

describe('assessBookingRisk — الحماية من المدخلات', () => {
  test('عناوين null لا تكسر التقييم (كانت تكسر الاستدعاء كلياً)', async () => {
    const result = await assessBookingRisk({ ...BASE, pickupAddress: null, dropoffAddress: null });
    expect(typeof result.score).toBe('number');
    expect(result.level).toBe('low');
    expect(Number.isFinite(result.score)).toBe(true);
  });

  test('عناوين فارغة لا تُعتبر "نفس العنوان" (لا إنذار خاطئ)', async () => {
    const result = await assessBookingRisk({ ...BASE, pickupAddress: '', dropoffAddress: '' });
    expect(result.factors.some((f) => f.type === 'same_address')).toBe(false);
  });
});

describe('assessBookingRisk — معدل الإلغاء بتهجئتيه', () => {
  test('CANCELLED (بـL مزدوجة) تُحتسب ضمن معدل الإلغاء', async () => {
    mockState.userBookings = Array.from({ length: 10 }, (_, i) => ({
      status: i < 8 ? 'CANCELLED' : 'COMPLETED',
      paymentStatus: 'PAID',
      createdAt: new Date(Date.now() - (i + 2) * 86400000),
      price: 200,
    }));

    const result = await assessBookingRisk(BASE);
    expect(result.factors.some((f) => f.type === 'high_cancellation_rate')).toBe(true);
  });

  test('CANCELED (بـL واحدة) تُحتسب أيضاً', async () => {
    mockState.userBookings = Array.from({ length: 10 }, (_, i) => ({
      status: i < 4 ? 'CANCELED' : 'COMPLETED',
      paymentStatus: 'PAID',
      createdAt: new Date(Date.now() - (i + 2) * 86400000),
      price: 200,
    }));

    const result = await assessBookingRisk(BASE);
    expect(result.factors.some((f) => f.type === 'moderate_cancellation_rate')).toBe(true);
  });
});

describe('assessBookingRisk — المطابقة المطبعة للعناوين', () => {
  test('نفس العنوان باختلاف حالة الأحرف يُكشف', async () => {
    const result = await assessBookingRisk({
      ...BASE,
      pickupAddress: 'Airport CPH',
      dropoffAddress: 'airport cph',
    });
    expect(result.factors.some((f) => f.type === 'same_address')).toBe(true);
  });

  test('مواقع عالية الخطورة تُكشف بحالة أحرف مختلفة', async () => {
    const result = await assessBookingRisk({
      ...BASE,
      pickupAddress: 'Aarhus PORT',
      dropoffAddress: 'City Center',
    });
    expect(result.factors.some((f) => f.type === 'high_risk_location')).toBe(true);
  });
});

describe('assessBookingRisk — العوامل الحدية', () => {
  test('صفر مسافرين → عامل إنذار', async () => {
    const result = await assessBookingRisk({ ...BASE, passengers: 0 });
    expect(result.factors.some((f) => f.type === 'zero_passengers')).toBe(true);
  });

  test('مسافة طويلة جداً → عامل إنذار', async () => {
    const result = await assessBookingRisk({ ...BASE, distanceKm: 600 });
    expect(result.factors.some((f) => f.type === 'long_distance')).toBe(true);
  });

  test('قيمة عالية جداً → عامل إنذار', async () => {
    const result = await assessBookingRisk({ ...BASE, price: 6000 });
    expect(result.factors.some((f) => f.type === 'high_value_booking')).toBe(true);
  });

  test('الدفع النقدي → عامل إنذار خفيف', async () => {
    const result = await assessBookingRisk({ ...BASE, paymentMethod: 'meter' });
    expect(result.factors.some((f) => f.type === 'cash_payment')).toBe(true);
  });
});
