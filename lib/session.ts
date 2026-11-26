import { cookies } from 'next/headers';
import { isStaffRole, type AppRole } from '@/lib/permissions';

export type CurrentUser = {
  id: number;
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
  address: string;
  role: AppRole;
  emailVerified: boolean;
  pendingEmail?: string | null;
};

/**
 * Lightweight server-side session reader.
 *
 * It expects a cookie named "me" that contains a URL-encoded JSON object like:
 * { id, email, firstName, lastName, role, emailVerified }
 * If absent or invalid, returns null.
 */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  // IMPORTANT:
  // This helper is based on an unsigned "me" cookie and is NOT safe for
  // authenticating production traffic. It is now disabled by default and
  // activates ONLY in an explicit development environment (NODE_ENV ===
  // 'development') — never when NODE_ENV is unset.
  if (process.env.NODE_ENV !== 'development') {
    return null;
  }

  try {
    const raw = cookies().get('me')?.value;
    if (!raw) return null;

    const parsed = JSON.parse(decodeURIComponent(raw));
    if (!parsed || typeof parsed !== 'object') return null;

    const user: CurrentUser = {
      id: Number(parsed.id) || 0,
      email: String(parsed.email || ''),
      firstName: String(parsed.firstName || ''),
      lastName: String(parsed.lastName || ''),
      phone: String(parsed.phone || ''),
      address: String(parsed.address || ''),
      role: isStaffRole(parsed.role) ? parsed.role : 'USER',
      emailVerified: !!parsed.emailVerified,
      pendingEmail: parsed.pendingEmail || null,
    };

    if (!user.id || !user.email) return null;
    return user;
  } catch {
    return null;
  }
}
