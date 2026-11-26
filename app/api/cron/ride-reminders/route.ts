import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { sendWAText, sendWATemplate } from '@/lib/wa-client';
import { logWAError } from '@/lib/wa-logger';
import { normalizeLang } from '@/lib/lang';
import { waRideReminder } from '@/lib/customer-i18n';
import { isInternalApiKeyValid } from '@/lib/internal-api';

export async function GET(request: Request) {
  // إرسال رسائل WhatsApp حقيقية: المسار محمي بمصادقة داخلية فقط
  // (المجدول الداخلي في server.js يقوم بالعمل نفسه دون HTTP).
  const providedKey = request.headers.get('x-internal-api-key');
  if (!isInternalApiKeyValid(providedKey)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const now = new Date();
    const windowStart = new Date(now.getTime() + 14 * 60 * 1000);
    const windowEnd = new Date(now.getTime() + 16 * 60 * 1000);

    const rides = await (prisma as any).ride.findMany({
      where: {
        status: 'CONFIRMED',
        scheduled: true,
        pickupTime: { gte: windowStart, lte: windowEnd },
      },
      select: { id: true, pickupTime: true, userId: true, explanation: true },
    });

    let reminded = 0;

    for (const ride of rides) {
      try {
        if (ride.explanation?.includes('[REMINDED]')) continue;

        const user = await prisma.user.findUnique({
          where: { id: ride.userId },
          select: { phone: true, language: true },
        });
        if (!user?.phone) continue;

        const lang = normalizeLang(user.language);
        const pickupTime = new Date(ride.pickupTime);
        const timeStr = pickupTime.toLocaleTimeString('da-DK', { hour: '2-digit', minute: '2-digit' });

        const msg = waRideReminder(lang, ride.id, timeStr);

        const templateLang = lang === 'dk' ? 'da' : lang;
        const templateSent = await sendWATemplate(user.phone, 'ride_reminder', templateLang, [
          String(ride.id),
          timeStr,
        ]);
        if (!templateSent) {
          await sendWAText(user.phone, msg);
        }

        await (prisma as any).ride.update({
          where: { id: ride.id },
          data: { explanation: `[REMINDED] ${ride.explanation || ''}` },
        });

        reminded++;
      } catch {}
    }

    return NextResponse.json({ ok: true, reminded, checked: rides.length });
  } catch (e: any) {
    logWAError('cron_reminders', e);
    return NextResponse.json({ ok: false, error: e?.message }, { status: 500 });
  }
}
