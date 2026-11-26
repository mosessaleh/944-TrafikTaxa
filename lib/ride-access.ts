// =============================================================================
// ride-access.ts — توحيد التحقق من الوصول إلى تفاصيل الرحلة
// -----------------------------------------------------------------------------
// يمنع قراءة رحلات الآخرين:
//   - عميل (user): مالك الرحلة أو طاقم إداري (staff).
//   - سائق: الرحلة المسندة إليه فقط.
//   - مجهول: 401.
// =============================================================================

import { getUserFromRequest, requireDriverByJWT } from '@/lib/auth';
import { isStaffRole } from '@/lib/permissions';

export type RideAccessResult =
  | { ok: true; actor: 'user' | 'driver'; userId?: number; driverId?: number; isStaff: boolean }
  | { ok: false; status: number };

export async function resolveRideAccess(
  req: Request,
  ride: { userId: number; driverId: number | null }
): Promise<RideAccessResult> {
  // 1) عميل عبر كوكي الجلسة أو Bearer
  const user = await getUserFromRequest(req);
  if (user) {
    if (user.type !== 'user') {
      return { ok: false, status: 403 };
    }
    const staff = isStaffRole((user as any).role);
    if (!staff && (user as any).id !== ride.userId) {
      return { ok: false, status: 403 };
    }
    return { ok: true, actor: 'user', userId: (user as any).id, isStaff: staff };
  }

  // 2) سائق عبر JWT
  try {
    const driver = await requireDriverByJWT(req);
    if (ride.driverId !== driver.id) {
      return { ok: false, status: 403 };
    }
    return { ok: true, actor: 'driver', driverId: driver.id, isStaff: false };
  } catch (error: any) {
    return { ok: false, status: error?.status === 403 ? 403 : 401 };
  }
}
