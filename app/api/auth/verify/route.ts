import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { sendEmail } from '@/lib/email';
import { clientIpKey, limitOrThrow } from '@/lib/rate-limit';
import { normalizeLang } from '@/lib/lang';
import { emailWelcome } from '@/lib/customer-i18n';

const Schema = z.object({ email: z.string().email(), code: z.string().regex(/^\d{6}$/) });

export async function POST(req: Request){
  try{
    await limitOrThrow('verify:' + clientIpKey(req), { points: 5, durationSec: 60 });

    const { email, code } = Schema.parse(await req.json());
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) return NextResponse.json({ ok:false, error:'Invalid verification code' }, { status:400 });

    if (user.emailVerified) {
      return NextResponse.json({ ok:true, already:true });
    }

    if (!user.emailVerifyCode || !user.emailVerifyExpires) {
      return NextResponse.json({ ok:false, error:'No verification code issued. Please resend a new code.' }, { status:400 });
    }

    if (user.emailVerifyCode !== code) {
      return NextResponse.json({ ok:false, error:'Invalid verification code' }, { status:400 });
    }

    if (user.emailVerifyExpires < new Date()) {
      return NextResponse.json({ ok:false, error:'Code expired. Please request a new code.' }, { status:400 });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { emailVerified: true, emailVerifyCode: null, emailVerifyExpires: null }
    });

    const lang = normalizeLang(user.language);
    const { subject, html } = emailWelcome(lang, user.firstName);
    await sendEmail(user.email, subject, html);

    return NextResponse.json({ ok:true });
  }catch(e:any){
    const errorMessage = process.env.NODE_ENV === 'production' ? 'Verification failed' : (e?.message || 'Invalid request');
    return NextResponse.json({ ok:false, error: errorMessage }, { status:400 });
  }
}
