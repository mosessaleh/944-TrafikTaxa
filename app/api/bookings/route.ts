import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';
import { safeEstimateDistanceFinal, resolveVerifiedLocation } from '@/lib/geocode-safe';
import { computePrice } from '@/lib/price';
import { validateCSRFMiddleware } from '@/lib/csrf';
import { clientIpKey, limitOrThrow, limitCSRFValidationFailures } from '@/lib/rate-limit';
import { sanitizeInput } from '@/lib/sanitize';
import { assessBookingRisk, updateBookingRisk } from '@/lib/risk-assessment';
import { calculateDistance } from '@/lib/distance';
import { authorizeCardPayment } from '@/lib/payment-processor';
import { notifyBookingConfirmedUnified } from '@/lib/notification-service';
import { getInternalApiKey } from '@/lib/internal-api';
import { verifyPriceQuote, normalizeAddressForMatch, type PriceQuotePayload } from '@/lib/price-lock';

const prismaAny = prisma as any;

type SettingsMinControls = {
  minScheduledLeadMinutes: number;
  minScheduledPrice: number;
  allowImmediateBooking: boolean;
  allowScheduledBooking: boolean;
};

type BookingHistoryRow = {
  id: number;
  riderName: string;
  passengers: number | null;
  pickupAddress: string;
  dropoffAddress: string;
  stopAddress: string | null;
  scheduled: boolean | number | null;
  pickupTime: Date | string;
  distanceKm: number | null;
  durationMin: number | null;
  price: number;
  status: string;
  explanation: string | null;
  cancellationReason: string | null;
  canceledBy: string | null;
  paymentStatus: string | null;
  paymentMethod: string | null;
  vehicleTypeId: number;
  driverNote: string | null;
  customerRating: number | null;
  customerReview: string | null;
  customerRatedAt: Date | string | null;
  createdAt: Date | string;
  driverId: number | null;
  vehicleTypeTitle: string | null;
  vehicleTypeCapacity: number | null;
};

async function getRideHistoryColumns() {
  // SAFE: static INFORMATION_SCHEMA query, no user input
  const rows = await prisma.$queryRawUnsafe<Array<{ COLUMN_NAME?: string; column_name?: string }>>(
    `
      SELECT COLUMN_NAME
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'Ride'
        AND COLUMN_NAME IN (
          'driverNote',
          'customerRating',
          'customerReview',
          'customerRatedAt',
          'cancellationReason',
          'canceledBy'
        )
    `
  );

  return new Set(
    (Array.isArray(rows) ? rows : [])
      .map((row) => String(row?.COLUMN_NAME || row?.column_name || ''))
      .filter(Boolean)
  );
}

function normalizeMinInt(value: unknown, fallback = 0) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.round(parsed));
}

function normalizeBooleanFlag(value: unknown, fallback = true) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
}

async function getSettingsMinimumControls(): Promise<SettingsMinControls> {
  const [settings, bookingModeRows] = await Promise.all([
    prisma.settings.findUnique({ where: { id: 1 } }),
    // SAFE: static query, no user input
    prisma.$queryRawUnsafe<Array<{ allowImmediateBooking?: unknown; allowScheduledBooking?: unknown }>>(
      'SELECT `allowImmediateBooking`, `allowScheduledBooking` FROM `Settings` WHERE `id` = 1 LIMIT 1'
    ).catch(() => [])
  ]);

  const bookingMode = Array.isArray(bookingModeRows) && bookingModeRows.length > 0
    ? bookingModeRows[0]
    : null;

  const allowImmediateBookingRaw = bookingMode?.allowImmediateBooking ?? (settings as any)?.allowImmediateBooking;
  const allowScheduledBookingRaw = bookingMode?.allowScheduledBooking ?? (settings as any)?.allowScheduledBooking;

  return {
    minScheduledLeadMinutes: normalizeMinInt((settings as any)?.minScheduledLeadMinutes, 60),
    minScheduledPrice: normalizeMinInt((settings as any)?.minScheduledPrice, 0),
    allowImmediateBooking: normalizeBooleanFlag(allowImmediateBookingRaw, true),
    allowScheduledBooking: normalizeBooleanFlag(allowScheduledBookingRaw, true)
  };
}

// Validation schema for booking creation
const BOOKING_SLOT_MINUTES = 15;

const createBookingSchema = z.object({
  riderName: z.string()
    .min(2, "Rider name must be at least 2 characters")
    .max(100, "Rider name is too long"),
  pickupAddress: z.string()
    .min(3, "Pickup address must be at least 3 characters")
    .max(500, "Pickup address is too long"),
  dropoffAddress: z.string()
    .min(3, "Dropoff address must be at least 3 characters")
    .max(500, "Dropoff address is too long"),
  stopAddress: z.string()
    .min(3, "Stop address must be at least 3 characters")
    .max(500, "Stop address is too long")
    .optional()
    .nullable(),
  pickupLat: z.number().min(-90).max(90).optional().nullable(),
  pickupLon: z.number().min(-180).max(180).optional().nullable(),
  stopLat: z.number().min(-90).max(90).optional().nullable(),
  stopLon: z.number().min(-180).max(180).optional().nullable(),
  dropoffLat: z.number().min(-90).max(90).optional().nullable(),
  dropoffLon: z.number().min(-180).max(180).optional().nullable(),
  vehicleTypeId: z.number().int().positive("Invalid vehicle type"),
  scheduled: z.boolean(),
  pickupTime: z.string(),
  driverNote: z.string()
    .max(500, "Driver note is too long")
    .optional()
    .nullable(),
  // قفل سعر موقّع من عرض سابق — إن كان صالحاً ومطابقاً تُعتمد قيمه دون إعادة حساب
  quoteToken: z.string().max(4000).optional(),
}).superRefine((data, ctx) => {
  const now = new Date();
  const maxFuture = new Date();
  maxFuture.setDate(now.getDate() + 90);

  const hasStopAddress = Boolean(data.stopAddress && data.stopAddress.trim());
  const hasStopCoords = data.stopLat !== null && data.stopLat !== undefined
    || data.stopLon !== null && data.stopLon !== undefined;

  if (hasStopCoords && !hasStopAddress) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['stopAddress'],
      message: 'Stop address is required when stop coordinates are provided'
    });
  }

  const addPickupError = (message: string) => {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['pickupTime'],
      message,
    });
  };

  const date = new Date(data.pickupTime);
  if (Number.isNaN(date.getTime())) {
    addPickupError("Invalid pickup time");
    return;
  }

  if (data.scheduled) {
    // For scheduled bookings: lead time is validated in POST against admin setting
    if (date <= now || date > maxFuture) {
      addPickupError("For scheduled bookings, pickup time must be in the future and within 90 days");
    }

    if (date.getSeconds() !== 0 || date.getMilliseconds() !== 0) {
      addPickupError(`Scheduled pickup time must align with ${BOOKING_SLOT_MINUTES}-minute slots`);
    }

    if (date.getMinutes() % BOOKING_SLOT_MINUTES !== 0) {
      addPickupError(`Scheduled pickup time must align with ${BOOKING_SLOT_MINUTES}-minute slots`);
    }
  } else {
    // For immediate bookings: must be in the future (no 1-hour requirement) and within 90 days
    if (!(date > now && date <= maxFuture)) {
      addPickupError("Pickup time must be in the future but within 90 days");
    }
  }
});

/**
 * GET /api/bookings - Fetch user's bookings
 */
export async function GET(request: NextRequest) {
  try {
    // Rate limiting
    await limitOrThrow('bookings:' + clientIpKey(request), { points: 30, durationSec: 60 });
  } catch (error: any) {
    return NextResponse.json(
      { ok: false, error: 'Too many requests, try again later.' },
      { status: error?.status || 429 }
    );
  }

  try {
    // Authentication
    const user = await getUserFromCookie();
    if (!user) {
      return NextResponse.json(
        { ok: false, error: 'Authentication required' },
        { status: 401 }
      );
    }

    if (user.type === 'user' && !((user as any).emailVerified) && (user as any).role !== 'ADMIN') {
      return NextResponse.json(
        { ok: false, error: 'Email verification required' },
        { status: 403 }
      );
    }

    // Use raw SQL here so booking history keeps working even if Prisma Client
    // was not regenerated yet after adding ride feedback fields.
    const existingRideColumns = await getRideHistoryColumns();
    const optionalRideColumn = (columnName: string) =>
      existingRideColumns.has(columnName)
        ? `r.${columnName}`
        : `NULL AS ${columnName}`;

    // SAFE: dynamically built column names come from INFORMATION_SCHEMA, user-id via ? parameter
    const bookings = await prisma.$queryRawUnsafe<BookingHistoryRow[]>(
      `
        SELECT
          r.id,
          r.riderName,
          r.passengers,
          r.pickupAddress,
          r.dropoffAddress,
          r.stopAddress,
          r.scheduled,
          r.pickupTime,
          r.distanceKm,
          r.durationMin,
          r.price,
          r.status,
          r.explanation,
          ${optionalRideColumn('cancellationReason')},
          ${optionalRideColumn('canceledBy')},
          r.paymentStatus,
          r.paymentMethod,
          r.vehicleTypeId,
          ${optionalRideColumn('driverNote')},
          ${optionalRideColumn('customerRating')},
          ${optionalRideColumn('customerReview')},
          ${optionalRideColumn('customerRatedAt')},
          r.createdAt,
          r.driverId,
          vt.title AS vehicleTypeTitle,
          vt.capacity AS vehicleTypeCapacity
        FROM Ride r
        LEFT JOIN VehicleType vt ON vt.id = r.vehicleTypeId
        WHERE r.userId = ?
        ORDER BY r.createdAt DESC
      `,
      user.id
    );

    // Fetch complaint status for each booking
    const bookingsWithComplaints = await Promise.all(
      bookings.map(async (booking: typeof bookings[number]) => {
        try {
          const complaint = await prismaAny.complaint.findFirst({
            where: { rideId: booking.id },
            select: {
              id: true,
              status: true
            },
            orderBy: { createdAt: 'desc' }
          });

          return {
            ...booking,
            hasComplaint: !!complaint,
            complaintStatus: complaint?.status || null
          };
        } catch (error) {
          console.error(`Error fetching complaint for booking ${booking.id}:`, error);
          return {
            ...booking,
            hasComplaint: false,
            complaintStatus: null
          };
        }
      })
    );

    // Transform bookings for frontend consumption
      const transformedBookings = bookingsWithComplaints.map((booking: typeof bookingsWithComplaints[number]) => ({
          id: booking.id,
          riderName: booking.riderName,
          passengers: booking.passengers,
          pickupAddress: booking.pickupAddress,
          dropoffAddress: booking.dropoffAddress,
          stopAddress: booking.stopAddress,
          pickupTime: new Date(booking.pickupTime).toISOString(),
          distanceKm: booking.distanceKm,
          durationMin: booking.durationMin,
          price: booking.price,
          status: booking.status,
          paymentStatus: booking.paymentStatus,
          explanation: booking.explanation,
          cancellationReason: (booking as any).cancellationReason || null,
          canceledBy: (booking as any).canceledBy || null,
          paymentMethod: booking.paymentMethod,
          vehicleTypeId: String(booking.vehicleTypeId),
          driverNote: booking.driverNote,
          customerRating: booking.customerRating,
          customerReview: booking.customerReview,
          customerRatedAt: booking.customerRatedAt ? new Date(booking.customerRatedAt).toISOString() : null,
          scheduled: Boolean(booking.scheduled),
          vehicleType: {
            title: booking.vehicleTypeTitle || 'Standard',
            capacity: booking.vehicleTypeCapacity || 4,
          },
          hasComplaint: booking.hasComplaint,
          complaintStatus: booking.complaintStatus,
          createdAt: new Date(booking.createdAt).toISOString()
        }));

    return NextResponse.json({
      ok: true,
      rides: transformedBookings,
      count: transformedBookings.length
    });

  } catch (error) {
    console.error('[API] Error fetching bookings:', error);
    return NextResponse.json(
      { ok: false, error: 'Failed to fetch bookings' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/bookings - Create a new booking
 */
export async function POST(request: NextRequest) {
  try {
    // Rate limiting
    await limitOrThrow('book:' + clientIpKey(request), { points: 5, durationSec: 60 });
  } catch (error: any) {
    return NextResponse.json(
      { ok: false, error: 'Too many requests, try again later.' },
      { status: error?.status || 429 }
    );
  }

  try {
    // Authentication
    const user = await getUserFromCookie();
    if (!user) {
      return NextResponse.json(
        { ok: false, error: 'Authentication required' },
        { status: 401 }
      );
    }

    if (user.type === 'user' && !((user as any).emailVerified) && (user as any).role !== 'ADMIN') {
      return NextResponse.json(
        { ok: false, error: 'Email verification required' },
        { status: 403 }
      );
    }

    // CSRF protection
    const isValidCSRF = await validateCSRFMiddleware(request, user.id);
    if (!isValidCSRF) {
      const clientKey = clientIpKey(request);
      try {
        await limitCSRFValidationFailures(clientKey);
      } catch (rateLimitError: any) {
        return NextResponse.json(
          { ok: false, error: 'Too many failed requests. Please try again later.' },
          { status: 429, headers: { 'Retry-After': rateLimitError.retryAfter?.toString() || '900' } }
        );
      }
      return NextResponse.json({ ok: false, error: 'Invalid CSRF token' }, { status: 403 });
    }

    // Parse and validate request body
    const rawData = await request.json();

    // Sanitize inputs before validation
    const sanitizedStopAddress = typeof rawData.stopAddress === 'string'
      ? sanitizeInput(rawData.stopAddress, 'address')
      : '';

    const sanitizedData = {
      riderName: sanitizeInput(rawData.riderName, 'text'),
      pickupAddress: sanitizeInput(rawData.pickupAddress, 'address'),
      dropoffAddress: sanitizeInput(rawData.dropoffAddress, 'address'),
      stopAddress: sanitizedStopAddress ? sanitizedStopAddress : null,
      pickupLat: rawData.pickupLat ? parseFloat(rawData.pickupLat) : null,
      pickupLon: rawData.pickupLon ? parseFloat(rawData.pickupLon) : null,
      stopLat: rawData.stopLat ? parseFloat(rawData.stopLat) : null,
      stopLon: rawData.stopLon ? parseFloat(rawData.stopLon) : null,
      dropoffLat: rawData.dropoffLat ? parseFloat(rawData.dropoffLat) : null,
      dropoffLon: rawData.dropoffLon ? parseFloat(rawData.dropoffLon) : null,
      vehicleTypeId: parseInt(rawData.vehicleTypeId),
      scheduled: rawData.scheduled === 'true' || rawData.scheduled === true,
      pickupTime: rawData.pickupTime, // Keep as string for date validation
      driverNote: typeof rawData.driverNote === 'string' ? sanitizeInput(rawData.driverNote, 'text') : null,
      // توكن قفل السعر: يُمرَّر كما هو (خاضع للتحقق بالتوقيع — لا تعقيم محتوى)
      quoteToken: typeof rawData.quoteToken === 'string' ? rawData.quoteToken : undefined,
      longWaitAccepted: rawData.longWaitAccepted === 'true' || rawData.longWaitAccepted === true
    };

    const validatedData = createBookingSchema.parse(sanitizedData);
    const settingsMinControls = await getSettingsMinimumControls();

    if (!validatedData.scheduled && !settingsMinControls.allowImmediateBooking) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Immediate booking is currently disabled by admin'
        },
        { status: 403 }
      );
    }

    if (validatedData.scheduled && !settingsMinControls.allowScheduledBooking) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Scheduled booking is currently disabled by admin'
        },
        { status: 403 }
      );
    }

    if (validatedData.scheduled) {
      const pickupDate = new Date(validatedData.pickupTime);
      const minScheduledDate = new Date(Date.now() + settingsMinControls.minScheduledLeadMinutes * 60 * 1000);
      if (pickupDate <= minScheduledDate) {
        return NextResponse.json(
          {
            ok: false,
            error: `Scheduled booking must be at least ${settingsMinControls.minScheduledLeadMinutes} minutes from now`
          },
          { status: 400 }
        );
      }
    }

    // Verify vehicle type exists and is active
    const vehicleType = await prismaAny.vehicleType.findUnique({
      where: { id: validatedData.vehicleTypeId },
      select: { id: true, active: true }
    });

    if (!vehicleType || !vehicleType.active) {
      return NextResponse.json(
        { ok: false, error: 'Selected vehicle type is not available' },
        { status: 400 }
      );
    }


    // Check payment method requirements - validation moved to client side
    const paymentMethod = rawData.paymentMethod; // No default, allow null

    // Scheduled rides require upfront card payment (cash/meter is not allowed).
    if (validatedData.scheduled && paymentMethod !== 'card') {
      return NextResponse.json(
        {
          ok: false,
          error: 'Scheduled bookings require card payment'
        },
        { status: 400 }
      );
    }

    // Calculate distance and duration
    console.log('[DEBUG] Calculating distance for booking:', {
      pickup: {
        address: validatedData.pickupAddress,
        lat: validatedData.pickupLat,
        lon: validatedData.pickupLon
      },
      stop: validatedData.stopAddress ? {
        address: validatedData.stopAddress,
        lat: validatedData.stopLat,
        lon: validatedData.stopLon
      } : null,
      dropoff: {
        address: validatedData.dropoffAddress,
        lat: validatedData.dropoffLat,
        lon: validatedData.dropoffLon
      }
    });

    // For scheduled rides, pass the future pickup time to Google so its predicted
    // traffic is used; for immediate rides this resolves to live traffic ("now").
    const departureTime = new Date(validatedData.pickupTime);

    // مواقع مُتحقق منها: إحداثيات العميل تُقبل فقط إذا كانت متسقة مع
    // ترميز العنوان الخادمي (تفاوت ≤ 2كم) — منع خفض السعر بإحداثيات
    // مزيفة، وضمان أن موقع الالتقاط المخزَّن للسائق مطابق للعنوان.
    let pickupLoc: { lat: number; lon: number; source: string };
    let dropoffLoc: { lat: number; lon: number; source: string };
    let stopLoc: { lat: number; lon: number; source: string } | null = null;
    let distanceKm: number;
    let durationMin: number;
    let price: number;
    const pickupTime = departureTime;

    // =========================================================================
    // قفل السعر المعروض: إن وصل توكن صالح ومطابق (التوقيع سليم، غير منتهٍ،
    // نفس المركبة/النوع/العناوين/الوقت) نعتمد قيم العرض كما هي — بلا
    // إعادة استدعاء محركات المسافة/التسعير. أي عدم تطابق → الحساب الطبيعي.
    // =========================================================================
    let lockedQuote: PriceQuotePayload | null = null;
    if (validatedData.quoteToken) {
      const candidate = verifyPriceQuote(validatedData.quoteToken);
      if (candidate) {
        const sameVehicle = candidate.vehicleTypeId === validatedData.vehicleTypeId;
        const sameMode = candidate.isScheduled === validatedData.scheduled;
        const sameAddresses =
          normalizeAddressForMatch(candidate.pickupAddress) === normalizeAddressForMatch(validatedData.pickupAddress) &&
          normalizeAddressForMatch(candidate.dropoffAddress) === normalizeAddressForMatch(validatedData.dropoffAddress) &&
          normalizeAddressForMatch(candidate.stopAddress || '') === normalizeAddressForMatch(validatedData.stopAddress || '');
        // الوقت ملزم للمجدولة فقط: الفوري = "الآن" في العرض والتنفيذ معاً
        // (الموقع يرسل وقتاً مستقبلياً بفارق دقائق للفوري — لا ينقض القفل)
        const samePickupTime = candidate.isScheduled
          ? Math.abs(
              new Date(validatedData.pickupTime).getTime() - new Date(candidate.pickupTime).getTime()
            ) / 60000 <= 3
          : true;
        if (sameVehicle && sameMode && sameAddresses && samePickupTime) {
          lockedQuote = candidate;
        }
      }
    }

    if (lockedQuote) {
      // اعتماد قيم العرض الموقّع — بلا ترميز ولا محركات مسافة/تسعير
      pickupLoc = { lat: lockedQuote.pickupLat, lon: lockedQuote.pickupLon, source: 'quote_lock' };
      dropoffLoc = { lat: lockedQuote.dropoffLat, lon: lockedQuote.dropoffLon, source: 'quote_lock' };
      stopLoc = Number.isFinite(lockedQuote.stopLat as any) && Number.isFinite(lockedQuote.stopLon as any)
        ? { lat: lockedQuote.stopLat as number, lon: lockedQuote.stopLon as number, source: 'quote_lock' }
        : null;
      distanceKm = lockedQuote.distanceKm;
      durationMin = lockedQuote.durationMin;
      price = lockedQuote.price;
    } else {
      try {
        pickupLoc = await resolveVerifiedLocation({
          address: validatedData.pickupAddress,
          lat: validatedData.pickupLat ?? null,
          lon: validatedData.pickupLon ?? null
        });
        dropoffLoc = await resolveVerifiedLocation({
          address: validatedData.dropoffAddress,
          lat: validatedData.dropoffLat ?? null,
          lon: validatedData.dropoffLon ?? null
        });
        if (validatedData.stopAddress) {
          stopLoc = await resolveVerifiedLocation({
            address: validatedData.stopAddress,
            lat: validatedData.stopLat ?? null,
            lon: validatedData.stopLon ?? null
          });
        }
      } catch (error: any) {
        console.error('[API] Address verification failed:', error);
        return NextResponse.json(
          { ok: false, error: 'Unable to geocode the selected addresses. Please check them and try again.' },
          { status: 400 }
        );
      }

      try {
        if (validatedData.stopAddress) {
          const firstLeg = await safeEstimateDistanceFinal(
            {
              address: validatedData.pickupAddress,
              lat: pickupLoc.lat,
              lon: pickupLoc.lon
            },
            {
              address: validatedData.stopAddress,
              lat: stopLoc!.lat,
              lon: stopLoc!.lon
            },
            departureTime
          );
          const secondLeg = await safeEstimateDistanceFinal(
            {
              address: validatedData.stopAddress,
              lat: stopLoc!.lat,
              lon: stopLoc!.lon
            },
            {
              address: validatedData.dropoffAddress,
              lat: dropoffLoc.lat,
              lon: dropoffLoc.lon
            },
            departureTime
          );
          distanceKm = firstLeg.distanceKm + secondLeg.distanceKm;
          durationMin = firstLeg.durationMin + secondLeg.durationMin;
        } else {
          const result = await safeEstimateDistanceFinal(
            {
              address: validatedData.pickupAddress,
              lat: pickupLoc.lat,
              lon: pickupLoc.lon
            },
            {
              address: validatedData.dropoffAddress,
              lat: dropoffLoc.lat,
              lon: dropoffLoc.lon
            },
            departureTime
          );
          distanceKm = result.distanceKm;
          durationMin = result.durationMin;
        }
      } catch (error: any) {
        console.error('[API] Distance calculation failed:', error);
        return NextResponse.json(
          { ok: false, error: 'Unable to calculate route for the selected addresses. Please choose different pickup and dropoff locations.' },
          { status: 400 }
        );
      }

      // Check minimum distance
      if (distanceKm < 0.1) {
        return NextResponse.json(
          { ok: false, error: 'Pickup and dropoff locations are too close. Please choose different addresses.' },
          { status: 400 }
        );
      }

      // Calculate price
      price = await computePrice(
        distanceKm,
        durationMin,
        pickupTime,
        validatedData.vehicleTypeId,
        { isScheduled: validatedData.scheduled }
      );
    }

    console.log('[DEBUG] Distance calculation result:', { distanceKm, durationMin });

    if (validatedData.scheduled && price < settingsMinControls.minScheduledPrice) {
      return NextResponse.json(
        {
          ok: false,
          error: `Scheduled booking minimum fare is ${settingsMinControls.minScheduledPrice} DKK`
        },
        { status: 400 }
      );
    }

    // Get selected payment method for booking association
    let selectedPaymentMethodId: number | null = null;
    if (paymentMethod === 'card') {
      // Find the default or first active card payment method
      const defaultCard = await prismaAny.userPaymentMethod.findFirst({
        where: {
          userId: user.id,
          type: 'card',
          isActive: true,
          isDefault: true
        }
      });

      if (defaultCard) {
        selectedPaymentMethodId = defaultCard.id;
      } else {
        // Get first active card if no default
        const firstCard = await prismaAny.userPaymentMethod.findFirst({
          where: {
            userId: user.id,
            type: 'card',
            isActive: true
          }
        });
        selectedPaymentMethodId = firstCard?.id || null;
      }
    }

    console.log('[DEBUG] About to create booking with paymentMethod:', paymentMethod);

    // Initialize driver queue (will be populated أثناء اختيار السيارة، وقد نضيف أولوية تتابع لسائق قادم لنفس المنطقة)
    let driverQueue: number[] = [];

    // Create booking with PENDING status (awaiting payment confirmation)
    console.log(`[DEBUG] Creating booking with status PENDING for user ${user.id}`);
    const booking = await prismaAny.ride.create({
      data: {
        userId: user.id,
        riderName: validatedData.riderName,
        passengers: 1,
        pickupAddress: validatedData.pickupAddress,
        dropoffAddress: validatedData.dropoffAddress,
        stopAddress: validatedData.stopAddress || null,
        // الملاحة: دبوس العميل (إن وُجد) — نقطة التقائه الخاصة به؛
        // التسعير يعتمد المواقع المتحقق منها أعلاه.
        startLatLon: validatedData.pickupLat && validatedData.pickupLon
          ? { lat: validatedData.pickupLat, lon: validatedData.pickupLon }
          : { lat: pickupLoc.lat, lon: pickupLoc.lon },
        stopLatLon: stopLoc
          ? (validatedData.stopLat && validatedData.stopLon
              ? { lat: validatedData.stopLat, lon: validatedData.stopLon }
              : { lat: stopLoc.lat, lon: stopLoc.lon })
          : null,
        endLatLon: validatedData.dropoffLat && validatedData.dropoffLon
          ? { lat: validatedData.dropoffLat, lon: validatedData.dropoffLon }
          : { lat: dropoffLoc.lat, lon: dropoffLoc.lon },
        scheduled: validatedData.scheduled,
        pickupTime,
        distanceKm: Number(distanceKm.toFixed(2)),
        durationMin,
        price,
        status: 'PENDING', // Awaiting payment confirmation
        paymentStatus: 'UNPAID', // Awaiting payment method selection
        paymentMethod: paymentMethod,
        driverNote: validatedData.driverNote?.trim() ? validatedData.driverNote.trim() : null,
        vehicleTypeId: validatedData.vehicleTypeId,
        driverQueue,
        ...(selectedPaymentMethodId && { savedPaymentMethodId: selectedPaymentMethodId })
      } as any,
      include: {
        vehicleType: {
          select: {
            title: true,
            capacity: true
          }
        }
      }
    });
    console.log(`[DEBUG] Booking ${booking.id} created with status PENDING`);

    // Send booking confirmation notification (fire-and-forget)
    notifyBookingConfirmedUnified(
      { id: user.id, email: (user as any).email, firstName: (user as any).firstName },
      {
        id: booking.id,
        pickupTime: booking.pickupTime.toISOString(),
        riderName: booking.riderName,
        pickupAddress: booking.pickupAddress,
        dropoffAddress: booking.dropoffAddress,
        price: booking.price,
        vehicleTypeId: booking.vehicleTypeId
      }
    ).catch((error) => {
      console.error('[API] Failed to send booking confirmation notification:', error);
    });

    // Vehicle assignment will be done after payment confirmation
    // No vehicle selection or driver assignment at booking creation

    // Perform risk assessment (fire-and-forget)
    assessBookingRisk({
      userId: user.id,
      pickupAddress: validatedData.pickupAddress,
      dropoffAddress: validatedData.dropoffAddress,
      pickupTime,
      price,
      // الرقم الفعلي للمسافرين ووسيلة الدفع — كانا مثبتين على 1/غير محدد
      // فيتجاهل التقييم عوامل "صفر مسافرين" و"نقداً".
      passengers: (rawData as any)?.passengers ?? 1,
      paymentMethod: paymentMethod || undefined,
      distanceKm: Number(distanceKm.toFixed(2))
    }).then(async (riskAssessment) => {
      try {
        // Update booking with risk assessment
        await updateBookingRisk(booking.id, riskAssessment);
        console.log(`Risk assessment completed for booking ${booking.id}: ${riskAssessment.level} (${riskAssessment.score})`);
      } catch (updateError) {
        console.error('Error updating booking with risk assessment:', updateError);
      }
    }).catch((riskError) => {
      console.error('Error performing risk assessment:', riskError);
    });

    // Authorize card payment if card payment method is selected
    if (paymentMethod === 'card' && selectedPaymentMethodId) {
      try {
        console.log(`[DEBUG] Authorizing card payment for booking ${booking.id}, selectedPaymentMethodId: ${selectedPaymentMethodId}`);

        // Get the payment method details
        const paymentMethodDetails = await prismaAny.userPaymentMethod.findUnique({
          where: { id: selectedPaymentMethodId },
          select: { id: true, token: true, provider: true, type: true }
        });

        if (process.env.NODE_ENV !== 'production') {
          console.log(`[DEBUG] Payment method resolved for booking ${booking.id}: id=${paymentMethodDetails?.id}, provider=${paymentMethodDetails?.provider}, type=${paymentMethodDetails?.type}`);
        }

        if (!paymentMethodDetails || paymentMethodDetails.provider !== 'stripe') {
          console.error(`[DEBUG] Invalid payment method for booking ${booking.id}: id=${paymentMethodDetails?.id}, provider=${paymentMethodDetails?.provider}`);
        } else {
          // Authorize the payment (reserve funds)
          const authResult = await authorizeCardPayment(booking, paymentMethodDetails);

          if (process.env.NODE_ENV !== 'production') {
            console.log(`[DEBUG] Authorization result:`, authResult);
          }

          if (authResult.success) {
            // Update booking with payment capture and attempt تهيئة driverQueue لسائق تتابع مجدول
            const rideAfterPayment = await prismaAny.ride.update({
              where: { id: booking.id },
              data: {
                status: 'CONFIRMED',
                // paymentStatus is set by authorizeCardPayment
                explanation: `Payment authorized - Transaction: ${authResult.transactionId}`,
                paymentRef: authResult.transactionId // Store Payment Intent ID
              },
              select: {
                id: true,
                scheduled: true,
                pickupTime: true,
                startLatLon: true,
                vehicleTypeId: true,
                driverQueue: true
              }
            });

            // تشغيل الإرسال فوراً بدل انتظار حلقة الاستقصاء الدورية
            try {
              const triggerDispatch = (globalThis as any).checkForNewRides;
              if (typeof triggerDispatch === 'function') {
                setTimeout(() => { triggerDispatch(); }, 300);
              }
            } catch {
              // تجاهل — الحلقة الدورية ستلتقط الرحلة لاحقاً
            }

            // إذا الرحلة مجدولة حاول استدعاء vehicle-selection للحصول على recommendedQueue وتحديث driverQueue
            if (
              rideAfterPayment.scheduled &&
              rideAfterPayment.pickupTime &&
              rideAfterPayment.startLatLon &&
              typeof rideAfterPayment.startLatLon === 'object' &&
              !Array.isArray(rideAfterPayment.startLatLon) &&
              'lat' in rideAfterPayment.startLatLon &&
              'lon' in rideAfterPayment.startLatLon
            ) {
              const startLatLon = rideAfterPayment.startLatLon as { lat: number; lon: number };
              try {
                const vsResp = await fetch(`http://localhost:3000/api/vehicle-selection`, {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'x-internal-api-key': getInternalApiKey()
                  },
                  body: JSON.stringify({
                    pickupLat: startLatLon.lat,
                    pickupLon: startLatLon.lon,
                    vehicleTypeId: rideAfterPayment.vehicleTypeId,
                    maxVehicles: 3,
                    scheduledPickupTime: rideAfterPayment.pickupTime.toISOString()
                  })
                });

                if (vsResp.ok) {
                  const data = await vsResp.json();
                  const recommendedQueue: number[] = Array.isArray(data?.recommendedQueue)
                    ? data.recommendedQueue.filter((v: any) => Number.isInteger(v)).map((v: any) => Number(v))
                    : [];
                  if (recommendedQueue.length) {
                    const currentQueue: number[] = Array.isArray(rideAfterPayment.driverQueue)
                      ? rideAfterPayment.driverQueue.filter((v: any) => Number.isInteger(v)).map((v: any) => Number(v))
                      : [];
                    const merged = Array.from(new Set([...(currentQueue || []), ...recommendedQueue]));
                    await prismaAny.ride.update({
                      where: { id: rideAfterPayment.id },
                      data: { driverQueue: merged }
                    });
                    console.log(`booking POST: updated driverQueue for scheduled ride ${rideAfterPayment.id} with recommendedQueue`, merged);
                  }
                } else {
                  console.warn('booking POST: vehicle-selection returned non-OK status for scheduled ride', rideAfterPayment.id, vsResp.status);
                }
              } catch (err) {
                console.error('booking POST: failed to fetch vehicle-selection for recommendedQueue', err);
              }
            }

            console.log(`[DEBUG] Payment authorized for booking ${booking.id}, transaction: ${authResult.transactionId}`);

            // Send booking confirmation notification
            await notifyBookingConfirmedUnified(
              { id: user.id, email: (user as any).email, firstName: (user as any).firstName },
              {
                id: booking.id,
                pickupTime: booking.pickupTime.toISOString(),
                riderName: booking.riderName,
                pickupAddress: booking.pickupAddress,
                dropoffAddress: booking.dropoffAddress,
                price: booking.price,
                vehicleTypeId: booking.vehicleTypeId
              }
            );

            // Check for new rides after confirmation
            if ((global as any).checkForNewRides) {
              (global as any).checkForNewRides();
            }
          } else {
            console.error(`[DEBUG] Payment authorization failed for booking ${booking.id}: ${authResult.error}`);
            // Keep booking as PENDING, payment method will be handled later
          }
        }
      } catch (authError) {
        console.error(`[DEBUG] Exception during payment authorization for booking ${booking.id}:`, authError);
        // Don't fail the booking if payment authorization fails
      }
    } else {
      console.log(`[DEBUG] Not authorizing payment: paymentMethod=${paymentMethod}, selectedPaymentMethodId=${selectedPaymentMethodId}`);
    }

    // Get updated booking status
    const updatedBooking = await prismaAny.ride.findUnique({
      where: { id: booking.id },
      select: {
        status: true,
        paymentStatus: true,
        explanation: true
      }
    });

    // Send notification to admin (async, don't wait)
    const adminEmail = process.env.ADMIN_EMAIL || process.env.CONTACT_EMAIL;
    if (adminEmail) {
      // Fetch current cancellation fees from settings
      const settings = await prismaAny.settings.findFirst();

      const isPaymentAuthorized = updatedBooking?.status === 'CONFIRMED';
      const title = isPaymentAuthorized ? 'New booking (payment authorized)' : 'New scheduled booking (post-trip payment)';
      const paymentNote = isPaymentAuthorized
        ? 'Payment has been authorized and a driver has been assigned. Payment will be captured upon trip completion.'
        : 'Payment will be collected after trip completion.';

      import('@/lib/email').then(({ sendEmail }) =>
        sendEmail(
          adminEmail,
          `${title} #${booking.id}`,
          `<p>New booking details (${paymentNote}):</p>
          <ul>
            <li><strong>Booking ID:</strong> ${booking.id}</li>
            <li><strong>Customer:</strong> ${(user as any).firstName} ${(user as any).lastName} (${(user as any).email})</li>
            <li><strong>Rider:</strong> ${booking.riderName}</li>
            <li><strong>Vehicle:</strong> ${(booking as any).vehicleType?.title || 'Standard'}</li>
            <li><strong>Pickup:</strong> ${booking.pickupAddress}</li>
            ${booking.stopAddress ? `<li><strong>Stop:</strong> ${booking.stopAddress}</li>` : ''}
            <li><strong>Dropoff:</strong> ${booking.dropoffAddress}</li>
            <li><strong>Time:</strong> ${booking.pickupTime.toISOString()}</li>
            <li><strong>Distance:</strong> ${booking.distanceKm} km</li>
            <li><strong>Duration:</strong> ${booking.durationMin} minutes</li>
            <li><strong>Price:</strong> ${booking.price} DKK</li>
            <li><strong>Payment Method:</strong> ${paymentMethod}</li>
            ${booking.driverNote ? `<li><strong>Driver Note:</strong> ${booking.driverNote}</li>` : ''}
            <li><strong>Status:</strong> ${updatedBooking?.status || 'PENDING'} (${updatedBooking?.explanation || 'awaiting payment confirmation'})</li>
          </ul>
          <h3>Cancellation Policy</h3>
          <p>Please inform the customer about our current cancellation policy:</p>
          <ul>
            <li><strong>More than 2 hours before pickup:</strong> ${settings?.scheduledCancellationFee1 || 0}% cancellation fee</li>
            <li><strong>1-2 hours before pickup:</strong> ${settings?.scheduledCancellationFee2 || 25}% cancellation fee</li>
            <li><strong>Less than 1 hour before pickup:</strong> ${settings?.scheduledCancellationFee3 || 50}% cancellation fee</li>
            <li><strong>After pickup time:</strong> No cancellation allowed</li>
          </ul>`
        )
      ).catch((error) => {
        console.error('[API] Failed to send admin notification:', error);
      });
    }

    const message = updatedBooking?.status === 'CONFIRMED'
      ? 'Booking confirmed successfully. Payment has been authorized and a driver will be assigned. Payment will be captured upon trip completion.'
      : 'Booking created successfully. Payment will be collected after trip completion.';

    return NextResponse.json({
      ok: true,
      ride: {
        id: booking.id,
        riderName: booking.riderName,
        pickupAddress: booking.pickupAddress,
        dropoffAddress: booking.dropoffAddress,
        stopAddress: booking.stopAddress || null,
        pickupTime: booking.pickupTime.toISOString(),
        price: booking.price,
        status: updatedBooking?.status || booking.status,
        paymentStatus: updatedBooking?.paymentStatus || booking.paymentStatus,
        paymentMethod: booking.paymentMethod,
        vehicleType: (booking as any).vehicleType || { title: 'Standard', capacity: 4 }
      },
      message
    }, { status: 201 });

  } catch (error) {
    // تسجيل آمن: بعض كائنات الأخطاء تنهار أثناء util.inspect (تخفي السبب
    // الحقيقي) — نسجل الرسالة والمكدس كنصوص صريحة.
    try {
      console.error('[API] Error creating booking:', String((error as any)?.message || error));
      console.error('[API] Error stack:', String((error as any)?.stack || '').split('\n').slice(0, 4).join(' | '));
    } catch {
      console.error('[API] Error creating booking: (unprintable error object)');
    }

    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { ok: false, error: 'Invalid input data', details: error.errors },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { ok: false, error: 'Could not place booking. Please refine addresses and try again.', details: (error as any)?.message },
      { status: 400 }
    );
  }
}
