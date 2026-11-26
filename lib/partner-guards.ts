// =============================================================================
// partner-guards.ts — قرارات نقية لصلاحيات الشركاء (قابلة للاختبار)
// -----------------------------------------------------------------------------
// - canPartnerLogin: الشركة غير النشطة (comStatus=false) لا تسجل دخولاً —
//   نفس الراية التي تحجب دخول سائقيها في مسار دخول السائق.
// - resolveDriverSearchScope: نطاق بحث السائق (شريك → شركته فقط، أدمن →
//   الكل أو شركة محددة، SUPER_ADMIN مشمول كالأدمن).
// =============================================================================

export function canPartnerLogin(partner: { comStatus?: boolean | null } | null | undefined): boolean {
  return !!(partner && partner.comStatus === true);
}

export interface DriverSearchScope {
  allowed: boolean;
  comId?: number;
}

/**
 * نطاق البحث عن السائقين:
 * - شريك: شركته فقط (comId = معرف الشريك).
 * - أدمن/سوبر أدمن: كل الشركات، أو شركة محددة بمعرف صحيح موجب.
 * - غير ذلك: مرفوض.
 */
export function resolveDriverSearchScope(user: any, companyIdRaw: string | null | undefined): DriverSearchScope {
  if (!user) return { allowed: false };

  if (user.type === 'partner') {
    if (!Number.isFinite(Number(user.id)) || Number(user.id) <= 0) return { allowed: false };
    return { allowed: true, comId: Number(user.id) };
  }

  if (user.type === 'user' && ['ADMIN', 'SUPER_ADMIN'].includes(String(user.role || ''))) {
    if (companyIdRaw) {
      const parsed = parseInt(String(companyIdRaw), 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return { allowed: true, comId: parsed };
      }
      // معرف شركة غير صالح: بحث عام بلا فلترة شركة (سلوك الأدمن)
    }
    return { allowed: true };
  }

  return { allowed: false };
}
