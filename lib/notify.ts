import { sendEmail } from "./email";
import type { Lang } from "./lang";
import {
  emailWelcome,
  emailVerifyCode,
  emailBookingConfirmed,
  emailPaymentReceived,
  emailInvoiceReady,
} from "./customer-i18n";

const TEMPLATE_FOOTER: Record<Lang, { subtitle: string; contact: string; legal: string }> = {
  ar: {
    subtitle: 'نقل موثوق',
    contact: 'اتصل بنا: +45 26 44 49 44 | info@944.dk',
    legal: 'تم إرسال هذه الرسالة إليك لأن لديك حساباً لدى 944 Trafik.<br>إذا كان لديك أي استفسار، يرجى التواصل مع فريق الدعم.',
  },
  dk: {
    subtitle: 'Pålidelig transport',
    contact: 'Kontakt os: +45 26 44 49 44 | info@944.dk',
    legal: 'Denne e-mail er sendt til dig, fordi du har en konto hos 944 Trafik.<br>Hvis du har spørgsmål, kontakt venligst vores supportteam.',
  },
  en: {
    subtitle: 'Reliable Transportation',
    contact: 'Contact us: +45 26 44 49 44 | info@944.dk',
    legal: 'This email was sent to you because you have an account with 944 Trafik.<br>If you have any questions, please contact our support team.',
  },
};

function createEmailTemplate(lang: Lang, title: string, content: string, actionText?: string, actionUrl?: string) {
  const footer = TEMPLATE_FOOTER[lang];
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || process.env.PUBLIC_BASE_URL || 'https://944taxi.com';
  const logoUrl = `${baseUrl.replace(/\/$/, '')}/logo944Taxi.png`;
  const actionButton = actionText && actionUrl ? `
    <div style="text-align: center; margin: 30px 0;">
      <a href="${actionUrl}" style="background-color: #000; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: 500; display: inline-block;">${actionText}</a>
    </div>
  ` : '';

  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title} - 944 Trafik</title>
    </head>
    <body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #f8f9fa;">
      <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);">
        <!-- Header -->
        <div style="background: linear-gradient(135deg, #000 0%, #333 100%); padding: 40px 30px; text-align: center;">
          <div style="font-size: 28px; font-weight: bold; color: #fff; margin-bottom: 8px;">944</div>
          <div style="font-size: 16px; color: #ddd; letter-spacing: 2px;">TRAFIK</div>
          <div style="font-size: 14px; color: #bbb; margin-top: 4px;">${footer.subtitle}</div>
        </div>

        <!-- Content -->
        <div style="padding: 40px 30px;">
          <h1 style="color: #333; font-size: 24px; margin: 0 0 20px 0; text-align: center;">${title}</h1>
          <div style="color: #555; line-height: 1.6; font-size: 16px;">
            ${content}
          </div>
          ${actionButton}
        </div>

        <!-- Footer -->
        <div style="background-color: #f8f9fa; padding: 30px; text-align: center; border-top: 1px solid #e9ecef;">
          <img src="${logoUrl}" alt="944 Trafik" style="width: 160px; height: auto; margin-bottom: 15px; display: inline-block;">
          <div style="color: #666; font-size: 14px; margin-bottom: 15px;">
            <strong>944 Trafik</strong><br>
            Professional Taxi Services in Copenhagen
          </div>
          <div style="color: #999; font-size: 12px;">
            ${footer.contact}<br>
            <a href="https://944.dk" style="color: #666; text-decoration: none;">www.944.dk</a>
          </div>
          <div style="margin-top: 20px; padding-top: 20px; border-top: 1px solid #e9ecef; color: #999; font-size: 11px;">
            ${footer.legal}
          </div>
        </div>
      </div>
    </body>
    </html>
  `;
}

export async function notifyUserEmail(to: string, subject: string, body: string, attachments?: any[]) {
  try {
    return await sendEmail(to, subject, body, attachments);
  } catch (e:any) {
    console.error("[notify] user email failed", e);
    return { ok: false, error: String(e) };
  }
}

/**
 * Wrap arbitrary HTML body content inside the standard 944 Trafik
 * email template (header with logo + footer with contact/signature).
 */
export function wrapWithBrandedTemplate(title: string, rawHtmlBody: string, lang: Lang = 'en'): string {
  return createEmailTemplate(lang, title, rawHtmlBody);
}

export async function notifyUserWelcome(to: string, firstName: string, lang: Lang = 'en') {
  const { subject, html: content } = emailWelcome(lang, firstName);
  const title = lang === 'ar' ? 'مرحباً بك في 944 Trafik!' : lang === 'dk' ? 'Velkommen til 944 Trafik!' : 'Welcome to 944 Trafik!';
  const html = createEmailTemplate(lang, title, content, lang === 'ar' ? 'احجز رحلتك الأولى' : lang === 'dk' ? 'Book din første tur' : 'Book Your First Ride', 'https://944.dk/book');
  return notifyUserEmail(to, subject, html);
}

export async function notifyUserEmailVerification(to: string, firstName: string, verificationCode: string, lang: Lang = 'en') {
  const { subject, html: content } = emailVerifyCode(lang, firstName, verificationCode);
  const html = createEmailTemplate(lang, subject, content, lang === 'ar' ? 'تحقق من البريد الإلكتروني' : lang === 'dk' ? 'Bekræft e-mail' : 'Verify Email', 'https://944.dk/verify');
  return notifyUserEmail(to, subject, html);
}

export async function notifyUserBookingConfirmation(to: string, firstName: string, bookingDetails: any, lang: Lang = 'en') {
  const { subject, html: content } = emailBookingConfirmed(lang, firstName, bookingDetails);
  const html = createEmailTemplate(lang, subject, content, lang === 'ar' ? 'تتبع رحلتك' : lang === 'dk' ? 'Følg din tur' : 'Track Your Ride', 'https://944.dk/bookings');
  return notifyUserEmail(to, subject, html);
}

export async function notifyUserPaymentReceived(to: string, firstName: string, paymentDetails: any, lang: Lang = 'en') {
  // تحديد رابط الفاتورة
  const baseUrl = process.env.NODE_ENV === 'production'
    ? process.env.NEXT_PUBLIC_BASE_URL || 'https://944.dk'
    : 'http://localhost:3000';

  const invoiceUrl = paymentDetails.invoiceId
    ? `${baseUrl}/invoices/${paymentDetails.invoiceId}`
    : `${baseUrl}/bookings`;

  const { subject, html: content } = emailPaymentReceived(lang, firstName, paymentDetails, invoiceUrl);
  const html = createEmailTemplate(lang, subject, content, lang === 'ar' ? 'عرض الفاتورة/الإيصال' : lang === 'dk' ? 'Se faktura/kvittering' : 'View Invoice/Receipt', invoiceUrl);
  return notifyUserEmail(to, subject, html);
}

export async function notifyUserInvoiceReady(to: string, firstName: string, invoiceDetails: any, lang: Lang = 'en', invoiceId?: number) {
  const baseUrl = process.env.NODE_ENV === 'production'
    ? process.env.NEXT_PUBLIC_BASE_URL || 'https://944.dk'
    : 'http://localhost:3000';

  const invoiceUrl = `${baseUrl}/invoices/${invoiceId || invoiceDetails.bookingId}`;
  const { subject, html: content } = emailInvoiceReady(lang, firstName, invoiceDetails, invoiceUrl);
  const html = createEmailTemplate(lang, subject, content, lang === 'ar' ? 'عرض الفاتورة' : lang === 'dk' ? 'Se faktura' : 'View Invoice', invoiceUrl);
  return notifyUserEmail(to, subject, html);
}

export async function notifyAdmin(subject: string, body: string) {
  const admin = process.env.ADMIN_EMAIL;
  if (!admin) {
    console.warn("[notify] ADMIN_EMAIL not set. Skipping admin email.");
    return { ok: false, reason: "admin_email_not_set" };
  }
  return notifyUserEmail(admin, subject, body);
}
