// =============================================================================
// wa-meter-handlers.ts — معالجات WhatsApp الخاصة بتأكيد/اعتراض سعر العداد
// -----------------------------------------------------------------------------
// مفصولة عن مسار الويب هوك لتكون المسار الفعلي القابل للاختبار مباشرة:
//   - handleMeterConfirmation: أزرار meter_yes / meter_no.
//   - handleMeterDisputeInput: إدخال العميل للمبلغ بعد الاعتراض.
// كل التعديلات على حالة السعر تمر عبر دوال القرار المركزية في
// ride-settlement (قرار ذري واحد + منع الردود المتأخرة من فتح قضايا مغلقة).
// =============================================================================

import { prisma } from '@/lib/db';
import { sendWAText } from '@/lib/wa-client';
import { getUserSession, touchSession, createSession } from '@/lib/wa-sessions';
import { resolveWaUser } from '@/lib/wa-flow-guards';
import { logWAError } from '@/lib/wa-logger';
import { sendEmail } from '@/lib/email';
import { sendRatingButtons } from '@/lib/wa-rating';
import { applyMeterApproval, applyMeterDispute, recordCustomerPriceOnDispute } from '@/lib/ride-settlement';

type WaLang = 'ar' | 'dk' | 'en';

const sendWA = (to: string, text: string) => sendWAText(to, text);

/**
 * تحليل صارم للمبالغ القادمة من WhatsApp:
 *   - يقبل الصيغة الدنماركية "350,50" وصيغة النقطة "350.50".
 *   - يرفض النصوص غير الرقمية ("350abc") والقيم السالبة وغير المنطقية.
 *   - حد أقصى منزلتان عشريتان.
 *   - يعيد المبلغ بالـøre (عدد صحيح دقيق) أو null عند الرفض.
 */
export function parseDanishAmountToOre(input: string): number | null {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  // أرقام فقط مع فاصلة أو نقطة عشرية واحدة وبحد أقصى منزلتين
  if (!/^\d{1,9}(?:[.,]\d{1,2})?$/.test(raw)) return null;
  const normalized = raw.replace(',', '.');
  const value = Number(normalized);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value > 1_000_000) return null;
  const ore = Math.round(value * 100);
  if (ore <= 0) return null;
  return ore;
}

export async function findUserByPhone(phone: string) {
  try { return await prisma.user.findFirst({ where: { phone: phone.trim() } }); }
  catch { return null; }
}

/**
 * أزرار meter_yes / meter_no — موافقة/اعتراض العميل على مبلغ العداد.
 * Idempotent: لا يُقبل إلا قرار أول معلق، والتكرار لا يعيد إرسال تأكيد.
 * onCommandList: رد اختياري بعد القرار (قائمة الأوامر) من مسار الويب هوك.
 */
export async function handleMeterConfirmation(
  phone: string,
  rideId: number,
  isYes: boolean,
  onCommandList?: (lang: string) => void
) {
  const s = await getUserSession(phone);
  const lang = (s?.collected?.['_language'] as WaLang) || 'en';

  // حل المستخدم: رقم واتسآب أولاً، ثم معرف الجلسة (العميل قد يسجل من
  // التطبيق برقم مختلف عن رقم الواتسآب — كان الفشل صامتاً ويضيع القرار)
  let user = await findUserByPhone(phone);
  if (!user && s?.userId) {
    try {
      user = await prisma.user.findUnique({ where: { id: s.userId } });
    } catch {}
  }
  if (!user) {
    console.error(`[wa-meter] meter decision aborted — user not resolved for phone ${phone}, ride ${rideId}`);
    await sendWA(phone, lang === 'ar' ? '❌ لم نتمكن من ربط هذه الرحلة بحسابك. يرجى فتح التطبيق أو التواصل مع الدعم.' : lang === 'dk' ? '❌ Vi kunne ikke knytte denne tur til din konto. Åbn venligst appen eller kontakt support.' : '❌ We could not link this ride to your account. Please open the app or contact support.');
    return;
  }

  const ride = await (prisma as any).ride.findUnique({
    where: { id: rideId },
    select: { id: true, userId: true, meterPriceDriver: true, meterPriceStatus: true, status: true, price: true, driverId: true },
  });
  if (!ride || ride.userId !== user.id) return;

  const driverPrice = ride.meterPriceDriver || 0;

  if (!driverPrice || ride.meterPriceStatus !== 'PENDING') {
    await sendWA(phone, lang === 'ar' ? 'لا يوجد سعر عداد معلّق للتأكيد.' : lang === 'dk' ? 'Ingen afventende taxameterpris at bekræfte.' : 'No pending meter price to confirm.');
    return;
  }

  if (isYes) {
    const approval = await applyMeterApproval(rideId);
    if (!approval.ok) {
      const alreadyDecided = approval.reason === 'decision_already_made';
      await sendWA(phone, alreadyDecided
        ? (lang === 'ar' ? 'ℹ️ تم حسم هذا السعر مسبقاً.' : lang === 'dk' ? 'ℹ️ Denne pris er allerede afgjort.' : 'ℹ️ This price has already been decided.')
        : (lang === 'ar' ? 'لا يوجد سعر عداد معلّق للتأكيد.' : lang === 'dk' ? 'Ingen afventende taxameterpris at bekræfte.' : 'No pending meter price to confirm.'));
      return;
    }

    await sendWA(phone, lang === 'ar' ? `✅ تم تأكيد السعر: ${driverPrice} DKK. شكراً لأمانتك!` : lang === 'dk' ? `✅ Pris bekræftet: ${driverPrice} DKK. Tak for din ærlighed!` : `✅ Price confirmed: ${driverPrice} DKK. Thank you for your honesty!`);
    sendRatingButtons(phone, rideId).catch(() => {});
    onCommandList?.(lang);
  } else {
    const dispute = await applyMeterDispute(rideId);
    if (!dispute.ok) {
      const alreadyDecided = dispute.reason === 'decision_already_made';
      await sendWA(phone, alreadyDecided
        ? (lang === 'ar' ? 'ℹ️ تم حسم هذا السعر مسبقاً.' : lang === 'dk' ? 'ℹ️ Denne pris er allerede afgjort.' : 'ℹ️ This price has already been decided.')
        : (lang === 'ar' ? 'لا يوجد سعر عداد معلّق للتأكيد.' : lang === 'dk' ? 'Ingen afventende taxameterpris at bekræfte.' : 'No pending meter price to confirm.'));
      return;
    }

    const sess = s || createSession(phone, { stage: 'booking', userId: user.id, userExists: true, firstName: user.firstName || '' });
    sess.collected['_meterDisputeRideId'] = String(rideId);
    sess.collected['_meterDisputeDriverPrice'] = String(driverPrice);
    touchSession(sess);
    await sendWA(phone, lang === 'ar' ? `❓ السائق أبلغ عن ${driverPrice} DKK. ما هو سعر العداد الفعلي؟ الرجاء إدخال المبلغ الصحيح بالكرون.` : lang === 'dk' ? `❓ Chaufføren oplyste ${driverPrice} DKK. Hvad var den faktiske taxameterpris? Indtast det korrekte beløb i DKK.` : `❓ The driver reported ${driverPrice} DKK. What was the actual meter price? Please enter the correct amount in DKK.`);
  }
}

/**
 * إدخال العميل للمبلغ بعد الاعتراض — عبر الدالة الذرية الموحدة:
 * لا ينجح إذا كانت القضية مغلقة إدارياً، ولا يعدّل بعد الحسم،
 * ولا تُرسل رسالة نجاح عند فشل التسجيل.
 */
export async function handleMeterDisputeInput(phone: string, msg: string): Promise<boolean> {
  const s = await getUserSession(phone);
  if (!s?.collected?.['_meterDisputeRideId']) return false;
  const rideId = parseInt(s.collected['_meterDisputeRideId']);
  const driverPrice = parseInt(s.collected['_meterDisputeDriverPrice'] || '0');
  const lang = (s.collected['_language'] as WaLang) || 'en';

  // تحليل صارم: "350,50" و"350.50" مقبولان — "350abc" والسالب مرفوضان.
  // المبلغ يُحوَّل إلى øre بدقة ثم يُخزَّن بالكرون للعرض.
  const enteredOre = parseDanishAmountToOre(msg);
  if (enteredOre === null) {
    await sendWA(phone, lang === 'ar' ? 'الرجاء إدخال مبلغ صحيح بالكرون (مثل 350 أو 350,50).' : lang === 'dk' ? 'Indtast venligst et gyldigt beløb i DKK (f.eks. 350 eller 350,50).' : 'Please enter a valid amount in DKK (e.g. 350 or 350.50).');
    return true;
  }
  const entered = enteredOre / 100;

  // الربط بصاحب الحجز والقضية الصحيحة — رقم الواتسآب أولاً ثم جلسة العميل
  // (العميل قد يسجل من التطبيق برقم مختلف عن رقم الواتسآب)
  const user = await resolveWaUser(prisma, phone, s.userId);
  if (!user) {
    delete s.collected['_meterDisputeRideId'];
    delete s.collected['_meterDisputeDriverPrice'];
    touchSession(s);
    await sendWA(phone, lang === 'ar' ? '❌ هذه الرحلة غير مرتبطة بحسابك.' : lang === 'dk' ? '❌ Denne tur er ikke knyttet til din konto.' : '❌ This ride is not linked to your account.');
    return true;
  }

  // العملية الذرية الموحدة (مصدر حقيقة واحد) — النتيجة تُفحص قبل أي نجاح
  const record = await recordCustomerPriceOnDispute(rideId, entered, user.id);

  if (!record.ok) {
    delete s.collected['_meterDisputeRideId'];
    delete s.collected['_meterDisputeDriverPrice'];
    touchSession(s);
    await sendWA(phone, lang === 'ar' ? 'ℹ️ تمت مراجعة هذه القضية وإغلاقها إدارياً بالفعل — لا حاجة لمبلغ إضافي. شكراً لك.' : lang === 'dk' ? 'ℹ️ Denne sag er allerede blevet gennemgået og lukket administrativt — intet yderligere beløb nødvendigt. Tak.' : 'ℹ️ This case has already been reviewed and closed administratively — no further amount is needed. Thank you.');
    return true;
  }

  // بريد الإدارة + إشعار اللوحة (إشعاري — فشله لا يلغي التسجيل)
  try {
    const admins = await prisma.user.findMany({
      where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] }, emailVerified: true },
      select: { id: true, email: true },
    });
    const { createNotification } = await import('@/lib/notification-service');
    for (const admin of admins) {
      createNotification(admin.id, {
        type: 'complaint',
        title: `Meter price dispute - Ride #${rideId}`,
        body: `Driver: ${driverPrice} DKK, Rider: ${entered} DKK, Difference: ${Math.abs(driverPrice - entered)} DKK`,
      }).catch(() => {});
    }
    const adminEmails = admins.map(a => a.email).filter(Boolean);
    if (adminEmails.length > 0) {
      await Promise.all(adminEmails.map(email =>
        sendEmail(email,
          `URGENT: Meter Price Dispute - Ride #${rideId}`,
          `<h2>Meter Price Dispute</h2>
          <p><strong>Ride #${rideId}</strong></p>
          <p><strong>Driver reported:</strong> ${driverPrice} DKK</p>
          <p><strong>Rider reported:</strong> ${entered} DKK</p>
          <p><strong>Difference:</strong> ${Math.abs(driverPrice - entered)} DKK</p>
          <p><strong>Status:</strong> DISPUTED - Requires investigation</p>
          <p>This may be an attempted overcharge. Please review immediately.</p>`).catch(() => {})
      ));
    }
  } catch (e) {
    logWAError('meter_dispute_admin_email_failed', e);
  }

  delete s.collected['_meterDisputeRideId'];
  delete s.collected['_meterDisputeDriverPrice'];
  touchSession(s);

  await sendWA(phone, lang === 'ar' ? `تم تسجيل السعر ${entered} DKK. سيقوم فريقنا بالتحقيق والتواصل معك عند الحاجة. شكراً لك.` : lang === 'dk' ? `Noteret. Prisen er registreret som ${entered} DKK. Vores team vil undersøge sagen og kontakte dig om nødvendigt. Tak.` : `Noted. The price has been recorded as ${entered} DKK. Our team will investigate and contact you if needed. Thank you.`);
  sendRatingButtons(phone, rideId).catch(() => {});
  return true;
}
