import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { hashPassword } from '@/lib/auth';
import { sendEmail } from '@/lib/email';
import { validateRequestOrigin } from '@/lib/security-headers';
import { normalizeLang } from '@/lib/lang';
import { emailVerifyCode } from '@/lib/customer-i18n';

const Schema = z.object({
  email: z.string().email(),
  password: z.string().min(8).regex(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/, 'Password must contain uppercase, lowercase, and a number'),
  firstName: z.string().min(1).regex(/^[\u0600-\u06FF\s\-'.a-zA-Z]+$/u, "First name contains invalid characters"),
  lastName: z.string().min(1).regex(/^[\u0600-\u06FF\s\-'.a-zA-Z]+$/u, "Last name contains invalid characters"),
  phone: z.string().min(6),
  address: z.string().min(1),
  language: z.enum(['ar', 'dk', 'en']).optional()
});

export async function POST(req: Request){
  try{
    const originCheck = validateRequestOrigin(req);
    if (!originCheck.ok) {
      return NextResponse.json(
        { ok:false, error:'Invalid request origin' },
        { status: 403 }
      );
    }

    const body = await req.json();
    const parsed = Schema.safeParse(body);
    if (!parsed.success) {
      const fieldErrors = parsed.error.flatten().fieldErrors;
      return NextResponse.json({ ok:false, error:'Validation failed', details: fieldErrors }, { status:400 });
    }
    const data = parsed.data;

    const exists = await prisma.user.findUnique({ where: { email: data.email } });
    if (exists) {
      // استجابة موحدة مع حالة التسجيل الجديد (بلا تمييز) — منع تعداد البريد.
      // لا يُرسل رمز تحقق لبريد مسجّل مسبقاً، ويستطيع المستخدم تسجيل الدخول
      // أو طلب إعادة الرمز من صفحة التحقق.
      return NextResponse.json({
        ok: true,
        mail: true,
        next: `/verify?email=${encodeURIComponent(data.email)}`
      }, { status: 200 });
    }

    const hashedPassword = await hashPassword(data.password);
    const code = crypto.randomInt(100000, 999999).toString();
    const expires = new Date(Date.now()+1000*60*60); // 1 hour expiry
    // لغة العميل: إن لم تُمرَّر نستخدم الإنجليزية كافتراضي (بدل الافتراضي الدنماركي في قاعدة البيانات)
    const lang = normalizeLang(data.language ?? 'en');

    const { password, ...userData } = data;

    const user = await prisma.user.create({
      data: {
        email: userData.email,
        firstName: userData.firstName,
        lastName: userData.lastName,
        phone: userData.phone,
        address: userData.address,
        language: lang,
        hashedPassword,
        emailVerifyCode: code,
        emailVerifyExpires: expires
      }
    });

    const { subject, html } = emailVerifyCode(lang, user.firstName, code);
    const mail = await sendEmail(data.email, subject, html);

    // أمنياً: لا جلسة قبل إثبات ملكية البريد — المستخدم يسجل الدخول
    // بعد إدخال رمز التحقق (تطبيق العملاء والموقع يتجهان لتسجيل الدخول).
    return NextResponse.json({ ok:true, mail: mail.ok, next: `/verify?email=${encodeURIComponent(user.email)}` });
  }catch(e:any){
    const errorMessage = process.env.NODE_ENV === 'production' ? 'Registration failed' : (e?.message || 'Invalid');
    return NextResponse.json({ ok:false, error: errorMessage }, { status:400 });
  }
}
