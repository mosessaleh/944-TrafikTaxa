import { prisma } from '@/lib/db';
import { sendWAText, sendWATemplate } from '@/lib/wa-client';
import { logWAError } from '@/lib/wa-logger';
import { resetSession, getUserSession } from '@/lib/wa-sessions';

type Lang = 'ar' | 'dk' | 'en';

async function getLang(phone: string): Promise<Lang> {
  const s = await getUserSession(phone);
  const lang = s?.collected?.['_language'];
  if (lang === 'ar' || lang === 'dk' || lang === 'en') return lang;
  return 'en';
}

async function sendTemplateOrText(
  phone: string,
  templateName: string,
  params: string[],
  fallbackText: string,
): Promise<void> {
  const sent = await sendWATemplate(phone, templateName, 'en', params);
  if (!sent) {
    await sendWAText(phone, fallbackText);
  }
}

/**
 * Notify customer that they've been picked up
 */
export async function notifyCustomerPickedUp(rideId: number) {
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      select: {
        id: true,
        dropoffAddress: true,
        user: { select: { phone: true, firstName: true } },
      },
    });

    if (!ride?.user?.phone) return;

    const lang = await getLang(ride.user.phone);

    const msg = lang === 'ar'
      ? `✅ *تم اصطحابك!*\n\n📋 رقم الرحلة: #${ride.id}\n📍 الوجهة: ${ride.dropoffAddress}\n\nاستمتع برحلتك! 🚕`
      : lang === 'dk'
        ? `✅ *Du er blevet hentet!*\n\n📋 Tur #${ride.id}\n📍 Destination: ${ride.dropoffAddress}\n\nGod tur! 🚕`
        : `✅ *You've been picked up!*\n\n📋 Ride #${ride.id}\n📍 Heading to: ${ride.dropoffAddress}\n\nEnjoy your ride! 🚕`;

    await sendTemplateOrText(ride.user.phone, 'ride_picked_up', [
      String(ride.id),
      ride.dropoffAddress,
    ], msg);
  } catch (e) {
    logWAError('[WA Notify] Picked up error:', e);
  }
}

/**
 * Notify customer that ride is completed + send receipt link
 */
export async function notifyCustomerCompleted(rideId: number, invoiceId: number) {
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      select: {
        id: true,
        price: true,
        paymentMethod: true,
        user: { select: { phone: true, firstName: true, email: true } },
      },
    });

    if (!ride?.user?.phone) return;

    const lang = await getLang(ride.user.phone);
    const baseUrl = process.env.PUBLIC_BASE_URL || process.env.NEXTAUTH_URL || 'http://localhost:3000';
    const invoiceLink = `${baseUrl}/invoice/${invoiceId}`;

    const priceDisplay = Number(ride.price).toFixed(2);
    const paymentLabel = lang === 'ar'
      ? (ride.paymentMethod === 'meter' ? 'كاش (عداد)' : 'بطاقة')
      : lang === 'dk'
        ? (ride.paymentMethod === 'meter' ? 'Kontant (taxameter)' : 'Kort')
        : (ride.paymentMethod === 'meter' ? 'Cash (meter)' : 'Card');

    const msg = lang === 'ar'
      ? `🏁 *اكتملت الرحلة!*\n\n📋 رقم الرحلة: #${ride.id}\n💰 السعر: ${priceDisplay} DKK\n💵 الدفع: ${paymentLabel}\n\n🧾 *الفاتورة:* ${invoiceLink}\n\nشكراً لاختيارك 944 ترافيك! 🚕`
      : lang === 'dk'
        ? `🏁 *Turen er gennemført!*\n\n📋 Tur #${ride.id}\n💰 Pris: ${priceDisplay} DKK\n💵 Betaling: ${paymentLabel}\n\n🧾 *Kvittering:* ${invoiceLink}\n\nTak fordi du valgte 944 Trafik! 🚕`
        : `🏁 *Ride completed!*\n\n📋 Ride #${ride.id}\n💰 Price: ${priceDisplay} DKK\n💵 Payment: ${paymentLabel}\n\n🧾 *Receipt:* ${invoiceLink}\n\nThank you for choosing 944 Trafik! 🚕`;

    await sendTemplateOrText(ride.user.phone, 'ride_completed', [
      String(ride.id),
      priceDisplay,
      invoiceLink,
    ], msg);

    // Reset WhatsApp session so customer can start fresh
    try { resetSession(ride.user.phone); } catch {}
  } catch (e) {
    logWAError('[WA Notify] Completed error:', e);
  }
}
