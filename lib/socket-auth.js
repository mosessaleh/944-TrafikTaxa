// =============================================================================
// socket-auth.js — توحيد مصادقة Socket.IO مع REST
// -----------------------------------------------------------------------------
// نفس فحوصات REST تماماً:
//   - التحقق من توقيع JWT وخوارزميته (HS256 فقط) بنفس سر المصادقة المركزي.
//   - التحقق من نوع الرمز (driver / user) وعدم خلط الكيانات.
//   - التحقق من jti وقائمة الرموز الملغاة (tokenBlacklist).
//   - رفض السائقين غير النشطين أو التابعين لشركات معطلة.
//   - رفض جلسات المستخدمين الصادرة قبل إبطال جلساتهم.
//   - عدم الثقة بأي معرف يرسله العميل: الهوية تأتي من الرمز الموثق فقط.
// =============================================================================

const jwt = require('jsonwebtoken');

let secretResolver = null;
function getSecret() {
  if (secretResolver) return secretResolver();
  try {
    secretResolver = require('./auth-secret').resolveAuthSecret;
  } catch (err) {
    secretResolver = () => {
      const secret = (process.env.AUTH_SECRET || process.env.JWT_SECRET || '').trim();
      if (secret.length >= 32) return secret;
      throw new Error('AUTH_SECRET/JWT_SECRET is missing or too short');
    };
  }
  return secretResolver();
}

const USER_REVOKE_PREFIX = 'userrevoke:';

// مطابق لدلالات REST (lib/auth.ts checkTokenBlacklist): إغلاق آمن —
// تعذر قراءة قائمة الإلغاء يعني تعذر الوثوق بالجلسة، والاتصال يُرفض.
async function checkTokenBlacklist(prisma, jti) {
  if (!jti) return { ok: true, blacklisted: false };
  try {
    const entry = await prisma.tokenBlacklist.findUnique({ where: { jti } });
    return { ok: true, blacklisted: Boolean(entry) };
  } catch (err) {
    console.warn('[SocketAuth] token blacklist check failed (rejecting connection):', err.message);
    return { ok: false, blacklisted: false };
  }
}

async function getUserSessionRevokedAt(prisma, userId) {
  try {
    const entry = await prisma.tokenBlacklist.findUnique({
      where: { jti: `${USER_REVOKE_PREFIX}${userId}` },
    });
    if (!entry) return { ok: true, revokedAt: null };
    return { ok: true, revokedAt: Math.floor(entry.createdAt.getTime() / 1000) };
  } catch (err) {
    console.warn('[SocketAuth] session revocation check failed (rejecting connection):', err.message);
    return { ok: false, revokedAt: null };
  }
}

/**
 * التحقق من رمز مصادقة Socket.IO.
 * @param {object} prisma Prisma client
 * @param {string} token JWT
 * @returns {Promise<{error:string, reason?:string} | {type:'driver', driverId:number, jti?:string} | {type:'user', userId:number, jti?:string}>}
 */
async function verifySocketAuth(prisma, token) {
  let decoded;
  try {
    decoded = jwt.verify(token, getSecret(), { algorithms: ['HS256'] });
  } catch (err) {
    return { error: 'invalid_token', reason: err?.message };
  }

  if (!decoded || !decoded.type) {
    return { error: 'invalid_token', reason: 'missing type' };
  }

  const jti = decoded.jti || null;

  if (decoded.type === 'driver') {
    const driverId = Number(decoded?.driverId ?? decoded?.id);
    if (!Number.isFinite(driverId) || driverId <= 0) {
      return { error: 'invalid_token', reason: 'invalid driver id' };
    }

    // جلسة ملغاة (logout/refresh) — نفس فحص requireDriverByJWT (إغلاق آمن)
    if (jti) {
      const check = await checkTokenBlacklist(prisma, jti);
      if (!check.ok) return { error: 'auth_check_unavailable', reason: 'blacklist check failed' };
      if (check.blacklisted) return { error: 'revoked_token' };
    }

    const driver = await prisma.comDriver.findUnique({
      where: { id: driverId },
      include: {
        company: { select: { comStatus: true } },
      },
    });

    if (!driver || !driver.isActive || !driver.company?.comStatus) {
      return { error: 'forbidden', reason: 'driver inactive' };
    }

    return { type: 'driver', driverId: driver.id, jti };
  }

  if (decoded.type === 'user') {
    const userId = Number(decoded?.id ?? decoded?.userId ?? decoded?.sub);
    if (!Number.isFinite(userId) || userId <= 0) {
      return { error: 'invalid_token', reason: 'invalid user id' };
    }

    if (jti) {
      const check = await checkTokenBlacklist(prisma, jti);
      if (!check.ok) return { error: 'auth_check_unavailable', reason: 'blacklist check failed' };
      if (check.blacklisted) return { error: 'revoked_token' };
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) return { error: 'forbidden', reason: 'user not found' };

    // جلسات صادرة قبل إبطال جلسات المستخدم — مطابق لـ getUserFromCookie
    const revCheck = await getUserSessionRevokedAt(prisma, userId);
    if (!revCheck.ok) return { error: 'auth_check_unavailable', reason: 'revocation check failed' };
    if (revCheck.revokedAt && typeof decoded.iat === 'number' && decoded.iat < revCheck.revokedAt) {
      return { error: 'revoked_token', reason: 'session revoked' };
    }

    return { type: 'user', userId: user.id, jti };
  }

  return { error: 'invalid_token', reason: 'unknown type' };
}

module.exports = { verifySocketAuth };
