export function detectLanguage(text: string, sessionLang?: string): 'ar' | 'dk' | 'en' {
  if (sessionLang && ['ar', 'dk', 'en'].includes(sessionLang)) return sessionLang as 'ar' | 'dk' | 'en';

  const arabic = /[\u0600-\u06FF]/.test(text);
  if (arabic) return 'ar';
  const dkLetters = /[æøåÆØÅ]/.test(text);
  if (dkLetters) return 'dk';

  const dkWords = /\b(jeg|du|er|det|ikke|en|og|at|på|til|med|der|for|som|har|kan|vil|skal|være|men|hvad|hvor|hvem|hvordan|hvornår|hvorfor|her|der|nu|også|igen|hej|tak|gerne|bestille|brug|hjælp|bil|taxa|tur|kør|afhent|hent|adresse|køre|fra|herfra)\b/i;
  const dkCount = (text.match(dkWords) || []).length;
  const enWords = /\b(the|you|are|not|and|to|with|for|can|will|help|car|taxi|ride|pick|drop|address|from|here|where|when|what|how|please|thanks|book|drive|need|want|get)\b/i;
  const enCount = (text.match(enWords) || []).length;

  if (dkCount > enCount && dkCount >= 2) return 'dk';
  return 'en';
}

export const MSG = {
  verifyPrompt: {
    ar: (name: string, email: string) => `مرحباً ${name}! ❗ بريدك الإلكتروني غير مفعل بعد.\n\nالرجاء إدخال رمز التحقق المكون من 6 أرقام الذي تم إرساله إلى ${email}.\n\nأرسل "resend" لإعادة إرسال الرمز.`,
    dk: (name: string, email: string) => `Hej ${name}! ❗ Din email er ikke bekræftet endnu.\n\nIndtast den 6-cifrede bekræftelseskode, der blev sendt til ${email}.\n\nSend "resend" for at få en ny kode.`,
    en: (name: string, email: string) => `Hello ${name}! ❗ Your email is not verified yet.\n\nPlease enter the 6-digit verification code sent to ${email}.\n\nSend "resend" to get a new code.`,
  },
  codeExpired: {
    ar: 'انتهت صلاحية رمز التحقق. أرسل "resend" لإعادة إرسال رمز جديد.',
    dk: 'Bekræftelseskoden er udløbet. Send "resend" for at få en ny kode.',
    en: 'Verification code expired. Send "resend" to get a new code.',
  },
  wrongCode: {
    ar: '❌ الرمز غير صحيح. حاول مرة أخرى، أو أرسل "resend" لإعادة إرسال الرمز، أو أرسل /reset.',
    dk: '❌ Forkert kode. Prøv igen, send "resend" for en ny kode, eller send /reset.',
    en: '❌ Wrong code. Try again, send "resend" for a new code, or send /reset.',
  },
  codeResent: {
    ar: (email: string) => `✅ تم إرسال رمز تحقق جديد إلى ${email}. الرجاء إدخال الرمز المكون من 6 أرقام.`,
    dk: (email: string) => `✅ En ny bekræftelseskode er sendt til ${email}. Indtast den 6-cifrede kode.`,
    en: (email: string) => `✅ A new verification code was sent to ${email}. Please enter the 6-digit code.`,
  },
  askCode: {
    ar: 'الرجاء إدخال رمز التحقق المكون من 6 أرقام الذي تم إرساله إلى بريدك الإلكتروني.\n\nأرسل "resend" لإعادة إرسال الرمز.',
    dk: 'Indtast den 6-cifrede bekræftelseskode, der blev sendt til din email.\n\nSend "resend" for at få en ny kode.',
    en: 'Please enter the 6-digit verification code sent to your email.\n\nSend "resend" to get a new code.',
  },
  emailVerified: {
    ar: (name: string) => `✅ تم تأكيد البريد الإلكتروني! مرحباً ${name}.\n\nيمكنك الآن حجز تكسي. أخبرني من أين وإلى أين تريد.`,
    dk: (name: string) => `✅ Email bekræftet! Velkommen ${name}.\n\nDu kan nu bestille en taxa. Fortæl mig hvorfra og hvortil du skal.`,
    en: (name: string) => `✅ Email verified! Welcome ${name}.\n\nYou can now book a taxi. Tell me where you want to go.`,
  },
  regSuccess: {
    ar: (email: string) => `✅ تم التسجيل! تم إرسال بريد إلى ${email} يحتوي على:\n• رمز تحقق من 6 أرقام لتأكيد بريدك\n• رابط لتعيين كلمة المرور\n\nالرجاء إدخال رمز التحقق المكون من 6 أرقام.`,
    dk: (email: string) => `✅ Registreret! Vi har sendt en mail til ${email} med:\n• En 6-cifret bekræftelseskode\n• Et link til at oprette adgangskode\n\nIndtast den 6-cifrede kode for at bekræfte din email.`,
    en: (email: string) => `✅ Registered! We sent an email to ${email} with:\n• A 6-digit verification code\n• A link to set your password\n\nEnter the 6-digit code to verify your email.`,
  },
  bookingCreating: {
    ar: '⏳ جاري إنشاء الحجز...',
    dk: '⏳ Opretter booking...',
    en: '⏳ Creating booking...',
  },
  bookingCreatingMeter: {
    ar: '⏳ جاري إنشاء الحجز (عداد)...',
    dk: '⏳ Opretter booking (taxameter)...',
    en: '⏳ Creating booking (meter)...',
  },
  bookingCash: (bookingId: number, vtName: string, from: string, to: string, time: string, price: number, lang: 'ar'|'dk'|'en', stop?: string) => {
    const cancelNote = lang === 'ar'
      ? '\n\n⏱️ يمكنك إلغاء الحجز خلال 3 دقائق بإرسال "cancel".'
      : lang === 'dk'
        ? '\n\n⏱️ Du kan annullere bookingen inden for 3 minutter ved at sende "cancel".'
        : '\n\n⏱️ You can cancel this booking within 3 minutes by sending "cancel".';
    const stopLine = stop ? (lang === 'ar' ? `\n🛑 محطة: ${stop}` : lang === 'dk' ? `\n🛑 Stop: ${stop}` : `\n🛑 Stop: ${stop}`) : '';
    if (lang === 'ar') {
      return `✅ تم الحجز!\n\n📋 #${bookingId}\n🚕 ${vtName}\n📍 من: ${from}${stopLine}\n📍 إلى: ${to}\n🕐 ${time}\n💰 السعر التقريبي: ${price} DKK\n💵 الدفع: عداد (كاش)\n\nتم إعلام السائق. شكراً لاختيارك 944 Trafik!${cancelNote}`;
    }
    if (lang === 'dk') {
      return `✅ Bestilt!\n\n📋 #${bookingId}\n🚕 ${vtName}\n📍 Fra: ${from}${stopLine}\n📍 Til: ${to}\n🕐 ${time}\n💰 Ca. pris: ${price} DKK\n💵 BETALING: Taxameter (kontant)\n\nChaufføren er informeret. Tak fordi du valgte 944 Trafik!${cancelNote}`;
    }
    return `✅ Booked!\n\n📋 #${bookingId}\n🚕 ${vtName}\n📍 From: ${from}${stopLine}\n📍 To: ${to}\n🕐 ${time}\n💰 Estimated price: ${price} DKK\n💵 Payment: Meter (cash)\n\nThe driver has been notified. Thank you for choosing 944 Trafik!${cancelNote}`;
  },
  bookingCard: (bookingId: number, vtName: string, from: string, to: string, price: number, paymentUrl: string, lang: 'ar'|'dk'|'en', stop?: string) => {
    const cancelNote = lang === 'ar'
      ? '\n\nيمكنك إلغاء الطلب بإرسال "cancel" قبل إتمام الدفع.'
      : lang === 'dk'
        ? '\n\nDu kan annullere ved at sende "cancel", inden betalingen gennemføres.'
        : '\n\nYou can cancel by sending "cancel" before completing payment.';
    const stopLine = stop ? (lang === 'ar' ? `\n🛑 ${stop}` : lang === 'dk' ? `\n🛑 ${stop}` : `\n🛑 ${stop}`) : '';
    if (lang === 'ar') {
      return `📋 الحجز #${bookingId}\n🚕 ${vtName}\n📍 ${from} → ${to}${stopLine}\n💰 ${price} DKK\n\nللدفع بالبطاقة:\n${paymentUrl}\n\nسيتم تأكيد الحجز بعد إتمام الدفع.${cancelNote}`;
    }
    if (lang === 'dk') {
      return `📋 Booking #${bookingId}\n🚕 ${vtName}\n📍 ${from} → ${to}${stopLine}\n💰 Pris: ${price} DKK\n\nBetal med kort her:\n${paymentUrl}\n\nDin booking bekræftes når betalingen gennemført.${cancelNote}`;
    }
    return `📋 Booking #${bookingId}\n🚕 ${vtName}\n📍 ${from} → ${to}${stopLine}\n💰 Price: ${price} DKK\n\nPay by card:\n${paymentUrl}\n\nYour booking will be confirmed after payment.${cancelNote}`;
  },
  paymentConfirmed: {
    ar: (bookingId: number) => `✅ تم الدفع بنجاح!\n\n📋 الحجز #${bookingId}\nتم تأكيد حجزك وجاري إسناده إلى سائق. شكراً لاختيارك 944 Trafik!`,
    dk: (bookingId: number) => `✅ Betaling gennemført!\n\n📋 Booking #${bookingId}\nDin booking er bekræftet, og en chauffør er ved at blive tildelt. Tak fordi du valgte 944 Trafik!`,
    en: (bookingId: number) => `✅ Payment successful!\n\n📋 Booking #${bookingId}\nYour booking is confirmed and a driver is being assigned. Thank you for choosing 944 Trafik!`,
  },
  cancelSuccess: {
    ar: '✅ تم إلغاء الحجز بنجاح.',
    dk: '✅ Bookingen er annulleret.',
    en: '✅ Booking cancelled successfully.',
  },
  cancelFailed: {
    ar: '❌ فشل إلغاء الحجز. يرجى التواصل مع الدعم.',
    dk: '❌ Kunne ikke annullere bookingen. Kontakt venligst support.',
    en: '❌ Failed to cancel booking. Please contact support.',
  },
  noBookingToCancel: {
    ar: 'لا يوجد حجز نشط للإلغاء.',
    dk: 'Ingen aktiv booking at annullere.',
    en: 'No active booking to cancel.',
  },
  cancelBlockedDriver: {
    ar: '❌ لا يمكن إلغاء الحجز. تم تعيين سائق للرحلة.',
    dk: '❌ Kan ikke annullere. Der er allerede tildelt en chauffør.',
    en: '❌ Cannot cancel. A driver has already been assigned.',
  },
  cancelBlockedScheduled: {
    ar: '❌ لا يمكن إلغاء الرحلة المجدولة قبل موعدها بأقل من 20 دقيقة مع وجود سائق.',
    dk: '❌ Kan ikke annullere den planlagte tur mindre end 20 minutter før med en tildelt chauffør.',
    en: '❌ Cannot cancel the scheduled ride less than 20 minutes before with an assigned driver.',
  },
  cancelScheduledDriverOk: {
    ar: '✅ تم إلغاء الرحلة. لم يتم تعيين سائق بعد.',
    dk: '✅ Turen er annulleret. Ingen chauffør var tildelt endnu.',
    en: '✅ Ride cancelled. No driver was assigned yet.',
  },
  cancelTooLate: {
    ar: '❌ مرت أكثر من 3 دقائق على قبول السائق للرحلة، لذا لا يمكن إلغاؤها من هنا. يرجى الاتصال بالدعم لإلغاء الرحلة.',
    dk: '❌ Der er gået mere end 3 minutter siden chaufføren accepterede turen, så den kan ikke annulleres her. Kontakt venligst support for at annullere turen.',
    en: '❌ More than 3 minutes have passed since the driver accepted, so it cannot be cancelled here. Please contact support to cancel the ride.',
  },
  noDriverCancellation: {
    ar: (bookingId: number) => `عذراً، نعتذر عن عدم توفر سائق لرحلتك #${bookingId}.\n\nتم إلغاء الرحلة وإرجاع المبلغ المدفوع إلى وسيلة الدفع الأصلية.\n\nيمكنك محاولة الحجز مرة أخرى في أي وقت. نعتذر عن الإزعاج.\n\n944 Trafik`,
    dk: (bookingId: number) => `Vi beklager, men vi kunne ikke finde en chauffør til din tur #${bookingId}.\n\nTuren er annulleret, og det betalte beløb er refunderet til den oprindelige betalingsmetode.\n\nDu er velkommen til at bestille igen når som helst. Vi beklager ulejligheden.\n\n944 Trafik`,
    en: (bookingId: number) => `We apologize, but we could not find a driver for your ride #${bookingId}.\n\nThe ride has been cancelled and the paid amount has been refunded to the original payment method.\n\nYou can try booking again at any time. We apologize for the inconvenience.\n\n944 Trafik`,
  },
  noActiveRideToEdit: {
    ar: 'لا توجد رحلة نشطة حالياً لتعديلها.',
    dk: 'Der er ingen aktiv tur at redigere lige nu.',
    en: 'There is no active ride to edit right now.',
  },
  editDriverAssigned: {
    ar: '❌ لا يمكن تعديل الرحلة بعد تعيين سائق. يرجى الاتصال بالدعم.',
    dk: '❌ Kan ikke ændre turen efter en chauffør er tildelt. Kontakt venligst support.',
    en: '❌ Cannot edit the ride after a driver is assigned. Please contact support.',
  },
  minimumFareNote: {
    ar: (minPrice: number) => `⚠️ تم تطبيق الحد الأدنى للأجرة ${minPrice} DKK لأن السعر المحسوب كان أقل من ذلك.`,
    dk: (minPrice: number) => `⚠️ Minimumsprisen på ${minPrice} DKK er anvendt, da den beregnede pris var lavere.`,
    en: (minPrice: number) => `⚠️ The minimum fare of ${minPrice} DKK has been applied because the calculated price was lower.`,
  },
};

export const RESET_MSG: Record<string, string> = {
  ar: `🔄 تمت إعادة الضبط!

للحجز اضغط زر «🚕 حجز تكسي» أو اكتب «بدي تكسي» لفتح نموذج الحجز.

للأوامر الكاملة أرسل "help".`,
  dk: `🔄 Nulstillet!

Tryk på «🚕 Bestil taxa» eller skriv «taxi» for at åbne bookingformularen.

Send "help" for alle kommandoer.`,
  en: `🔄 Reset!

Tap «🚕 Book a Taxi» or type «taxi» to open the booking form.

Send "help" for all commands.`,
};

export const COMMAND_MENU = {
  body: {
    ar: '🤖 *القائمة الرئيسية*\n\nاختر الأمر الذي تريده من القائمة:',
    dk: '🤖 *Hovedmenu*\n\nVælg den kommando, du ønsker:',
    en: '🤖 *Main Menu*\n\nChoose the command you want:',
  },
  sectionTitle: {
    ar: 'الأوامر المتاحة',
    dk: 'Tilgængelige kommandoer',
    en: 'Available commands',
  },
  rows: {
    ar: [
      { id: 'cmd_book', title: '🚕 حجز تكسي', description: 'افتح نموذج الحجز' },
      { id: 'cmd_online', title: '🌐 الحجز أونلاين', description: 'احجز من الموقع' },
      { id: 'cmd_reset', title: '🔄 البدء من جديد', description: 'ابدأ حجزاً جديداً' },
      { id: 'cmd_rebook', title: '🔁 إعادة حجز رحلة', description: 'أعد طلب رحلة سابقة' },
      { id: 'cmd_edit', title: '✏️ تعديل رحلة', description: 'عدّل عنوان رحلة نشطة' },
      { id: 'cmd_cancel', title: '❌ إلغاء رحلة', description: 'إلغاء حجز نشط' },
      { id: 'cmd_history', title: '📋 سجل الرحلات', description: 'آخر 10 رحلات' },
      { id: 'cmd_favorites', title: '⭐ المفضلة', description: 'عناوينك المحفوظة' },
    ],
    dk: [
      { id: 'cmd_book', title: '🚕 Bestil taxa', description: 'Åbn bookingformularen' },
      { id: 'cmd_online', title: '🌐 Book online', description: 'Book på hjemmesiden' },
      { id: 'cmd_reset', title: '🔄 Start forfra', description: 'Start en ny booking' },
      { id: 'cmd_rebook', title: '🔁 Genbestil tur', description: 'Bestil en tidligere tur igen' },
      { id: 'cmd_edit', title: '✏️ Rediger tur', description: 'Rediger adresse på aktiv tur' },
      { id: 'cmd_cancel', title: '❌ Annuller tur', description: 'Annuller aktiv booking' },
      { id: 'cmd_history', title: '📋 Turehistorik', description: 'Seneste 10 ture' },
      { id: 'cmd_favorites', title: '⭐ Favoritter', description: 'Dine gemte adresser' },
    ],
    en: [
      { id: 'cmd_book', title: '🚕 Book a Taxi', description: 'Open the booking form' },
      { id: 'cmd_online', title: '🌐 Book Online', description: 'Book on the website' },
      { id: 'cmd_reset', title: '🔄 Start Over', description: 'Start a new booking' },
      { id: 'cmd_rebook', title: '🔁 Rebook a Ride', description: 'Reorder a previous ride' },
      { id: 'cmd_edit', title: '✏️ Edit Ride', description: 'Edit address of an active ride' },
      { id: 'cmd_cancel', title: '❌ Cancel Ride', description: 'Cancel an active booking' },
      { id: 'cmd_history', title: '📋 Ride History', description: 'Last 10 rides' },
      { id: 'cmd_favorites', title: '⭐ Favorites', description: 'Your saved addresses' },
    ],
  },
};

export const REBOOK_PROMPT = {
  ar: '🔁 *إعادة حجز رحلة*\n\nالرجاء إرسال رقم الرحلة التي تريد إعادة طلبها.\nمثال: *rebook 123*\n\nلعرض رحلاتك السابقة أرسل /history',
  dk: '🔁 *Genbestil en tur*\n\nSend venligst nummeret på den tur, du vil bestille igen.\nEksempel: *rebook 123*\n\nSend /history for at se dine tidligere ture',
  en: '🔁 *Rebook a Ride*\n\nPlease send the ride number you want to order again.\nExample: *rebook 123*\n\nSend /history to see your past rides',
};

export const CANCEL_BUTTON_LABEL = {
  ar: '❌ إلغاء الرحلة',
  dk: '❌ Annuller tur',
  en: '❌ Cancel ride',
};

export const SUPPORT_CANCEL_HINT = {
  ar: (phone: string) => `لا يمكن الإلغاء من هنا حالياً. لإلغاء الرحلة يرجى الاتصال بالدعم على الرقم: ${phone}`,
  dk: (phone: string) => `Kan ikke annulleres herfra lige nu. Ring venligst til support på ${phone} for at annullere turen.`,
  en: (phone: string) => `Cannot be cancelled from here right now. Please call support at ${phone} to cancel the ride.`,
};

export const HELP_MSG: Record<string, string> = {
  ar: `ℹ️ *قائمة الأوامر المتاحة:*

🚕 *حجز رحلة:*
• اكتب تفاصيل الرحلة مباشرة
  مثال: "من المحطة إلى المطار، فان، الآن، كاش"
• أو أجب على الأسئلة خطوة بخطوة

🔄 *أوامر سريعة:*
• /reset — البدء من جديد
• cancel — إلغاء حجز خلال 3 دقائق
• rebook 123 — إعادة حجز رحلة سابقة
• edit 123 — تعديل عنوان رحلة مجدولة
• /history — آخر 10 رحلات

⭐ *العناوين المحفوظة:*
• /favorites — عرض المحفوظة
• احفظ [اسم] [عنوان] — حفظ عنوان
• حذف [رقم] — حذف عنوان`,
  dk: `ℹ️ *Tilgængelige kommandoer:*

🚕 *Bestil en tur:*
• Skriv dine rejsedetaljer direkte
  Eksempel: "Fra Hovedbanegården til lufthavnen, varevogn, nu, kontant"
• Eller svar på spørgsmålene trin for trin

🔄 *Hurtige kommandoer:*
• /reset — start forfra
• cancel — annuller booking (inden 3 min)
• rebook 123 — genbestil en tidligere tur
• edit 123 — rediger adresse på planlagt tur
• /history — seneste 10 ture

⭐ *Gemte adresser:*
• /favorites — vis gemte adresser
• gem [navn] [adresse] — gem adresse
• slet [nummer] — slet adresse`,
  en: `ℹ️ *Available Commands:*

🚕 *Book a ride:*
• Write your trip details directly
  Example: "From Central Station to Airport, van, now, cash"
• Or answer the questions step by step

🔄 *Quick Commands:*
• /reset — start over
• cancel — cancel booking within 3 min
• rebook 123 — rebook a past ride
• edit 123 — edit address of scheduled ride
• /history — last 10 rides

⭐ *Saved Addresses:*
• /favorites — view saved addresses
• save [label] [address] — save an address
• delete [number] — delete an address`,
};

export const FAV_MSG = {
  listHeader: {
    ar: '⭐ *عناوينك المحفوظة:*\n\n',
    dk: '⭐ *Dine gemte adresser:*\n\n',
    en: '⭐ *Your saved addresses:*\n\n',
  },
  emptyFavs: {
    ar: 'ليس لديك عناوين محفوظة بعد.\n\nلإضافة عنوان: اكتب "احفظ" متبوعاً بالتسمية ثم العنوان.\nمثال: *احفظ البيت Nørregade 12, 3600 Frederikssund*',
    dk: 'Du har ingen gemte adresser endnu.\n\nFor at tilføje en: skriv "gem" efterfulgt af navn og adresse.\nEksempel: *gem hjem Nørregade 12, 3600 Frederikssund*',
    en: 'You have no saved addresses yet.\n\nTo add one: type "save" followed by a label and the address.\nExample: *save home 123 Main St, Copenhagen*',
  },
  favItem: {
    ar: (index: number, label: string, address: string) => `*${index}.* ${label}: ${address}\n`,
    dk: (index: number, label: string, address: string) => `*${index}.* ${label}: ${address}\n`,
    en: (index: number, label: string, address: string) => `*${index}.* ${label}: ${address}\n`,
  },
  favSaved: {
    ar: (label: string, address: string) => `✅ تم حفظ *${label}*: ${address}`,
    dk: (label: string, address: string) => `✅ *${label}* gemt: ${address}`,
    en: (label: string, address: string) => `✅ *${label}* saved: ${address}`,
  },
  favDeleted: {
    ar: (label: string) => `🗑️ تم حذف *${label}* من المفضلة.`,
    dk: (label: string) => `🗑️ *${label}* slettet fra favoritter.`,
    en: (label: string) => `🗑️ *${label}* removed from favorites.`,
  },
  favNotFound: {
    ar: '❌ الرقم غير صحيح. استخدم /favorites لعرض القائمة.',
    dk: '❌ Ugyldigt nummer. Brug /favorites for at se listen.',
    en: '❌ Invalid number. Use /favorites to see the list.',
  },
  favMaxReached: {
    ar: '❌ وصلت للحد الأقصى (10 عناوين محفوظة). احذف عنواناً أولاً.',
    dk: '❌ Du har nået grænsen (10 gemte adresser). Slet en først.',
    en: '❌ You reached the limit (10 saved addresses). Delete one first.',
  },
  favSaveHint: {
    ar: 'لحفظ عنوان: *احفظ [تسمية] [العنوان]*\nمثال: *احفظ البيت Nørregade 12, 3600 Frederikssund*\n\nلحذف: *حذف [الرقم]*\nمثال: *حذف 2*',
    dk: 'Gem adresse: *gem [navn] [adresse]*\nEksempel: *gem hjem Nørregade 12, 3600*\n\nSlet: *slet [nummer]*\nEksempel: *slet 2*',
    en: 'Save address: *save [label] [address]*\nExample: *save home 123 Main St, Copenhagen*\n\nDelete: *delete [number]*\nExample: *delete 2*',
  },
};

export const HIST_MSG = {
  header: {
    ar: '📋 *آخر 10 رحلات:*\n\n',
    dk: '📋 *Seneste 10 ture:*\n\n',
    en: '📋 *Last 10 rides:*\n\n',
  },
  empty: {
    ar: 'لا توجد رحلات سابقة.',
    dk: 'Ingen tidligere ture.',
    en: 'No previous rides.',
  },
  rideItem: {
    ar: (rideId: number, date: string, from: string, to: string, price: number, status: string) =>
      `*${rideId}.* ${date}\n📍 ${from} → ${to}\n💰 ${price} DKK | 📌 ${status}\n\n`,
    dk: (rideId: number, date: string, from: string, to: string, price: number, status: string) =>
      `*${rideId}.* ${date}\n📍 ${from} → ${to}\n💰 ${price} DKK | 📌 ${status}\n\n`,
    en: (rideId: number, date: string, from: string, to: string, price: number, status: string) =>
      `*${rideId}.* ${date}\n📍 ${from} → ${to}\n💰 ${price} DKK | 📌 ${status}\n\n`,
  },
  rebookHint: {
    ar: '💡 لإعادة حجز رحلة: أرسل *rebook [رقم الرحلة]*',
    dk: '💡 For at genbestille: send *rebook [tur nummer]*',
    en: '💡 To rebook a ride: send *rebook [ride number]*',
  },
  statusLabels: {
    COMPLETED: { ar: 'مكتملة', dk: 'Gennemført', en: 'Completed' },
    CANCELLED: { ar: 'ملغاة', dk: 'Annulleret', en: 'Cancelled' },
    PENDING: { ar: 'معلقة', dk: 'Afventer', en: 'Pending' },
    CONFIRMED: { ar: 'مؤكدة', dk: 'Bekræftet', en: 'Confirmed' },
    DISPATCHED: { ar: 'في الطريق', dk: 'På vej', en: 'Dispatched' },
    ONGOING: { ar: 'جارية', dk: 'I gang', en: 'Ongoing' },
  },
};

export const GREETING_WORDS: Record<string, string[]> = {
  ar: ['مرحبا', 'هلا', 'السلام عليكم', 'مراحب', 'اهلا', 'أهلا', 'صباح الخير', 'مساء الخير', 'سلام'],
  dk: ['hej', 'hejsa', 'halløj', 'goddag', 'godmorgen', 'godaften', 'davs'],
  en: ['hello', 'hi', 'hey', 'good morning', 'good evening', 'howdy', 'yo', 'sup'],
};

export function isGreeting(text: string): { lang: 'ar' | 'dk' | 'en' } | null {
  const lower = text.toLowerCase().trim();
  for (const lang of ['en', 'ar', 'dk'] as const) {
    for (const word of GREETING_WORDS[lang]) {
      if (lower === word.toLowerCase() || lower.startsWith(word.toLowerCase() + ' ')) {
        return { lang };
      }
    }
  }
  return null;
}
