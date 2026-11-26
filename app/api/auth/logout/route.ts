import { NextRequest, NextResponse } from 'next/server';
import { clearSessionCookie } from '@/lib/auth';
import jwt from 'jsonwebtoken';
import { getAuthSecret, revokeUserSessions } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { blacklistToken, extractJtiFromToken, revokeDriverSessions } from '@/lib/session-manager';

const JWT_SECRET = getAuthSecret();

function extractDriverIdFromToken(token: string): number | null {
  const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as { driverId?: number; id?: number; type?: string };
  if (decoded?.type !== 'driver') return null;
  const driverId = Number(decoded?.driverId ?? decoded?.id);
  if (!Number.isFinite(driverId) || driverId <= 0) return null;
  return driverId;
}

/**
 * إبطال جلسة المستخدم/الشريك فعلياً: إدراج jti في القائمة السوداء
 * وإبطال بقية جلسات المستخدم — التوكن المسروق لا يبقى صالحاً بعد الخروج.
 */
async function revokeUserOrPartnerSession(request: NextRequest) {
  const cookieName = process.env.NODE_ENV === 'production' ? '__Host-session' : 'session';
  const fallbackName = cookieName === '__Host-session' ? 'session' : '__Host-session';
  const token = request.cookies.get(cookieName)?.value || request.cookies.get(fallbackName)?.value;
  if (!token) return;

  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as {
      id?: number;
      type?: string;
      jti?: string;
      exp?: number;
    };
    if (decoded.type !== 'user' && decoded.type !== 'partner') return;

    if (decoded.type === 'user' && Number.isFinite(decoded.id)) {
      await revokeUserSessions(decoded.id as number).catch(() => {});
    }

    const jti = decoded.jti || extractJtiFromToken(token);
    if (jti) {
      const expiresAt = decoded.exp
        ? new Date(decoded.exp * 1000)
        : new Date(Date.now() + 24 * 60 * 60 * 1000);
      await blacklistToken(jti, expiresAt).catch(() => {});
    }
  } catch (error) {
    console.error('Error revoking session on logout:', error);
  }
}

export async function POST(request: NextRequest){
  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    try {
      const driverId = extractDriverIdFromToken(token);
      if (driverId) {
        await prisma.comDriver.update({
          where: { id: driverId },
          data: { isOnline: false, isBusy: false },
        });

        await revokeDriverSessions(driverId);

        const jti = extractJtiFromToken(token);
        if (jti) {
          const expiresAt = (jwt.decode(token) as any)?.exp
            ? new Date((jwt.decode(token) as any).exp * 1000)
            : undefined;
          await blacklistToken(jti, expiresAt);
        }
      }
    } catch (error) {
      console.error('Error updating driver status on logout:', error);
    }
    return NextResponse.json({ success: true, message: 'Logged out successfully' });
  }
  await revokeUserOrPartnerSession(request);
  await clearSessionCookie();
  return NextResponse.redirect(new URL('/logout', process.env.NEXTAUTH_URL || 'http://localhost:3000'));
}

export async function GET(request: NextRequest){
  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    try {
      const driverId = extractDriverIdFromToken(token);
      if (driverId) {
        await prisma.comDriver.update({
          where: { id: driverId },
          data: { isOnline: false, isBusy: false },
        });

        await revokeDriverSessions(driverId);

        const jti = extractJtiFromToken(token);
        if (jti) {
          const expiresAt = (jwt.decode(token) as any)?.exp
            ? new Date((jwt.decode(token) as any).exp * 1000)
            : undefined;
          await blacklistToken(jti, expiresAt);
        }
      }
    } catch (error) {
      console.error('Error updating driver status on logout:', error);
    }
    return NextResponse.json({ success: true, message: 'Logged out successfully' });
  }
  await revokeUserOrPartnerSession(request);
  await clearSessionCookie();
  const baseUrl = process.env.NEXTAUTH_URL || 'http://localhost:3000';
  return NextResponse.redirect(new URL('/logout', baseUrl));
}
