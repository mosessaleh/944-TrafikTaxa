// =============================================================================
// اختبارات وحدة lib/partner-guards.ts — صلاحيات الشركاء
// =============================================================================

const { canPartnerLogin, resolveDriverSearchScope } = require('../../lib/partner-guards');

describe('canPartnerLogin — راية نشاط الشركة', () => {
  test('شركة نشطة → دخول مسموح', () => {
    expect(canPartnerLogin({ comStatus: true })).toBe(true);
  });

  test('شركة غير نشطة → دخول مرفوض', () => {
    expect(canPartnerLogin({ comStatus: false })).toBe(false);
  });

  test('بلا راية/بلا شركة → مرفوض', () => {
    expect(canPartnerLogin({})).toBe(false);
    expect(canPartnerLogin(null)).toBe(false);
    expect(canPartnerLogin(undefined)).toBe(false);
  });
});

describe('resolveDriverSearchScope — نطاق البحث عن السائقين', () => {
  test('شريك → شركته فقط', () => {
    const scope = resolveDriverSearchScope({ type: 'partner', id: 7 }, '999');
    expect(scope).toEqual({ allowed: true, comId: 7 });
  });

  test('أدمن بلا شركة محددة → كل الشركات', () => {
    const scope = resolveDriverSearchScope({ type: 'user', role: 'ADMIN' }, null);
    expect(scope).toEqual({ allowed: true });
  });

  test('أدمن مع شركة صحيحة → تلك الشركة', () => {
    const scope = resolveDriverSearchScope({ type: 'user', role: 'ADMIN' }, '12');
    expect(scope).toEqual({ allowed: true, comId: 12 });
  });

  test('أدمن مع معرف شركة غير رقمي → بحث عام بلا كسر الاستعلام', () => {
    const scope = resolveDriverSearchScope({ type: 'user', role: 'ADMIN' }, 'abc');
    expect(scope).toEqual({ allowed: true });
  });

  test('SUPER_ADMIN مشمول (كان مرفوضاً سابقاً)', () => {
    const scope = resolveDriverSearchScope({ type: 'user', role: 'SUPER_ADMIN' }, null);
    expect(scope.allowed).toBe(true);
  });

  test('مستخدم عادي → مرفوض', () => {
    expect(resolveDriverSearchScope({ type: 'user', role: 'USER' }, null).allowed).toBe(false);
    expect(resolveDriverSearchScope(null, null).allowed).toBe(false);
  });
});
