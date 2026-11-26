import type { Lang } from './lang';
import { escapeHtml } from './invoice-helpers';

// ============================================================================
// قوالب رسائل العميل المترجمة (عربي / دنماركي / إنجليزي)
// تُستخدم للإيميلات والواتساب وإشعارات البوش حتى تصدر دائماً بلغة العميل.
// ============================================================================

interface MailResult {
  subject: string;
  html: string;
}

// ---------------------------------------------------------------------------
// إيميلات
// ---------------------------------------------------------------------------

export function emailWelcome(lang: Lang, firstName: string): MailResult {
  const t = {
    ar: {
      subject: 'مرحباً بك في 944 Trafik! 🎉 حسابك جاهز',
      title: 'مرحباً بك في 944 Trafik!',
      greeting: (n: string) => `<p>عزيزي ${n}،</p>`,
      body: `<p>تم إنشاء حسابك والتحقق منه بنجاح. يسعدنا انضمامك إلى مجتمع عملائنا الذين يثقون بنا لتوفير نقل موثوق في كوبنهاغن وما حولها.</p>`,
      action: 'احجز رحلتك الأولى',
    },
    dk: {
      subject: 'Velkommen til 944 Trafik! 🎉 Din konto er klar',
      title: 'Velkommen til 944 Trafik!',
      greeting: (n: string) => `<p>Kære ${n},</p>`,
      body: `<p>Din konto er nu oprettet og bekræftet. Vi er glade for at byde dig velkommen i vores fællesskab af kunder, der stoler på os til pålidelig transport i København og omegn.</p>`,
      action: 'Book din første tur',
    },
    en: {
      subject: 'Welcome to 944 Trafik! 🎉 Your Account is Ready',
      title: 'Welcome to 944 Trafik!',
      greeting: (n: string) => `<p>Dear ${n},</p>`,
      body: `<p>Your account has been created and verified. We are happy to welcome you to our community of customers who trust us for reliable transportation in Copenhagen and beyond.</p>`,
      action: 'Book Your First Ride',
    },
  }[lang];

  return {
    subject: t.subject,
    html: `${t.greeting(escapeHtml(firstName))}${t.body}<p>944 Trafik</p>`,
  };
}

export function emailVerifyCode(
  lang: Lang,
  firstName: string,
  code: string,
  verifyUrl?: string,
  resetUrl?: string
): MailResult {
  const t = {
    ar: {
      subject: 'رمز التحقق من بريدك الإلكتروني - 944 Trafik',
      greeting: (n: string) => `<p>مرحباً ${n}،</p>`,
      intro: `<p>شكراً لتسجيلك في <strong>944 Trafik</strong>! لإكمال إعداد حسابك وبدء حجز الرحلات، يرجى تأكيد بريدك الإلكتروني.</p>`,
      codeLabel: '<p><strong>رمز التحقق الخاص بك:</strong></p>',
      expires: '<p>أدخل هذا الرمز في موقعنا للتحقق من بريدك الإلكتروني. ينتهي الرمز خلال ساعة.</p>',
      ignore: '<p>إذا لم تنشئ حساباً لدى 944 Trafik، يرجى تجاهل هذه الرسالة.</p>',
      verifyCta: 'تحقق من البريد الإلكتروني',
      setPassword: '<p>عيّن كلمة المرور هنا:</p>',
      linkExpires: '<p>ينتهي هذا الرابط خلال 30 دقيقة.</p>',
    },
    dk: {
      subject: 'Bekræft din e-mail - 944 Trafik',
      greeting: (n: string) => `<p>Hej ${n},</p>`,
      intro: `<p>Tak for din registrering hos <strong>944 Trafik</strong>! For at færdiggøre din konto og begynde at booke ture, skal du bekræfte din e-mailadresse.</p>`,
      codeLabel: '<p><strong>Din bekræftelseskode:</strong></p>',
      expires: '<p>Indtast denne kode på vores hjemmeside for at bekræfte din e-mail. Koden udløber om 1 time.</p>',
      ignore: '<p>Hvis du ikke har oprettet en konto hos 944 Trafik, bedes du ignorere denne e-mail.</p>',
      verifyCta: 'Bekræft e-mail',
      setPassword: '<p>Opret din adgangskode her:</p>',
      linkExpires: '<p>Dette link udløber om 30 minutter.</p>',
    },
    en: {
      subject: 'Verify Your Email - 944 Trafik',
      greeting: (n: string) => `<p>Dear ${n},</p>`,
      intro: `<p>Thank you for registering with <strong>944 Trafik</strong>! To complete your account setup and start booking rides, please verify your email address.</p>`,
      codeLabel: '<p><strong>Your verification code is:</strong></p>',
      expires: '<p>Enter this code on our website to verify your email. This code expires in 1 hour.</p>',
      ignore: '<p>If you didn\'t create an account with 944 Trafik, please ignore this email.</p>',
      verifyCta: 'Verify Email',
      setPassword: '<p>Set your password here:</p>',
      linkExpires: '<p>This link expires in 30 minutes.</p>',
    },
  }[lang];

  const verifyLinkHtml = verifyUrl ? `<p><a href="${verifyUrl}">${t.verifyCta}</a></p>` : '';
  const resetLinkHtml = resetUrl ? `<hr/>${t.setPassword}<p><a href="${resetUrl}">${resetUrl}</a></p>${t.linkExpires}` : '';

  return {
    subject: t.subject,
    html: `${t.greeting(escapeHtml(firstName))}${t.intro}${t.codeLabel}<div style="background-color:#f8f9fa;border:2px solid #000;border-radius:8px;padding:20px;text-align:center;margin:20px 0;font-size:24px;font-weight:bold;letter-spacing:4px;">${code}</div>${t.expires}${verifyLinkHtml}${resetLinkHtml}${t.ignore}<p>944 Trafik</p>`,
  };
}

export function emailBookingConfirmed(lang: Lang, firstName: string, d: {
  id: number | string;
  pickupAddress: string;
  dropoffAddress: string;
  pickupTime: string;
  passengers?: number | string | null;
  vehicleType?: string | null;
  price: number | string;
}): MailResult {
  const t = {
    ar: {
      subject: 'تم تأكيد رحلتك! 🚕',
      greeting: (n: string) => `<p>عزيزي ${n}،</p>`,
      intro: '<p>خبر رائع! تم تأكيد حجز التاكسي الخاص بك ويجري الآن معالجته.</p>',
      detailsTitle: 'تفاصيل الحجز:',
      from: 'من',
      to: 'إلى',
      time: 'التاريخ والوقت',
      passengers: 'الركاب',
      vehicle: 'السيارة',
      price: 'السعر الإجمالي',
      bookingId: 'رقم الحجز',
      dispatcher: '<p>سيعيّن الموزّع سائقاً قريباً. ستصلك رسالة عندما يكون سائقك في الطريق.</p>',
      questions: '<p>لأي تعديل أو استفسار، يرجى التواصل معنا فوراً.</p>',
      thanks: '<p>شكراً لاختيارك 944 Trafik!</p>',
      track: 'تتبع رحلتك',
    },
    dk: {
      subject: 'Din tur er bekræftet! 🚕',
      greeting: (n: string) => `<p>Kære ${n},</p>`,
      intro: '<p>Gode nyheder! Din taxabooking er bekræftet og bliver nu behandlet.</p>',
      detailsTitle: 'Bookingdetaljer:',
      from: 'Fra',
      to: 'Til',
      time: 'Dato og tidspunkt',
      passengers: 'Passagerer',
      vehicle: 'Køretøj',
      price: 'Samlet pris',
      bookingId: 'Booking ID',
      dispatcher: '<p>Vores dispatcher tildeler snart en chauffør. Du modtager en besked, når din chauffør er på vej.</p>',
      questions: '<p>Ved ændringer eller spørgsmål, kontakt os venligst med det samme.</p>',
      thanks: '<p>Tak fordi du valgte 944 Trafik!</p>',
      track: 'Følg din tur',
    },
    en: {
      subject: 'Your Ride is Confirmed! 🚕',
      greeting: (n: string) => `<p>Dear ${n},</p>`,
      intro: '<p>Great news! Your taxi booking has been confirmed and is now being processed.</p>',
      detailsTitle: 'Booking Details:',
      from: 'From',
      to: 'To',
      time: 'Date & Time',
      passengers: 'Passengers',
      vehicle: 'Vehicle',
      price: 'Total Price',
      bookingId: 'Booking ID',
      dispatcher: '<p>Our dispatcher will assign a driver shortly. You will receive a notification when your driver is on the way.</p>',
      questions: '<p>For any changes or questions, please contact us immediately.</p>',
      thanks: '<p>Thank you for choosing 944 Trafik!</p>',
      track: 'Track Your Ride',
    },
  }[lang];

  return {
    subject: t.subject,
    html: `${t.greeting(escapeHtml(firstName))}${t.intro}
      <div style="background-color:#f0f8ff;border-left:4px solid #000;padding:20px;margin:20px 0;">
        <h3 style="margin:0 0 10px 0;color:#333;">${t.detailsTitle}</h3>
        <p><strong>${t.from}:</strong> ${escapeHtml(d.pickupAddress)}</p>
        <p><strong>${t.to}:</strong> ${escapeHtml(d.dropoffAddress)}</p>
        <p><strong>${t.time}:</strong> ${new Date(d.pickupTime).toLocaleString('en-DK')}</p>
        ${d.passengers != null ? `<p><strong>${t.passengers}:</strong> ${escapeHtml(d.passengers)}</p>` : ''}
        <p><strong>${t.vehicle}:</strong> ${escapeHtml(d.vehicleType || '')}</p>
        <p><strong>${t.price}:</strong> ${d.price} DKK</p>
        <p><strong>${t.bookingId}:</strong> #${d.id}</p>
      </div>${t.dispatcher}${t.questions}${t.thanks}`,
  };
}

export function emailPaymentReceived(lang: Lang, firstName: string, d: {
  amount: number | string;
  method: string;
  transactionId: string;
  bookingId?: number | string | null;
  invoiceId?: number | string | null;
}, invoiceUrl: string): MailResult {
  const t = {
    ar: {
      subject: 'تم استلام الدفع - شكراً لك! 💳',
      greeting: (n: string) => `<p>عزيزي ${n}،</p>`,
      intro: '<p>استلمنا دفعتك الخاصة بحجز التاكسي بنجاح.</p>',
      detailsTitle: 'تفاصيل الدفع:',
      amount: 'المبلغ المدفوع',
      method: 'طريقة الدفع',
      transaction: 'رقم المعاملة',
      bookingId: 'رقم الحجز',
      invoiceId: 'رقم الفاتورة',
      confirmed: '<p>تم تأكيد حجزك بالكامل. سيصلك السائق في الوقت المحدد.</p>',
      receipt: '<p>تم إضافة إيصال إلى سجل حسابك.</p>',
      safe: '<p>رحلة سعيدة!</p>',
      action: 'عرض الفاتورة/الإيصال',
    },
    dk: {
      subject: 'Betaling modtaget - Tak! 💳',
      greeting: (n: string) => `<p>Kære ${n},</p>`,
      intro: '<p>Vi har modtaget din betaling for taxabookingen.</p>',
      detailsTitle: 'Betalingsdetaljer:',
      amount: 'Betalt beløb',
      method: 'Betalingsmetode',
      transaction: 'Transaktions-ID',
      bookingId: 'Booking ID',
      invoiceId: 'Faktura ID',
      confirmed: '<p>Din booking er nu fuldt bekræftet. Vores chauffør henter dig på det aftalte tidspunkt.</p>',
      receipt: '<p>En kvittering er blevet tilføjet til din kontohistorik.</p>',
      safe: '<p>God tur!</p>',
      action: 'Se faktura/kvittering',
    },
    en: {
      subject: 'Payment Received - Thank You! 💳',
      greeting: (n: string) => `<p>Dear ${n},</p>`,
      intro: '<p>We\'ve successfully received your payment for the taxi booking.</p>',
      detailsTitle: 'Payment Details:',
      amount: 'Amount Paid',
      method: 'Payment Method',
      transaction: 'Transaction ID',
      bookingId: 'Booking ID',
      invoiceId: 'Invoice ID',
      confirmed: '<p>Your booking is now fully confirmed. Our driver will pick you up at the scheduled time.</p>',
      receipt: '<p>A receipt has been added to your account history.</p>',
      safe: '<p>Safe travels!</p>',
      action: 'View Invoice/Receipt',
    },
  }[lang];

  return {
    subject: t.subject,
    html: `${t.greeting(escapeHtml(firstName))}${t.intro}
      <div style="background-color:#f0fff0;border-left:4px solid #28a745;padding:20px;margin:20px 0;">
        <h3 style="margin:0 0 10px 0;color:#333;">${t.detailsTitle}</h3>
        <p><strong>${t.amount}:</strong> ${d.amount} DKK</p>
        <p><strong>${t.method}:</strong> ${d.method}</p>
        <p><strong>${t.transaction}:</strong> ${d.transactionId}</p>
        ${d.bookingId != null ? `<p><strong>${t.bookingId}:</strong> #${d.bookingId}</p>` : ''}
        ${d.invoiceId != null ? `<p><strong>${t.invoiceId}:</strong> #${d.invoiceId}</p>` : ''}
      </div>${t.confirmed}${t.receipt}${t.safe}`,
  };
}

export function emailInvoiceReady(lang: Lang, firstName: string, d: {
  bookingId: number | string;
  price: number | string;
}, invoiceUrl: string): MailResult {
  const t = {
    ar: {
      subject: 'فاتورتك جاهزة 📄',
      greeting: (n: string) => `<p>عزيزي ${n}،</p>`,
      intro: '<p>فاتورة حجز التاكسي الخاص بك جاهزة للعرض الآن.</p>',
      detailsTitle: 'تفاصيل الفاتورة:',
      invoiceNumber: 'رقم الفاتورة',
      bookingId: 'رقم الحجز',
      amount: 'المبلغ',
      view: '<p>يمكنك عرض الفاتورة عبر الإنترنت بالضغط على الزر أدناه.</p>',
      due: '<p>يستحق الدفع خلال 14 يوماً من تاريخ الفاتورة.</p>',
      thanks: '<p>شكراً لاختيارك 944 Trafik!</p>',
      action: 'عرض الفاتورة',
    },
    dk: {
      subject: 'Din faktura er klar 📄',
      greeting: (n: string) => `<p>Kære ${n},</p>`,
      intro: '<p>Din faktura for taxabookingen er nu klar til visning.</p>',
      detailsTitle: 'Fakturadetaljer:',
      invoiceNumber: 'Fakturanummer',
      bookingId: 'Booking ID',
      amount: 'Beløb',
      view: '<p>Du kan se fakturaen online ved at klikke på knappen nedenfor.</p>',
      due: '<p>Betaling forfalder inden for 14 dage fra fakturadatoen.</p>',
      thanks: '<p>Tak fordi du valgte 944 Trafik!</p>',
      action: 'Se faktura',
    },
    en: {
      subject: 'Your Invoice is Ready 📄',
      greeting: (n: string) => `<p>Dear ${n},</p>`,
      intro: '<p>Your invoice for the taxi booking is now ready for viewing.</p>',
      detailsTitle: 'Invoice Details:',
      invoiceNumber: 'Invoice Number',
      bookingId: 'Booking ID',
      amount: 'Amount',
      view: '<p>You can view your invoice online by clicking the button below.</p>',
      due: '<p>Payment is due within 14 days from the invoice date.</p>',
      thanks: '<p>Thank you for choosing 944 Trafik!</p>',
      action: 'View Invoice',
    },
  }[lang];

  return {
    subject: t.subject,
    html: `${t.greeting(escapeHtml(firstName))}${t.intro}
      <div style="background-color:#f0f8ff;border-left:4px solid #007bff;padding:20px;margin:20px 0;">
        <h3 style="margin:0 0 10px 0;color:#333;">${t.detailsTitle}</h3>
        <p><strong>${t.invoiceNumber}:</strong> INV-${String(d.bookingId).padStart(6, '0')}</p>
        <p><strong>${t.bookingId}:</strong> #${d.bookingId}</p>
        <p><strong>${t.amount}:</strong> ${d.price} DKK</p>
      </div>${t.view}${t.due}${t.thanks}`,
  };
}

export function emailPaymentMethodConfirmed(lang: Lang, firstName: string, d: {
  id: number | string;
  pickupAddress: string;
  dropoffAddress: string;
  pickupTime: string;
  vehicleType?: string | null;
  price: number | string;
}): MailResult {
  const t = {
    ar: {
      subject: 'تم تأكيد الحجز - #',
      greeting: (n: string) => `<p>عزيزي ${n}،</p>`,
      confirmed: '<p>تم تأكيد حجزك وتفويض عملية الدفع.</p>',
      detailsTitle: 'تفاصيل الحجز:',
      bookingId: 'رقم الحجز',
      pickup: 'الانطلاق',
      dropoff: 'الوجهة',
      time: 'الوقت',
      vehicle: 'السيارة',
      price: 'السعر',
      payment: 'طريقة الدفع',
      cardAuth: 'بطاقة (مفوّضة)',
      important: '<p><strong>مهم:</strong> تم تفويض بطاقتك بهذا المبلغ وسيتم خصمه بعد اكتمال الرحلة.</p>',
      questions: '<p>إذا كان لديك أي استفسار، يرجى التواصل مع فريق الدعم.</p>',
      thanks: '<p>شكراً لاختيارك 944 Trafik!</p>',
    },
    dk: {
      subject: 'Booking bekræftet - #',
      greeting: (n: string) => `<p>Kære ${n},</p>`,
      confirmed: '<p>Din booking er bekræftet, og betalingen er godkendt.</p>',
      detailsTitle: 'Bookingdetaljer:',
      bookingId: 'Booking ID',
      pickup: 'Afhentning',
      dropoff: 'Destination',
      time: 'Tidspunkt',
      vehicle: 'Køretøj',
      price: 'Pris',
      payment: 'Betalingsmetode',
      cardAuth: 'Kort (godkendt)',
      important: '<p><strong>Vigtigt:</strong> Dit kort er godkendt for dette beløb og vil blive trukket efter turen er gennemført.</p>',
      questions: '<p>Hvis du har spørgsmål, kontakt venligst vores supportteam.</p>',
      thanks: '<p>Tak fordi du valgte 944 Trafik!</p>',
    },
    en: {
      subject: 'Booking Confirmed - #',
      greeting: (n: string) => `<p>Dear ${n},</p>`,
      confirmed: '<p>Your booking has been confirmed and payment has been authorized.</p>',
      detailsTitle: 'Booking Details:',
      bookingId: 'Booking ID',
      pickup: 'Pickup',
      dropoff: 'Dropoff',
      time: 'Time',
      vehicle: 'Vehicle',
      price: 'Price',
      payment: 'Payment Method',
      cardAuth: 'Card (Authorized)',
      important: '<p><strong>Important:</strong> Your card has been authorized for this amount and will be captured after trip completion.</p>',
      questions: '<p>If you have any questions, please contact our support team.</p>',
      thanks: '<p>Thank you for choosing 944 Trafik!</p>',
    },
  }[lang];

  return {
    subject: `${t.subject}${d.id}`,
    html: `${t.greeting(escapeHtml(firstName))}${t.confirmed}
      <div style="background:#f8fafc;padding:20px;border-radius:8px;margin:20px 0;">
        <h3>${t.detailsTitle}</h3>
        <ul>
          <li><strong>${t.bookingId}:</strong> ${d.id}</li>
          <li><strong>${t.pickup}:</strong> ${d.pickupAddress}</li>
          <li><strong>${t.dropoff}:</strong> ${d.dropoffAddress}</li>
          <li><strong>${t.time}:</strong> ${new Date(d.pickupTime).toLocaleString('en-DK')}</li>
          <li><strong>${t.vehicle}:</strong> ${d.vehicleType || ''}</li>
          <li><strong>${t.price}:</strong> ${d.price} DKK</li>
          <li><strong>${t.payment}:</strong> ${t.cardAuth}</li>
        </ul>
      </div>${t.important}${t.questions}${t.thanks}`,
  };
}

export function emailCancelConfirmation(lang: Lang, firstName: string, d: {
  id: number | string;
  pickupAddress: string;
  dropoffAddress: string;
  pickupTime: string;
  price: number | string;
  cancellationFee: number;
  refundAmount: number;
}): MailResult {
  const t = {
    ar: {
      subject: 'تأكيد إلغاء الحجز',
      greeting: (n: string) => `<p>عزيزي ${n}،</p>`,
      canceled: '<p>تم إلغاء حجزك بنجاح.</p>',
      detailsTitle: 'تفاصيل الإلغاء:',
      bookingId: 'رقم الحجز',
      pickup: 'الانطلاق',
      dropoff: 'الوجهة',
      time: 'الوقت المحدد',
      original: 'المبلغ الأصلي',
      fee: 'رسوم الإلغاء',
      refund: 'المبلغ المسترجع',
      questions: '<p>إذا كان لديك أي استفسار حول هذا الإلغاء، يرجى التواصل مع فريق الدعم.</p>',
      regards: 'مع أطيب التحيات',
    },
    dk: {
      subject: 'Bekræftelse på annullering af booking',
      greeting: (n: string) => `<p>Kære ${n},</p>`,
      canceled: '<p>Din booking er blevet annulleret.</p>',
      detailsTitle: 'Annulleringsdetaljer:',
      bookingId: 'Booking ID',
      pickup: 'Afhentning',
      dropoff: 'Destination',
      time: 'Planlagt tidspunkt',
      original: 'Oprindeligt beløb',
      fee: 'Annulleringsgebyr',
      refund: 'Refunderet beløb',
      questions: '<p>Hvis du har spørgsmål til annulleringen, kontakt venligst vores supportteam.</p>',
      regards: 'Med venlig hilsen',
    },
    en: {
      subject: 'Booking Cancellation Confirmation',
      greeting: (n: string) => `<p>Dear ${n},</p>`,
      canceled: '<p>Your booking has been successfully cancelled.</p>',
      detailsTitle: 'Cancellation Details:',
      bookingId: 'Booking ID',
      pickup: 'Pickup',
      dropoff: 'Dropoff',
      time: 'Scheduled Time',
      original: 'Original Amount',
      fee: 'Cancellation Fee',
      refund: 'Refund Amount',
      questions: '<p>If you have any questions about this cancellation, please contact our support team.</p>',
      regards: 'Best regards',
    },
  }[lang];

  return {
    subject: t.subject,
    html: `${t.greeting(escapeHtml(firstName))}${t.canceled}
      <div style="background-color:#f8f9fa;border-left:4px solid #007bff;padding:20px;margin:20px 0;">
        <h3 style="margin:0 0 15px 0;color:#333;">${t.detailsTitle}</h3>
        <ul style="margin:0;padding-left:20px;">
          <li><strong>${t.bookingId}:</strong> ${d.id}</li>
          <li><strong>${t.pickup}:</strong> ${d.pickupAddress}</li>
          <li><strong>${t.dropoff}:</strong> ${d.dropoffAddress}</li>
          <li><strong>${t.time}:</strong> ${new Date(d.pickupTime).toLocaleString('en-DK')}</li>
          <li><strong>${t.original}:</strong> ${d.price} DKK</li>
          ${d.cancellationFee > 0 ? `<li><strong>${t.fee}:</strong> ${d.cancellationFee} DKK</li>` : ''}
          ${d.refundAmount > 0 ? `<li><strong>${t.refund}:</strong> ${d.refundAmount} DKK</li>` : ''}
        </ul>
      </div>${t.questions}<p>${t.regards},<br>944 Trafik Team</p>`,
  };
}

export function emailSystemNoDriver(lang: Lang, firstName: string, rideId: number | string, pickupTimeText: string): MailResult {
  const t = {
    ar: {
      subject: 'نعتذر عن عدم توفر سيارة لرحلتك',
      greeting: (n: string) => `<p>مرحباً ${n},</p>`,
      body: (id: number | string, t2: string) => `<p>نأسف لإبلاغك بأنه لم نتمكن من توفير سيارة مناسبة لرحلتك رقم <strong>#${id}</strong>${t2 ? ` بتاريخ <strong>${t2}</strong>` : ''}.</p>`,
      refund: '<p>تم إلغاء الرحلة وإرجاع المبلغ المدفوع إلى وسيلة الدفع الأصلية.</p>',
      again: '<p>يمكنك محاولة الحجز مرة أخرى في أي وقت، وسنسعد بخدمتك.</p>',
      apology: '<p>نعتذر عن أي إزعاج،<br/>944 Trafik</p>',
    },
    dk: {
      subject: 'Vi beklager - ingen ledig bil til din tur',
      greeting: (n: string) => `<p>Hej ${n},</p>`,
      body: (id: number | string, t2: string) => `<p>Vi beklager at måtte meddele, at vi ikke kunne finde en passende bil til din tur nummer <strong>#${id}</strong>${t2 ? ` den <strong>${t2}</strong>` : ''}.</p>`,
      refund: '<p>Turen er annulleret, og det betalte beløb er refunderet til den oprindelige betalingsmetode.</p>',
      again: '<p>Du er altid velkommen til at booke igen. Vi glæder os til at betjene dig.</p>',
      apology: '<p>Vi beklager ulejligheden,<br/>944 Trafik</p>',
    },
    en: {
      subject: 'We apologize - no car available for your ride',
      greeting: (n: string) => `<p>Hello ${n},</p>`,
      body: (id: number | string, t2: string) => `<p>We are sorry to inform you that we could not find a suitable car for your ride number <strong>#${id}</strong>${t2 ? ` on <strong>${t2}</strong>` : ''}.</p>`,
      refund: '<p>The ride has been cancelled and the paid amount has been refunded to the original payment method.</p>',
      again: '<p>You can try booking again at any time, and we will be happy to serve you.</p>',
      apology: '<p>We apologize for the inconvenience,<br/>944 Trafik</p>',
    },
  }[lang];

  return {
    subject: t.subject,
    html: `${t.greeting(escapeHtml(firstName))}${t.body(rideId, pickupTimeText)}${t.refund}${t.again}${t.apology}`,
  };
}

export function emailPasswordReset(lang: Lang, firstName: string, url: string): MailResult {
  const t = {
    ar: {
      subject: 'إعادة تعيين كلمة المرور - 944 Trafik',
      title: 'طلب إعادة تعيين كلمة المرور',
      greeting: (n: string) => `<p>مرحباً ${n}،</p>`,
      received: '<p>استلمنا طلباً لإعادة تعيين كلمة المرور لحسابك لدى 944 Trafik.</p>',
      ifYou: '<p>إذا كنت أنت من طلب ذلك، اضغط الزر أدناه لإعادة تعيين كلمة المرور:</p>',
      action: 'إعادة تعيين كلمة المرور',
      expires: '<p><strong>سينتهي هذا الرابط خلال 30 دقيقة.</strong></p>',
      ignore: '<p>إذا لم تطلب إعادة تعيين كلمة المرور، يرجى تجاهل هذه الرسالة. ستبقى كلمة مرورك دون تغيير.</p>',
      security: '<p>لأسباب أمنية، يرجى عدم مشاركة هذه الرسالة مع أي شخص.</p>',
      regards: '<p>مع أطيب التحيات،<br>فريق 944 Trafik</p>',
    },
    dk: {
      subject: 'Nulstil adgangskode - 944 Trafik',
      title: 'Anmodning om nulstilling af adgangskode',
      greeting: (n: string) => `<p>Hej ${n},</p>`,
      received: '<p>Vi har modtaget en anmodning om at nulstille adgangskoden til din 944 Trafik-konto.</p>',
      ifYou: '<p>Hvis du har anmodet om dette, skal du klikke på knappen nedenfor for at nulstille din adgangskode:</p>',
      action: 'Nulstil adgangskode',
      expires: '<p><strong>Dette link udløber om 30 minutter.</strong></p>',
      ignore: '<p>Hvis du ikke har anmodet om nulstilling, bedes du ignorere denne e-mail. Din adgangskode forbliver uændret.</p>',
      security: '<p>Af sikkerhedsmæssige årsager bedes du ikke dele denne e-mail med nogen.</p>',
      regards: '<p>Med venlig hilsen,<br>944 Trafik Team</p>',
    },
    en: {
      subject: 'Password Reset - 944 Trafik',
      title: 'Password Reset Request',
      greeting: (n: string) => `<p>Hello ${n},</p>`,
      received: '<p>We received a request to reset your password for your 944 Trafik account.</p>',
      ifYou: '<p>If you made this request, click the button below to reset your password:</p>',
      action: 'Reset Password',
      expires: '<p><strong>This link will expire in 30 minutes.</strong></p>',
      ignore: '<p>If you didn\'t request a password reset, please ignore this email. Your password will remain unchanged.</p>',
      security: '<p>For security reasons, please don\'t share this email with anyone.</p>',
      regards: '<p>Best regards,<br>The 944 Trafik Team</p>',
    },
  }[lang];

  return {
    subject: t.subject,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
      <h2 style="color:#2563eb;">${t.title}</h2>${t.greeting(escapeHtml(firstName))}${t.received}${t.ifYou}
      <div style="text-align:center;margin:30px 0;">
        <a href="${url}" style="background-color:#2563eb;color:#fff;padding:12px 24px;text-decoration:none;border-radius:8px;font-weight:500;display:inline-block;">${t.action}</a>
      </div>${t.expires}${t.ignore}${t.security}${t.regards}
    </div>`,
  };
}

export type RideStatusKind = 'CONFIRM' | 'DISPATCH' | 'COMPLETE' | 'CANCEL' | 'PROCESS' | 'CONFIRM_BOOKING' | 'REFUNDING' | 'REFUNDED' | 'DELIVERED';

export function emailRideStatus(lang: Lang, kind: RideStatusKind, firstName: string, rideId: number | string, when?: string, invoiceLink?: string): MailResult {
  const t = {
    ar: {
      greeting: (n: string) => `<p>عزيزي ${n}،</p>`,
      CONFIRM: {
        subject: 'تم تأكيد حجزك',
        body: (id: number | string, w: string) => `لقد قمنا بتأكيد رحلتك <b>#${id}</b> المجدولة في <b>${w}</b>.<br/>سيتم إعلامك فور إرسال السيارة.`,
      },
      DISPATCH: {
        subject: 'سيارتك في الطريق',
        body: (id: number | string) => `تم إرسال سيارة لرحلتك <b>#${id}</b>. سيصل السائق في أقرب وقت ممكن.`,
      },
      COMPLETE: {
        subject: 'اكتملت رحلتك',
        body: (id: number | string) => `تم إكمال رحلتك <b>#${id}</b>. شكراً لاختيارك 944 Trafik.`,
      },
      CANCEL: {
        subject: 'تم إلغاء حجزك',
        body: (id: number | string) => `تم إلغاء رحلتك <b>#${id}</b>. إذا كان هذا خطأً، يمكنك حجز رحلة جديدة في أي وقت.`,
      },
      PROCESS: {
        subject: 'جارٍ معالجة حجزك',
        body: (id: number | string, w: string) => `نقوم الآن بمعالجة رحلتك <b>#${id}</b> المجدولة في <b>${w}</b>.<br/>سيتم إعلامك فور تأكيدها.`,
      },
      CONFIRM_BOOKING: {
        subject: 'تم تأكيد حجزك',
        body: (id: number | string, w: string) => `لقد قمنا بتأكيد رحلتك <b>#${id}</b> المجدولة في <b>${w}</b>.<br/>سيتم إعلامك فور إرسال السيارة.`,
      },
      REFUNDING: {
        subject: 'جارٍ معالجة الاسترداد',
        body: (id: number | string) => `نقوم بمعالجة استرداد مبلغ رحلتك <b>#${id}</b>. سيتم الاسترداد خلال 3-5 أيام عمل.`,
      },
      REFUNDED: {
        subject: 'اكتمل الاسترداد',
        body: (id: number | string) => `تمت معالجة استرداد مبلغ رحلتك <b>#${id}</b> بنجاح وأعيد إلى وسيلة الدفع الأصلية.`,
      },
      DELIVERED: {
        subject: 'شكراً لاختيارك 944 Trafik!',
        body: (id: number | string, link: string) => `تم إكمال رحلتك <b>#${id}</b> بنجاح. شكراً لاختيارك 944 Trafik. نتمنى خدمتك مجدداً قريباً!<br/><br/>تم إنشاء فاتورتك وهي متاحة في حسابك: <a href="${link}">عرض الفاتورة</a>`,
      },
      regards: 'مع أطيب التحيات، 944 Trafik',
    },
    dk: {
      greeting: (n: string) => `<p>Kære ${n},</p>`,
      CONFIRM: {
        subject: 'Din booking er bekræftet',
        body: (id: number | string, w: string) => `Vi har bekræftet din tur <b>#${id}</b> planlagt til <b>${w}</b>.<br/>Du får besked, når en bil er sendt afsted.`,
      },
      DISPATCH: {
        subject: 'Din bil er på vej',
        body: (id: number | string) => `En bil er sendt afsted til din tur <b>#${id}</b>. Chaufføren ankommer hurtigst muligt.`,
      },
      COMPLETE: {
        subject: 'Din tur er gennemført',
        body: (id: number | string) => `Din tur <b>#${id}</b> er gennemført. Tak fordi du valgte 944 Trafik.`,
      },
      CANCEL: {
        subject: 'Din booking blev annulleret',
        body: (id: number | string) => `Din tur <b>#${id}</b> er blevet annulleret. Hvis det var en fejl, kan du til enhver tid booke en ny tur.`,
      },
      PROCESS: {
        subject: 'Din booking behandles',
        body: (id: number | string, w: string) => `Vi behandler nu din tur <b>#${id}</b> planlagt til <b>${w}</b>.<br/>Du får besked, når den er bekræftet.`,
      },
      CONFIRM_BOOKING: {
        subject: 'Din booking er bekræftet',
        body: (id: number | string, w: string) => `Vi har bekræftet din tur <b>#${id}</b> planlagt til <b>${w}</b>.<br/>Du får besked, når en bil er sendt afsted.`,
      },
      REFUNDING: {
        subject: 'Refusion i gang',
        body: (id: number | string) => `Vi behandler en refusion for din tur <b>#${id}</b>. Refusionen gennemføres inden for 3-5 hverdage.`,
      },
      REFUNDED: {
        subject: 'Refusion gennemført',
        body: (id: number | string) => `Refusionen for din tur <b>#${id}</b> er gennemført. Beløbet er ført tilbage til din oprindelige betalingsmetode.`,
      },
      DELIVERED: {
        subject: 'Tak fordi du valgte 944 Trafik!',
        body: (id: number | string, link: string) => `Din tur <b>#${id}</b> er gennemført. Tak fordi du valgte 944 Trafik til din transport. Vi håber at betjene dig igen snart!<br/><br/>Din faktura er oprettet og findes på din konto: <a href="${link}">Se faktura</a>`,
      },
      regards: 'Med venlig hilsen, 944 Trafik',
    },
    en: {
      greeting: (n: string) => `<p>Dear ${n},</p>`,
      CONFIRM: {
        subject: 'Your booking is confirmed',
        body: (id: number | string, w: string) => `We have confirmed your ride <b>#${id}</b> scheduled for <b>${w}</b>.<br/>You will be notified once a car is dispatched.`,
      },
      DISPATCH: {
        subject: 'Your car is on the way',
        body: (id: number | string) => `A car has been dispatched for your ride <b>#${id}</b>. The driver will arrive as soon as possible.`,
      },
      COMPLETE: {
        subject: 'Your ride is completed',
        body: (id: number | string) => `Your ride <b>#${id}</b> has been completed. Thank you for choosing 944 Trafik.`,
      },
      CANCEL: {
        subject: 'Your booking was canceled',
        body: (id: number | string) => `Your ride <b>#${id}</b> has been canceled. If this was a mistake, you can book a new ride anytime.`,
      },
      PROCESS: {
        subject: 'Your booking is being processed',
        body: (id: number | string, w: string) => `We are now processing your ride <b>#${id}</b> scheduled for <b>${w}</b>.<br/>You will be notified once it is confirmed.`,
      },
      CONFIRM_BOOKING: {
        subject: 'Your booking is confirmed',
        body: (id: number | string, w: string) => `We have confirmed your ride <b>#${id}</b> scheduled for <b>${w}</b>.<br/>You will be notified once a car is dispatched.`,
      },
      REFUNDING: {
        subject: 'Refund in progress',
        body: (id: number | string) => `We are processing a refund for your ride <b>#${id}</b>. The refund will be completed within 3-5 business days.`,
      },
      REFUNDED: {
        subject: 'Refund completed',
        body: (id: number | string) => `Your refund for ride <b>#${id}</b> has been processed successfully. The amount has been credited back to your original payment method.`,
      },
      DELIVERED: {
        subject: 'Thank you for choosing 944 Trafik!',
        body: (id: number | string, link: string) => `Your ride <b>#${id}</b> has been completed successfully. Thank you for choosing 944 Trafik for your transportation needs. We hope to serve you again soon!<br/><br/>Your invoice has been generated and is available in your account: <a href="${link}">View Invoice</a>`,
      },
      regards: 'Best regards, 944 Trafik',
    },
  }[lang];

  const entry = t[kind];
  return {
    subject: entry.subject,
    html: `${t.greeting(escapeHtml(firstName))}<p>${entry.body(rideId, when ?? invoiceLink ?? '')}</p><p>${t.regards}</p>`,
  };
}

export function emailPaymentReminder(lang: Lang, invoiceNumber: string, dueDate: string, amount: number): MailResult {
  const t = {
    ar: {
      subject: `تذكير بالدفع - فاتورة ${invoiceNumber}`,
      title: 'تذكير بالدفع',
      greeting: '<p>عزيزي العميل،</p>',
      body: (inv: string) => `<p>هذا تذكير ودي بأن فاتورتك <strong>${inv}</strong> مستحقة الدفع.</p>`,
      invoiceNumber: 'رقم الفاتورة',
      dueDate: 'تاريخ الاستحقاق',
      amountDue: 'المبلغ المستحق',
      pay: '<p>يرجى إتمام الدفع قبل تاريخ الاستحقاق لتجنب أي رسوم تأخير.</p>',
      paid: '<p>إذا كنت قد دفعت بالفعل، يرجى تجاهل هذا التذكير.</p>',
      regards: '<p>مع أطيب التحيات،<br>فريق 944 Trafik</p>',
    },
    dk: {
      subject: `Betalingspåmindelse - Faktura ${invoiceNumber}`,
      title: 'Betalingspåmindelse',
      greeting: '<p>Kære kunde,</p>',
      body: (inv: string) => `<p>Dette er en venlig påmindelse om, at din faktura <strong>${inv}</strong> forfalder til betaling.</p>`,
      invoiceNumber: 'Fakturanummer',
      dueDate: 'Forfaldsdato',
      amountDue: 'Forfaldent beløb',
      pay: '<p>Sørg venligst for, at betalingen sker inden forfaldsdatoen for at undgå gebyrer.</p>',
      paid: '<p>Hvis du allerede har betalt, bedes du se bort fra denne påmindelse.</p>',
      regards: '<p>Med venlig hilsen,<br>944 Trafik Team</p>',
    },
    en: {
      subject: `Payment Reminder - Invoice ${invoiceNumber}`,
      title: 'Payment Reminder',
      greeting: '<p>Dear Customer,</p>',
      body: (inv: string) => `<p>This is a friendly reminder that your invoice <strong>${inv}</strong> is due for payment.</p>`,
      invoiceNumber: 'Invoice Number',
      dueDate: 'Due Date',
      amountDue: 'Amount Due',
      pay: '<p>Please ensure payment is made before the due date to avoid any late fees.</p>',
      paid: '<p>If you have already made the payment, please disregard this reminder.</p>',
      regards: '<p>Best regards,<br>944 Trafik Team</p>',
    },
  }[lang];

  return {
    subject: t.subject,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
      <h2 style="color:#2563eb;">${t.title}</h2>${t.greeting}${t.body(invoiceNumber)}
      <div style="background-color:#f3f4f6;padding:20px;border-radius:8px;margin:20px 0;">
        <p><strong>${t.invoiceNumber}:</strong> ${invoiceNumber}</p>
        <p><strong>${t.dueDate}:</strong> ${new Date(dueDate).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}</p>
        <p><strong>${t.amountDue}:</strong> ${amount.toLocaleString('da-DK')} DKK</p>
      </div>${t.pay}${t.paid}${t.regards}
    </div>`,
  };
}

export function emailLateFee(lang: Lang, invoiceNumber: string, lateFeeAmount: number, newDueDate: string, totalAmount: number): MailResult {
  const t = {
    ar: {
      subject: `تم تطبيق رسوم تأخير - فاتورة ${invoiceNumber}`,
      title: 'إشعار رسوم التأخير',
      greeting: '<p>عزيزي العميل،</p>',
      body: (inv: string) => `<p>نأسف لإبلاغك بأنه بسبب التأخر في سداد الفاتورة <strong>${inv}</strong>، تم تطبيق رسوم تأخير.</p>`,
      lateFee: 'رسوم التأخير المطبقة',
      newDueDate: 'تاريخ الاستحقاق الجديد',
      total: 'إجمالي المبلغ المستحق',
      pay: '<p>يرجى السداد في أقرب وقت ممكن لتجنب رسوم إضافية.</p>',
      error: '<p>إذا كنت تعتقد أن هذه الرسوم طُبقت بالخطأ، يرجى التواصل معنا فوراً.</p>',
      regards: '<p>مع أطيب التحيات،<br>فريق 944 Trafik</p>',
    },
    dk: {
      subject: `Gebyr for forsinket betaling - Faktura ${invoiceNumber}`,
      title: 'Gebyr for forsinket betaling',
      greeting: '<p>Kære kunde,</p>',
      body: (inv: string) => `<p>Vi beklager at måtte meddele, at der på grund af forsinket betaling af faktura <strong>${inv}</strong> er pålagt et gebyr.</p>`,
      lateFee: 'Pålagt gebyr',
      newDueDate: 'Ny forfaldsdato',
      total: 'Samlet forfaldent beløb',
      pay: '<p>Betal venligst hurtigst muligt for at undgå yderligere gebyrer.</p>',
      error: '<p>Hvis du mener, at gebyret er pålagt ved en fejl, kontakt os venligst med det samme.</p>',
      regards: '<p>Med venlig hilsen,<br>944 Trafik Team</p>',
    },
    en: {
      subject: `Late Fee Applied - Invoice ${invoiceNumber}`,
      title: 'Late Fee Notification',
      greeting: '<p>Dear Customer,</p>',
      body: (inv: string) => `<p>We regret to inform you that due to the delay in payment for invoice <strong>${inv}</strong>, a late fee has been applied.</p>`,
      lateFee: 'Late Fee Applied',
      newDueDate: 'New Due Date',
      total: 'Total Amount Due',
      pay: '<p>Please make payment as soon as possible to avoid additional fees.</p>',
      error: '<p>If you believe this late fee was applied in error, please contact us immediately.</p>',
      regards: '<p>Best regards,<br>944 Trafik Team</p>',
    },
  }[lang];

  return {
    subject: t.subject,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
      <h2 style="color:#dc2626;">${t.title}</h2>${t.greeting}${t.body(invoiceNumber)}
      <div style="background-color:#fef2f2;border:1px solid #fecaca;padding:20px;border-radius:8px;margin:20px 0;">
        <p><strong>${t.lateFee}:</strong> ${lateFeeAmount.toLocaleString('da-DK')} DKK</p>
        <p><strong>${t.newDueDate}:</strong> ${new Date(newDueDate).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}</p>
        <p><strong>${t.total}:</strong> ${totalAmount.toLocaleString('da-DK')} DKK</p>
      </div>${t.pay}${t.error}${t.regards}
    </div>`,
  };
}

// ---------------------------------------------------------------------------
// واتساب
// ---------------------------------------------------------------------------

export function waDriverAssigned(lang: Lang, o: {
  driverName: string;
  car?: string | null;
  etaMinutes?: number;
  etaDistanceKm?: number | null;
  driverPhone?: string | null;
  rideId: number | string;
  pickupAddress: string;
  dropoffAddress: string;
  chain?: boolean;
}): string {
  const etaText = (o.etaMinutes ?? 0) > 0
    ? (lang === 'ar' ? `\n⏱ الوصول خلال: ~${o.etaMinutes} دقيقة` : lang === 'dk' ? `\n⏱ Ankomst: ~${o.etaMinutes} min` : `\n⏱ ETA: ~${o.etaMinutes} min`)
    : '';
  const distanceText = o.etaDistanceKm != null
    ? (lang === 'ar' ? `\n📍 المسافة: ~${Math.round(o.etaDistanceKm * 10) / 10} كم` : lang === 'dk' ? `\n📍 Afstand: ~${Math.round(o.etaDistanceKm * 10) / 10} km` : `\n📍 Distance: ~${Math.round(o.etaDistanceKm * 10) / 10} km away`)
    : '';
  const phoneText = o.driverPhone ? `\n📞 ${o.driverPhone}` : '';
  const carText = o.car && o.car !== 'N/A' ? (lang === 'ar' ? `\n🚗 السيارة: ${o.car}` : lang === 'dk' ? `\n🚗 Bil: ${o.car}` : `\n🚗 Car: ${o.car}`) : '';
  const closing = o.chain
    ? (lang === 'ar' ? 'سائقك يُنهي رحلته الحالية ثم سيتوجه إليك مباشرة.' : lang === 'dk' ? 'Din chauffør er ved at afslutte sin nuværende tur og vil derefter køre direkte til dig.' : 'Your driver is finishing their current ride and will then head directly to you.')
    : (lang === 'ar' ? 'السائق في الطريق إليك.' : lang === 'dk' ? 'Chaufføren er på vej til dig.' : 'The driver is on the way.');

  if (lang === 'ar') {
    return `🚕 *تم تعيين سائق!*\n\nالسائق: ${o.driverName}${carText}${etaText}${distanceText}${phoneText}\n📋 رقم الرحلة: #${o.rideId}\n📍 ${o.pickupAddress} → ${o.dropoffAddress}\n\n${closing}`;
  }
  if (lang === 'dk') {
    return `🚕 *Chauffør tildelt!*\n\nChauffør: ${o.driverName}${carText}${etaText}${distanceText}${phoneText}\n📋 Tur #${o.rideId}\n📍 ${o.pickupAddress} → ${o.dropoffAddress}\n\n${closing}`;
  }
  return `🚕 *Driver assigned!*\n\nDriver: ${o.driverName}${carText}${etaText}${distanceText}${phoneText}\n📋 Ride #${o.rideId}\n📍 ${o.pickupAddress} → ${o.dropoffAddress}\n\n${closing}`;
}

export function waRideReminder(lang: Lang, rideId: number | string, timeStr: string): string {
  if (lang === 'ar') return `⏰ تذكير: رحلتك بعد 15 دقيقة! 🚕\n\nالحجز: #${rideId}\nالوقت: ${timeStr}`;
  if (lang === 'dk') return `⏰ Påmindelse: Din tur er om 15 minutter! 🚕\n\nBooking: #${rideId}\nTidspunkt: ${timeStr}`;
  return `⏰ Reminder: Your ride is in 15 minutes! 🚕\n\nBooking: #${rideId}\nTime: ${timeStr}`;
}

// ---------------------------------------------------------------------------
// إشعارات البوش والإشعارات داخل التطبيق
// ---------------------------------------------------------------------------

export function pushBookingConfirmed(lang: Lang, rideId: number | string, pickupTime?: string): { title: string; body: string } {
  const t = {
    ar: { title: 'تم تأكيد الحجز', body: (id: number | string) => `تم تأكيد رحلتك رقم #${id}.` },
    dk: { title: 'Booking bekræftet', body: (id: number | string) => `Din tur #${id} er bekræftet.` },
    en: { title: 'Booking Confirmed', body: (id: number | string) => `Your ride #${id} is confirmed.` },
  }[lang];
  return { title: t.title, body: t.body(rideId) };
}

export function pushPaymentReceived(lang: Lang, amount: number | string, method: string): { title: string; body: string } {
  const t = {
    ar: { title: 'تم استلام الدفع', body: `استلمنا دفعتك بمبلغ ${amount} DKK عبر ${method}.` },
    dk: { title: 'Betaling modtaget', body: `Vi har modtaget din betaling på ${amount} DKK via ${method}.` },
    en: { title: 'Payment received', body: `We have received your payment of ${amount} DKK via ${method}.` },
  }[lang];
  return { title: t.title, body: t.body };
}

export function pushInvoiceReady(lang: Lang, bookingId: number | string, price: number | string): { title: string; body: string } {
  const t = {
    ar: { title: 'فاتورتك جاهزة', body: `فاتورة حجزك #${bookingId} (${price} DKK) جاهزة.` },
    dk: { title: 'Din faktura er klar', body: `Din faktura for booking #${bookingId} (${price} DKK) er klar.` },
    en: { title: 'Your invoice is ready', body: `Your invoice for booking #${bookingId} (${price} DKK) is ready.` },
  }[lang];
  return { title: t.title, body: t.body };
}

export function pushRideAccepted(lang: Lang, rideId: number | string): { title: string; body: string } {
  const t = {
    ar: { title: 'تم قبول الرحلة', body: `قبل السائق رحلتك رقم #${rideId}.` },
    dk: { title: 'Tur accepteret', body: `Din tur #${rideId} er blevet accepteret af en chauffør.` },
    en: { title: 'Ride Accepted', body: `Your ride #${rideId} has been accepted by a driver.` },
  }[lang];
  return { title: t.title, body: t.body };
}

export function pushDriverArrived(lang: Lang, rideId: number | string): { title: string; body: string } {
  const t = {
    ar: { title: 'وصل السائق', body: `وصل سائقك إلى موقع الانطلاق للرحلة رقم #${rideId}.` },
    dk: { title: 'Chauffør ankommet', body: `Din chauffør er ankommet til afhentningsstedet for tur #${rideId}.` },
    en: { title: 'Driver Arrived', body: `Your driver has arrived at the pickup location for ride #${rideId}.` },
  }[lang];
  return { title: t.title, body: t.body };
}

export function pushRideCompletedCard(lang: Lang, rideId: number | string, amount: string): { title: string; body: string } {
  const t = {
    ar: { title: 'اكتملت الرحلة', body: `اكتملت رحلتك رقم #${rideId}. تم خصم ${amount} DKK من بطاقتك.` },
    dk: { title: 'Tur gennemført', body: `Din tur #${rideId} er gennemført. ${amount} DKK er trukket fra dit kort.` },
    en: { title: 'Ride Completed', body: `Your ride #${rideId} has been completed. Payment of ${amount} DKK has been charged to your card.` },
  }[lang];
  return { title: t.title, body: t.body };
}

export function pushRideCompletedCash(lang: Lang, rideId: number | string): { title: string; body: string } {
  const t = {
    ar: { title: 'اكتملت الرحلة', body: `اكتملت رحلتك رقم #${rideId}. تم تحصيل الدفع نقداً.` },
    dk: { title: 'Tur gennemført', body: `Din tur #${rideId} er gennemført. Betalingen blev opkrævet kontant.` },
    en: { title: 'Ride Completed', body: `Your ride #${rideId} has been completed. Payment was collected in cash.` },
  }[lang];
  return { title: t.title, body: t.body };
}

export function pushRideCompletedInvoice(lang: Lang, rideId: number | string, invoiceNumber: string): { title: string; body: string } {
  const t = {
    ar: { title: 'اكتملت الرحلة', body: `اكتملت رحلتك رقم #${rideId}. الفاتورة #${invoiceNumber} جاهزة للدفع.` },
    dk: { title: 'Tur gennemført', body: `Din tur #${rideId} er gennemført. Faktura #${invoiceNumber} er klar til betaling.` },
    en: { title: 'Ride Completed', body: `Your ride #${rideId} has been completed. Invoice #${invoiceNumber} is ready for payment.` },
  }[lang];
  return { title: t.title, body: t.body };
}

export function pushNotificationCreated(lang: Lang, kind: 'booking_confirmed' | 'payment_received' | 'invoice_ready', params: any): { title: string; body: string } {
  switch (kind) {
    case 'booking_confirmed':
      return pushBookingConfirmed(lang, params.bookingId);
    case 'payment_received':
      return pushPaymentReceived(lang, params.amount, params.method);
    case 'invoice_ready':
      return pushInvoiceReady(lang, params.bookingId, params.price);
  }
}
