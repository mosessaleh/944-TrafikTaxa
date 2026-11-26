const resolveServerAdminBasePath = () => {
  const slug = process.env.ADMIN_ROUTE_SLUG?.trim();
  if (!slug) return '/admin';
  return slug.startsWith('/') ? slug : `/${slug}`;
};

// المسار الفعلي للوحة الإدارة (خادم فقط — يعرف slug الإنتاج إن وُجد)
export const ADMIN_BASE_PATH = resolveServerAdminBasePath();

/**
 * الهدف الفعلي للتوجيه — يُستخدم من صفحات الخادم (مثل /admin-access)
 * لإعادة التوجيه للمسار الحقيقي (slug أو /admin).
 */
export function resolveAdminTargetPath(path: string = ''): string {
  const normalizedPath = !path ? '' : path.startsWith('/') ? path : `/${path}`;
  return normalizedPath ? `${ADMIN_BASE_PATH}${normalizedPath}` : ADMIN_BASE_PATH;
}

/**
 * روابط واجهة الإدارة (مكونات العميل):
 * نفس السلسلة على الخادم والعميل — منع Hydration mismatch — يمر العميل
 * عبر /admin-access ويعيد الخادم توجيهه للمسار الفعلي (الذي لا يعرفه
 * المتصفح في الإنتاج عند تفعيل ADMIN_ROUTE_SLUG).
 */
export function getAdminPath(path: string = ''): string {
  const normalizedPath = !path ? '' : path.startsWith('/') ? path : `/${path}`;
  return normalizedPath
    ? `/admin-access?next=${encodeURIComponent(normalizedPath)}`
    : '/admin-access';
}
