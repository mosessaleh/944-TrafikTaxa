import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';
import { sendEmail } from '@/lib/email';
import { clientIpKey, limitOrThrow } from '@/lib/rate-limit';
import { normalizeLang } from '@/lib/lang';
import { emailVerifyCode } from '@/lib/customer-i18n';

export async function POST(req: Request){
  try{
    await limitOrThrow('resend-new-email:'+clientIpKey(req), { points: 3, durationSec: 300 });
  }catch(e:any){
    return NextResponse.json({ ok:false, error:'Too many attempts, try later.' }, { status: e?.status||429 });
  }
  try{
    await req.json().catch(()=>({}));
    const me = await getUserFromCookie();
    if (!me) return NextResponse.json({ ok:false, error:'Unauthorized' }, { status:401 });

    const user = await prisma.user.findUnique({ where: { id: me.id } });
    if (!user?.pendingEmail) return NextResponse.json({ ok:false, error:'If an account exists you will receive an email.' }, { status:200 });

    const code = crypto.randomInt(100000, 999999).toString();
    const expires = new Date(Date.now() + 1000 * 60 * 15);

    await prisma.user.update({ where: { id: me.id }, data: { pendingEmailCode: code, pendingEmailExpires: expires } });

    const lang = normalizeLang(user.language);
    const { subject, html } = emailVerifyCode(lang, user.firstName || '', code);
    await sendEmail(user.pendingEmail, subject, html);
    return NextResponse.json({ ok:true });
  }catch(e:any){
    return NextResponse.json({ ok:false, error:'Invalid request' }, { status:400 });
  }
}
