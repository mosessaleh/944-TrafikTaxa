import { cookies } from 'next/headers';
import { prisma } from '@/lib/db';
import { sign, verify } from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { hasPermission, isStaffRole, Permission } from '@/lib/permissions';
import { getAuthSecret } from '@/lib/auth-secret';
import { comparePassword, hashPassword } from '@/lib/crypto';

export { comparePassword, hashPassword };

const SECRET = getAuthSecret();

export { getAuthSecret };

export function signToken(payload: Record<string, any>, options?: { expiresIn?: string }){
  const tokenPayload = {
    ...payload,
    jti: payload.jti || randomUUID(),
  };
  const signOptions: any = {};
  if (options?.expiresIn) {
    signOptions.expiresIn = options.expiresIn as any;
  } else {
    signOptions.expiresIn = '24h' as any;
  }
  return sign(tokenPayload, SECRET, signOptions);
}

export async function checkTokenBlacklist(jti?: string): Promise<boolean> {
  if (!jti) return false;
  try {
    const entry = await prisma.tokenBlacklist.findUnique({ where: { jti } });
    return Boolean(entry);
  } catch (error: any) {
    // إغلاق آمن: تعذر التحقق من قائمة الإلغاء يعني تعذر الوثوق بالجلسة —
    // الرمز الملغى يجب ألا يتجاوز المصادقة في العمليات الحساسة.
    // (كل مسارات المصادقة تقرأ قاعدة البيانات مباشرة بعد هذا الفحص نفسه،
    // فلا خسارة إضافية على التوافر — والجلسات الصالحة تُرفض مؤقتاً فقط
    // في نافذة الخطأ نفسه بدلاً من السماح بجلسة ملغاة).
    console.error('[auth] token blacklist check failed — rejecting session:', error?.message);
    throw Object.assign(new Error('Authentication check temporarily unavailable'), { status: 503 });
  }
}

const USER_REVOKE_PREFIX = 'userrevoke:';

export async function revokeUserSessions(userId: number): Promise<void> {
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await prisma.tokenBlacklist.upsert({
    where: { jti: `${USER_REVOKE_PREFIX}${userId}` },
    update: { expiresAt, createdAt: new Date() },
    create: { jti: `${USER_REVOKE_PREFIX}${userId}`, expiresAt, createdAt: new Date() },
  });
}

export async function isUserSessionRevoked(userId: number, iat?: number): Promise<boolean> {
  if (!iat) return false;
  try {
    const entry = await prisma.tokenBlacklist.findUnique({
      where: { jti: `${USER_REVOKE_PREFIX}${userId}` },
    });
    if (!entry) return false;
    const revokedAt = Math.floor(entry.createdAt.getTime() / 1000);
    return iat < revokedAt;
  } catch (error: any) {
    // نفس سياسة checkTokenBlacklist: إغلاق آمن — لا جلسة غير موثوقة
    console.error('[auth] session revocation check failed — rejecting session:', error?.message);
    throw Object.assign(new Error('Authentication check temporarily unavailable'), { status: 503 });
  }
}

export async function setSessionCookie(token: string){
  const jar = await cookies();
  const isProd = process.env.NODE_ENV === 'production';

  // Improved secure cookie detection
  const isHttps = isProd ||
                  process.env.FORCE_HTTPS === 'true' ||
                  process.env.NODE_ENV === 'development' && process.env.HTTPS === 'true';

  const secure = isProd || isHttps;
  const name = isProd ? '__Host-session' : 'session';

  // Use 'strict' for better CSRF protection, 'lax' for compatibility
  const sameSite = isProd ? 'strict' : 'lax';

  jar.set(name, token, {
    httpOnly: true,
    sameSite,
    secure,
    path: '/',
    maxAge: 60*60*24,
    // Additional security options
    partitioned: false // Can be enabled for CHIPS support in the future
  });

  // Clear any legacy cookie name when migrating to __Host- prefix
  if (name === '__Host-session') {
    jar.set('session', '', {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: 0,
      expires: new Date(0)
    });
  }
}

export async function clearSessionCookie(){
  const jar = await cookies();
  const isProd = process.env.NODE_ENV === 'production';

  const sameSite = isProd ? 'strict' : 'lax';

  // Always clear both possible cookie names to avoid stale sessions
  const names = isProd ? ['__Host-session', 'session'] : ['session', '__Host-session'];

  for (const name of names) {
    jar.set(name, '', {
      httpOnly: true,
      sameSite,
      secure: isProd,
      path: '/',
      maxAge: 0,
      expires: new Date(0)
    });
  }
}

export async function getUserFromCookie(){
  const jar = await cookies();
  const isProd = process.env.NODE_ENV === 'production';
  const primaryName = isProd ? '__Host-session' : 'session';
  const fallbackName = primaryName === '__Host-session' ? 'session' : '__Host-session';

  const token = jar.get(primaryName)?.value || jar.get(fallbackName)?.value;
  if (!token) return null;

  try{
    const dec: any = verify(token, SECRET, { algorithms: ['HS256'] });

    // Validate token payload structure
    if (!dec.id || typeof dec.id !== 'number') {
      return null;
    }

    // Check token expiration (JWT library handles this, but double-check)
    const now = Math.floor(Date.now() / 1000);
    if (dec.exp && dec.exp < now) {
      return null;
    }

    // Reject tokens whose jti has been explicitly blacklisted (e.g. logout)
    if (dec.jti && await checkTokenBlacklist(dec.jti)) {
      return null;
    }

    if (dec.type === 'partner') {
      // Partner company session
      const partner = await prisma.partnerCompany.findUnique({
        where: { id: dec.id },
        select: {
          id: true,
          comUserName: true,
          comName: true,
          contactPerson: true,
          comAddress: true,
          comPhone: true,
          comEmail: true,
          comStatus: true,
          commissionRate: true,
          contractSigned: true,
          cvr: true,
          createdAt: true,
          updatedAt: true
        }
      });

      if (!partner) {
        return null;
      }

      return {
        ...partner,
        type: 'partner'
      };
    } else if (dec.type === 'driver') {
      // Driver session
      const driver = await prisma.comDriver.findUnique({
        where: { id: dec.id },
        select: {
          id: true,
          drUsername: true,
          drFname: true,
          drLname: true,
          drEmail: true,
          drPhone: true,
          isOnline: true,
          isActive: true,
          comId: true,
          car: true,
          company: {
            select: {
              comName: true,
              comStatus: true
            }
          }
        }
      });

      if (!driver || !driver.isActive) {
        return null;
      }

      return {
        ...driver,
        type: 'driver'
      };
    } else {
      // Regular user session
      const user = await prisma.user.findUnique({
        where: { id: dec.id },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          address: true,
          role: true,
          language: true as any,
          emailVerified: true,
          pendingEmail: true,
          canPayByInvoice: true,
          createdAt: true
        }
      });

      // Additional security: ensure user still exists and is active
      if (!user) {
        return null;
      }

      // Reject sessions issued before the user's sessions were revoked
      if (await isUserSessionRevoked(user.id, dec.iat)) {
        return null;
      }

      if (process.env.NODE_ENV !== 'production') {
        console.log('🔐 getUserFromCookie: Returning user object:', { id: user.id, type: 'user', email: user.email });
      }
      return {
        ...user,
        type: 'user'
      };
    }
  }catch(error: any){
    console.log('🔐 getUserFromCookie: Token verification failed:', error?.message || error);
    // Log suspicious activity in production
    if (process.env.NODE_ENV === 'production') {
      console.warn('Invalid session token detected:', error);
    }
    return null;
  }
}

// =============================================================================
// توكن دفع واتسآب (scope: wa_payment) — جلسة مقيدة، لا جلسة كاملة:
// يُقبل فقط على المسارات التي تحتاجها صفحة الدفع /pay، ولا يمنح وصولاً
// للحساب الكامل (الملف الشخصي/الرحلات/الإلغاء/التقييم...).
// =============================================================================
const WA_PAYMENT_SCOPE = 'wa_payment';

function isWaPaymentScopeAllowed(request: Request): boolean {
  try {
    const pathname = new URL(request.url).pathname;
    const method = (request.method || 'GET').toUpperCase();

    const allowedGets = [
      '/api/csrf',
      '/api/invoices/',
      '/api/bookings/',
      '/api/profile',
      '/api/payments/',
      '/api/user/payment-methods',
      '/api/crypto/',
    ];
    const allowedPosts = [
      '/api/payments/',
    ];

    if (allowedGets.some((p) => pathname.startsWith(p)) && method === 'GET') {
      return true;
    }
    if (allowedPosts.some((p) => pathname.startsWith(p)) && method === 'POST') {
      return true;
    }
    // تغيير وسيلة دفع الحجز فقط من مسارات /api/bookings POST
    if (
      method === 'POST' &&
      pathname.startsWith('/api/bookings/') &&
      pathname.endsWith('/payment-method')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function getUserFromBearerToken(request: Request) {
  const authHeader = request.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.substring(7);

  try {
    const decoded: any = verify(token, SECRET, { algorithms: ['HS256'] });

    if (!decoded?.id || decoded?.type !== 'user') {
      return null;
    }

    // توكن مقيّد النطاق: يُرفض خارج المسارات المسموحة لصفحة الدفع
    if (decoded?.scope && decoded.scope !== 'user') {
      if (decoded.scope !== WA_PAYMENT_SCOPE || !isWaPaymentScopeAllowed(request)) {
        return null;
      }
    }

    const user = await prisma.user.findUnique({
      where: { id: Number(decoded.id) },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        address: true,
        role: true,
        language: true as any,
        emailVerified: true,
        pendingEmail: true,
        canPayByInvoice: true,
        createdAt: true,
      }
    });

    if (!user) {
      return null;
    }

    // Reject sessions issued before the user's sessions were revoked
    if (await isUserSessionRevoked(user.id, decoded.iat)) {
      return null;
    }

    return {
      ...user,
      type: 'user',
    };
  } catch {
    return null;
  }
}

export async function getUserFromRequest(request: Request) {
  return (await getUserFromCookie()) || (await getUserFromBearerToken(request));
}

export async function requireAdmin(){
  const u = await getUserFromCookie();
  if (!u) throw Object.assign(new Error('Unauthorized'), { status: 401 });
  if (u.type !== 'user' || !isStaffRole((u as any).role)) throw Object.assign(new Error('Forbidden'), { status: 403 });
  return u;
}

export async function requirePermission(permission: Permission){
  const u = await getUserFromCookie();
  if (!u) throw Object.assign(new Error('Unauthorized'), { status: 401 });
  if (u.type !== 'user' || !hasPermission((u as any).role, permission)) {
    throw Object.assign(new Error('Forbidden'), { status: 403 });
  }
  return u;
}

/**
 * فحص نشاط السائق (isActive + حالة الشركة) — للطرق التي تتحقق من JWT
 * محلياً بلا requireDriverByJWT، حتى لا يقرأ سائق معطَّل بياناته.
 */
export async function isDriverActive(driverId: number): Promise<boolean> {
  try {
    const driver = await prisma.comDriver.findUnique({
      where: { id: driverId },
      select: {
        isActive: true,
        company: { select: { comStatus: true } },
      },
    });
    return Boolean(driver && driver.isActive && driver.company?.comStatus);
  } catch {
    return false;
  }
}

export async function requireDriver(){
  const u = await getUserFromCookie();
  if (!u) throw Object.assign(new Error('Unauthorized'), { status: 401 });
  if (u.type !== 'driver') throw Object.assign(new Error('Forbidden'), { status: 403 });
  return u;
}

export async function requireDriverByApiKey(req: Request){
  const authHeader = req.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw Object.assign(new Error('Unauthorized'), { status: 401 });
  }
  const apiKey = authHeader.substring(7);

  const driver = await prisma.comDriver.findUnique({
    where: { apiKey },
    include: {
      company: {
        select: {
          comName: true,
          comStatus: true
        }
      }
    }
  });

  if (!driver || !driver.isActive) {
    throw Object.assign(new Error('Forbidden'), { status: 403 });
  }

  return {
    ...driver,
    type: 'driver'
  };
}

export async function requireDriverByJWT(req: Request){
  const authHeader = req.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw Object.assign(new Error('Unauthorized'), { status: 401 });
  }
  const token = authHeader.substring(7);

  try {
    const decoded: any = verify(token, SECRET, { algorithms: ['HS256'] });
    const driverId = Number(decoded?.driverId ?? decoded?.id);
    if (process.env.NODE_ENV !== 'production') {
      console.log('requireDriverByJWT - Token decoded:', {
        driverId,
        rawDriverId: decoded?.driverId,
        rawId: decoded?.id,
        type: decoded?.type,
        exp: decoded?.exp
      });
    }

    if (!Number.isFinite(driverId) || driverId <= 0 || decoded?.type !== 'driver') {
      console.log('requireDriverByJWT - Invalid token payload');
      throw Object.assign(new Error('Invalid token'), { status: 401 });
    }

    // Check token blacklist
    const jti = decoded?.jti;
    if (jti) {
      const isBlacklisted = await checkTokenBlacklist(jti);
      if (isBlacklisted) {
        console.log('requireDriverByJWT - Token is blacklisted');
        throw Object.assign(new Error('Token has been revoked'), { status: 401 });
      }

      // جلسة ملغاة (تسجيل دخول آخر استبدلها أو خروج) تبطل التوكن فوراً —
      // إلغاء صف الجلسة وحده لم يكن يمنع بقاء توكن الوصول صالحاً 24 ساعة.
      try {
        const sessionEntry = await prisma.driverSession.findUnique({
          where: { jti },
          select: { isRevoked: true },
        });
        if (sessionEntry?.isRevoked) {
          console.log('requireDriverByJWT - Token session is revoked');
          throw Object.assign(new Error('Session has been revoked'), { status: 401 });
        }
      } catch (sessionError: any) {
        if (sessionError?.status === 401) throw sessionError;
        console.warn('requireDriverByJWT - session revocation check failed:', sessionError?.message);
      }
    }

    const driver = await prisma.comDriver.findUnique({
      where: { id: driverId },
      include: {
        company: {
          select: {
            comName: true,
            comStatus: true
          }
        }
      }
    });

    if (!driver || !driver.isActive || !(driver as any).company?.comStatus) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }

    return {
      ...driver,
      type: 'driver'
    };
  } catch (error: any) {
    if (error.status) throw error;
    throw Object.assign(new Error('Invalid or expired token'), { status: 401 });
  }
}
