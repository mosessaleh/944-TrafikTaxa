import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { prisma } from '@/lib/db';
import { hashPassword, signToken } from '@/lib/auth';
import { processMessage } from '@/lib/whatsapp-ai';
import { createWhatsAppPaymentSession } from '@/lib/stripe';
import { sendWAText, sendWAButtons, sendWATemplate, sendWAList, sendWAFlow, sendWAUrlButton, sendWALocationRequest } from '@/lib/wa-client';

const sendWA = (to: string, text: string) => sendWAText(to, text);
import type { AIResponse } from '@/lib/whatsapp-ai';
import type { BotSession } from '@/lib/wa-sessions';
import { getUserSession, touchSession, resetSession, createSession } from '@/lib/wa-sessions';
import { getAvailablePaymentMethodsForUser } from '@/lib/payment-methods';
import { detectLanguage, MSG, RESET_MSG, HELP_MSG, isGreeting, FAV_MSG, HIST_MSG, COMMAND_MENU, REBOOK_PROMPT, CANCEL_BUTTON_LABEL, SUPPORT_CANCEL_HINT } from '@/lib/wa-messages';
import { logWAError, logWAWarning } from '@/lib/wa-logger';
import { sendEmail } from '@/lib/email';
import { safeEstimateDistance, safeEstimateDistanceFinal } from '@/lib/geocode-safe';
import { signPriceQuote, verifyPriceQuote, normalizeAddressForMatch } from '@/lib/price-lock';
import { handleRatingClick, handleRatingComplaintInput, handleComplaintConfirm, sendRatingButtons } from '@/lib/wa-rating';
import { computePrice, computePriceWithDetails } from '@/lib/price';
import { trackRegistrationCompleted, trackBookingCreated, trackBookingFailed } from '@/lib/wa-analytics';
import { limitOrThrow } from '@/lib/rate-limit';
import { getInternalApiKey } from '@/lib/internal-api';
import { applyCancellationPayment } from '@/lib/payment-processor';
import { claimRideCancellation, releaseDriverAndRequeueQueuedRide, resolveCancellationFeeDkk } from '@/lib/ride-cancellation';
import { normalizeLang } from '@/lib/lang';
import { emailVerifyCode } from '@/lib/customer-i18n';
import { releaseOfferLock } from '@/lib/location-flush';
import { findUserByPhone, handleMeterConfirmation, handleMeterDisputeInput } from '@/lib/wa-meter-handlers';

// Idempotency guard: Meta may redeliver the same message. Track processed
// message ids durably (Redis 24h + in-memory fallback) to avoid
// double-processing (double booking/charge) — حتى بعد إعادة تشغيل الخادم.
import waReplayGuard from '@/lib/wa-replay-guard';
import {
  selectRidesToCancel,
  canConfirmRideEdit,
  resolveWaUser,
  needsScheduledTimePrompt,
  isPaymentMethodAvailable,
} from '@/lib/wa-flow-guards';

async function isDuplicateMessageId(msgId?: string): Promise<boolean> {
  if (!msgId) return false;
  return waReplayGuard.checkAndMark(msgId);
}

const NEW_USER_PROMPT: Record<'ar' | 'dk' | 'en', string> = {
  ar: '🚕 مرحباً بك في 944 ترافيك!\n\nيلزم التسجيل أولاً قبل الحجز.\nما هو اسمك الكامل؟ (الاسم الأول واسم العائلة)',
  dk: '🚕 Velkommen til 944 Trafik!\n\nRegistrering er påkrævet før booking.\nHvad er dit fulde navn? (fornavn og efternavn)',
  en: '🚕 Welcome to 944 Trafik!\n\nRegistration is required before booking.\nWhat is your full name? (first and last name)',
};

// ========================
// WhatsApp Flow (booking form)
// ========================

const FLOW_NAME = process.env.WHATSAPP_FLOW_NAME || 'taxi_booking_form';
const FLOW_ID = process.env.WHATSAPP_FLOW_ID || '';
const REG_FLOW_NAME = process.env.WHATSAPP_REG_FLOW_NAME || 'taxi_registration_form';
const REG_FLOW_ID = process.env.WHATSAPP_REG_FLOW_ID || '';

const BOOKING_INTENT_REGEX = /(^|[^\p{L}\p{N}])(taxa|taxi|تكسي|تاكسي|book|booking|bestil|bestille|kør|køre|حجز|احجز|أحجز|احجزي|رحلة|ريد|ride)([^\p{L}\p{N}]|$)/iu;

async function sendBookingFlow(phone: string, lang: WaLang) {
  const bodyText = lang === 'ar'
    ? '🚕 املأ نموذج الحجز: عنوان الالتقاط، الوجهة، وأي محطة على الطريق.'
    : lang === 'dk'
      ? '🚕 Udfyld bookingformularen: afhentning, destination og eventuelt stop.'
      : '🚕 Fill in the booking form: pickup, dropoff, and any stop on the way.';
  const headerText = lang === 'ar' ? 'حجز تكسي' : lang === 'dk' ? 'Taxa booking' : 'Taxi Booking';
  const ctaText = lang === 'ar' ? 'احجز الآن' : lang === 'dk' ? 'Bestil nu' : 'Book now';

  // Pre-fill the passenger name with the customer's full name (editable in the form)
  let data: Record<string, string> | undefined;
  try {
    const u = await findUserByPhone(phone);
    if (u) {
      const full = `${u.firstName || ''} ${u.lastName || ''}`.trim();
      if (full) data = { passenger_name: full };
    }
  } catch {}

  await sendWAFlow(phone, FLOW_NAME, bodyText, {
    flowId: FLOW_ID || undefined,
    headerText,
    ctaText,
    screenId: 'BOOKING',
    data,
  });
}

async function sendWARegistrationFlow(phone: string, lang: WaLang) {
  const bodyText = lang === 'ar'
    ? '📝 يرجى تعبئة نموذج التسجيل لإنشاء حسابك قبل الحجز.'
    : lang === 'dk'
      ? '📝 Udfyld venligst registreringsformularen for at oprette din konto.'
      : '📝 Please fill in the registration form to create your account.';
  const headerText = lang === 'ar' ? 'التسجيل' : lang === 'dk' ? 'Registrering' : 'Registration';
  const ctaText = lang === 'ar' ? 'سجّل الآن' : lang === 'dk' ? 'Registrer' : 'Register';
  await sendWAFlow(phone, REG_FLOW_NAME, bodyText, {
    flowId: REG_FLOW_ID || undefined,
    headerText,
    ctaText,
    screenId: 'REGISTRATION',
  });
}

// ========================

function verifyWhatsAppSignature(body: string, signatureHeader: string): boolean {
  const secret = process.env.WHATSAPP_WEBHOOK_SECRET;
  if (!secret) {
    logWAError('webhook_secret_not_configured', new Error('WHATSAPP_WEBHOOK_SECRET missing'));
    return false;
  }
  const expected = 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(body, 'utf-8')
    .digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
  } catch {
    return false;
  }
}

// ========================
// Date Parser for Advanced Scheduling
// ========================

const DAY_NAMES: Record<string, number> = {
  sunday: 0, søndag: 0, søn: 0, الأحد: 0,
  monday: 1, mandag: 1, man: 1, الاثنين: 1, الإثنين: 1,
  tuesday: 2, tirsdag: 2, tir: 2, الثلاثاء: 2,
  wednesday: 3, onsdag: 3, ons: 3, الأربعاء: 3, الاربعاء: 3,
  thursday: 4, torsdag: 4, tor: 4, الخميس: 4,
  friday: 5, fredag: 5, fre: 5, الجمعة: 5,
  saturday: 6, lørdag: 6, lør: 6, السبت: 6,
};

function parseRelativeDate(rawText: string): Date | null {
  const text = rawText.toLowerCase().trim();
  const now = new Date();
  let target = new Date(now);

  // Extract time (HH:MM or H am/pm)
  let hour = (now.getHours() + 1) % 24; // default: +1 hour
  let minute = 0;
  const timeMatch24 = text.match(/(\d{1,2}):(\d{2})/);
  const timeMatch12 = text.match(/(\d{1,2})\s*(am|pm)/i);

  if (timeMatch24) {
    hour = parseInt(timeMatch24[1]);
    minute = parseInt(timeMatch24[2]);
  } else if (timeMatch12) {
    hour = parseInt(timeMatch12[1]);
    if (timeMatch12[2].toLowerCase() === 'pm' && hour < 12) hour += 12;
    if (timeMatch12[2].toLowerCase() === 'am' && hour === 12) hour = 0;
    minute = 0;
  }
  if (hour > 23) hour = 23;

  const MONTH_NAMES: Record<string, number> = {
    jan: 0, january: 0, januar: 0,
    feb: 1, february: 1, februar: 1,
    mar: 2, march: 2, marts: 2,
    apr: 3, april: 3,
    may: 4, maj: 4,
    jun: 5, june: 5, juni: 5,
    jul: 6, july: 6, juli: 6,
    aug: 7, august: 7,
    sep: 8, september: 8,
    okt: 9, oct: 9, october: 9, oktober: 9,
    nov: 10, november: 10,
    dec: 11, december: 11,
  };

  const isTomorrow = /(^|\s)(tomorrow|imorgen|i morgen|بكرا|بكره|غداً|غدا)(\s|$)/.test(text);
  const isDayAfter = /(^|\s)(day after tomorrow|overmorgen|بعد بكرا|بعد بكره|بعد غد|بعد غداً)(\s|$)/.test(text);

  let dateSet = false;
  if (isTomorrow) {
    target.setDate(now.getDate() + 1);
    dateSet = true;
  } else if (isDayAfter) {
    target.setDate(now.getDate() + 2);
    dateSet = true;
  }

  // Specific date: "25. juli" / "July 25"
  if (!dateSet) {
    const monthNameMatch = text.match(/(\d{1,2})\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|marts|apr(?:il)?|maj|may|jun(?:e|i)?|jul(?:y|i)?|aug(?:ust)?|sep(?:tember)?|okt|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|januar|februar|april|august|september|oktober|november|december)/i);
    if (monthNameMatch) {
      const d = parseInt(monthNameMatch[1]);
      const mon = MONTH_NAMES[monthNameMatch[2].toLowerCase()];
      if (mon !== undefined && d >= 1 && d <= 31) {
        target.setMonth(mon, d);
        // تاريخ ماضٍ (مثل "25 يوليو" في نوفمبر) → العام القادم،
        // كما في فرع التاريخ الرقمي — وليس +1 يوم خاطئ.
        if (target < now) target.setFullYear(target.getFullYear() + 1);
        dateSet = true;
      }
    }
  }

  // Numeric date: "25/7", "25.7.2026", "25-7"
  if (!dateSet) {
    const numDateMatch = text.match(/(\d{1,2})[\/\-\.]\s*(\d{1,2})(?:[\/\-\.]\s*(\d{2,4}))?/);
    if (numDateMatch) {
      const a = parseInt(numDateMatch[1]);
      const b = parseInt(numDateMatch[2]);
      const y = numDateMatch[3] ? parseInt(numDateMatch[3]) : null;
      if (a >= 1 && a <= 31 && b >= 1 && b <= 12) {
        target.setMonth(b - 1, a);
        if (y) {
          target.setFullYear(y < 100 ? 2000 + y : y);
        } else if (target < now) {
          target.setFullYear(target.getFullYear() + 1);
        }
        dateSet = true;
      }
    }
  }

  // Day names (word-bounded so short forms don't match inside other words)
  if (!dateSet) {
    for (const [name, dayNum] of Object.entries(DAY_NAMES)) {
      if (new RegExp(`(^|\\s)${name}(\\s|$)`).test(text)) {
        const currentDay = now.getDay();
        let daysUntil = dayNum - currentDay;
        if (daysUntil < 0) daysUntil += 7;
        if (daysUntil === 0) daysUntil = 7; // same day = next week
        target.setDate(now.getDate() + daysUntil);
        dateSet = true;
        break;
      }
    }
  }

  target.setHours(hour, minute, 0, 0);

  if (target <= now) {
    target.setDate(target.getDate() + 1);
  }

  return target;
}

function formatDateISO(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
}

// ========================
// Validation (مطابق للخادم)
// ========================

const NAME_REGEX = /^[^\u0600-\u06FF\s\-'\.]+$/u;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateName(value: string): string | null {
  if (!value || value.trim().length < 1) return null;
  if (!NAME_REGEX.test(value.trim())) return 'invalid_chars';
  return null;
}

// ========================
// Users & Registration (مطابق للخادم)
// ========================


type WaLang = 'ar' | 'dk' | 'en';

async function getSupportPhone(): Promise<string> {
  try {
    const s = await prisma.settings.findFirst({ select: { contactPhone: true } });
    if (s?.contactPhone) return String(s.contactPhone);
  } catch {}
  return process.env.CONTACT_PHONE || '26444944';
}

function sendCommandList(phone: string, lang: WaLang) {
  const body = COMMAND_MENU.body[lang] || COMMAND_MENU.body.en;
  const rows = COMMAND_MENU.rows[lang] || COMMAND_MENU.rows.en;
  const sectionTitle = COMMAND_MENU.sectionTitle[lang] || COMMAND_MENU.sectionTitle.en;
  const btn = lang === 'ar' ? '📋 الأوامر' : lang === 'dk' ? '📋 Kommandoer' : '📋 Commands';
  sendWAList(phone, body, [{ title: sectionTitle, rows }], btn).catch(() => {});
}

async function handleCommandClick(phone: string, cmdId: string) {
  const existing = await getUserSession(phone);
  const lang = (existing?.collected?.['_language'] as WaLang) || 'en';

  if (cmdId === 'cmd_book') {
    await sendBookingFlow(phone, lang);
    return;
  }

  if (cmdId === 'cmd_online') {
    const baseUrl = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';
    const url = `${baseUrl}/book`;
    await sendWAUrlButton(
      phone,
      lang === 'ar'
        ? '🌐 للحجز أونلاين عبر موقعنا اضغط الزر أدناه:'
        : lang === 'dk'
          ? '🌐 For at booke online på vores hjemmeside, tryk på knappen nedenfor:'
          : '🌐 To book online on our website, tap the button below:',
      url,
      lang === 'ar' ? 'افتح صفحة الحجز' : lang === 'dk' ? 'Åbn booking' : 'Open booking page',
    );
    return;
  }

  if (cmdId === 'cmd_reset') {
    await resetSession(phone);
    const u = await findUserByPhone(phone);
    const l = (existing?.collected?.['_language'] as WaLang) || 'en';
    if (u) {
      const sess = createSession(phone, { stage: 'booking', userId: u.id, userExists: true, firstName: u.firstName, collected: { _language: l } });
      touchSession(sess);
      await sendWA(phone, HELP_MSG[l]);
      await sendCommandList(phone, l);
    } else {
      touchSession(createSession(phone, { collected: { _language: l } }));
      await sendWARegistrationFlow(phone, l);
    }
    return;
  }

  if (cmdId === 'cmd_rebook') {
    const s = existing || createSession(phone, { stage: 'menu', collected: { _language: lang } });
    s.collected['_awaitingRebookNumber'] = 'true';
    touchSession(s);
    await sendWA(phone, REBOOK_PROMPT[lang]);
    return;
  }

  if (cmdId === 'cmd_edit') {
    await handleEditActiveRide(phone);
    return;
  }

  if (cmdId === 'cmd_cancel') {
    await runCancelFlow(phone, lang, existing);
    return;
  }

  if (cmdId === 'cmd_history') {
    await handleRideHistory(phone, '/history');
    return;
  }

  if (cmdId === 'cmd_favorites') {
    await handleFavoritesList(phone, '/favorites');
    return;
  }

  await sendCommandList(phone, lang);
}

async function doRegister(
  email: string, fname: string, lname: string, phone: string, addr: string, lang?: string
): Promise<{ ok: boolean; uid?: number; error?: string }> {
  const l = lang === 'ar' ? 'ar' : lang === 'dk' ? 'dk' : 'en';
  const msg = {
    // رسالة عامة موحدة (بلا تمييز بين وجود البريد وعدمه) — منع تعداد المستخدمين
    ar: { emailExists: 'إذا كان هذا البريد مسجلاً لدينا فسيصلك رمز التحقق. إذا كان لديك حساب بالفعل، سجّل الدخول بدلاً من ذلك.', failed: 'فشل التسجيل' },
    dk: { emailExists: 'Hvis denne email er registreret, modtager du en bekræftelseskode. Hvis du allerede har en konto, skal du logge ind i stedet.', failed: 'Registrering mislykkedes' },
    en: { emailExists: 'If this email is registered, a verification code will be sent to it. If you already have an account, please log in instead.', failed: 'Registration failed' },
  };
  try {
    const exists = await prisma.user.findUnique({ where: { email: email.trim() } });
    if (exists) return { ok: false, error: msg[l].emailExists };

    const hashed = await hashPassword(crypto.randomBytes(16).toString('hex'));
    const code = String(crypto.randomInt(100000, 1000000));

    const user = await prisma.user.create({
      data: {
        email: email.trim(), firstName: fname.trim(), lastName: lname.trim(),
        phone: phone.trim(), address: addr.trim(), hashedPassword: hashed,
        emailVerifyCode: code, emailVerifyExpires: new Date(Date.now() + 36e5),
        language: l,
      },
    });

    const resetToken = signToken(
      { userId: user.id, type: 'password_reset' },
      { expiresIn: '30m' }
    );
    const resetExp = new Date(Date.now() + 30 * 60 * 1000);

    try {
      await prisma.user.update({
        where: { id: user.id },
        data: { resetToken, resetExpires: resetExp },
      });
    } catch (e) {
      await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
      throw e;
    }

    const baseUrl = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';
    const resetLink = `${baseUrl}/reset?token=${resetToken}`;
    const verifyLink = `${baseUrl}/verify?email=${encodeURIComponent(email.trim())}`;

    // Send the verification + password email in the customer's language.
    const { subject, html } = emailVerifyCode(l, fname.trim(), code, verifyLink, resetLink);
    import('@/lib/email').then(({ sendEmail }) =>
      sendEmail(email.trim(), subject, html).catch(() => {})
    );

    return { ok: true, uid: user.id };
  } catch (e: any) { logWAError('register_failed', e); return { ok: false, error: msg[l].failed }; }
}

// ========================
// Smart Address Resolution
// ========================

interface ResolvedAddress {
  address: string;
  lat: number;
  lon: number;
  source: 'user_profile' | 'favorite' | 'airport' | 'geocoded' | 'fallback';
}

async function geocodeGoogle(address: string): Promise<{ address: string; lat: number; lon: number } | null> {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) return null;

  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&region=dk&key=${apiKey}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const data = await res.json();

    if (data.status === 'ZERO_RESULTS') {
      if (process.env.NODE_ENV !== 'production') console.log(`[geocodeGoogle] ZERO_RESULTS for "${address}" — rejecting`);
      return null;
    }

    if (data.status !== 'OK' || !data.results?.[0]?.geometry?.location) return null;

    const result = data.results[0];

    // REJECT broad location types when user typed a street address
    // partial_match is allowed for landmarks/POIs (stations, hospitals, etc.)
    const types: string[] = result.types || [];
    const isBroadType = types.every((t: string) =>
      ['locality','administrative_area_level_1','administrative_area_level_2','administrative_area_level_3',
       'country','political','colloquial_area','postal_code'].includes(t));
    const isPrecise = types.includes('street_address') || types.includes('premise') || types.includes('route');
    const queryLower = address.toLowerCase();
    const hasStreetIndicators = /\b(vej|gade|stræde|alle|boulevard|plads|torv|road|street|avenue|lane|drive|court|way|close|park|plaats|شا|شارع|طريق|ساحة|weg|steeg|gracht|kade|singel|laan|hof|pad|dreef)\b/i.test(queryLower);
    const hasNumber = /\b\d{1,4}\b/.test(queryLower);

    if (isBroadType && !isPrecise && (hasStreetIndicators || hasNumber)) {
      if (process.env.NODE_ENV !== 'production') console.log(`[geocodeGoogle] Rejected broad match: "${address}" → "${result.formatted_address}" (types: ${types.join(',')})`);
      return null;
    }

    // REJECT if location_type is not precise enough for street addresses
    const locType = result.geometry?.location_type;
    if ((hasStreetIndicators || hasNumber) && locType && locType !== 'ROOFTOP' && locType !== 'RANGE_INTERPOLATED') {
        if (process.env.NODE_ENV !== 'production') console.log(`[geocodeGoogle] Rejected imprecise location_type: "${address}" (${locType})`);
      return null;
    }

    return {
      address: result.formatted_address || address,
      lat: result.geometry.location.lat,
      lon: result.geometry.location.lng,
    };
  } catch { return null; }
}

async function geocodeNominatim(address: string): Promise<{ address: string; lat: number; lon: number } | null> {
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(address)}&limit=1`;
    const res = await fetch(url, {
      headers: { 'Accept': 'application/json', 'User-Agent': '944-trafik-whatsapp' },
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    if (data?.[0]) {
      const result = data[0];
      const osmType = result.type || '';
      const displayName = (result.display_name || '').toLowerCase();
      const queryLower = address.toLowerCase();

      // Validate match quality
      const broadTypes = ['administrative', 'city', 'town', 'municipality', 'county', 'postcode', 'boundary', 'postal_code'];
      const isBroadResult = broadTypes.includes(osmType);
      const hasStreetTerms = /\b(vej|gade|stræde|alle|boulevard|plads|torv|road|street|avenue|lane|drive|court|way|close|park|plaats|شا|شارع|طريق|ساحة|weg|steeg|gracht|kade|singel|laan|hof|pad|dreef|plantsoen)\b/i.test(queryLower);
      const hasNumber = /\b\d{1,4}\b/.test(queryLower);
      const resultHasNumber = /\b\d{1,4}\b/.test(displayName);

      if (isBroadResult && hasStreetTerms) {
        if (process.env.NODE_ENV !== 'production') console.log(`[geocodeNominatim] Rejected broad match: "${address}" → "${displayName}" (${osmType})`);
        return null;
      }
      if (hasNumber && !resultHasNumber && hasStreetTerms) {
        if (process.env.NODE_ENV !== 'production') console.log(`[geocodeNominatim] Rejected missing street number: "${address}" → "${displayName}"`);
        return null;
      }

      return { address: data[0].display_name || address, lat: Number(data[0].lat), lon: Number(data[0].lon) };
    }
    return null;
  } catch { return null; }
}

async function geocodeGooglePlaces(address: string): Promise<{ address: string; lat: number; lon: number } | null> {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) return null;

  try {
    const url = `https://maps.googleapis.com/maps/api/place/findplacefromtext/json?input=${encodeURIComponent(address)}&inputtype=textquery&fields=formatted_address,geometry&region=dk&key=${apiKey}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const data = await res.json();

    if (data.status === 'OK' && data.candidates?.[0]) {
      const candidate = data.candidates[0];
      if (candidate.formatted_address && candidate.geometry?.location) {
        if (process.env.NODE_ENV !== 'production') console.log(`[geocodeGooglePlaces] Found: "${address}" → "${candidate.formatted_address}"`);
        return {
          address: candidate.formatted_address,
          lat: candidate.geometry.location.lat,
          lon: candidate.geometry.location.lng,
        };
      }
    }
    return null;
  } catch { return null; }
}

function isLandmarkAddress(address: string): boolean {
  if (/^(none|no|nej|skip|لا|رفض|بدون|بدون محطة|بدون توقف|ingen|ingen stop|ingen mellemstop)$/i.test(address.trim())) return false;

  const hasNumber = /\b\d{1,4}\b/.test(address);
  if (hasNumber) return false;

  const hasStreetTerm = /\b(vej|gade|stræde|alle|boulevard|plads|torv|road|street|avenue|lane|drive|court|way|close|park|plaats|شا|شارع|طريق|ساحة|weg|steeg|gracht|kade|singel|laan|hof|pad|dreef)\b/i.test(address);
  if (hasStreetTerm) return false;

  return true;
}

async function reverseGeocode(lat: number, lon: number): Promise<string | null> {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) return null;
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lon}&region=dk&key=${apiKey}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const data = await res.json();
    if (data.status === 'OK' && data.results?.[0]?.formatted_address) {
      return data.results[0].formatted_address;
    }
    return null;
  } catch { return null; }
}

// ========================
// ========================
// Confirm booking handler (extracted for reuse)
// ========================

async function handleEditRideAddress(phone: string, rideId: number) {
  let s = await getUserSession(phone);
  const lang = (s?.collected?.['_language'] as 'ar' | 'dk' | 'en') || 'en';
  if (!s) {
    s = createSession(phone, { stage: 'booking', userId: null, userExists: false, firstName: '', collected: { _language: lang } });
    touchSession(s);
  }
  const user = await resolveWaUser(prisma as any, phone, s.userId);
  if (!user) { await sendWA(phone, 'Not registered.'); return; }

  const ride = await (prisma as any).ride.findUnique({
    where: { id: rideId },
    select: { id: true, userId: true, driverId: true, status: true, pickupTime: true, pickupAddress: true, dropoffAddress: true, stopAddress: true, scheduled: true, price: true, vehicleTypeId: true, startLatLon: true, endLatLon: true },
  });
  if (!ride) {
    await sendWA(phone, lang === 'ar' ? '❌ الحجز غير موجود.' : lang === 'dk' ? '❌ Bookingen findes ikke.' : '❌ Ride not found.');
    return;
  }
  if (ride.userId !== user.id) {
    await sendWA(phone, lang === 'ar' ? '❌ هذا الحجز ليس لك.' : lang === 'dk' ? '❌ Denne booking er ikke din.' : '❌ This is not your ride.');
    return;
  }
  if (ride.driverId) {
    await sendWA(phone, lang === 'ar' ? '❌ لا يمكن تعديل عنوان الرحلة بعد تعيين سائق.' : lang === 'dk' ? '❌ Kan ikke ændre adresse efter en chauffør er tildelt.' : '❌ Cannot change address after a driver is assigned.');
    return;
  }
  if (!['CONFIRMED', 'PENDING'].includes(ride.status)) {
    await sendWA(phone, lang === 'ar' ? '❌ لا يمكن تعديل الرحلة في حالتها الحالية.' : lang === 'dk' ? '❌ Kan ikke ændre bookingen i dens nuværende tilstand.' : '❌ Cannot modify this ride in its current status.');
    return;
  }
  const minutesToPickup = (new Date(ride.pickupTime).getTime() - Date.now()) / 60000;
  if (minutesToPickup < 60) {
    await sendWA(phone, lang === 'ar' ? '❌ لا يمكن تعديل الرحلة قبل أقل من ساعة من موعد الانطلاق.' : lang === 'dk' ? '❌ Kan ikke ændre bookingen mindre end en time før afhentning.' : '❌ Cannot modify the ride less than 1 hour before pickup.');
    return;
  }

  // Ask which address to change
  s.collected['_editRideId'] = String(rideId);
  s.collected['_editOriginalPickup'] = ride.pickupAddress;
  s.collected['_editOriginalDropoff'] = ride.dropoffAddress;
  s.collected['_editOriginalStop'] = ride.stopAddress || '';
  s.stage = 'booking';
  s.collected['_awaitingEditChoice'] = 'true';
  touchSession(s);

  const buttons: { id: string; title: string }[] = lang === 'ar'
    ? [{ id: 'edit_pickup', title: '📍 الانطلاق' }, { id: 'edit_dropoff', title: '🏁 الوصول' }, { id: 'edit_stop', title: '🛑 المحطة' }]
    : lang === 'dk'
      ? [{ id: 'edit_pickup', title: '📍 Afhentning' }, { id: 'edit_dropoff', title: '🏁 Destination' }, { id: 'edit_stop', title: '🛑 Stop' }]
      : [{ id: 'edit_pickup', title: '📍 Pickup' }, { id: 'edit_dropoff', title: '🏁 Dropoff' }, { id: 'edit_stop', title: '🛑 Stop' }];

  const choiceMsg = lang === 'ar'
    ? `🔄 تعديل الرحلة #${rideId}\n\n📍 من: ${ride.pickupAddress}\n📍 إلى: ${ride.dropoffAddress}${ride.stopAddress ? `\n🛑 محطة: ${ride.stopAddress}` : ''}\n\nأي عنوان تريد تعديله؟`
    : lang === 'dk'
      ? `🔄 Rediger booking #${rideId}\n\n📍 Fra: ${ride.pickupAddress}\n📍 Til: ${ride.dropoffAddress}${ride.stopAddress ? `\n🛑 Stop: ${ride.stopAddress}` : ''}\n\nHvilken adresse vil du ændre?`
      : `🔄 Edit ride #${rideId}\n\n📍 From: ${ride.pickupAddress}\n📍 To: ${ride.dropoffAddress}${ride.stopAddress ? `\n🛑 Stop: ${ride.stopAddress}` : ''}\n\nWhich address would you like to change?`;

  await sendWAButtons(phone, choiceMsg, buttons);
}

async function handleEditActiveRide(phone: string) {
  let s = await getUserSession(phone);
  const lang = (s?.collected?.['_language'] as 'ar' | 'dk' | 'en') || 'en';
  const user = await resolveWaUser(prisma as any, phone, s?.userId);
  if (!user) {
    await sendWA(phone, lang === 'ar' ? '❌ غير مسجل.' : lang === 'dk' ? '❌ Ikke registreret.' : '❌ Not registered.');
    return;
  }
  if (!s) {
    s = createSession(phone, { stage: 'booking', userId: user.id, userExists: true, firstName: user.firstName, collected: { _language: lang } });
    touchSession(s);
  }

  // Active ride = booked but passenger not picked up yet.
  const ride = await (prisma as any).ride.findFirst({
    where: {
      userId: user.id,
      status: { in: ['PENDING', 'CONFIRMED', 'DISPATCHED', 'ONGOING', 'ACCEPTED'] }
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      driverId: true,
      status: true,
      pickupTime: true,
      pickupAddress: true,
      dropoffAddress: true,
      stopAddress: true,
      scheduled: true,
      price: true,
      vehicleTypeId: true
    }
  });

  if (!ride) {
    await sendWA(phone, MSG.noActiveRideToEdit[lang]);
    return;
  }

  if (ride.driverId) {
    await sendWA(phone, MSG.editDriverAssigned[lang]);
    return;
  }

  // Ask which address to change
  s.collected['_editRideId'] = String(ride.id);
  s.collected['_editOriginalPickup'] = ride.pickupAddress;
  s.collected['_editOriginalDropoff'] = ride.dropoffAddress;
  s.collected['_editOriginalStop'] = ride.stopAddress || '';
  s.stage = 'booking';
  s.collected['_awaitingEditChoice'] = 'true';
  touchSession(s);

  const buttons: { id: string; title: string }[] = lang === 'ar'
    ? [{ id: 'edit_pickup', title: '📍 الانطلاق' }, { id: 'edit_dropoff', title: '🏁 الوصول' }, { id: 'edit_stop', title: '🛑 المحطة' }]
    : lang === 'dk'
      ? [{ id: 'edit_pickup', title: '📍 Afhentning' }, { id: 'edit_dropoff', title: '🏁 Destination' }, { id: 'edit_stop', title: '🛑 Stop' }]
      : [{ id: 'edit_pickup', title: '📍 Pickup' }, { id: 'edit_dropoff', title: '🏁 Dropoff' }, { id: 'edit_stop', title: '🛑 Stop' }];

  const choiceMsg = lang === 'ar'
    ? `🔄 تعديل الرحلة #${ride.id}\n\n📍 من: ${ride.pickupAddress}\n📍 إلى: ${ride.dropoffAddress}${ride.stopAddress ? `\n🛑 محطة: ${ride.stopAddress}` : ''}\n\nأي عنوان تريد تعديله؟`
    : lang === 'dk'
      ? `🔄 Rediger booking #${ride.id}\n\n📍 Fra: ${ride.pickupAddress}\n📍 Til: ${ride.dropoffAddress}${ride.stopAddress ? `\n🛑 Stop: ${ride.stopAddress}` : ''}\n\nHvilken adresse vil du ændre?`
      : `🔄 Edit ride #${ride.id}\n\n📍 From: ${ride.pickupAddress}\n📍 To: ${ride.dropoffAddress}${ride.stopAddress ? `\n🛑 Stop: ${ride.stopAddress}` : ''}\n\nWhich address would you like to change?`;

  await sendWAButtons(phone, choiceMsg, buttons);
}

async function handleEditAddressInput(phone: string, msg: string) {
  const s = await getUserSession(phone);
  if (!s || !s.collected['_editRideId']) return false;
  const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
  const rideId = parseInt(s.collected['_editRideId']);
  const editField = s.collected['_editField'];

  if (!editField) return false;

  // User is providing the new address text
  delete s.collected['_editField'];
  touchSession(s);

  // Resolve the new address
  const resolved = await resolveAddress(msg, s.userId, '', s.collected['_sharedLat'], s.collected['_sharedLon']);
  if (!resolved) {
    const errMsg = lang === 'ar' ? '❌ لم يتم العثور على العنوان. الرجاء كتابة العنوان كاملاً مع الرمز البريدي والمدينة.' : lang === 'dk' ? '❌ Adressen blev ikke fundet. Skriv venligst den fulde adresse med postnummer og by.' : '❌ Address not found. Please write the full address with postal code and city.';
    await sendWA(phone, errMsg);
    return true;
  }

  // Get current ride for pricing
  const ride = await (prisma as any).ride.findUnique({
    where: { id: rideId },
    select: { pickupAddress: true, dropoffAddress: true, stopAddress: true, vehicleTypeId: true, pickupTime: true, price: true },
  });
  if (!ride) return true;

  // Build updated addresses for price estimation
  const tempSession: BotSession = {
    ...s,
    collected: {
      ...s.collected,
      pickupAddress: editField === 'pickup' ? resolved.address : ride.pickupAddress,
      dropoffAddress: editField === 'dropoff' ? resolved.address : ride.dropoffAddress,
      stopAddress: editField === 'stop' ? resolved.address : (ride.stopAddress || 'none'),
      vehicleTypeId: String(ride.vehicleTypeId),
      userId: String(s.userId),
    },
  };

  const estimate = await computePriceEstimate(tempSession);
  s.collected['_editNewAddress'] = resolved.address;
  s.collected['_editNewField'] = editField;
  s.collected['_awaitingConfirm'] = 'true';
  touchSession(s);

  let replyText = lang === 'ar'
    ? `📝 العنوان الجديد: ${resolved.address}\n\n📍 من: ${editField === 'pickup' ? resolved.address : ride.pickupAddress}\n📍 إلى: ${editField === 'dropoff' ? resolved.address : ride.dropoffAddress}`
    : lang === 'dk'
      ? `📝 Ny adresse: ${resolved.address}\n\n📍 Fra: ${editField === 'pickup' ? resolved.address : ride.pickupAddress}\n📍 Til: ${editField === 'dropoff' ? resolved.address : ride.dropoffAddress}`
      : `📝 New address: ${resolved.address}\n\n📍 From: ${editField === 'pickup' ? resolved.address : ride.pickupAddress}\n📍 To: ${editField === 'dropoff' ? resolved.address : ride.dropoffAddress}`;

  if (editField === 'stop') {
    replyText += lang === 'ar' ? `\n🛑 محطة: ${resolved.address}` : lang === 'dk' ? `\n🛑 Stop: ${resolved.address}` : `\n🛑 Stop: ${resolved.address}`;
  }

  if (estimate) {
    const priceLine = lang === 'ar'
      ? `\n\n💰 السعر التقديري الجديد: ${estimate.price} DKK (المسافة: ~${Math.round(estimate.distance * 10) / 10} كم)\n(السعر السابق: ${ride.price} DKK)`
      : lang === 'dk'
        ? `\n\n💰 Ny estimeret pris: ${estimate.price} DKK (afstand: ~${Math.round(estimate.distance * 10) / 10} km)\n(Tidligere pris: ${ride.price} DKK)`
        : `\n\n💰 New estimated price: ${estimate.price} DKK (distance: ~${Math.round(estimate.distance * 10) / 10} km)\n(Previous price: ${ride.price} DKK)`;
    replyText += priceLine;
    s.collected['_estimatedPrice'] = String(estimate.price);
    if (estimate.lockToken) {
      s.collected['_priceLockToken'] = estimate.lockToken;
    }
  } else {
    replyText += lang === 'ar'
      ? '\n\n⚠️ تعذر حساب السعر التقديري.'
      : lang === 'dk'
        ? '\n\n⚠️ Kunne ikke beregne estimeret pris.'
        : '\n\n⚠️ Could not calculate estimated price.';
  }

  // Send edit confirmation buttons
  const confirmButtons: { id: string; title: string }[] = lang === 'ar'
    ? [{ id: 'confirm', title: '✅ تأكيد التعديل' }, { id: 'discard', title: '❌ إلغاء' }]
    : lang === 'dk'
      ? [{ id: 'confirm', title: '✅ Bekræft ændring' }, { id: 'discard', title: '❌ Annuller' }]
      : [{ id: 'confirm', title: '✅ Confirm change' }, { id: 'discard', title: '❌ Discard' }];
  await sendWAButtons(phone, replyText, confirmButtons);
  return true;
}

async function handleEditRideConfirm(phone: string) {
  const s = await getUserSession(phone);
  if (!s || !s.collected['_editRideId']) return;
  const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
  const rideId = parseInt(s.collected['_editRideId']);
  const newAddress = s.collected['_editNewAddress'];
  const field = s.collected['_editNewField'];
  const estimatedPrice = s.collected['_estimatedPrice'];

  const cleanupEditState = () => {
    delete s.collected['_editRideId']; delete s.collected['_editNewAddress'];
    delete s.collected['_editNewField']; delete s.collected['_editOriginalPickup'];
    delete s.collected['_editOriginalDropoff']; delete s.collected['_editOriginalStop'];
    delete s.collected['_estimatedPrice'];
    s.stage = 'booking';
    touchSession(s);
  };

  const user = await resolveWaUser(prisma as any, phone, s.userId);
  if (!user) {
    cleanupEditState();
    await sendWA(phone, lang === 'ar' ? '❌ غير مسجل.' : lang === 'dk' ? '❌ Ikke registreret.' : '❌ Not registered.');
    return;
  }

  // إعادة التحقق لحظة التأكيد: نفس شروط بدء التعديل — الحالة قد تكون تغيرت
  // (سائق أُسند، رحلة أُلغيت، أو اقترب موعد الانطلاق) بين اختيار الحقل والتأكيد.
  const ride = await (prisma as any).ride.findUnique({
    where: { id: rideId },
    select: { id: true, userId: true, driverId: true, status: true, pickupTime: true },
  });

  const editCheck = canConfirmRideEdit(ride, user.id, new Date());
  if (!editCheck.ok) {
    cleanupEditState();
    const reasonMsgs: Record<string, string> = {
      NOT_FOUND: lang === 'ar' ? '❌ الحجز غير موجود.' : lang === 'dk' ? '❌ Bookingen findes ikke.' : '❌ Ride not found.',
      NOT_YOURS: lang === 'ar' ? '❌ هذا الحجز ليس لك.' : lang === 'dk' ? '❌ Denne booking er ikke din.' : '❌ This is not your ride.',
      DRIVER_ASSIGNED: lang === 'ar' ? '❌ لا يمكن تعديل عنوان الرحلة بعد تعيين سائق.' : lang === 'dk' ? '❌ Kan ikke ændre adresse efter en chauffør er tildelt.' : '❌ Cannot change address after a driver is assigned.',
      INVALID_STATUS: lang === 'ar' ? '❌ لا يمكن تعديل الرحلة في حالتها الحالية.' : lang === 'dk' ? '❌ Kan ikke ændre bookingen i dens nuværende tilstand.' : '❌ Cannot modify this ride in its current status.',
      TOO_CLOSE_TO_PICKUP: lang === 'ar' ? '❌ لا يمكن تعديل الرحلة قبل أقل من ساعة من موعد الانطلاق.' : lang === 'dk' ? '❌ Kan ikke ændre bookingen mindre end en time før afhentning.' : '❌ Cannot modify the ride less than 1 hour before pickup.',
    };
    await sendWA(phone, reasonMsgs[editCheck.reason || 'INVALID_STATUS']);
    return;
  }

  const updateData: any = {};
  if (field === 'pickup') updateData.pickupAddress = newAddress;
  else if (field === 'dropoff') updateData.dropoffAddress = newAddress;
  else if (field === 'stop') updateData.stopAddress = newAddress;
  if (estimatedPrice) updateData.price = Number(estimatedPrice);

  try {
    await (prisma as any).ride.update({ where: { id: rideId }, data: updateData });
    const successMsg = lang === 'ar' ? '✅ تم تعديل العنوان بنجاح.' : lang === 'dk' ? '✅ Adressen er opdateret.' : '✅ Address updated successfully.';
    await sendWA(phone, successMsg);
  } catch (e) {
    logWAError('edit_ride_confirm_failed', e);
    const errMsg = lang === 'ar' ? '❌ فشل تعديل العنوان.' : lang === 'dk' ? '❌ Kunne ikke opdatere adressen.' : '❌ Failed to update address.';
    await sendWA(phone, errMsg);
  }

  cleanupEditState();
}

async function handleRebook(phone: string, rideId: number) {
  const ride = await (prisma as any).ride.findUnique({
    where: { id: rideId },
    select: { pickupAddress: true, dropoffAddress: true, stopAddress: true, vehicleTypeId: true, paymentMethod: true, userId: true },
  });
  if (!ride) {
    await sendWA(phone, 'Ride not found. Send /reset to start over.');
    return;
  }

  const existing = await getUserSession(phone);
  const lang = (existing?.collected?.['_language'] as 'ar' | 'dk' | 'en') || 'en';

  const user = await resolveWaUser(prisma as any, phone, existing?.userId);
  if (!user || ride.userId !== user.id) {
    await sendWA(phone, '❌ This is not your ride.');
    return;
  }

  const s = createSession(phone, {
    stage: 'booking',
    userId: ride.userId,
    userExists: true,
    collected: {
      _language: lang,
      pickupAddress: ride.pickupAddress,
      dropoffAddress: ride.dropoffAddress,
      stopAddress: ride.stopAddress || 'none',
      vehicleTypeId: String(ride.vehicleTypeId || 1),
    },
  });
  touchSession(s);

  const estimate = await computePriceEstimate(s);
  if (estimate) {
    s.collected['_estimatedPrice'] = String(estimate.price);
    if (estimate.lockToken) {
      s.collected['_priceLockToken'] = estimate.lockToken;
    }
    s.collected['_awaitingConfirm'] = 'true';
    touchSession(s);

    const summaryText = (lang === 'ar'
      ? `📋 إعادة حجز الرحلة #${rideId}\n\n📍 من: ${ride.pickupAddress}\n📍 إلى: ${ride.dropoffAddress}\n🚕 ${estimate.vtName}\n💰 السعر التقديري: ${estimate.price} DKK`
      : lang === 'dk'
        ? `📋 Genbestil tur #${rideId}\n\n📍 Fra: ${ride.pickupAddress}\n📍 Til: ${ride.dropoffAddress}\n🚕 ${estimate.vtName}\n💰 Estimeret pris: ${estimate.price} DKK`
        : `📋 Rebook ride #${rideId}\n\n📍 From: ${ride.pickupAddress}\n📍 To: ${ride.dropoffAddress}\n🚕 ${estimate.vtName}\n💰 Estimated price: ${estimate.price} DKK`)
      + waPriceBreakdown(lang, estimate);

    const buttons = lang === 'ar'
      ? [{ id: 'confirm', title: '✅ تأكيد الحجز' }, { id: 'discard', title: '❌ إلغاء' }]
      : lang === 'dk'
        ? [{ id: 'confirm', title: '✅ Bekræft' }, { id: 'discard', title: '❌ Annuller' }]
        : [{ id: 'confirm', title: '✅ Confirm' }, { id: 'discard', title: '❌ Discard' }];
    await sendWAButtons(phone, summaryText, buttons);
  } else {
    await sendWA(phone, lang === 'ar' ? '❌ تعذر حساب السعر. حاول مرة أخرى.' : lang === 'dk' ? '❌ Kunne ikke beregne pris. Prøv igen.' : '❌ Could not calculate price. Try again.');
  }
}

// ========================
// Favorites handlers
// ========================

const MAX_FAVORITES = 10;

async function handleFavoritesList(phone: string, msg: string) {
  const existing = await getUserSession(phone);
  const lang = (existing?.collected?.['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
  const user = await resolveWaUser(prisma as any, phone, existing?.userId);
  if (!user) { await sendWA(phone, lang === 'ar' ? 'سجل أولاً.' : 'Register first.'); return; }

  try {
    const favs = await prisma.favoriteaddress.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      select: { id: true, label: true, address: true },
    });

    if (favs.length === 0) {
      await sendWA(phone, FAV_MSG.emptyFavs[lang]);
      return;
    }

    let text = FAV_MSG.listHeader[lang];
    for (let i = 0; i < favs.length; i++) {
      text += FAV_MSG.favItem[lang](i + 1, favs[i].label, favs[i].address);
    }
    text += '\n' + FAV_MSG.favSaveHint[lang];
    await sendWA(phone, text);
  } catch (e) {
    logWAError('fav_list_failed', e);
    await sendWA(phone, '❌ Failed to load favorites.');
  }
}

async function handleFavoriteSave(phone: string, label: string, address: string) {
  const existing = await getUserSession(phone);
  const lang = (existing?.collected?.['_language'] as 'ar' | 'dk' | 'en') || 'en';
  const user = await resolveWaUser(prisma as any, phone, existing?.userId);
  if (!user) { await sendWA(phone, lang === 'ar' ? 'سجل أولاً.' : 'Register first.'); return; }

  try {
    const count = await prisma.favoriteaddress.count({ where: { userId: user.id } });
    if (count >= MAX_FAVORITES) {
      await sendWA(phone, FAV_MSG.favMaxReached[lang]);
      return;
    }

    const existingFav = await prisma.favoriteaddress.findFirst({
      where: { userId: user.id, label: label.substring(0, 100) },
    });

    if (existingFav) {
      await prisma.favoriteaddress.update({
        where: { id: existingFav.id },
        data: { address: address.substring(0, 500) },
      });
      await sendWA(phone, FAV_MSG.favSaved[lang](label.substring(0, 100), address.substring(0, 500)));
      return;
    }

    await prisma.favoriteaddress.create({
      data: { userId: user.id, label: label.substring(0, 100), address: address.substring(0, 500) },
    });

    await sendWA(phone, FAV_MSG.favSaved[lang](label.substring(0, 100), address.substring(0, 500)));
  } catch (e) {
    logWAError('fav_save_failed', e);
    await sendWA(phone, '❌ Failed to save favorite.');
  }
}

async function handleFavoriteDelete(phone: string, index: number) {
  const existing = await getUserSession(phone);
  const lang = (existing?.collected?.['_language'] as 'ar' | 'dk' | 'en') || 'en';
  const user = await resolveWaUser(prisma as any, phone, existing?.userId);
  if (!user) { await sendWA(phone, lang === 'ar' ? 'سجل أولاً.' : 'Register first.'); return; }

  try {
    const favs = await prisma.favoriteaddress.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      select: { id: true, label: true },
    });

    if (index < 1 || index > favs.length) {
      await sendWA(phone, FAV_MSG.favNotFound[lang]);
      return;
    }

    const target = favs[index - 1];
    await prisma.favoriteaddress.delete({ where: { id: target.id } });
    await sendWA(phone, FAV_MSG.favDeleted[lang](target.label));
  } catch (e) {
    logWAError('fav_delete_failed', e);
    await sendWA(phone, '❌ Failed to delete favorite.');
  }
}

// ========================
// Ride History handler
// ========================

async function handleRideHistory(phone: string, msg: string) {
  const existing = await getUserSession(phone);
  const lang = (existing?.collected?.['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
  const user = await resolveWaUser(prisma as any, phone, existing?.userId);
  if (!user) { await sendWA(phone, lang === 'ar' ? 'سجل أولاً.' : 'Register first.'); return; }

  try {
    const rides = await (prisma as any).ride.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: {
        id: true, createdAt: true, pickupAddress: true, dropoffAddress: true,
        price: true, status: true, vehicleType: { select: { title: true } },
      },
    });

    if (rides.length === 0) {
      await sendWA(phone, HIST_MSG.empty[lang]);
      return;
    }

    let text = HIST_MSG.header[lang];
    const statusLabels = HIST_MSG.statusLabels as Record<string, Record<string, string>>;
    for (const r of rides) {
      const dateStr = new Date(r.createdAt).toLocaleDateString(
        lang === 'ar' ? 'ar-SA' : lang === 'dk' ? 'da-DK' : 'en-GB',
        { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
      );
      const statusLabel = statusLabels[r.status]?.[lang] || r.status;
      text += HIST_MSG.rideItem[lang](r.id, dateStr, r.pickupAddress || '?', r.dropoffAddress || '?', r.price || 0, statusLabel);
    }
    text += HIST_MSG.rebookHint[lang];
    await sendWA(phone, text);
  } catch (e) {
    logWAError('history_failed', e);
    await sendWA(phone, '❌ Failed to load ride history.');
  }
}

async function fetchPickupEtaMinutes(pickupLat: number, pickupLon: number, vehicleTypeId: number): Promise<number | null> {
  try {
    const base = process.env.INTERNAL_API_BASE_URL || `http://localhost:${process.env.PORT || '3000'}`;
    const res = await fetch(`${base}/api/vehicle-selection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-api-key': getInternalApiKey(),
      },
      body: JSON.stringify({ pickupLat, pickupLon, vehicleTypeId, maxVehicles: 3 }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.ok) return null;
    const eta = Number(data.closestEtaMinutes);
    return Number.isFinite(eta) && eta > 0 ? Math.ceil(eta) : null;
  } catch (e) {
    logWAError('pickup_eta_fetch_failed', e);
    return null;
  }
}

async function sendPickupEtaMessage(s: BotSession, phone: string, lang: 'ar' | 'dk' | 'en'): Promise<boolean> {
  const rawPickup = s.collected.pickupAddress || '';
  if (!rawPickup) return false;

  const uid = s.userId || null;
  let userSavedAddress = '';
  if (uid) {
    try {
      const u = await prisma.user.findUnique({ where: { id: uid }, select: { address: true } });
      if (u) userSavedAddress = u.address || '';
    } catch {}
  }

  const pickupResolved = await resolveAddress(rawPickup, uid, userSavedAddress, s.collected['_sharedLat'], s.collected['_sharedLon']);
  if (!pickupResolved) return false;

  let vid: number | undefined;
  if (s.collected.vehicleTypePreference || s.collected.passengerCount) {
    const result = await resolveVehicleType(s.collected.vehicleTypePreference || '', { passengerCount: s.collected.passengerCount, hasLuggage: s.collected.hasLuggage, luggageCount: s.collected.luggageCount });
    if (result.vt) vid = result.vt.id;
  }
  if (!vid && s.collected.vehicleTypeId) vid = Number(s.collected.vehicleTypeId);
  if (!vid) {
    const defaultVt = await (prisma as any).vehicleType.findFirst({ where: { active: true }, orderBy: { id: 'asc' }, select: { id: true } });
    if (defaultVt) vid = defaultVt.id;
  }
  if (!vid) vid = 1;

  const eta = await fetchPickupEtaMinutes(pickupResolved.lat, pickupResolved.lon, vid);

  if (eta != null) {
    const text = lang === 'ar'
      ? `🚗 أقرب سيارة متاحة ستصل إليك خلال حوالي ${eta} دقيقة.`
      : lang === 'dk'
        ? `🚗 Den nærmeste ledige bil ankommer om cirka ${eta} minutter.`
        : `🚗 The nearest available car will arrive in about ${eta} minutes.`;
    await sendWA(phone, text);
  } else {
    const text = lang === 'ar'
      ? '⚠️ لا توجد سيارات متاحة حالياً بالقرب منك.'
      : lang === 'dk'
        ? '⚠️ Ingen ledige biler i nærheden lige nu.'
        : '⚠️ No available cars nearby right now.';
    await sendWA(phone, text);
  }

  return true;
}

async function computePriceEstimate(s: BotSession): Promise<{ price: number; distance: number; vtName: string; minimumApplied: boolean; originalPrice: number; basePrice: number; trafficSurcharge: number; lockToken: string } | null> {
  const rawPickup = s.collected.pickupAddress || '';
  const rawDropoff = s.collected.dropoffAddress || '';

  if (!rawPickup || !rawDropoff) return null;

  const uid = s.userId!;

  let userSavedAddress = '';
  if (uid) {
    try {
      const u = await prisma.user.findUnique({ where: { id: uid }, select: { address: true } });
      if (u) userSavedAddress = u.address || '';
    } catch {}
  }

  let pickupResolved: ResolvedAddress | null = await resolveAddress(rawPickup, uid, userSavedAddress, s.collected['_sharedLat'], s.collected['_sharedLon']);
  let dropoffResolved: ResolvedAddress | null = await resolveAddress(rawDropoff, uid, userSavedAddress);
  let stopResolved: ResolvedAddress | null = null;
  const rawStop = s.collected.stopAddress;
  if (rawStop && rawStop !== 'none' && rawStop !== 'لا' && rawStop !== 'no') {
    stopResolved = await resolveAddress(rawStop, uid, userSavedAddress);
  }

  // Use the user's requested pickup time (and scheduled flag) so the estimate
  // matches the main website, which prices by actual pickup time (day/night
  // tariff, holidays) and scheduled vs immediate minimums. The pickup time is
  // also passed to Google so traffic is predicted for scheduled rides.
  const isScheduled = !!(s.collected.pickupTimeISO && s.collected.pickupTime !== 'now' && s.collected.pickupTime !== 'الآن' && s.collected.pickupTime !== 'nu');
  let pTime: Date;
  if (s.collected.pickupTimeISO) {
    pTime = new Date(s.collected.pickupTimeISO);
    if (isNaN(pTime.getTime())) pTime = new Date();
  } else {
    pTime = new Date();
  }

  let dist = 0, dur = 0;
  try {
    if (!pickupResolved || !dropoffResolved) {
      console.log('[WA estimate] address resolution failed');
      return null;
    }

    if (stopResolved) {
      const leg1 = await safeEstimateDistanceFinal(
        { address: pickupResolved!.address, lat: pickupResolved!.lat, lon: pickupResolved!.lon },
        { address: stopResolved.address, lat: stopResolved.lat, lon: stopResolved.lon },
        pTime
      );
      const leg2 = await safeEstimateDistanceFinal(
        { address: stopResolved.address, lat: stopResolved.lat, lon: stopResolved.lon },
        { address: dropoffResolved!.address, lat: dropoffResolved!.lat, lon: dropoffResolved!.lon },
        pTime
      );
      dist = leg1.distanceKm + leg2.distanceKm;
      dur = leg1.durationMin + leg2.durationMin;
    } else {
      const r = await safeEstimateDistanceFinal(
        { address: pickupResolved!.address, lat: pickupResolved!.lat, lon: pickupResolved!.lon },
        { address: dropoffResolved!.address, lat: dropoffResolved!.lat, lon: dropoffResolved!.lon },
        pTime
      );
      dist = r.distanceKm;
      dur = r.durationMin;
    }
    console.log('[WA estimate] distance:', dist, 'km, duration:', dur, 'min');
  } catch (e) { logWAError('estimate_distance_failed', e); return null; }

  if (dist < 0.1) { console.log('[WA estimate] distance too short (<0.1km), returning null'); return null; }

  let vtName = 'Standard';
  let vid: number | undefined;
  if (s.collected.vehicleTypePreference || s.collected.passengerCount) {
    const result = await resolveVehicleType(s.collected.vehicleTypePreference || '', { passengerCount: s.collected.passengerCount, hasLuggage: s.collected.hasLuggage, luggageCount: s.collected.luggageCount });
    if (result.vt) {
      vid = result.vt.id;
      vtName = result.vt.title;
      s.collected.vehicleTypeId = String(vid);
    }
  }
  if (!vid && s.collected.vehicleTypeId) {
    const vt = await (prisma as any).vehicleType.findUnique({ where: { id: Number(s.collected.vehicleTypeId) }, select: { id: true, title: true } });
    if (vt) { vid = vt.id; vtName = vt.title; }
  }
  if (!vid) {
    const defaultVt = await (prisma as any).vehicleType.findFirst({ where: { active: true }, orderBy: { id: 'asc' }, select: { id: true, title: true } });
    if (defaultVt) { vid = defaultVt.id; vtName = defaultVt.title; }
  }
  const priceDetails = await computePriceWithDetails(dist, dur, pTime, vid, { isScheduled });
  const price = priceDetails.finalPrice;
  const minimumApplied = priceDetails.finalPrice > priceDetails.originalPrice;
  const originalPrice = priceDetails.originalPrice;

  // Base estimate WITHOUT traffic (OSRM) — for the price breakdown
  let baseDist = dist;
  let baseDur = dur;
  try {
    if (stopResolved) {
      const l1 = await safeEstimateDistance(
        { address: pickupResolved!.address, lat: pickupResolved!.lat, lon: pickupResolved!.lon },
        { address: stopResolved.address, lat: stopResolved.lat, lon: stopResolved.lon }
      );
      const l2 = await safeEstimateDistance(
        { address: stopResolved.address, lat: stopResolved.lat, lon: stopResolved.lon },
        { address: dropoffResolved!.address, lat: dropoffResolved!.lat, lon: dropoffResolved!.lon }
      );
      baseDist = l1.distanceKm + l2.distanceKm;
      baseDur = l1.durationMin + l2.durationMin;
    } else {
      const r = await safeEstimateDistance(
        { address: pickupResolved!.address, lat: pickupResolved!.lat, lon: pickupResolved!.lon },
        { address: dropoffResolved!.address, lat: dropoffResolved!.lat, lon: dropoffResolved!.lon }
      );
      baseDist = r.distanceKm;
      baseDur = r.durationMin;
    }
  } catch (e) {
    logWAError('base_estimate_failed', e);
    baseDist = dist;
    baseDur = dur;
  }
  const basePriceDetails = await computePriceWithDetails(baseDist, baseDur, pTime, vid, { isScheduled });
  const basePrice = basePriceDetails.finalPrice;
  const trafficSurcharge = Math.max(0, price - basePrice);

  // قفل السعر الموقّع: الحجز خلال الصلاحية يعتمد قيم العرض دون إعادة حساب
  const lockToken = signPriceQuote({
    distanceKm: dist,
    durationMin: dur,
    price,
    vehicleTypeId: vid ?? 0,
    isScheduled,
    pickupTime: pTime.toISOString(),
    pickupAddress: pickupResolved!.address,
    dropoffAddress: dropoffResolved!.address,
    stopAddress: stopResolved?.address || null,
    pickupLat: pickupResolved!.lat ?? 0,
    pickupLon: pickupResolved!.lon ?? 0,
    dropoffLat: dropoffResolved!.lat ?? 0,
    dropoffLon: dropoffResolved!.lon ?? 0,
    stopLat: stopResolved?.lat ?? null,
    stopLon: stopResolved?.lon ?? null,
  });

  console.log('[WA estimate] price:', price, 'DKK, vehicle:', vtName, 'id:', vid, 'minApplied:', minimumApplied, 'original:', originalPrice, 'base:', basePrice, 'traffic:', trafficSurcharge);

  return { price, distance: dist, vtName, minimumApplied, originalPrice, basePrice, trafficSurcharge, lockToken };
}

// Extra lines showing the traffic breakdown (only when there is a surcharge)
function waPriceBreakdown(lang: 'ar' | 'dk' | 'en', est: { basePrice?: number; trafficSurcharge?: number }): string {
  const surcharge = Math.max(0, Math.round(est.trafficSurcharge ?? 0));
  if (surcharge <= 0 || est.basePrice == null) return '';
  return lang === 'ar'
    ? `\n🧾 السعر الأساسي: ${est.basePrice} DKK\n🚦 إضافة الزحمة: +${surcharge} DKK`
    : lang === 'dk'
      ? `\n🧾 Basispris: ${est.basePrice} DKK\n🚦 Trafiktillæg: +${surcharge} DKK`
      : `\n🧾 Base price: ${est.basePrice} DKK\n🚦 Traffic surcharge: +${surcharge} DKK`;
}

async function handleConfirmBooking(s: BotSession, phone: string, lang: 'ar' | 'dk' | 'en') {
  const paymentChoice = s.collected.paymentPreference || 'meter';

  // حماية عمق: لا يُعتمد أي اختيار دفع إلا من قائمة الطرق المتاحة والنشطة
  // (قد يصل الاختيار من مسار الذكاء الاصطناعي أو نصاً يدوياً خارج القائمة).
  const confirmUser = await resolveWaUser(prisma as any, phone, s.userId);
  if (!confirmUser) {
    await sendWA(phone, lang === 'ar' ? '❌ لم نتمكن من ربط هذا الطلب بحسابك.' : lang === 'dk' ? '❌ Vi kunne ikke knytte dette til din konto.' : '❌ We could not link this request to your account.');
    return;
  }
  const confirmAvailableMethods = await getAvailablePaymentMethodsForUser(confirmUser.id);
  const confirmAvailableKeys = confirmAvailableMethods.map((m) => m.key);
  if (!isPaymentMethodAvailable(confirmAvailableKeys, paymentChoice)) {
    await sendWA(
      phone,
      lang === 'ar'
        ? 'طريقة الدفع المختارة غير متاحة لحسابك حالياً. يرجى اختيار طريقة دفع أخرى.'
        : lang === 'dk'
          ? 'Den valgte betalingsmetode er ikke tilgængelig for din konto i øjeblikket. Vælg venligst en anden betalingsmetode.'
          : 'The selected payment method is not available for your account right now. Please choose another payment method.'
    );
    return;
  }

  const errorMessages: Record<string, Record<string, string>> = {
    route_failed: { ar: '❌ تعذر حساب المسار. تحقق من العناوين.', dk: '❌ Kunne ikke beregne rute. Tjek adresserne.', en: '❌ Could not calculate route. Please check addresses.' },
    distance_too_short: { ar: '❌ المسافة قريبة جداً.', dk: '❌ Afstanden er for kort.', en: '❌ Distance too short.' },
    pickup_not_found: { ar: '❌ لم يتم العثور على عنوان الالتقاط. الرجاء كتابة العنوان كاملاً مع الرمز البريدي والمدينة.', dk: '❌ Afhentningsadressen blev ikke fundet. Skriv venligst den fulde adresse med postnummer og by.', en: '❌ Pickup address not found. Please write the full address with postal code and city.' },
    dropoff_not_found: { ar: '❌ لم يتم العثور على عنوان الوجهة. الرجاء كتابة العنوان كاملاً مع الرمز البريدي والمدينة.', dk: '❌ Destinationsadressen blev ikke fundet. Skriv venligst den fulde adresse med postnummer og by.', en: '❌ Dropoff address not found. Please write the full address with postal code and city.' },
  };

  const failBooking = async (book: any) => {
    trackBookingFailed(book.error || 'unknown', phone, lang);
    if (book.error === 'pickup_not_found') delete s.collected.pickupAddress;
    if (book.error === 'dropoff_not_found') delete s.collected.dropoffAddress;
    delete s.collected['_awaitingConfirm'];
    await sendWA(phone, (errorMessages[book.error!] || { en: `❌ ${book.error}` })[lang] || `❌ ${book.error}`);
    touchSession(s);
  };

  const resetAfterBooking = (bookingId: number) => {
    s.stage = 'menu'; s.collected = { _language: lang }; s.chatHistory = [];
    s.collected['_lastBookingId'] = String(bookingId);
    s.collected['_lastBookingTs'] = String(Date.now());
    touchSession(s);
  };

  if (paymentChoice === 'fixed' || paymentChoice === 'paypal' || paymentChoice === 'revolut') {
    await sendWA(phone, MSG.bookingCreating[lang]);

    const book = await doCreateBooking(s, paymentChoice);
    if (!book.ok) { await failBooking(book); return; }

    const resolvedFrom = book.resolvedPickup || s.collected.pickupAddress || '';
    const resolvedTo = book.resolvedDropoff || s.collected.dropoffAddress || '';
    const resolvedStop = s.collected.stopAddress || undefined;

    resetAfterBooking(book.id!);
    trackBookingCreated(book.id!, phone, book.price!, paymentChoice === 'fixed' ? 'card' : paymentChoice, lang);

    if (paymentChoice === 'fixed') {
      try {
        const baseUrl = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';
        const { url, sessionId } = await createWhatsAppPaymentSession({
          bookingId: book.id!,
          amount: book.price!,
          userId: s.userId!,
          userPhone: phone,
          baseUrl,
        });

        // Store the checkout session id so the confirmation page can verify and
        // record the payment even if the Stripe webhook is delayed or missed.
        await (prisma as any).ride.update({
          where: { id: book.id! },
          data: { paymentRef: sessionId },
        }).catch(() => {});

        await sendWA(phone, MSG.bookingCard(book.id!, book.vtName!, resolvedFrom, resolvedTo, book.price!, url, lang, resolvedStop));
      } catch (e) {
        logWAError('stripe_session_failed', e);
        await sendWA(phone, '❌ Failed to create payment link. Please try again.');
      }
    } else {
      // PayPal / Revolut: redirect the customer to the browser with their own
      // signed token so they can pay without logging in.
      try {
        const baseUrl = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';
        const token = signToken(
          { type: 'user', id: s.userId, bookingId: book.id, scope: 'wa_payment' },
          { expiresIn: '24h' },
        );
        const payUrl = `${baseUrl}/pay?booking_id=${book.id}&token=${token}`;
        const methodLabel = PAYMENT_METHOD_LABELS[paymentChoice]?.(lang) || paymentChoice;
        const bodyText = lang === 'ar'
          ? `✅ تم إنشاء حجزك #${book.id}.\n\n💳 لإتمام الدفع عبر ${methodLabel} اضغط الزر أدناه وستنتقل للمتصفح.`
          : lang === 'dk'
            ? `✅ Din booking #${book.id} er oprettet.\n\n💳 For at betale med ${methodLabel}, tryk på knappen nedenfor — du sendes til browseren.`
            : `✅ Your booking #${book.id} has been created.\n\n💳 To pay with ${methodLabel}, tap the button below and you will be taken to the browser.`;
        const buttonTitle = lang === 'ar' ? '💳 ادفع الآن' : lang === 'dk' ? '💳 Betal nu' : '💳 Pay now';
        await sendWAUrlButton(phone, bodyText, payUrl, buttonTitle);
      } catch (e) {
        logWAError('payment_token_failed', e);
        await sendWA(phone, '❌ Failed to create payment link. Please try again.');
      }
    }
    return;
  }

  if (paymentChoice === 'invoice') {
    await sendWA(phone, MSG.bookingCreating[lang]);

    const book = await doCreateBooking(s, 'invoice');
    if (!book.ok) { await failBooking(book); return; }

    const resolvedFrom = book.resolvedPickup || s.collected.pickupAddress || '';
    const resolvedTo = book.resolvedDropoff || s.collected.dropoffAddress || '';
    const timeDisplay = s.collected.pickupTime === 'now'
      ? (lang === 'dk' ? 'NU' : lang === 'en' ? 'Now' : 'فوري')
      : (s.collected.pickupTime || '---');

    resetAfterBooking(book.id!);
    trackBookingCreated(book.id!, phone, book.price!, 'invoice', lang);

    const invoiceMsg = lang === 'ar'
      ? `✅ تم تأكيد حجزك #${book.id} 🚕\n\n📍 من: ${resolvedFrom}\n📍 إلى: ${resolvedTo}\n🕐 ${timeDisplay}\n💰 السعر التقديري: ${book.price} DKK\n\n📄 الدفع بالفاتورة — ستصلك الفاتورة بعد الرحلة.`
      : lang === 'dk'
        ? `✅ Din booking #${book.id} er bekræftet 🚕\n\n📍 Fra: ${resolvedFrom}\n📍 Til: ${resolvedTo}\n🕐 ${timeDisplay}\n💰 Estimeret pris: ${book.price} DKK\n\n📄 Betaling via faktura — fakturaen sendes efter turen.`
        : `✅ Your booking #${book.id} is confirmed 🚕\n\n📍 From: ${resolvedFrom}\n📍 To: ${resolvedTo}\n🕐 ${timeDisplay}\n💰 Estimated price: ${book.price} DKK\n\n📄 Payment by invoice — the invoice will be sent after the ride.`;

    await sendWAButtons(
      phone,
      invoiceMsg,
      [{ id: `cancel_ride_${book.id}`, title: CANCEL_BUTTON_LABEL[lang] }],
    );
    sendCommandList(phone, lang);
    return;
  }

  await sendWA(phone, MSG.bookingCreatingMeter[lang]);

  const book = await doCreateBooking(s, 'meter');
  if (!book.ok) { await failBooking(book); return; }

  const resolvedFrom = book.resolvedPickup || s.collected.pickupAddress || '';
  const resolvedTo = book.resolvedDropoff || s.collected.dropoffAddress || '';

  const timeDisplay = s.collected.pickupTime === 'now'
    ? (lang === 'dk' ? 'NU' : lang === 'en' ? 'Now' : 'فوري')
    : (s.collected.pickupTime || '---');

  const resolvedStop = s.collected.stopAddress || undefined;

  resetAfterBooking(book.id!);
  trackBookingCreated(book.id!, phone, book.price!, 'meter', lang);

  await sendWAButtons(
    phone,
    MSG.bookingCash(book.id!, book.vtName!, resolvedFrom, resolvedTo, timeDisplay, book.price!, lang, resolvedStop),
    [{ id: `cancel_ride_${book.id}`, title: CANCEL_BUTTON_LABEL[lang] }]
  );
  sendCommandList(phone, lang);
}

// ========================
// Vehicle type resolver
// ========================

interface VehicleTypeInfo {
  id: number;
  key: string;
  title: string;
  capacity: number;
  multiplier: number;
}

const VEHICLE_HINTS: Record<string, string> = {
  'sedan': 'SEDAN5', 'car': 'SEDAN5', 'bil': 'SEDAN5', 'سيارة': 'SEDAN5', 'عادية': 'SEDAN5', 'سياره': 'SEDAN5', 'standard': 'SEDAN5', 'normal': 'SEDAN5', 'almindelig': 'SEDAN5',
  'seven': 'SEVEN_NO_BAG', '7seater': 'SEVEN_NO_BAG', 'six': 'SEVEN_NO_BAG', '7pass': 'SEVEN_NO_BAG', '7person': 'SEVEN_NO_BAG', 'stor': 'SEVEN_NO_BAG', 'كبيرة': 'SEVEN_NO_BAG',
  'van': 'VAN', 'minibus': 'VAN', 'nine': 'VAN', 'فان': 'VAN', 'باص': 'VAN', 'ميكروباص': 'VAN', 'minivan': 'VAN',
  'limo': 'LIMO', 'lux': 'LIMO', 'luxury': 'LIMO', 'luksus': 'LIMO', 'لوكس': 'LIMO', 'فخم': 'LIMO', 'فخمة': 'LIMO', 'لكزس': 'LIMO',
};

// Map list position numbers (1-4) to vehicle keys based on display order
const LIST_NUMBER_TO_KEY: Record<string, string> = {
  '1': 'SEDAN5',
  '2': 'SEVEN_NO_BAG',
  '3': 'VAN',
  '4': 'LIMO',
};

async function resolveVehicleType(input: string, opts?: { passengerCount?: string; hasLuggage?: string; luggageCount?: string }): Promise<{ vt: VehicleTypeInfo | null; note: string }> {
  const text = input.toLowerCase().trim();

  const allTypes = await (prisma as any).vehicleType.findMany({
    where: { active: true },
    select: { id: true, key: true, title: true, capacity: true, multiplier: true },
  }) as VehicleTypeInfo[];

  if (allTypes.length === 0) return { vt: null, note: 'no_vehicle_types' };

  const byKey = (key: string) => allTypes.find(t => t.key === key);

  const mentionsLuggage =
    /bag|baggage|luggage|suitcase|أغراض|شنط|شنطة|اغراض|حقيبة|حقائب|امتعة|أمتعة|taske|kuffert|bagage/i.test(input) ||
    (opts?.hasLuggage && /^(yes|true|نعم|ja|1)$/i.test(opts.hasLuggage));

  // Luggage count (number of bags/suitcases) when a specific number is given
  let luggageCount: number | null = null;
  const lc = (opts?.luggageCount || '').trim();
  if (/^\d{1,2}$/.test(lc)) luggageCount = parseInt(lc);
  if (luggageCount === null) {
    const lm = input.match(/(\d{1,2})\s*(?:bag|bags|baggage|luggage|suitcase|suitcases|kuffert|kufferter|taske|tasker|شنط|شنطة|حقيبة|حقائب|أغراض|اغراض|امتعة|أمتعة)/i);
    if (lm) {
      const n = parseInt(lm[1]);
      if (n >= 1 && n <= 30) luggageCount = n;
    }
  }

  // Passenger count EXCLUDING driver (DB capacity = passengers + driver)
  let pax: number | null = null;
  const pc = (opts?.passengerCount || '').trim();
  if (/^\d{1,2}$/.test(pc)) pax = parseInt(pc);
  if (pax === null) {
    const m = text.match(/\b(\d{1,2})\b/);
    if (m) {
      const n = parseInt(m[1]);
      if (n >= 1 && n <= 16) pax = n;
    }
  }

  // Handle list position numbers (1-4) from display order
  const trimmedText = text.trim();
  if (['1', '2', '3', '4'].includes(trimmedText)) {
    const key = LIST_NUMBER_TO_KEY[trimmedText];
    const vt = byKey(key);
    if (vt) return { vt, note: '' };
  }

  // Explicit luxury/limo (always respected)
  if (/(\blimo\b|limousine|luksus|lux|luxury|لوكس|فخم|فخمة|لكزس)/i.test(text)) {
    const vt = byKey('LIMO');
    if (vt) return { vt, note: '' };
  }

  // Decision rules based on passenger count + luggage take precedence over
  // generic vehicle keywords, because the passenger count reliably determines
  // the right capacity. The AI occasionally mislabels (e.g. "van" for 5 people
  // with no luggage), so when a count is present we trust the count + luggage.
  if (pax !== null) {
    if (pax >= 7) {
      const van = byKey('VAN');
      if (van) return { vt: van, note: '' };
    }
    if (pax >= 5) {
      if (mentionsLuggage) {
        const van = byKey('VAN');
        if (van) return { vt: van, note: 'upgraded_for_luggage' };
      }
      const seven = byKey('SEVEN_NO_BAG');
      if (seven) return { vt: seven, note: '' };
    }
    // 1-4 passengers: a sedan fits up to 4 people and 2-3 bags in the trunk.
    // Only upgrade when there is genuinely more luggage than a sedan holds
    // (3+ bags) or when 4 people are travelling with luggage.
    if (mentionsLuggage) {
      const bags = luggageCount ?? 2;
      if (pax >= 4 || bags >= 3) {
        const seven = byKey('SEVEN_NO_BAG');
        if (seven) return { vt: seven, note: 'upgraded_for_luggage' };
      }
    }
    const sedan = byKey('SEDAN5');
    if (sedan) return { vt: sedan, note: '' };
  }

  // Explicit van
  if (/(\bvan\b|minibus|minivan|varevogn|فان|باص|ميكروباص)/i.test(text)) {
    const vt = byKey('VAN');
    if (vt) return { vt, note: '' };
  }

  // Explicit sedan
  if (/(\bsedan\b|\bcar\b|\bbil\b|سيارة|عادية|سياره|standard|normal|almindelig|personbil)/i.test(text)) {
    const vt = byKey('SEDAN5');
    if (vt) return { vt, note: '' };
  }

  // Fallback hint match
  let matchedKey: string | null = null;
  for (const [hint, key] of Object.entries(VEHICLE_HINTS)) {
    if (text.includes(hint)) { matchedKey = key; break; }
  }

  if (matchedKey) {
    const vt = byKey(matchedKey);
    if (vt) {
      // If user chose sedan but has lots of luggage (3+ bags) → SEVEN_NO_BAG
      if (matchedKey === 'SEDAN5' && mentionsLuggage && (luggageCount ?? 2) >= 3) {
        const seven = byKey('SEVEN_NO_BAG');
        if (seven) return { vt: seven, note: 'upgraded_for_luggage' };
      }
      // If user said "large"/"stor"/"كبيرة" with luggage → VAN
      if (matchedKey === 'SEVEN_NO_BAG' && mentionsLuggage && pax === null) {
        const van = byKey('VAN');
        if (van) return { vt: van, note: 'upgraded_for_luggage' };
      }
      return { vt, note: '' };
    }
  }

  // Try fuzzy match on title
  for (const vt of allTypes) {
    if (text.includes(vt.title.toLowerCase())) return { vt, note: '' };
  }

  return { vt: null, note: '' };
}

async function findAirportAddress(userLang = 'ar'): Promise<{ address: string; lat: number; lon: number } | null> {
  // Deterministic curated terminal point — identical to the main website's
  // curated landmark. (Previously Google Places was queried first and returned
  // the aerodrome point on the airport's south side, adding ~6 km to every
  // airport ride and making WhatsApp prices differ from the website.)
  const airports: Record<string, { address: string; lat: number; lon: number }> = {
    cph: { address: 'Københavns Lufthavn (Terminal 3), 2770 Kastrup, Denmark', lat: 55.6177, lon: 12.649 },
    aar: { address: 'Aarhus Airport, Ny Lufthavnsvej 24, 8560 Kolind, Denmark', lat: 56.3042, lon: 10.6193 },
    aal: { address: 'Aalborg Airport, Ny Lufthavnsvej 100, 9400 Nørresundby, Denmark', lat: 57.093, lon: 9.8494 },
    bll: { address: 'Billund Airport, Passagerterminalen 10, 7190 Billund, Denmark', lat: 55.7403, lon: 9.1518 },
  };

  return airports.cph;
}

async function resolveAddress(
  input: string,
  userId: number | null,
  userSavedAddress: string,
  sessionLat?: string,
  sessionLon?: string
): Promise<ResolvedAddress | null> {
  if (/^(none|no|nej|skip|لا|رفض|بدون|ingen)$/i.test(input.trim())) return null;

  // Use shared location coordinates directly if available
  if (sessionLat && sessionLon) {
    const lat = Number(sessionLat);
    const lon = Number(sessionLon);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      return { address: input, lat, lon, source: 'geocoded' };
    }
  }

  const text = input.trim().toLowerCase();

  // ---- "home" / "البيت" / "hjem" ----
  if (/(^|\s)(home|hjem|hjemme|البيت|بيت|بيتي|منزل|منزلي)(\s|$)/.test(text)) {
    if (userSavedAddress) {
      const result = await geocodeGoogle(userSavedAddress) || await geocodeNominatim(userSavedAddress);
      if (result) {
        return { address: result.address, lat: result.lat, lon: result.lon, source: 'user_profile' };
      }
    }
    if (userSavedAddress) {
      return { address: userSavedAddress, lat: 55.838, lon: 12.062, source: 'fallback' };
    }
  }

  // ---- Favorites lookup ----
  if (userId) {
    try {
      const favs = await prisma.favoriteaddress.findMany({
        where: { userId },
        select: { label: true, address: true, lat: true, lon: true },
      });
      for (const fav of favs) {
        if (text.includes(fav.label.toLowerCase()) || fav.label.toLowerCase().includes(text)) {
          if (fav.lat && fav.lon) {
            return { address: fav.address, lat: fav.lat, lon: fav.lon, source: 'favorite' };
          }
          const result = await geocodeGoogle(fav.address) || await geocodeNominatim(fav.address);
          if (result) {
            return { address: result.address, lat: result.lat, lon: result.lon, source: 'favorite' };
          }
          return { address: fav.address, lat: 55.838, lon: 12.062, source: 'favorite' };
        }
      }
    } catch {}
  }

  // ---- "airport" / "مطار" / "lufthavn" ----
  if (['airport', 'مطار', 'المطار', 'lufthavn', 'fly', 'terminal'].some(k => text.includes(k))) {
    const airport = await findAirportAddress();
    if (airport) return { ...airport, source: 'airport' };
  }

  // ---- Geocode normally ----
  // Try standard geocoding first, then Google Places for landmarks, then Nominatim
  const isLandmark = isLandmarkAddress(input);
  const result = await geocodeGoogle(input)
    || (isLandmark ? (await geocodeGooglePlaces(input)) : null)
    || await geocodeNominatim(input);
  if (result) {
    return { address: result.address, lat: result.lat, lon: result.lon, source: 'geocoded' };
  }

  // Failed to resolve - return null so caller can ask user for a better address
  return null;
}

// ========================
// Booking creation (now with coordinate resolution)
// ========================

async function doCreateBooking(
  session: BotSession,
  paymentMethod: 'meter' | 'fixed' | 'invoice' | 'paypal' | 'revolut'
): Promise<{ ok: boolean; id?: number; price?: number; vtName?: string; resolvedPickup?: string; resolvedDropoff?: string; error?: string; failedAddress?: string }> {
  const { collected: c, userId: uid } = session;
  if (!uid) return { ok: false, error: 'User unknown' };

  const rawPickup = c.pickupAddress || '', rawDropoff = c.dropoffAddress || '';
  const rawStop = c.stopAddress || '';
  if (!rawPickup || !rawDropoff) return { ok: false, error: 'Missing address' };

  // Fetch user for saved address
  let userSavedAddress = '';
  try {
    const u = await prisma.user.findUnique({ where: { id: uid }, select: { address: true } });
    if (u) userSavedAddress = u.address;
  } catch {}

  // Resolve addresses with coordinates
  const rawStopAddr = (rawStop && !/^(none|no|nej|skip|لا|رفض|بدون|ingen)$/i.test(rawStop.trim())) ? rawStop.trim() : null;

  const [pickupResolved, dropoffResolved] = await Promise.all([
    resolveAddress(rawPickup, uid, userSavedAddress, session.collected['_sharedLat'], session.collected['_sharedLon']),
    resolveAddress(rawDropoff, uid, userSavedAddress),
  ]);

  if (!pickupResolved) return { ok: false, error: 'pickup_not_found', failedAddress: rawPickup };
  if (!dropoffResolved) return { ok: false, error: 'dropoff_not_found', failedAddress: rawDropoff };

  session.collected.pickupAddress = pickupResolved.address;
  session.collected.dropoffAddress = dropoffResolved.address;

  let stopResolved: ResolvedAddress | null = null;
  if (rawStopAddr) {
    stopResolved = await resolveAddress(rawStopAddr, uid, userSavedAddress);
    if (stopResolved) {
      session.collected.stopAddress = stopResolved.address;
    }
  }

  let vid = 1;
  if (c.vehicleTypeId) vid = Number(c.vehicleTypeId);
  else if (c.vehicleTypePreference || c.passengerCount) {
    const result = await resolveVehicleType(c.vehicleTypePreference || '', { passengerCount: c.passengerCount, hasLuggage: c.hasLuggage, luggageCount: c.luggageCount });
    if (result.vt) {
      vid = result.vt.id;
      c.vehicleTypeName = result.vt.title;
      // Store note for feedback in session (optional)
      if (result.note) c._vtNote = result.note;
    } else if (c.vehicleTypePreference) {
      // Fallback: try contains match on title
      const vt = await (prisma as any).vehicleType.findFirst({
        where: { active: true, title: { contains: c.vehicleTypePreference } },
        select: { id: true, title: true },
      });
      if (vt) { vid = vt.id; c.vehicleTypeName = vt.title; }
    }
  }
  const isSched = !!(c.pickupTimeISO && c.pickupTime !== 'now' && c.pickupTime !== 'الآن' && c.pickupTime !== 'nu');
  let pTime: Date;
  if (c.pickupTimeISO) { pTime = new Date(c.pickupTimeISO); if (isNaN(pTime.getTime())) pTime = new Date(); }
  else pTime = new Date();

  // =========================================================================
  // قفل السعر: توكن العرض الموقّع (من التقدير الأخير) يُعتمد إن كان صالحاً
  // ومطابقاً — بلا إعادة استدعاء محركات المسافة/التسعير. أي عدم تطابق أو
  // انتهاء صلاحية → الحساب الطبيعي كما كان.
  // =========================================================================
  const lockCandidate = c._priceLockToken ? verifyPriceQuote(String(c._priceLockToken)) : null;
  const lockMatches = lockCandidate && (
    lockCandidate.vehicleTypeId === vid &&
    lockCandidate.isScheduled === isSched &&
    normalizeAddressForMatch(lockCandidate.pickupAddress) === normalizeAddressForMatch(pickupResolved.address) &&
    normalizeAddressForMatch(lockCandidate.dropoffAddress) === normalizeAddressForMatch(dropoffResolved.address) &&
    normalizeAddressForMatch(lockCandidate.stopAddress || '') === normalizeAddressForMatch(stopResolved?.address || '') &&
    // الوقت ملزم للمجدولة فقط — الفوري = الآن في العرض والتنفيذ معاً
    (lockCandidate.isScheduled
      ? Math.abs(pTime.getTime() - new Date(lockCandidate.pickupTime).getTime()) / 60000 <= 3
      : true)
  );
  const lockedQuote = lockMatches ? lockCandidate : null;

  // Calculate distance — with stop if present (pickup → stop → dropoff).
  // Final stage before sending the confirmation with the price: in peak hours
  // this uses Google's traffic-aware matrix, otherwise the free OSRM engine.
  let dist = 0, dur = 0;
  if (!lockedQuote) {
  try {

    if (stopResolved) {
      // Leg 1: pickup → stop
      const leg1 = await safeEstimateDistanceFinal(
        { address: pickupResolved.address, lat: pickupResolved.lat, lon: pickupResolved.lon },
        { address: stopResolved.address, lat: stopResolved.lat, lon: stopResolved.lon },
        pTime
      );
      // Leg 2: stop → dropoff
      const leg2 = await safeEstimateDistanceFinal(
        { address: stopResolved.address, lat: stopResolved.lat, lon: stopResolved.lon },
        { address: dropoffResolved.address, lat: dropoffResolved.lat, lon: dropoffResolved.lon },
        pTime
      );
      dist = leg1.distanceKm + leg2.distanceKm;
      dur = leg1.durationMin + leg2.durationMin;
    } else {
      const r = await safeEstimateDistanceFinal(
        { address: pickupResolved.address, lat: pickupResolved.lat, lon: pickupResolved.lon },
        { address: dropoffResolved.address, lat: dropoffResolved.lat, lon: dropoffResolved.lon },
        pTime
      );
      dist = r.distanceKm;
      dur = r.durationMin;
    }
  } catch { return { ok: false, error: 'route_failed' }; }

  if (dist < 0.1) return { ok: false, error: 'distance_too_short' };
  } else {
    dist = lockedQuote.distanceKm;
    dur = lockedQuote.durationMin;
  }

  const price = lockedQuote
    ? lockedQuote.price
    : await computePrice(dist, dur, pTime, vid, { isScheduled: isSched });

  const isMeter = paymentMethod === 'meter';
  const isInvoice = paymentMethod === 'invoice';
  const dbPaymentMethod = paymentMethod === 'fixed' ? 'card' : paymentMethod;

  const passengerCount = (() => {
    const p = parseInt(c.passengerCount || '');
    return Number.isFinite(p) && p >= 1 && p <= 16 ? p : 1;
  })();

  const explanation = isMeter
    ? 'WhatsApp booking - cash payment (meter)'
    : isInvoice
      ? 'WhatsApp booking - payment by invoice'
      : paymentMethod === 'fixed'
        ? 'WhatsApp booking - awaiting card payment via Stripe'
        : `WhatsApp booking - awaiting ${paymentMethod} payment`;

  const booking = await (prisma as any).ride.create({
    data: {
      userId: uid, riderName: c.passengerName || session.firstName || 'User', passengers: passengerCount,
      pickupAddress: pickupResolved.address, dropoffAddress: dropoffResolved.address,
      stopAddress: stopResolved?.address || (rawStop && !/^(none|no|nej|skip|لا|رفض|بدون|ingen)$/i.test(rawStop.trim()) ? rawStop.trim() : null),
      startLatLon: { lat: pickupResolved.lat, lon: pickupResolved.lon },
      endLatLon: { lat: dropoffResolved.lat, lon: dropoffResolved.lon },
      stopLatLon: stopResolved ? { lat: stopResolved.lat, lon: stopResolved.lon } : null,
      scheduled: isSched, pickupTime: pTime,
      distanceKm: Math.round(dist * 100) / 100, durationMin: dur, price,
      status: isMeter || isInvoice ? 'CONFIRMED' : 'PENDING',
      paymentStatus: isMeter ? 'PAID' : 'UNPAID',
      paymentMethod: dbPaymentMethod,
      explanation,
      driverNote: isMeter ? 'CASH - METER RIDE' : null,
      bookingSource: 'whatsapp',
      vehicleTypeId: vid, driverQueue: [],
    },
    include: { vehicleType: { select: { title: true } } },
  });

  // Clean up any older orphaned pending bookings for this user (created without a
  // payment method and never completed), so they don't linger as "pending".
  try {
    await (prisma as any).ride.updateMany({
      where: {
        userId: uid,
        id: { not: booking.id },
        status: 'PENDING',
        paymentMethod: null,
        driverId: null,
      },
      data: {
        status: 'CANCELED',
        canceledBy: 'user',
        cancellationReason: 'superseded_by_new_booking',
      },
    });
  } catch (e) {
    console.warn('[wa] failed to clean up orphaned pending bookings', e);
  }

  return {
    ok: true, id: booking.id, price: booking.price,
    vtName: (booking as any).vehicleType?.title || c.vehicleTypeName || 'Standard',
    resolvedPickup: pickupResolved.address, resolvedDropoff: dropoffResolved.address,
  };
}

// ========================
// WhatsApp Messaging
// ========================



// ========================
// Background processing
// ========================

async function processInBackground(phone: string, text: string, contactName: string) {
  try { await handleMessage(phone, text, contactName); }
  catch (e) {
    logWAError('background_process_failed', e);
    // Notify user about the error instead of silent failure
    try {
      await sendWA(phone, '⚠️ An unexpected error occurred. Please send /reset to start over.');
    } catch {}
  }
}

// Serialize message processing per phone so that "Confirm" then "Cancel" (or any
// rapid sequence) are handled strictly in order and never race each other.
const phoneProcessingQueues = new Map<string, Promise<void>>();

function enqueuePhoneMessage(phone: string, text: string, contactName: string): Promise<void> {
  const prev = phoneProcessingQueues.get(phone) || Promise.resolve();
  const next = prev
    .then(() => processInBackground(phone, text, contactName))
    .catch(() => {})
    .finally(() => {
      if (phoneProcessingQueues.get(phone) === next) {
        phoneProcessingQueues.delete(phone);
      }
    });
  phoneProcessingQueues.set(phone, next);
  return next;
}

// ========================
// Core Handler
// ========================

/**
 * Clean up scheduled offer state and notify all candidate drivers
 */
function cleanupScheduledOffer(rideId: number) {
  const offers = (global as any).scheduledOffers;
  console.log(`[cleanupScheduledOffer] rideId=${rideId}, offers exists=${!!offers}, size=${offers?.size || 0}, has offer=${offers?.has?.(rideId) || false}`);
  if (!offers) return;
  const offerState = offers.get(rideId);
  if (!offerState) {
    // Also try cleaning up activeOffers
    const activeOffers = (global as any).activeOffers;
    if (activeOffers?.has(rideId)) {
      console.log(`[cleanupScheduledOffer] removing from activeOffers for ride ${rideId}`);
      const activeDriverId = activeOffers.get(rideId);
      activeOffers.delete(rideId);
      releaseOfferLock(rideId, activeDriverId);
    }
    return;
  }
  if (offerState.timerId) {
    clearTimeout(offerState.timerId);
  }
  const io = (global as any).io;
  if (io && offerState.candidates?.length) {
    console.log(`[cleanupScheduledOffer] notifying ${offerState.candidates.length} candidate drivers for ride ${rideId}`);
    for (const candidate of offerState.candidates) {
      io.to(`driver_${candidate.driverId}`).emit('rideCancelled', {
        rideId,
        reason: 'cancelled_by_rider',
      });
    }
  }
  offers.delete(rideId);
  console.log(`[cleanupScheduledOffer] cleaned up scheduled offer for ride ${rideId}`);
}

async function runCancelFlow(phone: string, lang: WaLang, existing?: any, specificRideId?: number | null) {
  // If awaiting confirm but not yet booked, just discard
  if (existing?.collected?.['_awaitingConfirm'] === 'true') {
    existing.collected = { _language: lang };
    existing.chatHistory = [];
    existing.stage = 'booking';
    delete existing.collected['_awaitingConfirm'];
    touchSession(existing);
    await sendWA(phone, MSG.cancelSuccess[lang]);
    await sendWA(phone, RESET_MSG[lang]);
    return;
  }

  const dbUser = await resolveWaUser(prisma as any, phone, existing?.userId);
  if (!dbUser) {
    await sendWA(phone, MSG.noBookingToCancel[lang]);
    return;
  }

  const activeRides = await (prisma as any).ride.findMany({
    where: {
      userId: dbUser.id,
      status: { in: ['PENDING', 'CONFIRMED', 'DISPATCHED', 'ONGOING', 'ACCEPTED'] },
    },
    orderBy: { createdAt: 'desc' },
    include: { savedPaymentMethod: true },
  });

  if (!activeRides.length) {
    await sendWA(phone, MSG.noBookingToCancel[lang]);
    return;
  }

  // نطاق الإلغاء: زر مرتبط برحلة محددة يلغي هدفه فقط (+ المسودات اليتيمة)،
  // وأمر "إلغاء" النصي بلا رقم يبقي سلوكه التاريخي (كل الرحلات النشطة).
  const selection = selectRidesToCancel<any>(activeRides, specificRideId);
  if (!selection.primary) {
    await sendWA(phone, MSG.noBookingToCancel[lang]);
    return;
  }
  const ridesToCancel = selection.rides;

  // The most recent ride determines the cancellation window.
  const latestRide = selection.primary;
  const now = new Date();

  // توحيد القواعد مع الويب: فورية → 3 دقائق من قبول السائق؛
  // مجدولة → حتى موعد الالتقاط فقط (رسوم 50 ضمن آخر 30 دقيقة).
  const isScheduled = Boolean(latestRide.scheduled);
  const acceptedAt = latestRide.acceptedAt;
  const elapsedSec = acceptedAt
    ? (now.getTime() - new Date(acceptedAt).getTime()) / 1000
    : 0;

  if (!isScheduled && elapsedSec > 180) {
    // More than 3 minutes since driver acceptance -> reject and ask to contact support.
    const supportPhone = await getSupportPhone();
    await sendWA(phone, MSG.cancelTooLate[lang] + '\n\n' + SUPPORT_CANCEL_HINT[lang](supportPhone));
    return;
  }

  if (isScheduled && latestRide.pickupTime) {
    const pickupTime = new Date(latestRide.pickupTime);
    if (now.getTime() >= pickupTime.getTime()) {
      // بعد موعد الالتقاط لا يُلغى ذاتياً — دعم
      const supportPhone = await getSupportPhone();
      await sendWA(phone, MSG.cancelTooLate[lang] + '\n\n' + SUPPORT_CANCEL_HINT[lang](supportPhone));
      return;
    }
  }

  try {
    // إلغاء الرحلات ضمن النطاق المحدد (هدف محدد أو كل النشطة كسلوك تاريخي).
    for (const cancellationRide of ridesToCancel) {
      const rideId = cancellationRide.id;
      const hasDriver = Boolean(cancellationRide.driverId);

      // نفس قواعد الرسوم للويب: مجدولة ضمن آخر 30 دقيقة → 50 DKK،
      // وإلا صفر — تُسجَّل مع المطالبة لتقرأها مسارات التسوية المتأخرة.
      const feeDkk = resolveCancellationFeeDkk(cancellationRide, now);

      // المطالبة الذرية المشتركة (ويب/واتسآب/طلب مكرر): فائز واحد فقط —
      // لا إلغاء مزدوج ولا عمليات مالية مكررة ولا تحرير سائق مكرر.
      const claim = await claimRideCancellation(prisma as any, rideId, {
        canceledBy: 'user',
        cancellationReason: 'whatsapp',
        cancellationFeeOre: Math.round(feeDkk * 100),
      });
      if (!claim.claimed) {
        continue;
      }

      // بعد المطالبة: معالجة الدفع (Refund/إلغاء تفويض) وفق الرسوم الموحدة
      let waPaymentStatus = cancellationRide.paymentStatus;
      if (cancellationRide.paymentMethod === 'card' || cancellationRide.paymentMethod === 'invoice') {
        const paymentResult = await applyCancellationPayment(
          {
            ...cancellationRide,
            savedPaymentMethod: cancellationRide.savedPaymentMethod,
          },
          feeDkk
        ).catch((e: any) => {
          console.error('[wa] cancel refund failed', e);
          return null;
        });
        if (paymentResult?.success && paymentResult.refunded) {
          waPaymentStatus = 'REFUNDED';
        }
      }

      // تحديث شرطي لحالة الدفع — على الرحلة التي طالبناها نحن فقط،
      // ودون الكتابة فوق تسوية أحدث سجلها Webhook متزامن
      // (PAID/REFUNDED/REFUNDING لا تُستبدل بنتيجة قديمة).
      await (prisma as any).ride.updateMany({
        where: {
          id: rideId,
          status: 'CANCELED',
          canceledBy: 'user',
          paymentStatus: { notIn: ['PAID', 'REFUNDED', 'REFUNDING'] },
        },
        data: {
          paymentStatus: waPaymentStatus,
        },
      });

      cleanupScheduledOffer(rideId);
      (global as any).clearPendingDispatchState?.(rideId);

      if (hasDriver) {
        const io = (global as any).io;
        if (io) {
          io.to(`driver_${cancellationRide.driverId}`).emit('rideCancelled', {
            rideId,
            reason: 'cancelled_by_rider',
          });
        }
        if ((global as any).activeOffers?.has?.(rideId)) {
          const activeDriverId = (global as any).activeOffers.get(rideId);
          (global as any).activeOffers.delete(rideId);
          releaseOfferLock(rideId, activeDriverId);
        }
        try {
          await prisma.comDriver.updateMany({
            where: { id: cancellationRide.driverId, currentRideId: rideId },
            data: { currentRideId: null, isBusy: false, rideAccepted: 0 },
          });
          // الرحلة المكدسة (سلسلة) تعود للتوزيع بدل البقاء يتيمة
          await releaseDriverAndRequeueQueuedRide(prisma as any, cancellationRide.driverId);
        } catch {}
        try {
          const driver = await prisma.comDriver.findUnique({ where: { id: cancellationRide.driverId }, select: { drPhone: true } });
          if (driver?.drPhone) {
            await sendWA(
              `+${driver.drPhone}`,
              lang === 'ar'
                ? `تم إلغاء الرحلة #${rideId} من قبل العميل.`
                : lang === 'dk'
                  ? `Tur #${rideId} er blevet annulleret af kunden.`
                  : `Ride #${rideId} has been cancelled by the customer.`
            );
          }
        } catch {}
      }
    }

    // إعادة التوزيع بعد الإلغاء (رحلة مكدسة أُعيدت أو عروض مجدولة أُلغيت)
    if (typeof (global as any).checkForNewRides === 'function') {
      (global as any).checkForNewRides().catch(() => {});
    }

    if (existing) {
      existing.collected = { _language: lang };
      existing.chatHistory = [];
      existing.stage = 'booking';
      touchSession(existing);
    }
    await sendWA(phone, MSG.cancelSuccess[lang]);
    await sendWA(phone, RESET_MSG[lang]);
    await sendCommandList(phone, lang);
  } catch (e) {
    logWAError('cancel_booking_failed', e);
    await sendWA(phone, MSG.cancelFailed[lang]);
  }
}

async function handleBookingFlowSubmission(phone: string, flowData: Record<string, string>, contactName: string) {
  const user = await findUserByPhone(phone);
  const existing = await getUserSession(phone);
  const lang = (existing?.collected?.['_language'] as WaLang) || detectLanguage(Object.values(flowData).filter(Boolean).join(' '));

  if (!user) {
    const s = createSession(phone, { collected: { _language: lang } });
    touchSession(s);
    await sendWARegistrationFlow(phone, lang);
    return;
  }

  if (!user.emailVerified) {
    const s = createSession(phone, { stage: 'verify_email', userId: user.id, userExists: true, firstName: user.firstName || '', collected: { _language: lang } });
    touchSession(s);
    await sendWA(phone, MSG.verifyPrompt[lang](user.firstName || 'there', user.email || 'your email'));
    return;
  }

  const s = existing || createSession(phone, { stage: 'booking', userId: user.id, userExists: true, firstName: user.firstName || '', collected: { _language: lang } });
  s.userId = user.id;
  s.userExists = true;
  s.firstName = user.firstName || s.firstName || '';

  const pickup = (flowData['pickup'] || '').trim();
  const pickupMethod = (flowData['pickup_method'] || '').trim().toLowerCase();
  const dropoff = (flowData['dropoff'] || '').trim();
  const stop = (flowData['stop'] || '').trim();
  const when = (flowData['when'] || 'now').trim().toLowerCase();
  const scheduledTime = (flowData['scheduled_time'] || '').trim();
  const passengers = (flowData['passengers'] || '').trim();
  const luggage = (flowData['luggage'] || '').trim();
  const payment = (flowData['payment'] || '').trim().toLowerCase();

  // Passenger name: form value, falling back to the customer's full name
  const passengerName = (flowData['passenger_name'] || '').trim()
    || `${user.firstName || ''} ${user.lastName || ''}`.trim()
    || s.firstName || '';
  s.collected.passengerName = passengerName;
  s.collected['_language'] = lang;

  // Store the non-pickup fields so they survive a location handoff
  const pendingFields = { dropoff, stop, when, scheduledTime, passengers, luggage, passengerName };
  s.collected['_pendingFlow'] = JSON.stringify(pendingFields);

  // Customer does not know their address → ask them to share their location
  if (pickupMethod === 'send_location') {
    s.collected['_awaitingLocation'] = 'pickup';
    touchSession(s);
    const locPrompt = lang === 'ar'
      ? '📍 اضغط زر "مشاركة موقعك الحالي" في الأسفل وسنحدد عنوان الانطلاق تلقائياً.'
      : lang === 'dk'
        ? '📍 Tryk på knappen "Del din aktuelle placering" nedenfor, så finder vi din adresse automatisk.'
        : '📍 Tap the "Share your current location" button below and we will set your pickup automatically.';
    await sendWA(phone, locPrompt);
    await sendWALocationRequest(phone, lang === 'ar' ? 'شارك موقعك' : lang === 'dk' ? 'Del din placering' : 'Share your location');
    return;
  }

  if (!pickup || !dropoff) {
    await sendWA(phone, lang === 'ar'
      ? '❌ يرجى تعبئة عنوان الالتقاط وعنوان الوجهة.'
      : lang === 'dk'
        ? '❌ Udfyld venligst afhentnings- og destinationsadressen.'
        : '❌ Please fill in both pickup and dropoff.');
    await sendBookingFlow(phone, lang);
    return;
  }

  s.collected.pickupAddress = pickup;
  await finishBookingSubmission(s, phone, lang, user.id);
  return;
}

// Continues after the pickup is known (from the flow form OR from a shared
// location): stores all fields, moves to payment method selection.
async function finishBookingSubmission(s: BotSession, phone: string, lang: 'ar' | 'dk' | 'en', userId: number) {
  const pending = JSON.parse((s.collected['_pendingFlow'] as string) || '{}');
  const dropoff = (pending.dropoff || s.collected.dropoffAddress || '').trim();
  const stop = (pending.stop || '').trim();
  const when = (pending.when || 'now').trim().toLowerCase();
  const scheduledTime = (pending.scheduledTime || '').trim();
  const passengers = (pending.passengers || '').trim();
  const luggage = (pending.luggage || '').trim();
  const passengerName = (pending.passengerName || s.collected.passengerName || '').trim();

  if (!s.collected.pickupAddress || !dropoff) {
    await sendWA(phone, lang === 'ar'
      ? '❌ يرجى تعبئة عنوان الالتقاط وعنوان الوجهة.'
      : lang === 'dk'
        ? '❌ Udfyld venligst afhentnings- og destinationsadressen.'
        : '❌ Please fill in both pickup and dropoff.');
    await sendBookingFlow(phone, lang);
    return;
  }

  s.collected.passengerName = passengerName || s.collected.passengerName;
  s.collected.dropoffAddress = dropoff;
  s.collected.stopAddress = stop || 'none';

  const pax = parseInt(passengers, 10);
  s.collected.passengerCount = Number.isFinite(pax) && pax >= 1 && pax <= 16 ? String(pax) : '1';

  const lug = luggage.toLowerCase();
  if (lug === '1-2' || lug === 'yes' || /(bags?|luggage|bagage|حقائب|شنط|أمتعة|امتعة|أغراض|اغراض)/i.test(lug)) {
    s.collected.hasLuggage = 'yes';
    s.collected.luggageCount = '2';
  } else if (lug === '3+' || lug === '3plus' || /(lots|كثير|كثيرة|much)/i.test(lug)) {
    s.collected.hasLuggage = 'yes';
    s.collected.luggageCount = '3';
  } else {
    s.collected.hasLuggage = 'no';
    delete s.collected.luggageCount;
  }

  if (when === 'schedule' || when === 'later' || when === 'جدولة' || when === 'لاحقاً' || when === 'لاحقا' || when === 'senere') {
    // الوقت الفعلي: ما أدخله العميل بعد سؤالنا يسبق قيمة النموذج
    const effectiveTime = (s.collected.pickupTime && s.collected.pickupTime !== 'now')
      ? s.collected.pickupTime
      : scheduledTime;
    if (needsScheduledTimePrompt(when, effectiveTime)) {
      // طلب جدولة بدون وقت: نسأل عن الموعد بدل التحويل الصامت إلى رحلة فورية.
      s.collected['_awaitingScheduledTime'] = 'true';
      touchSession(s);
      await sendWA(phone, lang === 'ar'
        ? '🕐 متى تريد الرحلة؟ اكتب التاريخ والوقت (مثل: غداً 08:00) أو "الآن" لرحلة فورية.'
        : lang === 'dk'
          ? '🕐 Hvornår ønsker du turen? Skriv dato og tid (f.eks. i morgen kl. 08:00) eller "nu" for straks.'
          : '🕐 When would you like the ride? Write the date and time (e.g. tomorrow 08:00) or "now" for an immediate ride.');
      return;
    }
    if (effectiveTime && !/^(now|nu|الآن|الان)$/i.test(effectiveTime)) {
      s.collected.pickupTime = effectiveTime;
      const parsed = parseRelativeDate(effectiveTime);
      if (parsed) s.collected.pickupTimeISO = formatDateISO(parsed);
      else delete s.collected.pickupTimeISO;
    } else {
      s.collected.pickupTime = 'now';
      delete s.collected.pickupTimeISO;
    }
  } else {
    s.collected.pickupTime = 'now';
    delete s.collected.pickupTimeISO;
  }

  // Payment method is selected dynamically after submission — the list mirrors
  // exactly the payment methods enabled on the main site for this customer.
  s.stage = 'payment';
  s.collected['_awaitingPaymentMethod'] = 'true';
  s.chatHistory = [];
  delete s.collected['_pendingFlow'];
  touchSession(s);

  const availableMethods = await getAvailablePaymentMethodsForUser(userId);
  await sendPaymentMethodList(phone, lang, availableMethods);
}

const PAYMENT_METHOD_LABELS: Record<string, (lang: 'ar' | 'dk' | 'en') => string> = {
  meter: (lang) => (lang === 'ar' ? 'عداد (كاش)' : lang === 'dk' ? 'Taxameter (kontant)' : 'Meter (cash)'),
  fixed: (lang) => (lang === 'ar' ? 'بطاقة (أونلاين)' : lang === 'dk' ? 'Kort (online)' : 'Card (online)'),
  card: (lang) => (lang === 'ar' ? 'بطاقة (أونلاين)' : lang === 'dk' ? 'Kort (online)' : 'Card (online)'),
  invoice: (lang) => (lang === 'ar' ? 'فاتورة' : lang === 'dk' ? 'Faktura' : 'Invoice'),
  paypal: () => 'PayPal',
  revolut: () => 'Revolut',
};

async function sendPaymentMethodList(
  phone: string,
  lang: 'ar' | 'dk' | 'en',
  methods: { key: string; title: string; description?: string | null }[],
) {
  const rows = methods.map((m) => ({
    id: `pay_${m.key === 'card' ? 'fixed' : m.key}`,
    title: PAYMENT_METHOD_LABELS[m.key]?.(lang) || m.title,
  }));
  const header =
    lang === 'ar'
      ? '💳 اختر طريقة الدفع:'
      : lang === 'dk'
        ? '💳 Vælg betalingsmetode:'
        : '💳 Choose payment method:';
  const buttonText =
    lang === 'ar' ? 'طرق الدفع' : lang === 'dk' ? 'Betalingsmetoder' : 'Payment methods';
  await sendWAList(phone, header, [{ title: 'payment_methods', rows }], buttonText);
}

async function sendBookingSummaryAndConfirm(s: BotSession, phone: string, lang: 'ar' | 'dk' | 'en') {
  s.collected['_awaitingConfirm'] = 'true';
  s.chatHistory = [];
  touchSession(s);

  const estimate = await computePriceEstimate(s);
  if (!estimate) {
    await sendWA(phone, lang === 'ar'
      ? '❌ لم نتمكن من تحديد العناوين. يرجى كتابة العنوان كاملاً مع الرمز البريدي والمدينة وإعادة التعبئة.'
      : lang === 'dk'
        ? '❌ Vi kunne ikke finde adresserne. Skriv venligst den fulde adresse med postnummer og by.'
        : '❌ We could not resolve the addresses. Please write the full address with postal code and city.');
    delete s.collected['_awaitingConfirm'];
    delete s.collected['_awaitingPaymentMethod'];
    touchSession(s);
    await sendBookingFlow(phone, lang);
    return;
  }

  const pickup = s.collected.pickupAddress || '';
  const dropoff = s.collected.dropoffAddress || '';
  const timeDisplay = s.collected.pickupTime === 'now'
    ? (lang === 'dk' ? 'NU' : lang === 'en' ? 'Now' : 'فوري')
    : (s.collected.pickupTime || '---');

  const stopLine = s.collected.stopAddress && s.collected.stopAddress !== 'none'
    ? (lang === 'ar' ? `\n🛑 محطة: ${s.collected.stopAddress}` : lang === 'dk' ? `\n🛑 Stop: ${s.collected.stopAddress}` : `\n🛑 Stop: ${s.collected.stopAddress}`)
    : '';

  const paymentLabel = PAYMENT_METHOD_LABELS[s.collected.paymentPreference || 'meter']?.(lang) || 'Meter (cash)';

  let summary = lang === 'ar'
    ? `📋 ملخص الحجز:\n\n📍 من: ${pickup}\n📍 إلى: ${dropoff}${stopLine}\n🕐 ${timeDisplay}\n👥 الركاب: ${s.collected.passengerCount}\n💵 الدفع: ${paymentLabel}`
    : lang === 'dk'
      ? `📋 Bookingoversigt:\n\n📍 Fra: ${pickup}\n📍 Til: ${dropoff}${stopLine}\n🕐 ${timeDisplay}\n👥 Passagerer: ${s.collected.passengerCount}\n💵 Betaling: ${paymentLabel}`
      : `📋 Booking summary:\n\n📍 From: ${pickup}\n📍 To: ${dropoff}${stopLine}\n🕐 ${timeDisplay}\n👥 Passengers: ${s.collected.passengerCount}\n💵 Payment: ${paymentLabel}`;

  summary += lang === 'ar'
    ? `\n\n🚕 ${estimate.vtName}\n💰 السعر التقديري: ${estimate.price} DKK (المسافة: ~${Math.round(estimate.distance * 10) / 10} كم)`
    : lang === 'dk'
      ? `\n\n🚕 ${estimate.vtName}\n💰 Estimeret pris: ${estimate.price} DKK (afstand: ~${Math.round(estimate.distance * 10) / 10} km)`
      : `\n\n🚕 ${estimate.vtName}\n💰 Estimated price: ${estimate.price} DKK (distance: ~${Math.round(estimate.distance * 10) / 10} km)`;

  if (estimate.minimumApplied) summary += '\n' + MSG.minimumFareNote[lang](estimate.price);
  summary += waPriceBreakdown(lang, estimate);

  s.collected['_estimatedPrice'] = String(estimate.price);
  if (estimate.lockToken) {
    s.collected['_priceLockToken'] = estimate.lockToken;
  }
  touchSession(s);

  const buttons: { id: string; title: string }[] = lang === 'ar'
    ? [{ id: 'confirm', title: '✅ تأكيد الحجز' }, { id: 'discard', title: '❌ إلغاء' }]
    : lang === 'dk'
      ? [{ id: 'confirm', title: '✅ Bekræft' }, { id: 'discard', title: '❌ Annuller' }]
      : [{ id: 'confirm', title: '✅ Confirm' }, { id: 'discard', title: '❌ Discard' }];

  await sendWAButtons(phone, summary, buttons);
}

async function handleRegistrationFlowSubmission(phone: string, flowData: Record<string, string>, contactName: string) {
  const existingUser = await findUserByPhone(phone);
  const existing = await getUserSession(phone);
  const lang = (existing?.collected?.['_language'] as WaLang) || detectLanguage(Object.values(flowData).filter(Boolean).join(' '));

  if (existingUser) {
    const sess = createSession(phone, { stage: 'booking', userId: existingUser.id, userExists: true, firstName: existingUser.firstName || '', collected: { _language: lang } });
    touchSession(sess);
    await sendWA(phone, HELP_MSG[lang]);
    await sendCommandList(phone, lang);
    return;
  }

  const firstName = (flowData['first_name'] || '').trim();
  const lastName = (flowData['last_name'] || '').trim();
  const email = (flowData['email'] || '').trim();
  const address = (flowData['address'] || '').trim();

  const missing: string[] = [];
  if (!firstName) missing.push(lang === 'ar' ? 'الاسم الأول' : lang === 'dk' ? 'fornavn' : 'first name');
  else if (validateName(firstName)) missing.push(lang === 'ar' ? 'الاسم بأحرف غير صالحة' : lang === 'dk' ? 'ugyldigt fornavn' : 'invalid first name');
  if (!lastName) missing.push(lang === 'ar' ? 'اسم العائلة' : lang === 'dk' ? 'efternavn' : 'last name');
  else if (validateName(lastName)) missing.push(lang === 'ar' ? 'اسم العائلة بأحرف غير صالحة' : lang === 'dk' ? 'ugyldigt efternavn' : 'invalid last name');
  if (!email) missing.push(lang === 'ar' ? 'البريد الإلكتروني' : lang === 'dk' ? 'email' : 'email');
  else if (!EMAIL_REGEX.test(email)) missing.push(lang === 'ar' ? 'صيغة البريد غير صحيحة' : lang === 'dk' ? 'ugyldig email' : 'invalid email');
  if (!address) missing.push(lang === 'ar' ? 'العنوان' : lang === 'dk' ? 'adresse' : 'address');

  if (missing.length) {
    await sendWA(phone, lang === 'ar' ? `ينقصني:\n- ${missing.join('\n- ')}` : `Missing:\n- ${missing.join('\n- ')}`);
    await sendWARegistrationFlow(phone, lang);
    return;
  }

  // لا فحص مسبق للبريد هنا: doRegister يعيد الرسالة العامة الموحدة نفسها
  // (بلا تمييز بين وجود البريد وعدمه) — منع تعداد المستخدمين عبر فلو التسجيل.
  const reg = await doRegister(email, firstName, lastName, phone, address, lang);
  if (!reg.ok) {
    await sendWA(phone, reg.error || 'Registration failed.');
    await sendWARegistrationFlow(phone, lang);
    return;
  }

  const sess = createSession(phone, { stage: 'verify_email', userId: reg.uid!, userExists: true, firstName, collected: { _language: lang } });
  touchSession(sess);
  trackRegistrationCompleted(reg.uid!, phone);
  await sendWA(phone, MSG.regSuccess[lang](email));
}

async function handleMessage(phone: string, text: string, contactName: string) {
  const msgOriginal = text.trim();

  // ---- WhatsApp Flow form submission ----
  if (msgOriginal.startsWith('[FLOW:')) {
    try {
      const flowData = JSON.parse(msgOriginal.slice(6, -1));
      const isReg = flowData && typeof flowData === 'object'
        && (flowData['email'] !== undefined || flowData['first_name'] !== undefined || flowData['last_name'] !== undefined);
      if (isReg) {
        await handleRegistrationFlowSubmission(phone, flowData, contactName);
      } else {
        await handleBookingFlowSubmission(phone, flowData, contactName);
      }
    } catch (e) {
      logWAError('flow_parse_failed', e);
    }
    return;
  }

  // Parse location share prefix [LOC:lat,lon]
  let msg = msgOriginal;
  let sharedLat: number | null = null;
  let sharedLon: number | null = null;
  const locMatch = msg.match(/^\[LOC:([\d.]+),([\d.]+)\]\s*/);
  if (locMatch) {
    sharedLat = Number(locMatch[1]);
    sharedLon = Number(locMatch[2]);
    msg = msg.slice(locMatch[0].length).trim() || '\u{1F4CD} Shared location';
  }

  // ---- Reset ----
  // ToLower for fast matching
  const cancelLower = msg.toLowerCase();

  // Help keywords
  if (cancelLower === 'help' || cancelLower === 'hjælp' || cancelLower === 'hjaelp' || cancelLower === 'مساعدة' || cancelLower === 'مساعده' || cancelLower === 'اوامر' || cancelLower === 'أوامر' || cancelLower === 'commands' || cancelLower === 'kommandoer') {
    const lang = detectLanguage(msg);
    await sendWA(phone, HELP_MSG[lang]);
    await sendCommandList(phone, lang);
    return;
  }

  if (msg === '/reset' || msg === '/start') {
    resetSession(phone);
    const u = await findUserByPhone(phone);
    if (u) {
      if (!u.emailVerified) {
        const lang = detectLanguage(msg);
        const sess = createSession(phone, { stage: 'verify_email', userId: u.id, userExists: true, firstName: u.firstName, collected: { _language: lang } });
        touchSession(sess);
        await sendWA(phone, MSG.verifyPrompt[lang](u.firstName, u.email));
        return;
      }
      const lang = detectLanguage(msg);
      const sess = createSession(phone, { stage: 'booking', userId: u.id, userExists: true, firstName: u.firstName, collected: { _language: lang } });
      touchSession(sess);
      await sendWA(phone, HELP_MSG[lang]);
      await sendCommandList(phone, lang);
    } else {
      touchSession(createSession(phone));
      const lang = detectLanguage(msg);
      await sendWARegistrationFlow(phone, lang);
    }
    return;
  }

  // ---- Edit ride (no number): find the user's active ride and ask what to change ----
  if (/^(edit|تعديل|rediger|ændre|ændr|تغيير)$/i.test(msg)) {
    await handleEditActiveRide(phone);
    return;
  }

  // ---- Edit ride address (for scheduled rides) ----
  // Commands: "edit 150", "تعديل 150", "rediger 150", "تغيير عنوان 150", "ændre 150"
  const editRideMatch = msg.match(/(?:edit|تعديل|rediger|تغيير عنوان|تغيير|ændr[e]?)\s*#?\s*(\d+)/i);
  if (editRideMatch) {
    await handleEditRideAddress(phone, parseInt(editRideMatch[1]));
    return;
  }

  // ---- Meter price confirmation (from WhatsApp buttons) ----
  const meterYesMatch = msg.match(/^meter_yes_(\d+)$/);
  const meterNoMatch = msg.match(/^meter_no_(\d+)$/);
  if (meterYesMatch || meterNoMatch) {
    const rideId = parseInt(meterYesMatch ? meterYesMatch[1] : meterNoMatch![1]);
    const isYes = !!meterYesMatch;
    await handleMeterConfirmation(phone, rideId, isYes, (lang) => sendCommandList(phone, lang as WaLang));
    return;
  }

  // ---- Meter dispute: rider entering actual price ----
  {
    const existing = await getUserSession(phone);
    if (existing?.collected?.['_meterDisputeRideId']) {
      const handled = await handleMeterDisputeInput(phone, msg);
      if (handled) return;
    }
  }

  // ---- Rating: star button clicks ----
  {
    const rateMatch = msg.match(/^rate_([1-5])_(\d+)$/);
    if (rateMatch) {
      const starRating = parseInt(rateMatch[1]);
      const rateRideId = parseInt(rateMatch[2]);
      await handleRatingClick(phone, rateRideId, starRating);
      return;
    }
  }

  // ---- Rating: complaint confirmation buttons ----
  {
    const complaintYesMatch = msg.match(/^complaint_yes_(\d+)$/);
    const complaintNoMatch = msg.match(/^complaint_no_(\d+)$/);
    if (complaintYesMatch || complaintNoMatch) {
      const complaintRideId = parseInt(complaintYesMatch ? complaintYesMatch[1] : complaintNoMatch![1]);
      await handleComplaintConfirm(phone, complaintRideId, !!complaintYesMatch);
      return;
    }
  }

  // ---- Rating: rider entering complaint description ----
  {
    const existing = await getUserSession(phone);
    if (existing?.collected?.['_ratingAwaitingComplaint']) {
      const handled = await handleRatingComplaintInput(phone, msg);
      if (handled) return;
    }
  }

  // ---- Command menu list clicks ----
  {
    const cmdMatch = msg.match(/^(cmd_\w+)$/);
    if (cmdMatch) {
      await handleCommandClick(phone, cmdMatch[1]);
      return;
    }
  }

  // ---- Cancel ride button (from booking confirmation / driver assigned) ----
  {
    const cancelBtnMatch = msg.match(/^cancel_ride_(\d+)$/);
    if (cancelBtnMatch) {
      const existing = await getUserSession(phone);
      const lang = (existing?.collected?.['_language'] as WaLang) || detectLanguage(msg);
      await runCancelFlow(phone, lang, existing, parseInt(cancelBtnMatch[1], 10));
      return;
    }
  }

  // ---- Rebook: awaiting ride number after clicking the Rebook command ----
  {
    const existing = await getUserSession(phone);
    if (existing?.collected?.['_awaitingRebookNumber'] === 'true') {
      const num = parseInt(msg, 10);
      delete existing.collected['_awaitingRebookNumber'];
      touchSession(existing);
      const l = (existing.collected['_language'] as WaLang) || detectLanguage(msg);
      if (Number.isFinite(num) && num > 0) {
        await handleRebook(phone, num);
      } else {
        await sendWA(phone, l === 'ar' ? '❌ رقم غير صحيح. أرسل رقم الرحلة.' : l === 'dk' ? '❌ Ugyldigt nummer. Send tur nummeret.' : '❌ Invalid number. Send the ride number.');
      }
      return;
    }
  }

  // ---- Favorites: list ----
  if (msg === '/favorites' || cancelLower === 'مفضلة' || cancelLower === 'مفضله' || cancelLower === 'favoritter' || cancelLower === 'favorites') {
    await handleFavoritesList(phone, msg);
    return;
  }

  // ---- Favorites: delete (before save to avoid matching) ----
  {
    const delMatch = msg.match(/^(?:delete|حذف|slet)\s+(\d+)$/i);
    if (delMatch) {
      await handleFavoriteDelete(phone, parseInt(delMatch[1]));
      return;
    }
  }

  // ---- Favorites: save ----
  {
    const saveMatch = msg.match(/^(?:save|احفظ|gem)\s+(\S.{1,80}?)\s+(\S.{3,200})$/i);
    if (saveMatch) {
      await handleFavoriteSave(phone, saveMatch[1].trim(), saveMatch[2].trim());
      return;
    }
  }

  // ---- Ride History ----
  if (msg === '/history' || cancelLower === 'تاريخي' || cancelLower === 'تاريخ' || cancelLower === 'historik' || cancelLower === 'history') {
    await handleRideHistory(phone, msg);
    return;
  }

  // ---- Fast keyword check (greetings) ----
  const greeting = isGreeting(msg);
  if (greeting) {
    const lang = greeting.lang;
    const existing = await getUserSession(phone);

    // Check database if no session or user not flagged in session
    let isRegistered = existing?.userExists || false;
    let dbUser = null;
    if (!isRegistered) {
      dbUser = await findUserByPhone(phone);
      isRegistered = !!dbUser;
    }

    if (isRegistered) {
      const u = dbUser || (existing?.userId ? await findUserByPhone(phone) : null) || { firstName: 'there' } as any;
      const name = u?.firstName || existing?.firstName || (lang === 'ar' ? 'مرحباً' : 'there');
      const emailVerified = u?.emailVerified !== false;
      if (!emailVerified) {
        const sess = createSession(phone, {
          stage: 'verify_email', userId: existing?.userId || u?.id || null,
          userExists: true, firstName: name,
          collected: { _language: lang },
        });
        touchSession(sess);
        await sendWA(phone, MSG.verifyPrompt[lang](name, u?.email || 'your email'));
      } else {
        const sess = createSession(phone, {
          stage: 'booking', userId: existing?.userId || u?.id || null,
          userExists: true, firstName: name,
          collected: { _language: lang },
        });
        touchSession(sess);
        await sendWA(phone, HELP_MSG[lang]);
        await sendCommandList(phone, lang);
      }
    } else {
      // New user — start registration form
      const s2 = createSession(phone, { collected: { _language: lang } });
      touchSession(s2);
      await sendWARegistrationFlow(phone, lang);
    }
    return;
  }

  // ---- Cancel booking: uniform 3-minute rule ----
  if (cancelLower === 'cancel' || cancelLower === 'إلغاء' || cancelLower === 'الغاء' || cancelLower === 'annuller') {
    const existing = await getUserSession(phone);
    const lang = (existing?.collected?.['_language'] as WaLang) || detectLanguage(msg);
    await runCancelFlow(phone, lang, existing);
    return;
  }

  // ---- Confirm booking (after summary / edit ride) ----
  if (cancelLower === 'confirm' || cancelLower === 'تأكيد' || cancelLower === 'تاكيد' || cancelLower === 'bekræft') {
    const existing = await getUserSession(phone);
    // Check if this is an edit ride confirmation
    if (existing?.collected?.['_editRideId'] && existing.collected['_awaitingConfirm'] === 'true') {
      delete existing.collected['_awaitingConfirm'];
      touchSession(existing);
      await handleEditRideConfirm(phone);
      return;
    }
    if (existing && existing.collected['_awaitingConfirm'] === 'true') {
      delete existing.collected['_awaitingConfirm'];
      touchSession(existing);
      await handleConfirmBooking(existing, phone, (existing.collected['_language'] as 'ar' | 'dk' | 'en') || 'en');
    } else {
      const lang = (existing?.collected?.['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
      await sendWA(phone, lang === 'ar' ? 'لا يوجد حجز بانتظار التأكيد. أرسل /reset للبدء من جديد.' : lang === 'dk' ? 'Ingen booking venter på bekræftelse. Send /reset for at starte forfra.' : 'No booking awaiting confirmation. Send /reset to start over.');
    }
    return;
  }

  // ---- Discard booking / edit ride ----
  if (cancelLower === 'discard' || cancelLower === 'تجاهل') {
    const existing = await getUserSession(phone);
    // Check if discarding an edit ride
    if (existing?.collected?.['_editRideId'] && existing.collected['_awaitingConfirm'] === 'true') {
      const lang = (existing.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
      delete existing.collected['_editRideId']; delete existing.collected['_editNewAddress'];
      delete existing.collected['_editNewField']; delete existing.collected['_editOriginalPickup'];
      delete existing.collected['_editOriginalDropoff']; delete existing.collected['_editOriginalStop'];
      delete existing.collected['_awaitingConfirm']; delete existing.collected['_estimatedPrice'];
      existing.collected = { _language: lang }; existing.chatHistory = []; existing.stage = 'booking';
      touchSession(existing);
      await sendWA(phone, RESET_MSG[lang]);
      return;
    }
    if (existing && existing.collected['_awaitingConfirm'] === 'true') {
      const lang = (existing.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
      existing.collected = { _language: lang };
      existing.chatHistory = [];
      existing.stage = 'booking';
      delete existing.collected['_awaitingConfirm'];
      touchSession(existing);
      await sendWA(phone, RESET_MSG[lang]);
    } else {
      const lang = (existing?.collected?.['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
      await sendWA(phone, lang === 'ar' ? 'لا يوجد حجز بانتظار التأكيد.' : lang === 'dk' ? 'Ingen booking venter på bekræftelse.' : 'No booking awaiting confirmation.');
    }
    return;
  }

  // ---- Edit ride: handle which address field to change ----
  if (cancelLower === 'edit_pickup' || cancelLower === 'edit_dropoff' || cancelLower === 'edit_stop') {
    const existing = await getUserSession(phone);
    if (existing?.collected?.['_editRideId'] && existing.collected['_awaitingEditChoice'] === 'true') {
      delete existing.collected['_awaitingEditChoice'];
      existing.collected['_editField'] = cancelLower === 'edit_pickup' ? 'pickup' : cancelLower === 'edit_dropoff' ? 'dropoff' : 'stop';
      touchSession(existing);
      const lang = (existing.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
      const prompt = lang === 'ar'
        ? 'الرجاء كتابة العنوان الجديد كاملاً مع الرمز البريدي والمدينة.'
        : lang === 'dk'
          ? 'Skriv venligst den nye fulde adresse med postnummer og by.'
          : 'Please write the new full address with postal code and city.';
      await sendWA(phone, prompt);
      return;
    }
  }

  // ---- Edit ride: receive new address input ----
  {
    const existing = await getUserSession(phone);
    if (existing?.collected?.['_editRideId'] && existing.collected['_editField'] && !existing.collected['_awaitingConfirm']) {
      const handled = await handleEditAddressInput(phone, msg);
      if (handled) return;
    }
  }

  // ---- Rebook a past ride ----
  const rebookMatch = msg.match(/(?:rebook|إعادة حجز|اعادة حجز|اعد حجز|إعادة رحلة|اعادة رحلة|re-?book)\s*#?\s*(\d+)/i);
  if (rebookMatch) {
    const rideId = parseInt(rebookMatch[1]);
    await handleRebook(phone, rideId);
    return;
  }

  // ---- Get or init session ----
  let s = await getUserSession(phone);
  if (!s) {
    const u = await findUserByPhone(phone);
    if (u) {
      if (!u.emailVerified) {
        const lang = detectLanguage(msg);
        s = createSession(phone, { stage: 'verify_email', userId: u.id, userExists: true, firstName: u.firstName, collected: { _language: lang } });
        touchSession(s);
        await sendWA(phone, MSG.verifyPrompt[lang](u.firstName, u.email));
        return;
      }
      s = createSession(phone, { stage: 'menu', userId: u.id, userExists: true, firstName: u.firstName });
    } else {
      s = createSession(phone, { stage: 'registration' });
      touchSession(s);
      const lang = detectLanguage(msg);
      await sendWARegistrationFlow(phone, lang);
      return;
    }
    touchSession(s);
  }

  // Store shared location coordinates in session
  if (sharedLat !== null && sharedLon !== null) {
    s.collected['_sharedLat'] = String(sharedLat);
    s.collected['_sharedLon'] = String(sharedLon);
    touchSession(s);
  }

  // ---- Location shared while waiting for the pickup (flow "send my location") ----
  if (s.collected['_awaitingLocation'] === 'pickup') {
    const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
    const pickupText = msg.trim().startsWith('\u{1F4CD}') ? '' : msg.trim();
    delete s.collected['_awaitingLocation'];
    if (pickupText) s.collected.pickupAddress = pickupText;
    touchSession(s);
    await sendWA(phone, lang === 'ar'
      ? `✅ تم استلام موقعك${pickupText ? `: ${pickupText}` : ''} — جارٍ المتابعة...`
      : lang === 'dk'
        ? `✅ Din placering er modtaget${pickupText ? `: ${pickupText}` : ''} — fortsætter...`
        : `✅ Location received${pickupText ? `: ${pickupText}` : ''} — continuing...`);
    if (!s.collected.pickupAddress && sharedLat !== null && sharedLon !== null) {
      // Fallback: keep raw coordinates as the pickup so booking can continue
      s.collected.pickupAddress = `${sharedLat.toFixed(6)}, ${sharedLon.toFixed(6)}`;
      touchSession(s);
    }
    await finishBookingSubmission(s, phone, lang, s.userId!);
    return;
  }

  // ---- Scheduled time asked after flow submission (when=schedule بدون وقت) ----
  if (s.collected['_awaitingScheduledTime'] === 'true') {
    const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
    if (/^(now|nu|الآن|الان)$/i.test(msg.trim())) {
      delete s.collected['_awaitingScheduledTime'];
      s.collected.pickupTime = 'now';
      delete s.collected.pickupTimeISO;
      touchSession(s);
      await finishBookingSubmission(s, phone, lang, s.userId!);
      return;
    }
    const parsed = parseRelativeDate(msg);
    if (parsed) {
      delete s.collected['_awaitingScheduledTime'];
      s.collected.pickupTime = msg.trim();
      s.collected.pickupTimeISO = formatDateISO(parsed);
      touchSession(s);
      await finishBookingSubmission(s, phone, lang, s.userId!);
      return;
    }
    await sendWA(phone, lang === 'ar'
      ? '❌ لم أفهم الموعد. اكتب التاريخ والوقت (مثل: غداً 08:00) أو "الآن".'
      : lang === 'dk'
        ? '❌ Jeg forstod ikke tidspunktet. Skriv dato og tid (f.eks. i morgen kl. 08:00) eller "nu".'
        : '❌ I did not understand the time. Write the date and time (e.g. tomorrow 08:00) or "now".');
    return;
  }

  // ---- Unregistered user guard: route to registration form ----
  if (!s.userExists && s.stage !== 'verify_email') {
    const lang = detectLanguage(msg);
    await sendWARegistrationFlow(phone, lang);
    return;
  }

  // ---- Booking intent: open the booking form for registered users ----
  if (s.userExists && s.stage !== 'verify_email' && BOOKING_INTENT_REGEX.test(msg)) {
    await sendBookingFlow(phone, (s.collected['_language'] as WaLang) || detectLanguage(msg));
    return;
  }

  // ---- Email verification (before AI processing) ----
  if (s.stage === 'verify_email') {
    const code = msg.replace(/\s/g, '');

    // Handle resend request
    if (msg.toLowerCase() === 'resend' || msg === 'إعادة' || msg === 'اعادة') {
      const user = await prisma.user.findUnique({
        where: { id: s.userId! },
        select: { email: true, firstName: true, language: true },
      });
      if (!user) {
        const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
        await sendWA(phone, lang === 'ar' ? 'خطأ. أرسل /reset للبدء من جديد.' : lang === 'dk' ? 'Fejl. Send /reset for at starte forfra.' : 'Error. Send /reset to start over.');
        return;
      }

      const newCode = String(crypto.randomInt(100000, 1000000));
      await prisma.user.update({
        where: { id: s.userId! },
        data: { emailVerifyCode: newCode, emailVerifyExpires: new Date(Date.now() + 36e5) },
      });

      const userLang = normalizeLang(user.language);
      const { subject, html } = emailVerifyCode(userLang, user.firstName || '', newCode);
      sendEmail(user.email, subject, html).catch(() => {});

      const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
      await sendWA(phone, MSG.codeResent[lang](user.email));
      return;
    }
    if (/^\d{6}$/.test(code)) {
      const user = await prisma.user.findUnique({
        where: { id: s.userId! },
        select: { emailVerifyCode: true, emailVerifyExpires: true, email: true },
      });

      if (!user) {
        const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
        await sendWA(phone, lang === 'ar' ? 'خطأ. أرسل /reset للبدء من جديد.' : lang === 'dk' ? 'Fejl. Send /reset for at starte forfra.' : 'Error. Send /reset to start over.');
        return;
      }

      if (user.emailVerifyCode === code) {
        if (user.emailVerifyExpires && new Date(user.emailVerifyExpires) < new Date()) {
          const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
          await sendWA(phone, MSG.codeExpired[lang]);
          return;
        }

        await prisma.user.update({
          where: { id: s.userId! },
          data: { emailVerified: true, emailVerifyCode: null, emailVerifyExpires: null },
        });

        s.stage = 'menu'; s.userExists = true;
        touchSession(s);

        const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
        await sendWA(phone, MSG.emailVerified[lang](s.firstName));
        return;
      } else {
        const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
        await sendWA(phone, MSG.wrongCode[lang]);
        return;
      }
    }

    // Not a 6-digit code - check if user wants to skip/reset
    if (msg === '/reset' || msg === '/start') {
      resetSession(phone);
      const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
      s = createSession(phone, { stage: 'menu', userId: s.userId, userExists: true, firstName: s.firstName, collected: { _language: lang } });
      touchSession(s);
      await sendWA(phone, RESET_MSG[lang]);
      return;
    }

    // Ask for code again with hint
    const lang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || detectLanguage(msg);
    await sendWA(phone, MSG.askCode[lang]);
    return;
  }

  // ---- Dynamic payment method selection (WhatsApp interactive list) ----
  if (s.collected['_awaitingPaymentMethod'] && /^pay_/.test(msg)) {
    const methodKey = msg.slice(4);
    const VALID_PAYMENT_KEYS = ['meter', 'fixed', 'invoice', 'paypal', 'revolut'];
    if (VALID_PAYMENT_KEYS.includes(methodKey)) {
      const plang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';

      // اعتماد طريقة الدفع فقط من قائمة الطرق المتاحة والنشطة لهذا العميل:
      // أي مفتاح يُكتب يدوياً وغير معروض في القائمة يُرفض ولا يُعتمد إطلاقاً.
      const paymentUser = await resolveWaUser(prisma as any, phone, s.userId);
      if (!paymentUser) {
        await sendWA(
          phone,
          plang === 'ar'
            ? '❌ لم نتمكن من ربط هذا الطلب بحسابك.'
            : plang === 'dk'
              ? '❌ Vi kunne ikke knytte dette til din konto.'
              : '❌ We could not link this request to your account.'
        );
        return;
      }
      const availableMethods = await getAvailablePaymentMethodsForUser(paymentUser.id);
      const availableKeys = availableMethods.map((m) => m.key);
      if (!isPaymentMethodAvailable(availableKeys, methodKey)) {
        await sendWA(
          phone,
          plang === 'ar'
            ? 'طريقة الدفع هذه غير متاحة لحسابك حالياً. يرجى اختيار طريقة دفع أخرى.'
            : plang === 'dk'
              ? 'Denne betalingsmetode er ikke tilgængelig for din konto i øjeblikket. Vælg venligst en anden betalingsmetode.'
              : 'This payment method is not available for your account right now. Please choose another payment method.'
        );
        return;
      }
      delete s.collected['_awaitingPaymentMethod'];
      s.collected.paymentPreference = methodKey;
      touchSession(s);
      await sendBookingSummaryAndConfirm(s, phone, plang);
      return;
    }
  }

  // ---- Payment button handling (from WhatsApp interactive buttons) ----
  if ((cancelLower === 'meter' || cancelLower === 'fixed') && s.stage === 'payment') {
    s.collected.paymentPreference = cancelLower;
    // Remove awaiting confirm if present (from clicking a payment button while at summary)
    delete s.collected['_awaitingConfirm'];
    touchSession(s);

    // Check if all required fields are collected → show summary directly
    if (s.collected.pickupAddress && s.collected.dropoffAddress && s.collected.pickupTime && (s.collected.vehicleTypePreference || s.collected.passengerCount || s.collected.vehicleTypeId) && s.collected.paymentPreference) {
      s.collected['_awaitingConfirm'] = 'true';
      touchSession(s);
      const estimate = await computePriceEstimate(s);
      let replyText = s.chatHistory.length > 0 ? '' : '📋 ';
      if (estimate) {
        const plang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
        const priceLine = (plang === 'ar'
          ? `🚕 ${estimate.vtName}\n💰 السعر التقديري: ${estimate.price} DKK (المسافة: ~${Math.round(estimate.distance * 10) / 10} كم)`
          : plang === 'dk'
            ? `🚕 ${estimate.vtName}\n💰 Estimeret pris: ${estimate.price} DKK (afstand: ~${Math.round(estimate.distance * 10) / 10} km)`
            : `🚕 ${estimate.vtName}\n💰 Estimated price: ${estimate.price} DKK (distance: ~${Math.round(estimate.distance * 10) / 10} km)`)
          + waPriceBreakdown(plang, estimate);
        replyText += priceLine;
        s.collected['_estimatedPrice'] = String(estimate.price);
        if (estimate.lockToken) {
          s.collected['_priceLockToken'] = estimate.lockToken;
        }
        if (estimate.minimumApplied) {
          replyText += '\n' + MSG.minimumFareNote[plang](estimate.price);
        }
      } else {
        const plang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
        replyText += plang === 'ar' ? '\n\n⚠️ تعذر حساب السعر التقديري.' : plang === 'dk' ? '\n\n⚠️ Kunne ikke beregne estimeret pris.' : '\n\n⚠️ Could not calculate estimated price.';
      }
      const sumLang = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
      const summaryButtons: { id: string; title: string }[] = sumLang === 'ar'
        ? [{ id: 'confirm', title: '✅ تأكيد الحجز' }, { id: 'discard', title: '❌ إلغاء' }]
        : sumLang === 'dk'
          ? [{ id: 'confirm', title: '✅ Bekræft' }, { id: 'discard', title: '❌ Annuller' }]
          : [{ id: 'confirm', title: '✅ Confirm' }, { id: 'discard', title: '❌ Discard' }];
      await sendWAButtons(phone, replyText, summaryButtons);
    } else {
      // Need more info - let AI handle it
      let aiFallback: AIResponse;
      try {
        aiFallback = await processMessage({
          userMessage: msg, userExists: s.userExists, stage: 'booking',
          collected: s.collected, chatHistory: s.chatHistory,
        });
      } catch {
        await sendWA(phone, 'Sorry, an error occurred. Send /reset to start over.');
        return;
      }
      if (aiFallback.collected) {
        for (const [k, v] of Object.entries(aiFallback.collected)) {
          if (v) s.collected[k] = String(v);
        }
      }
      s.chatHistory.push({ role: 'user', content: msg }, { role: 'assistant', content: aiFallback.reply });
      if (s.chatHistory.length > 20) s.chatHistory = s.chatHistory.slice(-20);
      const newLang = aiFallback.language || 'en';
      s.collected['_language'] = newLang;
      if (aiFallback.action === 'show_summary') {
        s.stage = 'payment';
        s.collected['_awaitingConfirm'] = 'true';
        touchSession(s);
        const est = await computePriceEstimate(s);
        let rText = aiFallback.reply;
        if (est) {
          const pl = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
          rText += (pl === 'ar'
            ? `\n\n🚕 ${est.vtName}\n💰 السعر التقديري: ${est.price} DKK (~${Math.round(est.distance * 10) / 10} كم)`
            : pl === 'dk'
              ? `\n\n🚕 ${est.vtName}\n💰 Estimeret pris: ${est.price} DKK (~${Math.round(est.distance * 10) / 10} km)`
              : `\n\n🚕 ${est.vtName}\n💰 Estimated price: ${est.price} DKK (~${Math.round(est.distance * 10) / 10} km)`)
            + waPriceBreakdown(pl, est);
          s.collected['_estimatedPrice'] = String(est.price);
          if (est.minimumApplied) {
            rText += '\n' + MSG.minimumFareNote[pl](est.price);
          }
        }
        const sl = (s.collected['_language'] as 'ar' | 'dk' | 'en') || 'en';
        const sBtns = sl === 'ar'
          ? [{ id: 'confirm', title: '✅ تأكيد الحجز' }, { id: 'discard', title: '❌ إلغاء' }]
          : sl === 'dk'
            ? [{ id: 'confirm', title: '✅ Bekræft' }, { id: 'discard', title: '❌ Annuller' }]
            : [{ id: 'confirm', title: '✅ Confirm' }, { id: 'discard', title: '❌ Discard' }];
        await sendWAButtons(phone, rText, sBtns);
      } else {
        await sendWA(phone, aiFallback.reply);
        touchSession(s);
      }
    }
    return;
  }

  // ---- No conversational booking: route everything to the form or help ----
  const fallbackLang = (s.collected['_language'] as WaLang) || detectLanguage(msg);
  await sendWA(phone, HELP_MSG[fallbackLang]);
  await sendCommandList(phone, fallbackLang);
  touchSession(s);
  return;
}

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  if (sp.get('hub.mode') === 'subscribe' && sp.get('hub.verify_token') === process.env.WHATSAPP_VERIFY_TOKEN) {
    return new NextResponse(sp.get('hub.challenge'), { status: 200 });
  }
  return new NextResponse('Forbidden', { status: 403 });
}

export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text();
    const signature = request.headers.get('X-Hub-Signature-256');
    if (!signature || !verifyWhatsAppSignature(rawBody, signature)) {
      return NextResponse.json({ status: 'error' }, { status: 403 });
    }
    const body = JSON.parse(rawBody);
    if (body.object !== 'whatsapp_business_account') {
      return NextResponse.json({ status: 'ok' });
    }

    const tasks: Promise<void>[] = [];
    const MAX_MESSAGES = 50;
    let messageCount = 0;

    for (const entry of (body.entry || [])) {
      for (const change of (entry.changes || [])) {
        if (change.field !== 'messages') continue;
        const value = change.value || {};
        const messages = value.messages || [];
        const contacts = value.contacts || [];

        for (let i = 0; i < messages.length && messageCount < MAX_MESSAGES; i++) {
          const msg = messages[i];
          messageCount++;
          const contact = contacts[i] || contacts[0] || {};
          const phone = contact.wa_id || msg.from;
          if (!phone) continue;

          // Skip redelivered messages (Meta retries can cause duplicate charges)
          if (await isDuplicateMessageId(msg.id)) continue;

          // Per-phone rate limit to prevent cost-abuse (OpenAI) and DB spam
          try {
            await limitOrThrow(`wa-inbound:${phone}`, { points: 20, durationSec: 60 });
          } catch {
            sendWA(phone, 'You are sending messages too quickly. Please wait a moment.').catch(() => {});
            continue;
          }

          let text = '';
          let msgType = 'text';
          if (msg.type === 'text') text = msg.text?.body || '';
          else if (msg.type === 'interactive') {
            msgType = 'interactive';
            const ix = msg.interactive || {};
            if (ix.type === 'nfm_reply') {
              msgType = 'flow';
              const nfm = ix.nfm_reply || {};
              const raw = nfm.response_json;
              let flowData: Record<string, unknown> = {};
              try {
                flowData = typeof raw === 'string' ? JSON.parse(raw) : (raw && typeof raw === 'object' ? raw : {});
              } catch {}
              text = `[FLOW:${JSON.stringify(flowData)}]`;
            } else {
              const br = ix.button_reply || ix.list_reply || {};
              text = br.id || '';
              if (!text && br.title) text = br.title;
            }
          } else if (msg.type === 'location') {
            msgType = 'location';
            const loc = msg.location || {};
            const lat = Number(loc.latitude);
            const lon = Number(loc.longitude);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) { tasks.push(sendWA(phone, 'Invalid location.').then(() => {})); continue; }
            const addrFromMeta = loc.address || '';
            const nameFromMeta = loc.name || '';
            const reversedAddr = await reverseGeocode(lat, lon);
            const addrText = reversedAddr || addrFromMeta || nameFromMeta || `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
            text = `[LOC:${lat},${lon}] ${addrText}`;
          }

          if (!text) { tasks.push(sendWA(phone, 'Please send a text message.').then(() => {})); continue; }

          // Log inbound message
          (prisma as any).whatsAppMessage.create({
            data: {
              phone,
              direction: 'inbound',
              type: msgType,
              content: text,
              status: 'sent',
            },
          }).catch(() => {});

          tasks.push(enqueuePhoneMessage(phone, text, contact.profile?.name || ''));
        }
      }
    }

    // Respond to Meta immediately
    const response = NextResponse.json({ status: 'ok' });
    Promise.allSettled(tasks).catch(() => {});
    return response;

  } catch (error) {
    logWAError('webhook_fatal', error);
    return NextResponse.json({ status: 'error' }, { status: 500 });
  }
}

// خطاف اختبارات السيناريو (scripts/test-whatsapp-scenarios.ts):
// لا يُستخدم تصدير إضافي لأن أنواع Next المولدة ترفض أي تصدير غير HTTP.
if (process.env.NODE_ENV !== 'production') {
  (globalThis as any).__waScenarioHandlers = {
    runCancelFlow,
    handleEditRideConfirm,
    finishBookingSubmission,
    handleMessage,
    handleRegistrationFlowSubmission,
    handleRideHistory,
    handleRebook,
    parseRelativeDate,
  };
}
