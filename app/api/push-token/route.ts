import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth';
import { validateCSRFForBrowserRequest } from '@/lib/csrf';
import { clientIpKey, limitOrThrow, limitCSRFValidationFailures } from '@/lib/rate-limit';
import { prisma } from '@/lib/db';
import { Expo } from 'expo-server-sdk';

const prismaAny = prisma as any;

export async function POST(request: NextRequest) {
  try {
    await limitOrThrow('user-push-token:' + clientIpKey(request), { points: 10, durationSec: 300 });
  } catch (error: any) {
    return NextResponse.json(
      { error: 'Too many requests, try again later.' },
      { status: error?.status || 429 }
    );
  }

  try {
    const user = await getUserFromRequest(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // CSRF لمتصفح (جلسة كوكيز) فقط — عملاء الأجهزة (Bearer) لا يتعرضون
    // لـCSRF لأنهم لا يحملون اعتماديات كوكيز محيطة.
    const isValidCSRF = await validateCSRFForBrowserRequest(request, user.id);
    if (!isValidCSRF) {
      const clientKey = clientIpKey(request);
      try {
        await limitCSRFValidationFailures(clientKey);
      } catch (rateLimitError: any) {
        return NextResponse.json(
          { error: 'Too many failed requests. Please try again later.' },
          { status: 429, headers: { 'Retry-After': rateLimitError.retryAfter?.toString() || '900' } }
        );
      }
      return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
    }

    const { pushToken } = await request.json();

    if (!pushToken || typeof pushToken !== 'string') {
      return NextResponse.json({ error: 'Push token is required' }, { status: 400 });
    }

    const normalizedPushToken = pushToken.trim();
    if (!Expo.isExpoPushToken(normalizedPushToken)) {
      return NextResponse.json({ error: 'Invalid Expo push token' }, { status: 400 });
    }

    // إزالة التوكن من أي حساب آخر يستخدم الجهاز نفسه (منع اختلاس إشعارات
    // بين الحسابات على جهاز مشترك — مسار السائق كان يفعلها والعميل لا).
    try {
      await prismaAny.user.updateMany({
        where: {
          pushToken: normalizedPushToken,
          id: { not: user.id }
        },
        data: { pushToken: null },
      });
    } catch {}

    await prismaAny.user.update({
      where: { id: user.id },
      data: { pushToken: normalizedPushToken },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error updating push token:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
