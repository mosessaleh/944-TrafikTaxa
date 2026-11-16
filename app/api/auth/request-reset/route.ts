import { NextResponse } from 'next/server';
import { z } from 'zod';
import { sign } from 'jsonwebtoken';
import { prisma } from '@/lib/db';
import { sendEmail } from '@/lib/email';
import { limitOrThrow, clientIpKey } from '@/lib/rate-limit';
import { requireAuthSecret } from '@/lib/security-config';
import { normalizeLang } from '@/lib/lang';
import { emailPasswordReset } from '@/lib/customer-i18n';

const Schema = z.object({ email: z.string().email() });

export async function POST(req: Request){
  try {
    // Rate limiting for password reset requests
    const clientKey = clientIpKey(req);
    await limitOrThrow(`reset:${clientKey}`, { points: 3, durationSec: 3600 }); // 3 requests per hour per IP

    const { email } = Schema.parse(await req.json());

    // Validate email format more thoroughly
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json({ ok: false, error: 'Invalid email format' }, { status: 400 });
    }

    const u = await prisma.user.findUnique({ where: { email } });
    if (u){
      // Create JWT token with user ID and expiry
      const resetToken = sign(
        { userId: u.id, type: 'password_reset' },
        requireAuthSecret('auth request-reset route'),
        { expiresIn: '30m' }
      );

      const exp = new Date(Date.now()+1000*60*30);
      await prisma.user.update({ where: { id: u.id }, data: { resetToken: resetToken, resetExpires: exp } });

      const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
      const url = `${baseUrl}/reset?token=${encodeURIComponent(resetToken)}`;

      const lang = normalizeLang(u.language);
      const { subject, html } = emailPasswordReset(lang, u.firstName, url);

      await sendEmail(email, subject, html);
    }

    // Always return success to prevent email enumeration
    return NextResponse.json({ ok: true, message: 'If an account with this email exists, a reset link has been sent.' });
  } catch (error: any) {
    if (error.status === 429) {
      return NextResponse.json(
        { ok: false, error: 'Too many reset requests. Please try again later.' },
        { status: 429 }
      );
    }
    console.error('Password reset error:', error);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}
