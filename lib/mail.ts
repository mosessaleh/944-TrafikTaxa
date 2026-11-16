import nodemailer from 'nodemailer';
import { emailPaymentReminder, emailLateFee } from './customer-i18n';
import type { Lang } from './lang';

async function sendViaResend(to: string, subject: string, html: string): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.RESEND_FROM || 'no-reply@944.dk',
        to,
        subject,
        html
      })
    });
    if (res.ok) {
      return true;
    }
    console.error('[resend error]', res.status, await res.text().catch(() => ''));
  } catch (error) {
    console.error('[resend error]', error);
  }
  return false;
}

async function sendViaSmtp(from: string, to: string, subject: string, html: string): Promise<boolean> {
  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '465'),
      secure: true, // true for 465, false for other ports
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    const info = await transporter.sendMail({ from, to, subject, html });
    console.log('[smtp] Email sent:', info.messageId);
    return true;
  } catch (error) {
    console.error('[smtp error]', error);
    return false;
  }
}

async function sendEmail(to: string, subject: string, html: string): Promise<{ sent: boolean; reason?: string }> {
  const from = process.env.FROM_EMAIL || '944 Trafik <trafik@944.dk>';

  // Try Resend first if API key is available
  if (await sendViaResend(to, subject, html)) {
    return { sent: true };
  }

  // Fallback to SMTP
  if (await sendViaSmtp(from, to, subject, html)) {
    return { sent: true };
  }

  return { sent: false, reason: 'SMTP error' };
}

export async function sendVerificationEmail(email: string, verifyUrl: string, lang: Lang = 'en'): Promise<{ sent: boolean; reason?: string }> {
  const t = {
    ar: {
      subject: 'تحقق من بريدك الإلكتروني',
      html: (u: string) => `<p>مرحباً! اضغط <a href="${u}">هنا</a> لتأكيد بريدك الإلكتروني.</p>`,
    },
    dk: {
      subject: 'Bekræft din e-mail',
      html: (u: string) => `<p>Hej! Klik <a href="${u}">her</a> for at bekræfte din e-mail.</p>`,
    },
    en: {
      subject: 'Verify your email',
      html: (u: string) => `<p>Hello! Click <a href="${u}">here</a> to verify your email.</p>`,
    },
  }[lang];
  return sendEmail(email, t.subject, t.html(verifyUrl));
}

export async function sendPaymentReminderEmail(
  email: string,
  invoiceNumber: string,
  dueDate: string,
  amount: number,
  lang: Lang = 'en'
): Promise<{ sent: boolean; reason?: string }> {
  const { subject, html } = emailPaymentReminder(lang, invoiceNumber, dueDate, amount);
  return sendEmail(email, subject, html);
}

export async function sendLateFeeNotificationEmail(
  email: string,
  invoiceNumber: string,
  lateFeeAmount: number,
  newDueDate: string,
  totalAmount: number,
  lang: Lang = 'en'
): Promise<{ sent: boolean; reason?: string }> {
  const { subject, html } = emailLateFee(lang, invoiceNumber, lateFeeAmount, newDueDate, totalAmount);
  return sendEmail(email, subject, html);
}
