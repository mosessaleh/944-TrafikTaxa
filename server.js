const { createServer } = require('http');
const { parse } = require('url');
const next = require('next');
const { Server } = require('socket.io');
const { PrismaClient } = require('@prisma/client');
const { setSocketServer } = require('./lib/socket-server');
const { connectedDrivers } = require('./lib/connected-drivers');
const { getInternalApiKey } = require('./lib/internal-api');
const { resolveAuthSecret } = require('./lib/auth-secret');
const { verifySocketAuth } = require('./lib/socket-auth');
const { acceptImmediateRide, finalizeAcceptedRide } = require('./lib/ride-acceptance');
const { acceptChainRide } = require('./lib/chain-acceptance');
const { settlePendingSettlements } = require('./lib/ride-settlement');
const realtimeService = require('./lib/realtime-service');
const DriverStatusMonitor = require('./lib/driver-status-monitor');
const { sendPushToDriver } = require('./lib/notification-service');
const { sendEmail } = require('./lib/email');
const { sendWAText, sendWAButtons } = require('./lib/wa-client');
const liveLocations = require('./lib/live-locations');
const customerLocations = require('./lib/customer-locations');
const waReplayGuard = require('./lib/wa-replay-guard');
const offerLocks = require('./lib/offer-locks');
const { releaseDriverAndRequeueQueuedRide } = require('./lib/ride-cancellation');
const { CANCEL_BUTTON_LABEL, SUPPORT_CANCEL_HINT, MSG } = require('./lib/wa-messages');
const { normalizeLang } = require('./lib/lang');
const { emailSystemNoDriver, waDriverAssigned, waRideReminder } = require('./lib/customer-i18n');
const { applyCancellationPayment } = require('./lib/payment-processor');
const {
  ensureDriverScheduleTables,
  canDriverReceiveRide,
  invalidateDriverScheduleCache,
  toLocalDateString
} = require('./lib/driver-schedule');
const { decidePreferenceSkip } = require('./lib/driver-preference-guards');
const Holidays = require('date-holidays');

const dev = process.env.NODE_ENV !== 'production';
const app = next({ dev });
const handle = app.getRequestHandler();

function buildDbUrl() {
  const url = process.env.DATABASE_URL || '';
  if (!url || /[?&]connection_limit=/.test(url)) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}connection_limit=8`;
}

// =============================================================================
// عدادات الأداء (تُفعَّل عبر PERF_COUNTERS=1 في بيئات الاختبار فقط)
// =============================================================================
global.perfStats = {
  startedAt: Date.now(),
  mysql: { reads: 0, writes: 0, byModel: {} },
  location: { updates: 0, totalMs: 0, maxMs: 0, errors: 0 },
};
const PERF_COUNTERS_ENABLED = process.env.PERF_COUNTERS === '1';

function buildPerfExtension() {
  if (!PERF_COUNTERS_ENABLED) return undefined;
  const WRITE_OPS = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
  return {
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }) {
          const stats = global.perfStats.mysql;
          const isWrite = WRITE_OPS.has(operation);
          stats.byModel[model] = stats.byModel[model] || { reads: 0, writes: 0 };
          if (isWrite) {
            stats.writes += 1;
            stats.byModel[model].writes += 1;
          } else {
            stats.reads += 1;
            stats.byModel[model].reads += 1;
          }
          return query(args);
        }
      }
    }
  };
}

const prisma = new PrismaClient({
  datasources: { db: { url: buildDbUrl() } }
}).$extends(buildPerfExtension() || {});

// Ensure base payment method rows exist (idempotent).
// 'meter' mirrors the WhatsApp cash/meter payment option on the main site.
async function ensurePaymentMethods() {
  try {
    const existing = await prisma.paymentMethod.findUnique({ where: { key: 'meter' } }).catch(() => null);
    if (!existing) {
      await prisma.paymentMethod.create({
        data: {
          key: 'meter',
          title: 'Taxi Meter (cash)',
          description: 'Pay the driver in cash (taximeter)',
          isActive: true
        }
      }).catch(() => {});
      console.log('[Init] Added payment method: meter');
    }
  } catch (e) {
    console.error('[Init] ensurePaymentMethods failed:', e.message);
  }
}
ensurePaymentMethods();

const PORT = parseInt(process.env.PORT || '3000', 10);
const INTERNAL_BASE_URL = (process.env.INTERNAL_API_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

// Fail-fast: يتحقق من وجود AUTH_SECRET/JWT_SECRET صالح في الإنتاج
// (يرمي استثناء عند الإقلاع إن كان مفقوداً أو أقصر من 32 حرفاً).
resolveAuthSecret();

// =============================================================================
// التحقق من بيئة الإنتاج: لا يبدأ إنتاج ناقص الوظائف بصمت.
// - DATABASE_URL إلزامي.
// - INTERNAL_API_KEY إلزامي وآمن (24+ حرفاً وليس مفتاح التطوير).
// - Socket.IO وRedis Adapter ومراقب السائقين ومجدول انتهاء العروض تُشغَّل
//   جميعها في هذا الملف نفسه (server.js) — لا مسار إنتاج بدونها.
// =============================================================================
function validateProductionEnvironment() {
  if (process.env.NODE_ENV !== 'production') return;

  const missing = [];
  if (!process.env.DATABASE_URL) missing.push('DATABASE_URL');

  const internalKey = process.env.INTERNAL_API_KEY || '';
  const unsafeInternalKey =
    internalKey.length < 24 ||
    internalKey === 'dev-internal-key' ||
    internalKey === 'development-internal-key';
  if (unsafeInternalKey) {
    missing.push('INTERNAL_API_KEY (must be set, >= 24 chars, and not the development key)');
  }

  if (missing.length > 0) {
    console.error(
      `[Startup] Refusing to start production server — missing/insecure environment variables:\n` +
      missing.map((m) => `  - ${m}`).join('\n') +
      '\nSocket.IO, dispatch and WhatsApp integrations would be silently incomplete.'
    );
    process.exit(1);
  }
}
validateProductionEnvironment();

// TODO: For production multi-instance deployments, replace `global` state with Redis
// activeOffers, scheduledOffers, pickupProximitySent should be stored in Redis

// In-memory storage for rejected rides
const rejectedRides = new Map(); // rideId -> Set of driverIds who rejected
global.rejectedRides = rejectedRides;

// In-memory storage for active ride offers
const activeOffers = new Map(); // rideId -> driverId currently being offered
global.activeOffers = activeOffers;
const activeOfferTokens = new Map(); // rideId -> token الفريد لمحاولة العرض الحالية
global.activeOfferTokens = activeOfferTokens;

// In-memory storage for pickup proximity notifications sent
const pickupProximitySent = new Map(); // rideId_driverId -> { driverId, sentAt, countdownStart, countdownDuration, distanceMeters }
global.pickupProximitySent = pickupProximitySent;
const scheduledLateWarnings = new Map(); // rideId_driverId -> { lastStage, lastSentAt }
global.scheduledLateWarnings = scheduledLateWarnings;
const scheduledLateReassignments = new Map(); // rideId -> { status, attemptedAt, driverId, newDriverId }
global.scheduledLateReassignments = scheduledLateReassignments;

function canStartPickupCountdown(ride) {
  if (!ride?.scheduled || !ride?.pickupTime) return true;
  const now = Date.now();
  const scheduledTs = new Date(ride.pickupTime).getTime();
  return now >= scheduledTs;
}

function clearPickupProximity(rideId, driverId, reason) {
  const proximityKey = `${rideId}_${driverId}`;
  const existing = pickupProximitySent.get(proximityKey);
  if (existing?.timeoutId) {
    clearTimeout(existing.timeoutId);
  }
  if (pickupProximitySent.has(proximityKey)) {
    pickupProximitySent.delete(proximityKey);
    if (reason) {
      // (removed verbose log)
      // original: console.log(`Cleared pickup proximity for ride ${rideId}, driver ${driverId} (${reason})`);
    }
  }
}

// التحقق من صلاحية الانضمام لغرف الحجز/الدردشة بناءً على التوكن (راكب أو سائق مالك للحجز)
async function canAccessBooking(bookingId, socket) {
  const normalizedId = Number(bookingId);
  if (!normalizedId) return false;

  const decodedUserId = socket?.data?.userId;
  const decodedDriverId = socket?.data?.driverId;

  try {
    const ride = await prisma.ride.findUnique({
      where: { id: normalizedId },
      select: { id: true, userId: true, driverId: true }
    });

    if (!ride) return false;
    if (decodedUserId && ride.userId === decodedUserId) return true;
    if (decodedDriverId && ride.driverId === decodedDriverId) return true;
    return false;
  } catch (error) {
    console.error('Error verifying booking access:', error);
    return false;
  }
}

const PICKUP_PROXIMITY_THRESHOLD_METERS = 30;
const PICKUP_COUNTDOWN_DURATION_SEC = 300;

// =============================================================================
// كاش سياق الرحلة: يقلل قراءة MySQL أثناء تحديثات الموقع المتكررة.
// الرحلة تُقرأ من قاعدة البيانات عند الحاجة فقط (كاش TTL قصير + فحص driverId).
// =============================================================================
const RIDE_CONTEXT_CACHE_TTL_MS = Number(process.env.RIDE_CONTEXT_CACHE_TTL_MS) > 0
  ? Number(process.env.RIDE_CONTEXT_CACHE_TTL_MS)
  : 15000;
const rideContextCache = new Map(); // rideId -> { ctx, expiresAt }

async function getRideContext(rideId, driverId) {
  const cached = rideContextCache.get(rideId);
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.ctx.driverId === driverId) return cached.ctx;
    rideContextCache.delete(rideId); // تغيّر سائق الرحلة → إعادة قراءة
  }
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      select: {
        id: true,
        status: true,
        scheduled: true,
        pickupTime: true,
        startLatLon: true,
        driverId: true,
        bookingSource: true
      }
    });
    if (!ride) return null;
    rideContextCache.set(rideId, { ctx: ride, expiresAt: Date.now() + RIDE_CONTEXT_CACHE_TTL_MS });
    return ride;
  } catch (error) {
    console.error(`Error loading ride context for ride ${rideId}:`, error.message);
    return null;
  }
}

function invalidateRideContext(rideId) {
  rideContextCache.delete(rideId);
}
global.invalidateRideContext = invalidateRideContext;

// تحديث سياق الرحلة الحالية للسائق في ذاكرة العملية فور الإسناد
// (connectedDrivers + وحدة المواقع الحية) دون انتظار دورة المراقب.
function updateDriverRideContext(driverId, currentRideId) {
  if (!Number.isFinite(Number(driverId))) return;
  const connEntry = connectedDrivers.get(Number(driverId));
  if (connEntry) {
    connEntry.currentRideId = currentRideId ?? null;
  }
  liveLocations.setDriverContext(Number(driverId), { currentRideId: currentRideId ?? null });
}
global.updateDriverRideContext = updateDriverRideContext;

// بث لقطة تتبع فورية للعميل فور نجاح الإسناد/القبول:
// آخر موقع حي صالح + ETA + معلومات السائق — دون انتظار تحديث GPS التالي.
async function emitDriverTrackingSnapshot(rideId, driverId) {
  const rid = Number(rideId);
  const did = Number(driverId);
  if (!Number.isFinite(rid) || !Number.isFinite(did)) return;

  const now = Date.now();
  try {
    const connEntry = connectedDrivers.get(did);

    let driverInfo = connEntry?.driverInfo || null;
    if (!driverInfo) {
      const dbDriver = await prisma.comDriver.findUnique({
        where: { id: did },
        select: { id: true, drFname: true, drLname: true, car: true }
      });
      if (dbDriver) {
        driverInfo = {
          id: dbDriver.id,
          drFname: dbDriver.drFname ?? null,
          drLname: dbDriver.drLname ?? null,
          car: dbDriver.car ?? null
        };
        if (connEntry) connEntry.driverInfo = driverInfo;
      }
    }

    // آخر موقع حي صالح: الاتصال المباشر أولاً، ثم Redis، مع فلترة القديم
    let location = null;
    if (
      connEntry?.location &&
      Number.isFinite(connEntry.location.lat) &&
      Number.isFinite(connEntry.location.lng) &&
      liveLocations.isLocationFresh(connEntry.lastUpdate)
    ) {
      location = connEntry.location;
    } else {
      try {
        const live = await liveLocations.getLiveLocation(did);
        if (live) location = { lat: live.lat, lng: live.lng };
      } catch (err) {
        console.error(`Error resolving live location in tracking snapshot for driver ${did}:`, err.message);
      }
    }

    // سياق الرحلة (الكاش أُبطل عند الإسناد فيُقرأ من قاعدة البيانات حديثاً)
    const rideCtx = await getRideContext(rid, did);
    let eta = null;
    if (
      location &&
      rideCtx?.startLatLon &&
      (rideCtx.status === 'DISPATCHED' || rideCtx.status === 'ONGOING' || rideCtx.status === 'IN_PROGRESS')
    ) {
      eta = await calculateETA(location, rideCtx.startLatLon.lat, rideCtx.startLatLon.lon);
    }

    io.to(`booking_${rid}`).emit('driverInfoUpdate', {
      bookingId: rid,
      driverId: did,
      driver: driverInfo,
      location,
      eta,
      timestamp: new Date(now).toISOString()
    });
    return { location, eta };
  } catch (error) {
    console.error(`Error emitting tracking snapshot for ride ${rid} driver ${did}:`, error);
    return null;
  }
}
global.emitDriverTrackingSnapshot = emitDriverTrackingSnapshot;

// يحلّ موقع السائق من المصادر الحية (اتصال مباشر/Redis) ثم MySQL كملاذ أخير.
// يتجاهل المواقع القديمة (غير المحدثة خلال LOCATION_FRESH_MS).
async function resolveDriverLocation(driverId) {
  if (!driverId) return null;
  const connected = connectedDrivers?.get(driverId);
  if (
    connected?.location &&
    Number.isFinite(connected.location.lat) &&
    Number.isFinite(connected.location.lng) &&
    liveLocations.isLocationFresh(connected.lastUpdate)
  ) {
    return { lat: connected.location.lat, lng: connected.location.lng };
  }

  try {
    const live = await liveLocations.getLiveLocation(driverId);
    if (live) return { lat: live.lat, lng: live.lng };
  } catch (error) {
    console.error(`Error resolving live location for driver ${driverId}:`, error.message);
  }

  try {
    const driver = await prisma.comDriver.findUnique({
      where: { id: driverId },
      select: { lastLocation: true }
    });

    if (driver?.lastLocation && Array.isArray(driver.lastLocation) && driver.lastLocation.length >= 2) {
      const [lat, lng] = driver.lastLocation;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return { lat, lng };
      }
    }
  } catch (error) {
    console.error(`Error resolving location for driver ${driverId}:`, error);
  }

  return null;
}

// Scheduled ride offers (upcoming inbox + push notifications)
const scheduledOffers = new Map(); // rideId -> offer state
const scheduledOfferCooldowns = new Map(); // rideId -> next timestamp allowed for rebroadcast
global.scheduledOffers = scheduledOffers;
global.scheduledOfferCooldowns = scheduledOfferCooldowns;

// In-memory storage for phase-2 "open proposal" offers (relaxed-preference modal).
// rideId -> { driverId, startedAt, timeoutId }
const proposalPending = new Map();
global.proposalPending = proposalPending;

// In-memory storage for "chain ride" offers (busy drivers finishing their current ride).
// rideId -> { driverId, currentRideId, startedAt, timeoutId }
const chainPending = new Map();
global.chainPending = chainPending;

// تنظيف مشترك للحالات المؤقتة للرحلة (عروض مفتوحة/سلاسل) عند إلغائها
// من أي قناة — تمنع مؤقتات يتيمة تشتغل بلا داعٍ بعد الإلغاء.
global.clearPendingDispatchState = function clearPendingDispatchState(rideId) {
  for (const map of [global.proposalPending, global.chainPending]) {
    if (!(map instanceof Map)) continue;
    for (const [key, pending] of Array.from(map.entries())) {
      if (Number(key) === Number(rideId)) {
        if (pending && typeof pending.timeoutId !== 'undefined' && pending.timeoutId !== null) {
          try { clearTimeout(pending.timeoutId); } catch {}
        }
        map.delete(key);
      }
    }
  }
};
const SCHEDULED_OFFER_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes
const SCHEDULED_OFFER_WINDOW_MINUTES = 60;
const SCHEDULED_STAGE2_MAX_WINDOW_MINUTES = 24 * 60;
const SCHEDULED_STAGE2_OFFER_TIMEOUT_MS = 3 * 60 * 1000;
const SCHEDULED_STAGE2_MAX_ETA_MINUTES = 20;
const SCHEDULED_STAGE3_OFFER_TIMEOUT_MS = 10 * 60 * 1000;
const IMMEDIATE_MAX_PICKUP_ETA_MINUTES = 45;
const IMMEDIATE_PHASE1_DURATION_MS = 3 * 60 * 1000; // أول 3 دقائق: بحث طبيعي
const IMMEDIATE_PHASE2_DURATION_MS = 3 * 60 * 1000; // 3 دقائق إضافية: بحث متراخي برسالة خاصة
const IMMEDIATE_OPEN_TO_ALL_AFTER_MS = IMMEDIATE_PHASE1_DURATION_MS + IMMEDIATE_PHASE2_DURATION_MS; // بعد 6 دقائق: عرض الرحلة للجميع
const IMMEDIATE_PHASE2_PREF_RELAX_MINUTES = 5;
const IMMEDIATE_PHASE2_PREF_RELAX_KM = 2;
const IMMEDIATE_PHASE2_OFFER_TIMEOUT_MS = 15 * 1000; // 15 ثانية عد تنازلي للقبول/الرفض
const IMMEDIATE_PHASE2_SERVER_TIMEOUT_MS = IMMEDIATE_PHASE2_OFFER_TIMEOUT_MS + 5000; // مهلة الخادم أطول قليلاً لتجنب سباق مع العداد في التطبيق
const IMMEDIATE_NO_DRIVER_CANCEL_AFTER_MS = 15 * 60 * 1000; // بعد 15 دقيقة دون سائق: إلغاء + إرجاع المبلغ
const CHAIN_MAX_REMAINING_MINUTES = 6; // أقصى زمن متبقٍ لإنهاء الرحلة الحالية لقبول سلسلة
const CHAIN_OFFER_TIMEOUT_MS = 15 * 1000; // مهلة عد تنازلي لعرض السلسلة
const CHAIN_SERVER_TIMEOUT_MS = CHAIN_OFFER_TIMEOUT_MS + 5000; // مهلة الخادم أطول قليلاً
const SCHEDULED_STAGE3_POSTAL_PREFIX_LEN = 4;
const SCHEDULED_STAGE3_FALLBACK_DISTANCE_PENALTY = 9999;
const SCHEDULED_MAX_ETA_MINUTES = 30;
const SCHEDULED_CONFLICT_WINDOW_HOURS = 6;
const SCHEDULED_IMMEDIATE_WINDOW_MINUTES = 15;
const SCHEDULED_CHAIN_MAX_GAP_MINUTES = 30;
const SCHEDULED_CHAIN_MAX_TRAVEL_MINUTES = 25; // حد أقصى زمن انتقال بين نهاية الرحلة الحالية وبداية المؤجلة التالية (دقائق)
const SCHEDULED_PICKUP_BUFFER_MINUTES = 7;
const SCHEDULED_LATE_BUFFER_MINUTES = SCHEDULED_PICKUP_BUFFER_MINUTES;
const SCHEDULED_LATE_MAX_STAGE = Math.max(1, SCHEDULED_LATE_BUFFER_MINUTES - 1);
const SCHEDULED_LATE_REASSIGN_THRESHOLD_MINUTES = 3;
const SCHEDULED_LATE_PENALTY_MINUTES = 5;
const SCHEDULED_LATE_RATING_PENALTY = 0.01;
const DRIVER_BAN_RESTRICT_OFFERS_THRESHOLD_MS = 2 * 60 * 60 * 1000;
const SHIFT_WARNING_THRESHOLD_HOURS = 11;
const SHIFT_ENFORCEMENT_GRACE_HOURS = 1;
const SHIFT_SUSPENSION_DAYS = 3;

function isDriverOfferRestrictedByBan(bannedUntil, now = new Date()) {
  if (!bannedUntil) return false;
  const banDate = new Date(bannedUntil);
  if (Number.isNaN(banDate.getTime())) return false;
  if (banDate <= now) return false;
  const remainingMs = banDate.getTime() - now.getTime();
  return remainingMs <= DRIVER_BAN_RESTRICT_OFFERS_THRESHOLD_MS;
}

const SCHEDULED_STAGE2_RATE_THRESHOLDS = {
  1: { day: 400, night: 500, holiday: 600 }, // Sedan
  2: { day: 450, night: 550, holiday: 650 }, // 7-seat
  3: { day: 600, night: 650, holiday: 750 }, // Van
  4: { day: 750, night: 850, holiday: 900 } // Limo
};

const VEHICLE_TYPE_MAP = {
  SEDAN5: 1,
  SEVEN_NO_BAG: 2,
  VAN: 3,
  LIMO: 4
};

const PRIORITY_TYPES = {
  1: [1, 2, 3, 4],
  2: [2, 3],
  3: [3],
  4: [4]
};

const ALLOWED_TYPES = {
  1: [1, 2, 3, 4],
  2: [2, 3],
  3: [3],
  4: [4]
};

function normalizeDriverQueue(queue) {
  if (!Array.isArray(queue)) return [];
  return queue
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value));
}

function getEtaWindowKey(timeMinutes) {
  if (!Number.isFinite(timeMinutes)) return 'unknown';
  if (timeMinutes <= 5) return '0-5';
  if (timeMinutes <= 10) return '5-10';
  if (timeMinutes <= 20) return '10-20';
  return '20+';
}

function buildRidePayload(ride) {
  return {
    id: ride.id,
    pickupAddress: ride.pickupAddress,
    stopAddress: ride.stopAddress || null,
    dropoffAddress: ride.dropoffAddress,
    price: ride.price,
    distanceKm: ride.distanceKm,
    durationMin: ride.durationMin || null,
    riderName: ride.riderName,
    startLatLon: ride.startLatLon,
    stopLatLon: ride.stopLatLon || null,
    endLatLon: ride.endLatLon,
    vehicleTypeId: ride.vehicleTypeId,
    pickupTime: ride.pickupTime,
    paymentMethod: ride.paymentMethod
  };
}

function isDriverInActiveOffer(driverId) {
  for (const activeDriverId of activeOffers.values()) {
    if (activeDriverId === driverId) {
      return true;
    }
  }
  return false;
}

function isDriverInPendingProposal(driverId) {
  if (!global.proposalPending?.size) return false;
  for (const pending of global.proposalPending.values()) {
    if (pending.driverId === driverId) return true;
  }
  return false;
}

function getPendingProposalDriverIds() {
  const ids = new Set();
  if (global.proposalPending?.size) {
    for (const pending of global.proposalPending.values()) {
      if (pending.driverId != null) ids.add(pending.driverId);
    }
  }
  return ids;
}

function isDriverInPendingChain(driverId) {
  if (!global.chainPending?.size) return false;
  for (const pending of global.chainPending.values()) {
    if (pending.driverId === driverId) return true;
  }
  return false;
}

function getPendingChainDriverIds() {
  const ids = new Set();
  if (global.chainPending?.size) {
    for (const pending of global.chainPending.values()) {
      if (pending.driverId != null) ids.add(pending.driverId);
    }
  }
  return ids;
}

function getScheduledOfferExpiryMs(offerState) {
  if (!offerState) return Date.now();
  return Number(offerState.createdAt || Date.now()) + Number(offerState.timeoutMs || SCHEDULED_OFFER_TIMEOUT_MS);
}

function getScheduledOfferIsEligibleForDriver(offerState, driverId) {
  if (!offerState || !Number.isFinite(Number(driverId))) return false;

  if (Number(offerState.stage) === 3) {
    const activeDriverId = Number(offerState.activeDriverId);
    return Number.isFinite(activeDriverId) && activeDriverId > 0 && activeDriverId === Number(driverId);
  }

  return Array.isArray(offerState.candidates)
    ? offerState.candidates.some((candidate) => Number(candidate?.driverId) === Number(driverId))
    : false;
}

function buildPendingScheduledOffersForDriver(driverId) {
  const pending = [];
  const now = Date.now();

  for (const offerState of scheduledOffers.values()) {
    if (!offerState || !Array.isArray(offerState.candidates)) continue;
    const isCandidate = getScheduledOfferIsEligibleForDriver(offerState, driverId);
    if (!isCandidate) continue;
    if (offerState.accepted?.has?.(driverId)) continue;
    if (offerState.rejected?.has?.(driverId)) continue;

    const expiresAt = getScheduledOfferExpiryMs(offerState);
    if (expiresAt <= now) continue;

    pending.push({
      rideId: offerState.rideId,
      stage: Number(offerState.stage || 1),
      pickupTime: offerState.pickupTime,
      createdAt: offerState.createdAt,
      timeoutMs: offerState.timeoutMs,
      expiresAt,
      timeLeftMs: Math.max(0, expiresAt - now),
      rideData: offerState.rideData || null
    });
  }

  pending.sort((a, b) => a.expiresAt - b.expiresAt);
  return pending;
}

function emitScheduledUpcomingOffersUpdate(targetDriverIds = null) {
  const io = global.io;
  if (!io) return;

  const driverIds = targetDriverIds && targetDriverIds.length
    ? Array.from(new Set(targetDriverIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)))
    : Array.from(new Set(Array.from(scheduledOffers.values()).flatMap((offerState) => (offerState?.candidates || []).map((candidate) => candidate.driverId))));

  for (const driverId of driverIds) {
    const pendingOffers = buildPendingScheduledOffersForDriver(driverId);
    io.to(`driver_${driverId}`).emit('scheduledUpcomingOffersUpdate', {
      pendingCount: pendingOffers.length,
      pendingOffers
    });
  }
}

// متاح لمسارات الإلغاء: تحديث قوائم العروض القادمة لدى السائقين بعد إلغاء
global.emitScheduledUpcomingOffersUpdate = emitScheduledUpcomingOffersUpdate;

async function getMergedBanUntil(driverId, proposedUntil) {
  if (!driverId || !proposedUntil) return proposedUntil;
  try {
    const driver = await prisma.comDriver.findUnique({
      where: { id: driverId },
      select: { bannedUntil: true }
    });
    if (driver?.bannedUntil) {
      const existing = new Date(driver.bannedUntil);
      if (!Number.isNaN(existing.getTime()) && existing > proposedUntil) {
        return existing;
      }
    }
  } catch (error) {
    console.error(`Error reading bannedUntil for driver ${driverId}:`, error);
  }
  return proposedUntil;
}

function scheduleAutoUnban(driverId, delayMs) {
  setTimeout(async () => {
    try {
      const driver = await prisma.comDriver.findUnique({
        where: { id: driverId },
        select: { bannedUntil: true }
      });
      if (!driver?.bannedUntil) return;
      const bannedUntil = new Date(driver.bannedUntil);
      if (Number.isNaN(bannedUntil.getTime())) return;
      if (bannedUntil <= new Date()) {
        await prisma.comDriver.update({
          where: { id: driverId },
          data: { bannedUntil: null }
        });
        // (removed verbose log)
        // original: console.log(`Unbanned driver ${driverId} after timeout`);
      }
    } catch (error) {
      console.error(`Error unbanning driver ${driverId}:`, error);
    }
  }, delayMs);
}

let shiftViolationCheckRunning = false;

async function checkShiftViolations() {
  // حارس تزامن: يمنع تشغيل متداخل للفحص (مثلاً عند تقارب دورات المؤقّت)
  if (shiftViolationCheckRunning) return;
  shiftViolationCheckRunning = true;

  try {
    const now = new Date();
    const threshold = new Date(now.getTime() - SHIFT_WARNING_THRESHOLD_HOURS * 60 * 60 * 1000);

    const violatingShifts = await prisma.driversvagt.findMany({
      where: {
        startVagt: { not: null, lt: threshold },
        endVagt: null,
        shiftWarningSentAt: null
      },
      include: {
        driver: {
          select: {
            id: true,
            drFname: true,
            drLname: true,
            drEmail: true,
            company: {
              select: {
                comName: true,
                comEmail: true
              }
            }
          }
        }
      }
    });

    for (const shift of violatingShifts) {
      const driverId = shift?.driver?.id;
      if (!driverId) continue;

      try {
        await sendPushToDriver(
          driverId,
          'Shift Duration Warning',
          'Your shift has exceeded 11 hours. Please end your shift immediately as this violates safety regulations. You have 1 hour to comply or face suspension.',
          {
            type: 'shift_warning',
            shiftId: shift.id
          }
        );
      } catch (pushError) {
        console.error(`Failed sending shift warning push to driver ${driverId}:`, pushError);
      }

      const io = global.io;
      if (io) {
        io.to(`driver_${driverId}`).emit('shiftWarning', {
          message: 'Your shift has exceeded 11 hours. Please end your shift immediately.',
          shiftId: shift.id,
          timestamp: now.toISOString()
        });
      }

      try {
        if (shift.driver?.drEmail) {
          await sendEmail(
            shift.driver.drEmail,
            'Shift Duration Violation Warning',
            `<p>Dear ${shift.driver.drFname} ${shift.driver.drLname},</p>
             <p>Your current shift has exceeded 11 hours, which violates Danish traffic safety regulations.</p>
             <p>You must end your shift immediately. Failure to do so within 1 hour will result in a 3-day suspension from the platform.</p>
             <p>Please log into the driver app and end your shift now.</p>
             <p>Best regards,<br>944 Trafik Management</p>`
          );
        }
      } catch (mailError) {
        console.error(`Failed sending shift warning email to driver ${driverId}:`, mailError);
      }

      try {
        if (shift.driver?.company?.comEmail) {
          await sendEmail(
            shift.driver.company.comEmail,
            'Driver Shift Violation Alert',
            `<p>Dear ${shift.driver.company.comName} Management,</p>
             <p>Driver ${shift.driver.drFname} ${shift.driver.drLname} (ID: ${driverId}) has exceeded 11 hours on their current shift.</p>
             <p>This violates Danish traffic safety regulations. The driver has been notified and must end their shift within 1 hour.</p>
             <p>If the shift is not ended within 1 hour, the driver will be automatically suspended for 3 days.</p>
             <p>Please ensure your driver complies with regulations.</p>
             <p>Best regards,<br>944 Trafik Management</p>`
          );
        }
      } catch (mailError) {
        console.error(`Failed sending shift warning email to company for driver ${driverId}:`, mailError);
      }

      await prisma.driversvagt.update({
        where: { id: shift.id },
        data: { shiftWarningSentAt: now }
      });
    }

    const graceDeadline = new Date(now.getTime() - SHIFT_ENFORCEMENT_GRACE_HOURS * 60 * 60 * 1000);
    const expiredWarnings = await prisma.driversvagt.findMany({
      where: {
        shiftWarningSentAt: { not: null, lt: graceDeadline },
        endVagt: null
      },
      include: {
        driver: {
          select: {
            id: true,
            drFname: true,
            drLname: true,
            drEmail: true,
            company: {
              select: {
                comName: true,
                comEmail: true
              }
            }
          }
        }
      }
    });

    for (const shift of expiredWarnings) {
      const driverId = shift?.driver?.id;
      if (!driverId) continue;

      const driverState = await prisma.comDriver.findUnique({
        where: { id: driverId },
        select: { currentRideId: true }
      });

      if (driverState?.currentRideId) {
        continue;
      }

      const workTimeHours = shift.startVagt
        ? (now.getTime() - new Date(shift.startVagt).getTime()) / (1000 * 60 * 60)
        : 0;

      // ربط الإغلاق القسري بالإيراد — نفس معادلة مسار إنهاء الشيفت العادي
      // (finalPriceOre أولاً ثم price) حتى لا تبقى شيفتات الموقوفين بصفر إيراد.
      let shiftSalary = 0;
      let totalRideDistance = 0;
      try {
        const shiftRides = await prisma.ride.findMany({
          where: {
            driverId,
            status: 'COMPLETED',
            createdAt: {
              gte: new Date(shift.startVagt),
              lte: now
            }
          },
          select: {
            price: true,
            finalPriceOre: true,
            distanceKm: true
          }
        });

        shiftSalary = shiftRides.reduce((sum, ride) => {
          const ore = Number(ride.finalPriceOre);
          return sum + (Number.isFinite(ore) && ore > 0 ? ore / 100 : Number(ride.price || 0));
        }, 0);
        totalRideDistance = shiftRides.reduce((sum, ride) => sum + (Number(ride.distanceKm) || 0), 0);
      } catch (accountingError) {
        console.error(`Failed computing shift accounting for driver ${driverId}:`, accountingError);
      }

      const startKMFallback = Number(shift.startKM) || 0;
      await prisma.driversvagt.update({
        where: { id: shift.id },
        data: {
          endVagt: now,
          workTime: workTimeHours,
          deffKM: Math.round(totalRideDistance),
          endKM: Math.round(startKMFallback + totalRideDistance),
          salary: Math.round(shiftSalary * 100) / 100,
          hourSalary: workTimeHours > 0 ? Math.round((shiftSalary / workTimeHours) * 100) / 100 : 0
        }
      });

      const proposedBanUntil = new Date(now.getTime() + SHIFT_SUSPENSION_DAYS * 24 * 60 * 60 * 1000);
      const bannedUntil = await getMergedBanUntil(driverId, proposedBanUntil);

      await prisma.comDriver.update({
        where: { id: driverId },
        data: {
          bannedUntil,
          isOnline: false,
          isBusy: false,
          currentRideId: null,
          rideAccepted: 0
        }
      });

      invalidateDriverScheduleCache(driverId);

      try {
        if (shift.driver?.drEmail) {
          await sendEmail(
            shift.driver.drEmail,
            'Account Suspended - Shift Violation',
            `<p>Dear ${shift.driver.drFname} ${shift.driver.drLname},</p>
             <p>Your shift has been automatically ended due to exceeding the 11-hour limit without compliance.</p>
             <p>You are now suspended from the platform for 3 days as per safety regulations.</p>
             <p>Suspension ends: ${bannedUntil.toLocaleString()}</p>
             <p>Please contact support if you believe this is an error.</p>
             <p>Best regards,<br>944 Trafik Management</p>`
          );
        }
      } catch (mailError) {
        console.error(`Failed sending suspension email to driver ${driverId}:`, mailError);
      }

      try {
        if (shift.driver?.company?.comEmail) {
          await sendEmail(
            shift.driver.company.comEmail,
            'Driver Suspension Notice',
            `<p>Dear ${shift.driver.company.comName} Management,</p>
             <p>Driver ${shift.driver.drFname} ${shift.driver.drLname} (ID: ${driverId}) has been suspended for 3 days due to shift violation.</p>
             <p>The driver exceeded 11 hours without ending their shift after receiving warnings.</p>
             <p>Suspension ends: ${bannedUntil.toLocaleString()}</p>
             <p>Please ensure your drivers comply with regulations in the future.</p>
             <p>Best regards,<br>944 Trafik Management</p>`
          );
        }
      } catch (mailError) {
        console.error(`Failed sending suspension email to company for driver ${driverId}:`, mailError);
      }
    }
  } catch (error) {
    console.error('Error in checkShiftViolations:', error);
  } finally {
    shiftViolationCheckRunning = false;
  }
}

// Function to get available vehicles for a ride
async function getAvailableVehiclesForRide(ride) {
  try {
    const rideDetails = await prisma.ride.findUnique({
      where: { id: ride.id },
      select: {
        startLatLon: true,
        vehicleTypeId: true
      }
    });

    if (!rideDetails || !rideDetails.startLatLon) {
      // (removed verbose log)
      // original: console.log(`Ride ${ride.id} missing location data`);
      return [];
    }

    // Get excluded driver IDs (rejected for this ride + drivers busy with a pending proposal)
    const rejectedDrivers = global.rejectedRides?.get(ride.id) || new Set();
    const excludedDriverIds = Array.from(
      new Set([...rejectedDrivers, ...getPendingProposalDriverIds()])
    );

    const response = await fetch(`${INTERNAL_BASE_URL}/api/vehicle-selection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-api-key': getInternalApiKey()
      },
      body: JSON.stringify({
        pickupLat: rideDetails.startLatLon.lat,
        pickupLon: rideDetails.startLatLon.lon,
        vehicleTypeId: rideDetails.vehicleTypeId,
        maxVehicles: 3,
        excludedDriverIds
      })
    });

    if (!response.ok) {
      // (removed verbose log)
      // original: console.log(`Failed to get available vehicles for ride ${ride.id}`);
      return [];
    }

    const data = await response.json();

    if (!data.vehicles || data.vehicles.length === 0) {
      // (removed verbose log)
      // original: console.log(`No vehicles available for ride ${ride.id}`);
      return [];
    }

    const strategyVehicleIds = data.vehicles.map((id) => Number(id)).filter((id) => Number.isFinite(id));

    // استخدم نتائج الاختيار (scores) مباشرة: تحتوي driverId + etaMinutes الفعلي
    // (من Distance Matrix) — بلا إعادة حساب المسافة/الوقت من السوكيت أو DB،
    // ومصدر الموقع الوحيد يبقى Redis عبر vehicle-selection (لا تعدد مصادر).
    const scoreByVehicleId = new Map(
      (Array.isArray(data.scores) ? data.scores : []).map((s) => [Number(s.vehicleId), s])
    );

    const vehicleInfo = strategyVehicleIds.map((vehicleId, index) => {
      const score = scoreByVehicleId.get(vehicleId);
      const driverId = score?.driverId != null ? Number(score.driverId) : null;
      const etaMinutes = score?.etaMinutes != null ? Number(score.etaMinutes) : null;
      if (driverId == null || etaMinutes == null) {
        return `car${index + 1}: [${vehicleId}, unknown, unknown]`;
      }
      return `car${index + 1}: [${vehicleId}, ${driverId}, ${etaMinutes}]`;
    });

    return vehicleInfo;
  } catch (error) {
    console.error(`Error getting available vehicles for ride ${ride.id}:`, error);
    return [];
  }
}

function calculateDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function estimateEtaMinutesFromDistance(distanceKm) {
  return Math.max(1, Math.ceil(distanceKm * 2));
}

async function getDriverRidePreferences(driverId) {
  try {
    return await prisma.driver_ride_preferences.findUnique({
      where: { driverId },
      select: { maxPickupDistanceKm: true, maxPickupTimeMinutes: true }
    });
  } catch (error) {
    console.error(`Error fetching ride preferences for driver ${driverId}:`, error);
    return null;
  }
}

async function shouldSkipDriverByPreferences(driverId, ride, timeMinutes) {
  try {
    const prefs = await getDriverRidePreferences(driverId);
    if (!prefs) {
      return false;
    }

    // الموقع من المصدر الحي (Redis) حصراً — لا قراءة من قاعدة البيانات.
    // خريطة المتصلين مجرد مسار سريع؛ المصدر الموثوق هو liveLocations
    // (ذاكرة + Redis) حتى يبقى سائق الخلفية غير المتصل بالسوكيت مؤهلاً.
    // التفضيلات تُطبق على الرحلات الفورية فقط؛ المجدولة تُعرض للسائق.
    let live = null;
    try {
      live = await liveLocations.getLiveLocation(driverId);
    } catch {}
    const connectedEntry = connectedDrivers?.get(driverId) || null;
    const liveEntry = live
      ? { location: { lat: live.lat, lng: live.lng }, lastUpdate: live.ts ?? null }
      : (connectedEntry
        ? { location: connectedEntry.location || null, lastUpdate: connectedEntry.lastUpdate ?? null }
        : null);

    const pickupLatLon = ride.startLatLon
      ? (typeof ride.startLatLon === 'object'
        ? { lat: ride.startLatLon.lat ?? ride.startLatLon[0], lon: ride.startLatLon.lon ?? ride.startLatLon[1] }
        : { lat: ride.startLatLon[0], lon: ride.startLatLon[1] })
      : null;

    const decision = decidePreferenceSkip({
      preferences: {
        maxPickupDistanceKm: Number(prefs.maxPickupDistanceKm) || 0,
        maxPickupTimeMinutes: Number(prefs.maxPickupTimeMinutes) || 0
      },
      liveEntry: liveEntry
        ? { location: liveEntry.location || null, lastUpdate: liveEntry.lastUpdate ?? null }
        : null,
      nowMs: Date.now(),
      timeMinutes: Number(timeMinutes) || 0,
      pickupLat: pickupLatLon?.lat ?? null,
      pickupLon: pickupLatLon?.lon ?? null
    });

    return decision.skip;
  } catch (error) {
    console.error(`Error checking ride preferences for driver ${driverId}:`, error);
    return false;
  }
}

function normalizePostalCode(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const digits = raw.match(/\d+/g);
  if (!digits) return raw.toUpperCase();
  return digits.join('');
}

function getPostalPrefix(value, len = SCHEDULED_STAGE3_POSTAL_PREFIX_LEN) {
  const normalized = normalizePostalCode(value);
  if (!normalized) return '';
  return normalized.slice(0, Math.max(1, Number(len) || SCHEDULED_STAGE3_POSTAL_PREFIX_LEN));
}

function parsePostalCodeFromAddress(address) {
  const raw = String(address || '');
  if (!raw) return '';
  const match = raw.match(/\b\d{4,6}\b/);
  return match ? normalizePostalCode(match[0]) : '';
}

function scorePostalProximity(driverPostalCode, ridePostalCode) {
  const driverNorm = normalizePostalCode(driverPostalCode);
  const rideNorm = normalizePostalCode(ridePostalCode);
  if (!driverNorm || !rideNorm) {
    return {
      score: SCHEDULED_STAGE3_FALLBACK_DISTANCE_PENALTY,
      exact: false,
      prefixMatch: false
    };
  }

  if (driverNorm === rideNorm) {
    return {
      score: 0,
      exact: true,
      prefixMatch: true
    };
  }

  const driverPrefix = getPostalPrefix(driverNorm);
  const ridePrefix = getPostalPrefix(rideNorm);
  const prefixMatch = Boolean(driverPrefix && ridePrefix && driverPrefix === ridePrefix);

  const driverNum = Number(driverNorm);
  const rideNum = Number(rideNorm);
  const numericDiff = Number.isFinite(driverNum) && Number.isFinite(rideNum)
    ? Math.abs(driverNum - rideNum)
    : SCHEDULED_STAGE3_FALLBACK_DISTANCE_PENALTY;

  return {
    score: prefixMatch ? numericDiff : numericDiff + 5000,
    exact: false,
    prefixMatch
  };
}

function isHolidayDate(at) {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return false;

  const dayOfWeek = at.getDay();
  if (dayOfWeek === 0 || dayOfWeek === 6) return true;

  try {
    const hd = new Holidays('DK');
    const holidays = hd.getHolidays(at.getFullYear());
    const ymd = at.toISOString().slice(0, 10);
    if (holidays.some((h) => String(h?.date || '').slice(0, 10) === ymd)) return true;
  } catch (error) {
    console.error('Error checking Danish holidays for scheduled stage2:', error);
  }

  const ymd = at.toISOString().slice(0, 10);
  const list = (process.env.HOLIDAYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.includes(ymd);
}

function getScheduledHourlyRateThreshold(vehicleTypeId, at) {
  const thresholds = SCHEDULED_STAGE2_RATE_THRESHOLDS[Number(vehicleTypeId)] || SCHEDULED_STAGE2_RATE_THRESHOLDS[1];
  const holiday = isHolidayDate(at);
  const hour = at.getHours();
  const night = hour < 6 || hour >= 18;

  if (holiday) return thresholds.holiday;
  if (night) return thresholds.night;
  return thresholds.day;
}

function isScheduledStage2Profitable({ vehicleTypeId, ridePrice, totalMinutes, at }) {
  const safePrice = Number(ridePrice || 0);
  const safeMinutes = Number(totalMinutes || 0);
  if (safePrice <= 0 || safeMinutes <= 0) {
    return {
      eligible: false,
      threshold: getScheduledHourlyRateThreshold(vehicleTypeId, at),
      pricePerHour: 0
    };
  }

  const totalHours = safeMinutes / 60;
  if (totalHours <= 0) {
    return {
      eligible: false,
      threshold: getScheduledHourlyRateThreshold(vehicleTypeId, at),
      pricePerHour: 0
    };
  }

  const pricePerHour = safePrice / totalHours;
  const threshold = getScheduledHourlyRateThreshold(vehicleTypeId, at);
  return {
    eligible: pricePerHour >= threshold,
    threshold,
    pricePerHour
  };
}

function getAllowedTypes(vehicleTypeId) {
  return ALLOWED_TYPES[vehicleTypeId] || [vehicleTypeId];
}

function getPriorityTypes(vehicleTypeId) {
  return PRIORITY_TYPES[vehicleTypeId] || [vehicleTypeId];
}

function resolveVehicleTypeId(rawTypeId, vehicleTypeKey, fallbackTypeId) {
  if (rawTypeId && !Number.isNaN(Number(rawTypeId))) return Number(rawTypeId);
  if (vehicleTypeKey && VEHICLE_TYPE_MAP[vehicleTypeKey]) return VEHICLE_TYPE_MAP[vehicleTypeKey];
  return fallbackTypeId;
}

function getRideDurationMinutes(ride) {
  if (ride?.durationMin && !Number.isNaN(Number(ride.durationMin))) {
    return Math.max(1, Number(ride.durationMin));
  }
  if (ride?.distanceKm && !Number.isNaN(Number(ride.distanceKm))) {
    return Math.max(1, Math.ceil(Number(ride.distanceKm) * 2));
  }
  return 30;
}

function computeRideEndTime(pickupTime, durationMin, distanceKm) {
  if (!pickupTime) return null;
  const duration = Number.isFinite(durationMin)
    ? Number(durationMin)
    : (Number.isFinite(distanceKm) ? Math.max(1, Math.ceil(Number(distanceKm) * 2)) : 30);
  return new Date(pickupTime.getTime() + duration * 60000);
}

async function filterConflictingDrivers(candidates, ride) {
  if (!candidates.length) return candidates;

  const scheduledStart = new Date(ride.pickupTime);
  const scheduledDuration = getRideDurationMinutes(ride);
  const scheduledEnd = new Date(scheduledStart.getTime() + scheduledDuration * 60000);

  const windowStart = new Date(scheduledStart.getTime() - SCHEDULED_CONFLICT_WINDOW_HOURS * 60 * 60 * 1000);
  const windowEnd = new Date(scheduledEnd.getTime() + SCHEDULED_CONFLICT_WINDOW_HOURS * 60 * 60 * 1000);

  const rides = await prisma.ride.findMany({
    where: {
      driverId: { in: candidates.map((c) => c.driverId) },
      status: { notIn: ['CANCELED', 'COMPLETED', 'REFUNDED'] },
      pickupTime: { gte: windowStart, lte: windowEnd }
    },
    select: {
      id: true,
      driverId: true,
      pickupTime: true,
      durationMin: true,
      distanceKm: true,
      status: true,
      scheduled: true,
      endLatLon: true
    }
  });

  const ridesByDriver = new Map();
  for (const existing of rides) {
    if (!ridesByDriver.has(existing.driverId)) {
      ridesByDriver.set(existing.driverId, []);
    }
    ridesByDriver.get(existing.driverId).push(existing);
  }

  const filtered = [];
  for (const candidate of candidates) {
    const driverRides = ridesByDriver.get(candidate.driverId) || [];
    let hasConflict = false;
    let bestChain = null;

    for (const existing of driverRides) {
      if (!existing.pickupTime) continue;
      const start = new Date(existing.pickupTime);
      const duration = getRideDurationMinutes(existing);
      const end = new Date(start.getTime() + duration * 60000);

      if (start <= scheduledEnd && end >= scheduledStart) {
        hasConflict = true;
        break;
      }

      if (existing.scheduled && end <= scheduledStart) {
        const gapMinutes = (scheduledStart.getTime() - end.getTime()) / 60000;
        if (gapMinutes >= 0 && gapMinutes <= SCHEDULED_CHAIN_MAX_GAP_MINUTES) {
          const endLatLon = existing.endLatLon;
          const startLatLon = ride.startLatLon;
          if (endLatLon && startLatLon) {
            const distanceKm = calculateDistanceKm(
              endLatLon.lat,
              endLatLon.lon,
              startLatLon.lat,
              startLatLon.lon
            );
            const etaMinutes = estimateEtaMinutesFromDistance(distanceKm);
            const maxTravelMinutesForGap = Math.min(
              SCHEDULED_CHAIN_MAX_TRAVEL_MINUTES,
              Math.max(1, Math.ceil(gapMinutes))
            );
            if (etaMinutes <= maxTravelMinutesForGap) {
              const shouldReplace =
                !bestChain ||
                etaMinutes < bestChain.etaMinutes ||
                (etaMinutes === bestChain.etaMinutes && gapMinutes < bestChain.gapMinutes);
              if (shouldReplace) {
                bestChain = {
                  rideId: existing.id,
                  gapMinutes,
                  distanceKm,
                  etaMinutes
                };
              }
            }
          }
        }
      }
    }

    if (hasConflict) continue;

    if (bestChain) {
      candidate.chainPriority = true;
      candidate.chainRideId = bestChain.rideId;
      candidate.chainGapMinutes = bestChain.gapMinutes;
      candidate.chainDistanceKm = bestChain.distanceKm;
      candidate.chainEtaMinutes = bestChain.etaMinutes;
      candidate.distanceKm = bestChain.distanceKm;
      candidate.etaMinutes = bestChain.etaMinutes;
    }

    if (candidate.etaMinutes > SCHEDULED_MAX_ETA_MINUTES) {
      continue;
    }

    filtered.push(candidate);
  }

  return filtered;
}

async function buildScheduledCandidates(ride) {
  if (!ride || !ride.startLatLon) return [];

  const excludedDriverIds = new Set(
    Array.from(global.rejectedRides?.get?.(ride.id) || []).map((id) => Number(id))
  );

  let strategyDriverIds = [];
  try {
    const vsResp = await fetch(`${INTERNAL_BASE_URL}/api/vehicle-selection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-api-key': getInternalApiKey()
      },
      body: JSON.stringify({
        pickupLat: ride.startLatLon.lat,
        pickupLon: ride.startLatLon.lon,
        vehicleTypeId: ride.vehicleTypeId,
        maxVehicles: 3,
        excludedDriverIds: Array.from(excludedDriverIds),
        scheduledPickupTime: ride.pickupTime ? new Date(ride.pickupTime).toISOString() : undefined
      })
    });

    if (vsResp.ok) {
      const vsData = await vsResp.json();
      if (Array.isArray(vsData?.scores)) {
        strategyDriverIds = vsData.scores
          .map((score) => Number(score?.driverId))
          .filter((id) => Number.isFinite(id) && id > 0);
      }
    } else {
      console.warn(`vehicle-selection returned non-OK while building scheduled candidates for ride ${ride.id}:`, vsResp.status);
    }
  } catch (error) {
    // (removed verbose log)
    // original: console.error(`Error calling vehicle-selection for scheduled ride ${ride.id}:`, error);
  }

  const uniqueStrategyDriverIds = Array.from(new Set(strategyDriverIds));
  if (!uniqueStrategyDriverIds.length) {
    // (removed verbose log)
    // original: console.log(`[SCHED-CAND ${ride.id}] vehicle-selection returned zero strategy drivers (excluded: ${excludedDriverIds.size})`);
    return [];
  }
  // (removed verbose log)
  // original: console.log(`[SCHED-CAND ${ride.id}] vehicle-selection returned ${uniqueStrategyDriverIds.length} drivers: [${uniqueStrategyDriverIds.join(',')}]`);

  const rawDriversMap = new Map();

  uniqueStrategyDriverIds.forEach((driverId) => {
    const connected = connectedDrivers.get(driverId);
    if (
      connected?.location &&
      typeof connected.location.lat === 'number' &&
      typeof connected.location.lng === 'number' &&
      liveLocations.isLocationFresh(connected.lastUpdate)
    ) {
      rawDriversMap.set(driverId, {
        driverId,
        location: connected.location,
        vehicleTypeId: connected.vehicleTypeId ? Number(connected.vehicleTypeId) : null,
        connected: true
      });
    }
  });

  const missingLocationDriverIds = uniqueStrategyDriverIds.filter((driverId) => !rawDriversMap.has(driverId));
  if (missingLocationDriverIds.length) {
    // المصادر الحية (ذاكرة العملية + Redis) قبل اللجوء إلى MySQL
    try {
      const liveMap = await liveLocations.getLiveLocations(missingLocationDriverIds);
      liveMap.forEach((live, driverId) => {
        if (rawDriversMap.has(driverId)) return;
        rawDriversMap.set(driverId, {
          driverId,
          location: { lat: live.lat, lng: live.lng },
          vehicleTypeId: live.vehicleTypeId ? Number(live.vehicleTypeId) : null,
          connected: Boolean(connectedDrivers.get(driverId))
        });
      });
    } catch (error) {
      console.error(`Error loading live locations for scheduled ride ${ride.id}:`, error);
    }

    const stillMissingDriverIds = missingLocationDriverIds.filter((driverId) => !rawDriversMap.has(driverId));
    if (stillMissingDriverIds.length) {
      try {
        const fallbackDrivers = await prisma.comDriver.findMany({
          where: {
            id: { in: stillMissingDriverIds },
            lastLocation: { not: null }
          },
          select: {
            id: true,
            lastLocation: true
          }
        });

        fallbackDrivers.forEach((driver) => {
          if (rawDriversMap.has(driver.id)) return;
          if (!Array.isArray(driver.lastLocation) || driver.lastLocation.length < 2) return;
          const [lat, lng] = driver.lastLocation;
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
          rawDriversMap.set(driver.id, {
            driverId: driver.id,
            location: { lat, lng },
            vehicleTypeId: null,
            connected: Boolean(connectedDrivers.get(driver.id))
          });
        });
      } catch (error) {
        console.error(`Error loading fallback locations for scheduled ride ${ride.id}:`, error);
      }
    }
  }

  const rawDrivers = Array.from(rawDriversMap.values());
  if (rawDrivers.length === 0) {
    // (removed verbose log)
    // original: console.log(`[SCHED-CAND ${ride.id}] all ${uniqueStrategyDriverIds.length} strategy drivers missing location (not connected + no lastLocation)`);
    return [];
  }
  // (removed verbose log)
  // original: console.log(`[SCHED-CAND ${ride.id}] ${rawDrivers.length}/${uniqueStrategyDriverIds.length} strategy drivers have location data`);

  const driverIds = rawDrivers.map((d) => d.driverId);
  const now = new Date();

  const driverRecords = await prisma.comDriver.findMany({
    where: {
      id: { in: driverIds },
      isActive: true,
      car: { not: null },
      isOnline: true,
      OR: [{ bannedUntil: null }, { bannedUntil: { lte: now } }]
    },
    select: {
      id: true,
      car: true,
      rating: true,
      currentRideId: true,
      isBusy: true
    }
  });

  if (!driverRecords.length) {
    // (removed verbose log)
    // original: console.log(`[SCHED-CAND ${ride.id}] all ${driverIds.length} drivers filtered: not active / no car / offline / banned`);
    return [];
  }
  // (removed verbose log)
  // original: console.log(`[SCHED-CAND ${ride.id}] ${driverRecords.length}/${driverIds.length} drivers passed active/car/online/ban check`);

  const driverRecordMap = new Map(driverRecords.map((d) => [d.id, d]));
  const carPlates = driverRecords.map((d) => d.car).filter(Boolean);

  const vehicles = await prisma.comVehicles.findMany({
    where: { regNumber: { in: carPlates } },
    select: { id: true, regNumber: true, vehicleType: true }
  });

  const vehicleMap = new Map(vehicles.map((v) => [v.regNumber, v]));
  const allowedTypes = getAllowedTypes(ride.vehicleTypeId);

  const candidates = [];

  for (const raw of rawDrivers) {
    const driver = driverRecordMap.get(raw.driverId);
    if (!driver || !driver.car) continue;

    const hasOngoingImmediateRide = Boolean(driver.currentRideId);
    if (hasOngoingImmediateRide) {
      try {
        const currentRide = await prisma.ride.findUnique({
          where: { id: driver.currentRideId },
          select: {
            id: true,
            scheduled: true,
            status: true,
            endLatLon: true,
            pickupTime: true,
            acceptedAt: true,
            pickedAt: true,
            createdAt: true,
            distanceKm: true,
            durationMin: true
          }
        });

        if (!currentRide) {
          continue;
        }

        if (!currentRide.scheduled && ['DISPATCHED', 'ONGOING', 'IN_PROGRESS', 'PICKED_UP', 'CONFIRMED'].includes(String(currentRide.status || '').toUpperCase())) {
          const currentRideStartReference = currentRide.pickupTime
            ? new Date(currentRide.pickupTime)
            : currentRide.pickedAt
              ? new Date(currentRide.pickedAt)
              : currentRide.acceptedAt
                ? new Date(currentRide.acceptedAt)
                : currentRide.createdAt
                  ? new Date(currentRide.createdAt)
                  : new Date();

          const currentRideEnd = computeRideEndTime(
            currentRideStartReference,
            currentRide.durationMin,
            currentRide.distanceKm
          );

          const scheduledStart = ride.pickupTime ? new Date(ride.pickupTime) : null;
          const hasValidCurrentRideEnd = Boolean(currentRideEnd && !Number.isNaN(currentRideEnd.getTime()));
          const hasValidScheduledStart = Boolean(scheduledStart && !Number.isNaN(scheduledStart.getTime()));

          // لا نحجب ظهور العرض إذا كانت بيانات التوقيت غير مكتملة؛ نُطبق التحقق فقط عند توفر وقت صالح للطرفين.
          if (hasValidCurrentRideEnd && hasValidScheduledStart) {
            const gapMinutes = (scheduledStart.getTime() - currentRideEnd.getTime()) / 60000;
            if (gapMinutes < -5) {
              continue;
            }
          }

          if (currentRide.endLatLon && typeof currentRide.endLatLon.lat === 'number' && typeof currentRide.endLatLon.lon === 'number') {
            raw.location = {
              lat: currentRide.endLatLon.lat,
              lng: currentRide.endLatLon.lon
            };
          }
        }
      } catch (error) {
        console.error(`Error evaluating current ride for scheduled candidate ${raw.driverId}:`, error);
        continue;
      }
    }

    const vehicle = vehicleMap.get(driver.car);
    const resolvedVehicleTypeId = resolveVehicleTypeId(raw.vehicleTypeId, vehicle?.vehicleType, ride.vehicleTypeId);
    if (!resolvedVehicleTypeId || !allowedTypes.includes(resolvedVehicleTypeId)) continue;

    const distanceKm = calculateDistanceKm(
      ride.startLatLon.lat,
      ride.startLatLon.lon,
      raw.location.lat,
      raw.location.lng
    );
    const etaMinutes = estimateEtaMinutesFromDistance(distanceKm);

    candidates.push({
      driverId: driver.id,
      car: driver.car,
      rating: Number(driver.rating || 0),
      vehicleTypeId: resolvedVehicleTypeId,
      location: raw.location,
      distanceKm,
      etaMinutes,
      chainPriority: false,
      chainRideId: null,
      chainGapMinutes: null,
      chainDistanceKm: null,
      chainEtaMinutes: null
    });
  }

  if (!candidates.length) {
    // (removed verbose log)
    // original: console.log(`[SCHED-CAND ${ride.id}] all drivers filtered out by vehicle type (ride type: ${ride.vehicleTypeId}, allowed: [${allowedTypes.join(',')}])`);
    return [];
  }
  // (removed verbose log)
  // original: console.log(`[SCHED-CAND ${ride.id}] ${candidates.length} candidates passed vehicle-type + distance checks`);

  const eligibleBySchedule = [];
  for (const candidate of candidates) {
    try {
      const rideStart = ride.pickupTime ? new Date(ride.pickupTime) : null;
      const rideEnd = rideStart && ride.durationMin
        ? new Date(rideStart.getTime() + ride.durationMin * 60000)
        : null;
      // الحدود المتراكمة (ساعات اليوم/الأسبوع) تُحتسب على يوم الرحلة الفعلي،
      // وليس على لحظة المعالجة — مطابقاً لنهج المرحلتين 2 و3: الفحوص الصارمة
      // تُطبَّق فقط عندما تكون الرحلة ضمن اليوم الحالي.
      const nowForEligibility = new Date();
      const isRideToday = rideStart
        ? toLocalDateString(rideStart) === toLocalDateString(nowForEligibility)
        : true;
      const schedule = await canDriverReceiveRide(prisma, candidate.driverId, {
        strict: isRideToday,
        now: isRideToday ? nowForEligibility : rideStart,
        rideStart,
        rideEnd,
        rideDurationMin: ride.durationMin || 0
      });
      if (!schedule?.eligible) {
        continue;
      }
      eligibleBySchedule.push(candidate);
    } catch (error) {
      console.error(`Error checking schedule eligibility for driver ${candidate.driverId}:`, error);
    }
  }

  if (!eligibleBySchedule.length) {
    // (removed verbose log)
    // original: console.log(`[SCHED-CAND ${ride.id}] all ${candidates.length} candidates filtered out by shift schedule`);
    return [];
  }
  // (removed verbose log)
  // original: console.log(`[SCHED-CAND ${ride.id}] ${eligibleBySchedule.length}/${candidates.length} candidates passed shift schedule check`);

  const conflictedFiltered = await filterConflictingDrivers(eligibleBySchedule, ride);
  if (!conflictedFiltered.length) {
    // (removed verbose log)
    // original: console.log(`[SCHED-CAND ${ride.id}] all ${eligibleBySchedule.length} candidates filtered out by conflict detection`);
    return [];
  }
  // (removed verbose log)
  // original: console.log(`[SCHED-CAND ${ride.id}] ${conflictedFiltered.length}/${eligibleBySchedule.length} candidates passed conflict check`);

  const strategyOrder = new Map(uniqueStrategyDriverIds.map((id, index) => [id, index]));
  conflictedFiltered.sort((a, b) => {
    const aPriority = Boolean(a.chainPriority);
    const bPriority = Boolean(b.chainPriority);
    if (aPriority !== bPriority) return aPriority ? -1 : 1;

    const aChainEta = Number.isFinite(a.chainEtaMinutes) ? a.chainEtaMinutes : Number.POSITIVE_INFINITY;
    const bChainEta = Number.isFinite(b.chainEtaMinutes) ? b.chainEtaMinutes : Number.POSITIVE_INFINITY;
    if (aChainEta !== bChainEta) return aChainEta - bChainEta;

    const aGap = Number.isFinite(a.chainGapMinutes) ? a.chainGapMinutes : Number.POSITIVE_INFINITY;
    const bGap = Number.isFinite(b.chainGapMinutes) ? b.chainGapMinutes : Number.POSITIVE_INFINITY;
    if (aGap !== bGap) return aGap - bGap;

    const orderA = strategyOrder.has(a.driverId) ? strategyOrder.get(a.driverId) : Number.MAX_SAFE_INTEGER;
    const orderB = strategyOrder.has(b.driverId) ? strategyOrder.get(b.driverId) : Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    if (a.etaMinutes !== b.etaMinutes) return a.etaMinutes - b.etaMinutes;
    return a.distanceKm - b.distanceKm;
  });

  return conflictedFiltered;
}

function selectBestScheduledCandidate(candidates, rideVehicleTypeId) {
  if (!candidates || candidates.length === 0) return null;
  const rideTypeId = Number(rideVehicleTypeId);
  const sedanTypeId = VEHICLE_TYPE_MAP.SEDAN5 || 1;
  let selectionPool = [...candidates];

  if (rideTypeId === sedanTypeId) {
    const sedanAccepted = selectionPool.filter((candidate) => candidate.vehicleTypeId === sedanTypeId);
    if (sedanAccepted.length) {
      selectionPool = sedanAccepted;
    }
  }

  selectionPool.sort((a, b) => {
    const aPriority = Boolean(a.chainPriority);
    const bPriority = Boolean(b.chainPriority);
    if (aPriority !== bPriority) return aPriority ? -1 : 1;
    const aGap = Number.isFinite(a.chainGapMinutes) ? a.chainGapMinutes : Number.POSITIVE_INFINITY;
    const bGap = Number.isFinite(b.chainGapMinutes) ? b.chainGapMinutes : Number.POSITIVE_INFINITY;
    if (aGap !== bGap) return aGap - bGap;
    if (a.etaMinutes !== b.etaMinutes) return a.etaMinutes - b.etaMinutes;
    if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
    if (a.rating !== b.rating) return b.rating - a.rating;
    return 0;
  });

  return selectionPool[0] || null;
}

async function buildScheduledStage2Candidates(ride) {
  if (!ride || !ride.startLatLon) return [];

  const excludedDriverIds = new Set(
    Array.from(global.rejectedRides?.get?.(ride.id) || []).map((id) => Number(id))
  );

  let strategyDriverIds = [];
  try {
    const vsResp = await fetch(`${INTERNAL_BASE_URL}/api/vehicle-selection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-api-key': getInternalApiKey()
      },
      body: JSON.stringify({
        pickupLat: ride.startLatLon.lat,
        pickupLon: ride.startLatLon.lon,
        vehicleTypeId: ride.vehicleTypeId,
        maxVehicles: 30,
        excludedDriverIds: Array.from(excludedDriverIds),
        scheduledPickupTime: ride.pickupTime ? new Date(ride.pickupTime).toISOString() : undefined
      })
    });

    if (vsResp.ok) {
      const vsData = await vsResp.json();
      if (Array.isArray(vsData?.scores)) {
        strategyDriverIds = vsData.scores
          .map((score) => Number(score?.driverId))
          .filter((id) => Number.isFinite(id) && id > 0);
      }
    }
  } catch (error) {
    console.error(`Error loading stage2 candidates from vehicle-selection for ride ${ride?.id}:`, error);
  }

  const uniqueDriverIds = Array.from(new Set(strategyDriverIds));
  if (!uniqueDriverIds.length) return [];

  const now = new Date();

  const driverRecords = await prisma.comDriver.findMany({
    where: {
      id: { in: uniqueDriverIds },
      isActive: true,
      isOnline: true,
      car: { not: null },
      OR: [{ bannedUntil: null }, { bannedUntil: { lte: now } }]
    },
    select: {
      id: true,
      car: true,
      rating: true
    }
  });

  if (!driverRecords.length) return [];

  const driverMap = new Map(driverRecords.map((d) => [d.id, d]));

  const rawDriversMap = new Map();
  uniqueDriverIds.forEach((driverId) => {
    const connected = connectedDrivers.get(driverId);
    if (
      connected?.location &&
      typeof connected.location.lat === 'number' &&
      typeof connected.location.lng === 'number' &&
      liveLocations.isLocationFresh(connected.lastUpdate)
    ) {
      rawDriversMap.set(driverId, {
        driverId,
        location: connected.location,
        connected: true
      });
    }
  });

  const missingIds = uniqueDriverIds.filter((id) => !rawDriversMap.has(id));
  if (missingIds.length) {
    // المصادر الحية (ذاكرة العملية + Redis) قبل اللجوء إلى MySQL
    try {
      const liveMap = await liveLocations.getLiveLocations(missingIds);
      liveMap.forEach((live, driverId) => {
        if (rawDriversMap.has(driverId)) return;
        rawDriversMap.set(driverId, {
          driverId,
          location: { lat: live.lat, lng: live.lng },
          connected: Boolean(connectedDrivers.get(driverId))
        });
      });
    } catch (error) {
      console.error(`Error loading live locations for stage2 ride ${ride?.id}:`, error);
    }

    const stillMissingIds = missingIds.filter((id) => !rawDriversMap.has(id));
    if (stillMissingIds.length) {
      try {
        const fallback = await prisma.comDriver.findMany({
          where: {
            id: { in: stillMissingIds },
            lastLocation: { not: null }
          },
          select: { id: true, lastLocation: true }
        });

        fallback.forEach((driver) => {
          if (rawDriversMap.has(driver.id)) return;
          if (!Array.isArray(driver.lastLocation) || driver.lastLocation.length < 2) return;
          const [lat, lng] = driver.lastLocation;
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
          rawDriversMap.set(driver.id, {
            driverId: driver.id,
            location: { lat, lng },
            connected: Boolean(connectedDrivers.get(driver.id))
          });
        });
      } catch (error) {
        console.error(`Error loading fallback locations for stage2 ride ${ride?.id}:`, error);
      }
    }
  }

  const rawDrivers = Array.from(rawDriversMap.values());
  if (!rawDrivers.length) return [];

  const allowedTypes = getAllowedTypes(ride.vehicleTypeId);
  const vehicles = await prisma.comVehicles.findMany({
    where: { regNumber: { in: driverRecords.map((d) => d.car).filter(Boolean) } },
    select: { id: true, regNumber: true, vehicleType: true }
  });
  const vehicleMap = new Map(vehicles.map((v) => [v.regNumber, v]));

  const stageAt = ride.pickupTime ? new Date(ride.pickupTime) : new Date();
  const durationMin = getRideDurationMinutes(ride);
  const candidates = [];

  for (const raw of rawDrivers) {
    const driver = driverMap.get(raw.driverId);
    if (!driver || !driver.car) continue;

    const vehicle = vehicleMap.get(driver.car);
    const resolvedVehicleTypeId = resolveVehicleTypeId(null, vehicle?.vehicleType, ride.vehicleTypeId);
    if (!resolvedVehicleTypeId || !allowedTypes.includes(resolvedVehicleTypeId)) continue;

    const schedule = await canDriverReceiveRide(prisma, driver.id, {
      // Stage 2 targets future scheduled rides; validate shift window at pickup time
      // without applying current worked-minutes caps to future timestamps.
      strict: false,
      now: stageAt
    });
    if (!schedule?.eligible) continue;

    const distanceKm = calculateDistanceKm(
      ride.startLatLon.lat,
      ride.startLatLon.lon,
      raw.location.lat,
      raw.location.lng
    );
    const etaMinutes = estimateEtaMinutesFromDistance(distanceKm);
    if (!Number.isFinite(etaMinutes) || etaMinutes <= 0 || etaMinutes > SCHEDULED_STAGE2_MAX_ETA_MINUTES) continue;

    const totalMinutes = etaMinutes + durationMin;
    const profitability = isScheduledStage2Profitable({
      vehicleTypeId: resolvedVehicleTypeId,
      ridePrice: Number(ride.price || 0),
      totalMinutes,
      at: stageAt
    });

    if (!profitability.eligible) {
      continue;
    }

    candidates.push({
      driverId: driver.id,
      car: driver.car,
      rating: Number(driver.rating || 0),
      vehicleTypeId: resolvedVehicleTypeId,
      location: raw.location,
      distanceKm,
      etaMinutes,
      totalMinutes,
      pricePerHour: profitability.pricePerHour,
      threshold: profitability.threshold,
      chainPriority: false,
      chainRideId: null,
      chainGapMinutes: null,
      chainDistanceKm: null,
      chainEtaMinutes: null
    });
  }

  const conflictFiltered = await filterConflictingDrivers(candidates, ride);
  conflictFiltered.sort((a, b) => {
    const aPriority = Boolean(a.chainPriority);
    const bPriority = Boolean(b.chainPriority);
    if (aPriority !== bPriority) return aPriority ? -1 : 1;
    const aGap = Number.isFinite(a.chainGapMinutes) ? a.chainGapMinutes : Number.POSITIVE_INFINITY;
    const bGap = Number.isFinite(b.chainGapMinutes) ? b.chainGapMinutes : Number.POSITIVE_INFINITY;
    if (aGap !== bGap) return aGap - bGap;
    if (a.etaMinutes !== b.etaMinutes) return a.etaMinutes - b.etaMinutes;
    return a.distanceKm - b.distanceKm;
  });

  return conflictFiltered;
}

async function buildScheduledStage3Candidates(ride) {
  if (!ride || !ride.startLatLon || !ride.pickupTime) return [];

  const excludedDriverIds = new Set(
    Array.from(global.rejectedRides?.get?.(ride.id) || []).map((id) => Number(id))
  );

  const ridePostalCode = parsePostalCodeFromAddress(ride.pickupAddress);

  let strategyDriverIds = [];
  try {
    const vsResp = await fetch(`${INTERNAL_BASE_URL}/api/vehicle-selection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-api-key': getInternalApiKey()
      },
      body: JSON.stringify({
        pickupLat: ride.startLatLon.lat,
        pickupLon: ride.startLatLon.lon,
        vehicleTypeId: ride.vehicleTypeId,
        maxVehicles: 200,
        excludedDriverIds: Array.from(excludedDriverIds),
        scheduledPickupTime: ride.pickupTime ? new Date(ride.pickupTime).toISOString() : undefined
      })
    });

    if (vsResp.ok) {
      const vsData = await vsResp.json();
      if (Array.isArray(vsData?.scores)) {
        strategyDriverIds = vsData.scores
          .map((score) => Number(score?.driverId))
          .filter((id) => Number.isFinite(id) && id > 0);
      }
    }
  } catch (error) {
    console.error(`Error loading stage3 candidates from vehicle-selection for ride ${ride?.id}:`, error);
  }

  const uniqueDriverIds = Array.from(new Set(strategyDriverIds));
  if (!uniqueDriverIds.length) return [];

  const now = new Date();
  const allowedTypes = getAllowedTypes(ride.vehicleTypeId);

  const driverRecords = await prisma.comDriver.findMany({
    where: {
      id: { in: uniqueDriverIds },
      isActive: true,
      isOnline: true,
      car: { not: null },
      OR: [{ bannedUntil: null }, { bannedUntil: { lte: now } }]
    },
    select: {
      id: true,
      car: true,
      rating: true,
      drAddress: true,
      createdAt: true
    }
  });

  if (!driverRecords.length) return [];

  const vehicleRows = await prisma.comVehicles.findMany({
    where: {
      regNumber: {
        in: driverRecords.map((d) => d.car).filter(Boolean)
      }
    },
    select: {
      regNumber: true,
      vehicleType: true
    }
  });

  const vehicleMap = new Map(vehicleRows.map((v) => [v.regNumber, v]));
  const strategyOrder = new Map(uniqueDriverIds.map((id, idx) => [id, idx]));
  const rideAt = new Date(ride.pickupTime);

  const candidates = [];

  for (const driver of driverRecords) {
    const resolvedVehicleTypeId = resolveVehicleTypeId(
      null,
      vehicleMap.get(driver.car)?.vehicleType,
      ride.vehicleTypeId
    );

    if (!resolvedVehicleTypeId || !allowedTypes.includes(resolvedVehicleTypeId)) continue;

    const schedule = await canDriverReceiveRide(prisma, driver.id, {
      // Stage 3 (>24h) should check schedule window alignment at pickup time,
      // not strict current accumulated limits against a future timestamp.
      strict: false,
      now: rideAt
    });
    if (!schedule?.eligible) {
      continue;
    }

    const driverPostalCode = parsePostalCodeFromAddress(driver.drAddress || '');
    const postalScore = scorePostalProximity(driverPostalCode, ridePostalCode);
    const strategyIndex = strategyOrder.has(driver.id)
      ? strategyOrder.get(driver.id)
      : Number.MAX_SAFE_INTEGER;

    const completedRides = await prisma.ride.count({
      where: {
        driverId: driver.id,
        status: 'COMPLETED'
      }
    });

    candidates.push({
      driverId: driver.id,
      car: driver.car,
      rating: Number(driver.rating || 0),
      vehicleTypeId: resolvedVehicleTypeId,
      strategyIndex,
      homeAddress: driver.drAddress || '',
      postalCode: driverPostalCode,
      postalExact: postalScore.exact,
      postalPrefixMatch: postalScore.prefixMatch,
      postalDistanceScore: postalScore.score,
      completedRides,
      experienceScore: Math.floor(Number(completedRides || 0) / 100) * 3,
      joinedAtMs: driver.createdAt ? new Date(driver.createdAt).getTime() : 0
    });
  }

  const chainAwareCandidates = await filterConflictingDrivers(candidates, ride);
  chainAwareCandidates.sort((a, b) => {
    const aPriority = Boolean(a.chainPriority);
    const bPriority = Boolean(b.chainPriority);
    if (aPriority !== bPriority) return aPriority ? -1 : 1;
    const aChainEta = Number.isFinite(a.chainEtaMinutes) ? a.chainEtaMinutes : Number.POSITIVE_INFINITY;
    const bChainEta = Number.isFinite(b.chainEtaMinutes) ? b.chainEtaMinutes : Number.POSITIVE_INFINITY;
    if (aChainEta !== bChainEta) return aChainEta - bChainEta;
    const aGap = Number.isFinite(a.chainGapMinutes) ? a.chainGapMinutes : Number.POSITIVE_INFINITY;
    const bGap = Number.isFinite(b.chainGapMinutes) ? b.chainGapMinutes : Number.POSITIVE_INFINITY;
    if (aGap !== bGap) return aGap - bGap;
    if (a.postalExact !== b.postalExact) return a.postalExact ? -1 : 1;
    if (a.postalPrefixMatch !== b.postalPrefixMatch) return a.postalPrefixMatch ? -1 : 1;
    if (a.postalDistanceScore !== b.postalDistanceScore) return a.postalDistanceScore - b.postalDistanceScore;
    if (a.rating !== b.rating) return b.rating - a.rating;
    if (a.experienceScore !== b.experienceScore) return b.experienceScore - a.experienceScore;
    if (a.vehicleTypeId !== b.vehicleTypeId) {
      const aExact = a.vehicleTypeId === Number(ride.vehicleTypeId);
      const bExact = b.vehicleTypeId === Number(ride.vehicleTypeId);
      if (aExact !== bExact) return aExact ? -1 : 1;
    }
    if (a.strategyIndex !== b.strategyIndex) return a.strategyIndex - b.strategyIndex;
    return b.completedRides - a.completedRides;
  });

  return chainAwareCandidates;
}

async function advanceScheduledStage3Offer(rideId, reason = 'advance') {
  const offerState = scheduledOffers.get(rideId);
  if (!offerState || offerState.stage !== 3) return;

  if (offerState.timerId) {
    clearTimeout(offerState.timerId);
    offerState.timerId = null;
  }

  while (offerState.currentIndex < offerState.candidates.length) {
    const candidate = offerState.candidates[offerState.currentIndex];

    if (offerState.accepted?.has?.(candidate.driverId)) {
      const ride = await prisma.ride.findUnique({
        where: { id: rideId },
        select: {
          id: true,
          status: true,
          driverId: true,
          pickupTime: true,
          pickupAddress: true,
          dropoffAddress: true,
          stopAddress: true,
          price: true,
          distanceKm: true,
          startLatLon: true,
          stopLatLon: true,
          endLatLon: true,
          vehicleTypeId: true,
          riderName: true
        }
      });

      if (!ride || ride.status !== 'CONFIRMED' || ride.driverId) {
        scheduledOffers.delete(rideId);
        emitScheduledUpcomingOffersUpdate([candidate.driverId]);
        return;
      }

      const now = new Date();
      const selectedDriver = await prisma.comDriver.findUnique({
        where: { id: candidate.driverId },
        select: {
          id: true,
          car: true,
          drFname: true,
          drLname: true,
          isOnline: true,
          bannedUntil: true,
          isActive: true
        }
      });

      if (!selectedDriver || !selectedDriver.isActive || !selectedDriver.isOnline || (selectedDriver.bannedUntil && selectedDriver.bannedUntil > now)) {
        if (selectedDriver?.bannedUntil && selectedDriver.bannedUntil > now && isDriverOfferRestrictedByBan(selectedDriver.bannedUntil, now)) {
          // (removed verbose log)
          // original: console.log(`Stage3 skip driver ${candidate.driverId} due to short active ban restriction until ${selectedDriver.bannedUntil}`);
        }
        offerState.accepted.delete(candidate.driverId);
        offerState.rejected.add(candidate.driverId);
        offerState.currentIndex += 1;
        continue;
      }

      await prisma.ride.update({
        where: { id: rideId },
        data: {
          driverId: selectedDriver.id,
          car: selectedDriver.car || candidate.car || null,
          driverQueue: offerState.candidates.map((c) => c.driverId)
        }
      });

      const rideData = buildRidePayload(ride);
      const io = global.io;

      for (const stagedCandidate of offerState.candidates) {
        const isSelected = stagedCandidate.driverId === selectedDriver.id;
        if (io) {
          io.to(`driver_${stagedCandidate.driverId}`).emit('scheduledOfferResult', {
            rideId,
            selected: isSelected,
            pickupTime: ride.pickupTime,
            rideData,
            stage: 3
          });
        }

        if (offerState.accepted?.has?.(stagedCandidate.driverId)) {
          try {
            await sendPushToDriver(
              stagedCandidate.driverId,
              isSelected ? 'Scheduled ride assigned' : 'Scheduled ride not assigned',
              isSelected
                ? 'You were selected for this scheduled ride.'
                : 'Another driver was selected for this scheduled ride.',
              {
                type: 'scheduledRideOfferResult',
                stage: 3,
                rideId,
                selected: isSelected,
                pickupTime: ride.pickupTime ? new Date(ride.pickupTime).toISOString() : null
              }
            );
          } catch (error) {
            console.error(`Error sending scheduled stage3 result push to driver ${stagedCandidate.driverId}:`, error);
          }
        }
      }

      scheduledOffers.delete(rideId);
      emitScheduledUpcomingOffersUpdate(offerState.candidates.map((c) => c.driverId));
      return;
    }

    if (offerState.rejected?.has?.(candidate.driverId)) {
      offerState.currentIndex += 1;
      continue;
    }

    const driver = await prisma.comDriver.findUnique({
      where: { id: candidate.driverId },
      select: {
        id: true,
        isOnline: true,
        isActive: true,
        bannedUntil: true
      }
    });

    const now = new Date();
    if (!driver || !driver.isActive || !driver.isOnline || (driver.bannedUntil && driver.bannedUntil > now)) {
      offerState.rejected.add(candidate.driverId);
      offerState.currentIndex += 1;
      continue;
    }

    offerState.activeDriverId = candidate.driverId;
    offerState.createdAt = Date.now();
    offerState.timeoutMs = SCHEDULED_STAGE3_OFFER_TIMEOUT_MS;

    emitScheduledUpcomingOffersUpdate(offerState.candidates.map((c) => c.driverId));

    try {
      await sendPushToDriver(
        candidate.driverId,
        'Scheduled ride opportunity',
        'A scheduled ride opportunity is available in upcoming rides. You have 10 minutes to answer.',
        {
          type: 'scheduledRideOffer',
          stage: 3,
          rideId,
          expiresAt: new Date(offerState.createdAt + SCHEDULED_STAGE3_OFFER_TIMEOUT_MS).toISOString(),
          pickupTime: offerState.pickupTime ? new Date(offerState.pickupTime).toISOString() : null
        }
      );
    } catch (error) {
      console.error(`Error sending stage3 scheduled push to driver ${candidate.driverId}:`, error);
    }

    offerState.timerId = setTimeout(() => {
      const current = scheduledOffers.get(rideId);
      if (!current || current.stage !== 3) return;
      const activeId = Number(current.activeDriverId);
      if (Number.isFinite(activeId) && activeId > 0 && !current.accepted.has(activeId)) {
        current.rejected.add(activeId);
      }
      current.currentIndex = Number(current.currentIndex || 0) + 1;
      advanceScheduledStage3Offer(rideId, 'timeout').catch((error) => {
        console.error(`Error advancing stage3 offer after timeout for ride ${rideId}:`, error);
      });
    }, SCHEDULED_STAGE3_OFFER_TIMEOUT_MS);

    return;
  }

  scheduledOfferCooldowns.set(rideId, Date.now() + 60 * 1000);
  scheduledOffers.delete(rideId);
  emitScheduledUpcomingOffersUpdate(offerState.candidates.map((c) => c.driverId));
  // (removed verbose log)
  // original: console.log(`No drivers accepted scheduled stage3 ride ${rideId} (reason: ${reason})`);
}

async function broadcastScheduledRideOfferStage3(ride) {
  if (!ride || !ride.startLatLon || !ride.pickupTime) return;
  if (scheduledOffers.has(ride.id)) return;

  const existingCooldown = scheduledOfferCooldowns.get(ride.id);
  if (existingCooldown && existingCooldown > Date.now()) {
    return;
  }

  const candidates = await buildScheduledStage3Candidates(ride);
  if (!candidates.length) {
    // (removed verbose log)
    // original: console.log(`No eligible stage3 drivers for scheduled ride ${ride.id}`);
    return;
  }

  try {
    await prisma.ride.update({
      where: { id: ride.id },
      data: {
        driverQueue: candidates.map((c) => c.driverId),
        driverId: null,
        car: null
      }
    });
  } catch (error) {
    console.warn(`Failed to persist stage3 offer queue for ride ${ride.id}:`, error);
  }

  const nowMs = Date.now();
  const rideData = {
    ...buildRidePayload(ride),
    scheduledOfferOnly: true,
    stage: 3
  };

  const offerState = {
    stage: 3,
    rideId: ride.id,
    pickupTime: ride.pickupTime,
    vehicleTypeId: ride.vehicleTypeId,
    candidates,
    accepted: new Map(),
    rejected: new Set(),
    createdAt: nowMs,
    timeoutMs: SCHEDULED_STAGE3_OFFER_TIMEOUT_MS,
    timerId: null,
    rideData,
    currentIndex: 0,
    activeDriverId: null
  };

  scheduledOffers.set(ride.id, offerState);

  await advanceScheduledStage3Offer(ride.id, 'start');
}

async function finalizeScheduledStage2Offer(rideId) {
  const offerState = scheduledOffers.get(rideId);
  if (!offerState || offerState.stage !== 2) return;

  if (offerState.timerId) {
    clearTimeout(offerState.timerId);
  }

  scheduledOffers.delete(rideId);

  const accepted = Array.from(offerState.accepted.values());
  if (!accepted.length) {
    scheduledOfferCooldowns.set(rideId, Date.now() + 60 * 1000);
    emitScheduledUpcomingOffersUpdate(offerState.candidates.map((candidate) => candidate.driverId));
    // (removed verbose log)
    // original: console.log(`No drivers accepted scheduled stage2 ride ${rideId}`);
    return;
  }

  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: {
      id: true,
      status: true,
      driverId: true,
      pickupTime: true,
      pickupAddress: true,
      dropoffAddress: true,
      stopAddress: true,
      price: true,
      distanceKm: true,
      startLatLon: true,
      stopLatLon: true,
      endLatLon: true,
      vehicleTypeId: true,
      riderName: true
    }
  });

  if (!ride || ride.status !== 'CONFIRMED' || ride.driverId) {
    // (removed verbose log)
    // original: console.log(`Scheduled stage2 ride ${rideId} no longer available for assignment`);
    return;
  }

  const now = new Date();
  const scheduleAt = ride.pickupTime ? new Date(ride.pickupTime) : now;
  const eligibleAccepted = [];
  const driverInfoMap = new Map();

  for (const candidate of accepted) {
    try {
      const driver = await prisma.comDriver.findUnique({
        where: { id: candidate.driverId },
        select: {
          id: true,
          car: true,
          drFname: true,
          drLname: true,
          isOnline: true,
          bannedUntil: true,
          isActive: true
        }
      });

      if (!driver || !driver.isActive) continue;
      if (!driver.isOnline) continue;
      if (driver.bannedUntil && driver.bannedUntil > now) {
        if (isDriverOfferRestrictedByBan(driver.bannedUntil, now)) {
          // (removed verbose log)
          // original: console.log(`Scheduled stage2 skip driver ${candidate.driverId} due to short active ban restriction until ${driver.bannedUntil}`);
        }
        continue;
      }

      const schedule = await canDriverReceiveRide(prisma, candidate.driverId, {
        // Final stage-2 selection still validates pickup-time schedule window only.
        strict: false,
        now: scheduleAt
      });
      if (!schedule?.eligible) continue;

      const location = await resolveDriverLocation(candidate.driverId);
      if (!location || !ride.startLatLon) continue;

      const distanceKm = calculateDistanceKm(
        ride.startLatLon.lat,
        ride.startLatLon.lon,
        location.lat,
        location.lng
      );
      const etaMinutes = estimateEtaMinutesFromDistance(distanceKm);

      eligibleAccepted.push({
        ...candidate,
        distanceKm,
        etaMinutes
      });
      driverInfoMap.set(candidate.driverId, driver);
    } catch (error) {
      console.error(`Error validating stage2 accepted driver ${candidate.driverId}:`, error);
    }
  }

  if (!eligibleAccepted.length) {
    // (removed verbose log)
    // original: console.log(`No eligible accepted drivers for scheduled stage2 ride ${rideId}`);
    return;
  }

  const selected = selectBestScheduledCandidate(eligibleAccepted, ride.vehicleTypeId);
  if (!selected) {
    // (removed verbose log)
    // original: console.log(`No suitable accepted driver found for scheduled stage2 ride ${rideId}`);
    return;
  }
  const selectedDriver = driverInfoMap.get(selected.driverId);

  await prisma.ride.update({
    where: { id: rideId },
    data: {
      driverId: selected.driverId,
      car: selectedDriver?.car || selected.car || null,
      driverQueue: eligibleAccepted.map((c) => c.driverId)
    }
  });

  const io = global.io;
  const rideData = buildRidePayload(ride);
  for (const candidate of accepted) {
    const isSelected = candidate.driverId === selected.driverId;
    if (io) {
      io.to(`driver_${candidate.driverId}`).emit('scheduledOfferResult', {
        rideId,
        selected: isSelected,
        pickupTime: ride.pickupTime,
        rideData,
        stage: 2
      });
    }

    try {
      await sendPushToDriver(
        candidate.driverId,
        isSelected ? 'Scheduled ride assigned' : 'Scheduled ride not assigned',
        isSelected
          ? 'You were selected for this scheduled ride.'
          : 'Another driver was selected for this scheduled ride.',
        {
          type: 'scheduledRideOfferResult',
          stage: 2,
          rideId,
          selected: isSelected,
          pickupTime: ride.pickupTime ? new Date(ride.pickupTime).toISOString() : null
        }
      );
    } catch (error) {
      console.error(`Error sending scheduled stage2 result push to driver ${candidate.driverId}:`, error);
    }
  }

  emitScheduledUpcomingOffersUpdate(offerState.candidates.map((candidate) => candidate.driverId));
}

async function broadcastScheduledRideOfferStage2(ride) {
  if (!ride || !ride.startLatLon || !ride.pickupTime) return;
  if (scheduledOffers.has(ride.id)) return;

  const existingCooldown = scheduledOfferCooldowns.get(ride.id);
  if (existingCooldown && existingCooldown > Date.now()) {
    return;
  }

  const candidates = await buildScheduledStage2Candidates(ride);
  if (!candidates.length) {
    // (removed verbose log)
    // original: console.log(`No eligible stage2 drivers for scheduled ride ${ride.id}`);
    return;
  }

  const nowMs = Date.now();
  const rideData = {
    ...buildRidePayload(ride),
    scheduledOfferOnly: true,
    stage: 2
  };

  const offerState = {
    stage: 2,
    rideId: ride.id,
    pickupTime: ride.pickupTime,
    vehicleTypeId: ride.vehicleTypeId,
    candidates,
    accepted: new Map(),
    rejected: new Set(),
    createdAt: nowMs,
    timeoutMs: SCHEDULED_STAGE2_OFFER_TIMEOUT_MS,
    timerId: null,
    rideData
  };

  scheduledOffers.set(ride.id, offerState);

  try {
    await prisma.ride.update({
      where: { id: ride.id },
      data: {
        driverQueue: Array.from(new Set(candidates.map((c) => c.driverId))),
        driverId: null,
        car: null
      }
    });
  } catch (error) {
    console.warn(`Failed to persist stage2 offer queue for ride ${ride.id}:`, error);
  }

  emitScheduledUpcomingOffersUpdate(candidates.map((candidate) => candidate.driverId));

  for (const candidate of candidates) {
    try {
      await sendPushToDriver(
        candidate.driverId,
        'Scheduled ride request',
        'A scheduled ride request is available. Please answer Yes/No within 3 minutes.',
        {
          type: 'scheduledRideOffer',
          stage: 2,
          rideId: ride.id,
          expiresAt: new Date(nowMs + SCHEDULED_STAGE2_OFFER_TIMEOUT_MS).toISOString(),
          pickupTime: ride.pickupTime ? new Date(ride.pickupTime).toISOString() : null
        }
      );
    } catch (error) {
      console.error(`Error sending stage2 scheduled push to driver ${candidate.driverId}:`, error);
    }
  }

  offerState.timerId = setTimeout(() => {
    finalizeScheduledStage2Offer(ride.id).catch((error) => {
      console.error(`Error finalizing stage2 scheduled offer for ride ${ride.id}:`, error);
    });
  }, SCHEDULED_STAGE2_OFFER_TIMEOUT_MS);
}

async function assignScheduledRideFromQueue(ride) {
  const queueIds = normalizeDriverQueue(ride.driverQueue);
  if (!queueIds.length) return false;

  const candidates = await buildScheduledCandidates(ride);
  if (!candidates.length) return false;

    // إذا لم يوجد queue، جرّب تتابع السائق المرتبط بالرحلة السابقة ضمن نافذة الزمن والمسافة
    let acceptedCandidates = candidates.filter((candidate) => queueIds.includes(candidate.driverId));
    if (!acceptedCandidates.length) {
      const chained = candidates.filter((c) => c.chainPriority === true);
      if (chained.length) {
        acceptedCandidates = chained;
        // حدّث driverQueue بإضافة السائقين المتسلسلين لضمان شفافية الواجهة
        const mergedQueue = Array.from(new Set([...(ride.driverQueue || []), ...chained.map((c) => c.driverId)]));
        try {
          await prisma.ride.update({ where: { id: ride.id }, data: { driverQueue: mergedQueue } });
          ride.driverQueue = mergedQueue;
        } catch (err) {
          console.warn(`Failed to persist chained driverQueue for ride ${ride.id}:`, err);
        }
      }
    }

    if (!acceptedCandidates.length) return false;

    const selected = selectBestScheduledCandidate(acceptedCandidates, ride.vehicleTypeId);
  if (!selected) return false;

  const driverRecord = await prisma.comDriver.findUnique({
    where: { id: selected.driverId },
    select: { id: true, car: true }
  });

  await prisma.ride.update({
    where: { id: ride.id },
    data: {
      driverId: selected.driverId,
      car: driverRecord?.car || selected.car || null
    }
  });

  const io = global.io;
  if (io) {
    const rideData = buildRidePayload(ride);
    for (const candidate of acceptedCandidates) {
      io.to(`driver_${candidate.driverId}`).emit('scheduledOfferResult', {
        rideId: ride.id,
        selected: candidate.driverId === selected.driverId,
        pickupTime: ride.pickupTime,
        rideData
      });
    }
  }

  console.log(`Scheduled ride ${ride.id} assigned from persisted queue to driver ${selected.driverId}`);
  return true;
}

async function broadcastScheduledRideOffer(ride) {
  if (!ride || !ride.startLatLon || !ride.pickupTime) {
    // (removed verbose log)
    // original: console.log(`Scheduled ride ${ride?.id} missing location or pickup time`);
    return;
  }

  if (scheduledOffers.has(ride.id)) {
    return;
  }

  const existingCooldown = scheduledOfferCooldowns.get(ride.id);
  if (existingCooldown && existingCooldown > Date.now()) {
    return;
  }

  const previousQueueIds = normalizeDriverQueue(ride.driverQueue);

  const candidates = await buildScheduledCandidates(ride);
  if (!candidates.length) {
    // (removed verbose log)
    // original: console.log(`No eligible drivers for scheduled ride ${ride.id}`);
    return;
  }

  const mergedQueueIds = Array.from(new Set([...previousQueueIds, ...candidates.map((candidate) => candidate.driverId)]));

  try {
    await prisma.ride.update({
      where: { id: ride.id },
      data: {
        driverQueue: mergedQueueIds,
        driverId: null,
        car: null
      }
    });
    ride.driverQueue = mergedQueueIds;
    ride.driverId = null;
    ride.car = null;
  } catch (error) {
    console.warn(`Failed to persist scheduled offer queue for ride ${ride.id}:`, error);
  }

  const nowMs = Date.now();
  const rideData = {
    ...buildRidePayload(ride),
    scheduledOfferOnly: true
  };

  const offerState = {
    rideId: ride.id,
    pickupTime: ride.pickupTime,
    vehicleTypeId: ride.vehicleTypeId,
    candidates,
    accepted: new Map(),
    rejected: new Set(),
    createdAt: nowMs,
    timeoutMs: SCHEDULED_OFFER_TIMEOUT_MS,
    timerId: null,
    rideData
  };

  scheduledOffers.set(ride.id, offerState);

  emitScheduledUpcomingOffersUpdate(candidates.map((candidate) => candidate.driverId));

  for (const candidate of candidates) {
    try {
      await sendPushToDriver(
        candidate.driverId,
        'Scheduled ride offer',
        'A new scheduled ride offer is available in upcoming rides. You have 3 minutes to respond.',
        {
          type: 'scheduledRideOffer',
          rideId: ride.id,
          expiresAt: new Date(nowMs + SCHEDULED_OFFER_TIMEOUT_MS).toISOString(),
          pickupTime: ride.pickupTime ? new Date(ride.pickupTime).toISOString() : null
        }
      );
    } catch (error) {
      console.error(`Error sending scheduled ride offer push to driver ${candidate.driverId}:`, error);
    }
  }

  offerState.timerId = setTimeout(() => {
    finalizeScheduledOffer(ride.id).catch((error) => {
      console.error(`Error finalizing scheduled offer for ride ${ride.id}:`, error);
    });
  }, SCHEDULED_OFFER_TIMEOUT_MS);
}

async function canDriverAcceptImmediateRide(driverId, ride, driverPickupEtaMinutes = 0, now = new Date()) {
  const upcoming = await prisma.ride.findFirst({
    where: {
      driverId,
      scheduled: true,
      pickupTime: { gt: now },
      status: { notIn: ['CANCELED', 'COMPLETED', 'REFUNDED'] }
    },
    orderBy: { pickupTime: 'asc' },
    select: {
      id: true,
      pickupTime: true,
      startLatLon: true
    }
  });

  if (!upcoming) return { ok: true };
  if (!upcoming.pickupTime) return { ok: true };
  if (!ride?.endLatLon || !upcoming.startLatLon) return { ok: true };

  const pickupEta = Number(driverPickupEtaMinutes || 0);
  const rideDurationMinutes = getRideDurationMinutes(ride);
  const dropoffTime = new Date(now.getTime() + (pickupEta + rideDurationMinutes) * 60000);

  const distanceKm = calculateDistanceKm(
    ride.endLatLon.lat,
    ride.endLatLon.lon,
    upcoming.startLatLon.lat,
    upcoming.startLatLon.lon
  );
  const travelMinutes = estimateEtaMinutesFromDistance(distanceKm);
  const latestArrival = new Date(new Date(upcoming.pickupTime).getTime() - SCHEDULED_PICKUP_BUFFER_MINUTES * 60000);
  const arrivalTime = new Date(dropoffTime.getTime() + travelMinutes * 60000);

  if (arrivalTime > latestArrival) {
    return { ok: false, upcomingRideId: upcoming.id, arrivalTime, latestArrival };
  }

  return { ok: true };
}

async function finalizeScheduledOffer(rideId) {
  const offerState = scheduledOffers.get(rideId);
  if (!offerState) return;

  if (offerState.timerId) {
    clearTimeout(offerState.timerId);
  }

  scheduledOffers.delete(rideId);

  const accepted = Array.from(offerState.accepted.values());
  if (!accepted.length) {
    scheduledOfferCooldowns.set(rideId, Date.now() + 60 * 1000);
    emitScheduledUpcomingOffersUpdate(offerState.candidates.map((candidate) => candidate.driverId));
    // (removed verbose log)
    // original: console.log(`No drivers accepted scheduled ride ${rideId}`);
    return;
  }

  const ride = await prisma.ride.findUnique({
    where: { id: rideId },
    select: {
      id: true,
      status: true,
      driverId: true,
      pickupTime: true,
      pickupAddress: true,
      dropoffAddress: true,
      stopAddress: true,
      price: true,
      distanceKm: true,
      startLatLon: true,
      stopLatLon: true,
      endLatLon: true,
      vehicleTypeId: true
    }
  });

  if (!ride || ride.status !== 'CONFIRMED' || ride.driverId) {
    // (removed verbose log)
    // original: console.log(`Scheduled ride ${rideId} no longer available for assignment`);
    return;
  }

  const acceptedDriverIds = Array.from(new Set(accepted.map((candidate) => candidate.driverId)));
  const eligibleCandidates = [];
  const driverInfoMap = new Map();
  const now = new Date();

  for (const candidate of accepted) {
    try {
      const driver = await prisma.comDriver.findUnique({
        where: { id: candidate.driverId },
        select: {
          id: true,
          car: true,
          drFname: true,
          drLname: true,
          isOnline: true,
          isBusy: true,
          currentRideId: true,
          bannedUntil: true,
          isActive: true
        }
      });

      if (!driver || !driver.isActive) continue;
      if (!driver.isOnline) continue;
      if (driver.bannedUntil && driver.bannedUntil > now) {
        if (isDriverOfferRestrictedByBan(driver.bannedUntil, now)) {
          // (removed verbose log)
          // original: console.log(`Scheduled finalization skip driver ${candidate.driverId} due to short active ban restriction until ${driver.bannedUntil}`);
        }
        continue;
      }
      if (!connectedDrivers.has(candidate.driverId)) continue;

      eligibleCandidates.push(candidate);
      driverInfoMap.set(candidate.driverId, driver);
    } catch (error) {
      console.error(`Error validating scheduled driver ${candidate.driverId}:`, error);
    }
  }

  if (!eligibleCandidates.length) {
    // (removed verbose log)
    // original: console.log(`No eligible drivers available for scheduled ride ${rideId}`);
    return;
  }

  const selected = selectBestScheduledCandidate(eligibleCandidates, ride.vehicleTypeId);
  if (!selected) {
    // (removed verbose log)
    // original: console.log(`No suitable driver found after sorting for scheduled ride ${rideId}`);
    return;
  }

  const selectedDriver = driverInfoMap.get(selected.driverId);

  await prisma.ride.update({
    where: { id: rideId },
    data: {
      driverId: selected.driverId,
      car: selectedDriver?.car || selected.car || null,
      driverQueue: acceptedDriverIds
    }
  });

  const io = global.io;
  if (io) {
    const rideData = buildRidePayload(ride);
    io.to(`driver_${selected.driverId}`).emit('scheduledOfferResult', {
      rideId,
      selected: true,
      pickupTime: ride.pickupTime,
      rideData
    });

    for (const candidate of accepted) {
      if (candidate.driverId === selected.driverId) continue;
      io.to(`driver_${candidate.driverId}`).emit('scheduledOfferResult', {
        rideId,
        selected: false,
        pickupTime: ride.pickupTime,
        rideData
      });
    }
  }

  emitScheduledUpcomingOffersUpdate(offerState.candidates.map((candidate) => candidate.driverId));
}

async function dispatchScheduledRide(ride, minutesToPickup) {
  if (!ride?.driverId) return false;

  const queueIds = normalizeDriverQueue(ride.driverQueue);
  const candidateIds = [ride.driverId, ...queueIds.filter((id) => id !== ride.driverId)];
  const now = new Date();
  let selectedDriver = null;
  let selectedDriverInfo = null;

  for (const candidateId of candidateIds) {
    try {
      const driver = await prisma.comDriver.findUnique({
        where: { id: candidateId },
        select: {
          id: true,
          drFname: true,
          drLname: true,
          car: true,
          isOnline: true,
          isBusy: true,
          currentRideId: true,
          bannedUntil: true,
          isActive: true
        }
      });

      if (!driver || !driver.isActive) continue;
      if (!driver.isOnline || driver.isBusy) continue;
      if (driver.currentRideId && driver.currentRideId !== ride.id) continue;
      if (driver.bannedUntil && driver.bannedUntil > now) continue;
      if (!connectedDrivers.has(candidateId)) continue;
      if (isDriverInActiveOffer(candidateId)) continue;
      if (isDriverInPendingProposal(candidateId)) continue;

      selectedDriver = candidateId;
      selectedDriverInfo = driver;
      break;
    } catch (error) {
      console.error(`Error checking scheduled driver ${candidateId} for ride ${ride.id}:`, error);
    }
  }

  if (!selectedDriver || !selectedDriverInfo) {
    // (removed verbose log)
    // original: console.log(`No available driver to dispatch scheduled ride ${ride.id}`);
    return false;
  }

  // إسناد ذري: الطلب الشرطي يمنع إسناداً مزدوجاً متزامناً (أدمن/تلقائي/نسخة أخرى).
  // يسمح بأن تكون الرحلة مُعيَّنة مسبقاً لهذا السائق (نظام الرحلات المجدولة).
  const previouslyAssignedDriverId = ride.driverId;
  const claim = await prisma.ride.updateMany({
    where: {
      id: ride.id,
      status: 'CONFIRMED',
      OR: [{ driverId: null }, { driverId: selectedDriver }]
    },
    data: {
      status: 'DISPATCHED',
      driverId: selectedDriver,
      car: selectedDriverInfo.car || ride.car || null,
      acceptedAt: new Date()
    }
  });
  if (claim.count !== 1) {
    // الرحلة أُسندت/أُلغيت من مسار آخر في اللحظة نفسها
    return false;
  }

  const driverClaim = await prisma.comDriver.updateMany({
    where: { id: selectedDriver, isOnline: true, isBusy: false, currentRideId: null },
    data: {
      currentRideId: ride.id,
      rideAccepted: 1,
      isBusy: true
    }
  });
  if (driverClaim.count !== 1) {
    // السائق انشغل برحلة أخرى في اللحظة نفسها — تراجع عن إسناد الرحلة
    // مع إعادة الإسناد المسبق (إن وجد) حتى لا يُفقد
    await prisma.ride.updateMany({
      where: { id: ride.id, driverId: selectedDriver },
      data: {
        status: 'CONFIRMED',
        driverId: previouslyAssignedDriverId ?? null,
        car: previouslyAssignedDriverId ? ride.car : null,
        acceptedAt: null
      }
    }).catch(() => {});
    return false;
  }

  // تحديث سياق السائق فوراً (لا انتظار لدورة المراقب أو TTL)
  updateDriverRideContext(selectedDriver, ride.id);

  const io = global.io;
  const timestamp = new Date().toISOString();
  if (io) {
    const driverPayload = {
      id: selectedDriverInfo.id,
      firstName: selectedDriverInfo.drFname,
      lastName: selectedDriverInfo.drLname,
      name: `${selectedDriverInfo.drFname} ${selectedDriverInfo.drLname}`,
      car: selectedDriverInfo.car
    };

    io.to(`driver_${selectedDriver}`).emit('rideAccepted', { rideId: ride.id });
    io.to(`driver_${selectedDriver}`).emit('driverStatusUpdate', {
      currentRideId: ride.id,
      isBusy: true,
      rideAccepted: 1
    });
    io.to(`driver_${selectedDriver}`).emit('ride-update', {
      rideId: ride.id,
      status: 'DISPATCHED',
      timestamp
    });
    io.to(`booking_${ride.id}`).emit('bookingUpdate', {
      bookingId: ride.id,
      status: 'DISPATCHED',
      driverId: selectedDriver,
      driver: driverPayload,
      timestamp
    });
    // لقطة تتبع فورية بآخر موقع حي صالح بدل location: null
    invalidateRideContext(ride.id);
    emitDriverTrackingSnapshot(ride.id, selectedDriver).catch(() => {});
  }

  try {
    realtimeService.sendBookingUpdate(ride.id, {
      bookingId: ride.id,
      status: 'DISPATCHED',
      driverId: selectedDriver,
      driver: selectedDriverInfo,
      timestamp
    });
  } catch (error) {
    console.error('Error sending realtime booking update for scheduled dispatch:', error);
  }

  console.log(`Scheduled ride ${ride.id} dispatched to driver ${selectedDriver} (${minutesToPickup ?? 'n/a'} min to pickup)`);
  return true;
}

function getMinutesUntilPickup(pickupTime, now = new Date()) {
  if (!pickupTime) return null;
  const pickupDate = pickupTime instanceof Date ? pickupTime : new Date(pickupTime);
  if (Number.isNaN(pickupDate.getTime())) return null;
  return (pickupDate.getTime() - now.getTime()) / 60000;
}

function getScheduledLateStage(minutesBeforePickup) {
  if (!Number.isFinite(minutesBeforePickup)) return null;
  const stage = SCHEDULED_LATE_BUFFER_MINUTES - Math.ceil(minutesBeforePickup);
  if (stage < 1 || stage > SCHEDULED_LATE_MAX_STAGE) return null;
  return stage;
}

async function applyLatePenaltyToDriver(driverId) {
  if (!driverId) return null;
  const now = new Date();
  const penaltyUntil = new Date(now.getTime() + SCHEDULED_LATE_PENALTY_MINUTES * 60000);
  try {
    const driver = await prisma.comDriver.findUnique({
      where: { id: driverId },
      select: { rating: true, bannedUntil: true, penaltyUntil: true }
    });
    if (!driver) return null;

    const currentRating = Number(driver.rating || 0);
    const nextRating = Math.max(0, Number((currentRating - SCHEDULED_LATE_RATING_PENALTY).toFixed(2)));
    const existingPenalty = driver.penaltyUntil ? new Date(driver.penaltyUntil) : null;
    const mergedPenalty = existingPenalty && existingPenalty > penaltyUntil ? existingPenalty : penaltyUntil;
    const mergedBan = driver.bannedUntil && driver.bannedUntil > penaltyUntil ? driver.bannedUntil : penaltyUntil;

    await prisma.comDriver.update({
      where: { id: driverId },
      data: {
        rating: nextRating,
        penaltyUntil: mergedPenalty,
        bannedUntil: mergedBan
      }
    });
    return mergedBan;
  } catch (error) {
    console.error(`Error applying late penalty to driver ${driverId}:`, error);
    return null;
  }
}

async function reassignScheduledRideDueToLate(ride, originalDriverId, candidates) {
  if (!ride || !originalDriverId) return false;

  const currentRide = await prisma.ride.findUnique({
    where: { id: ride.id },
    select: {
      id: true,
      status: true,
      driverId: true,
      pickupTime: true,
      pickupAddress: true,
      dropoffAddress: true,
      stopAddress: true,
      price: true,
      distanceKm: true,
      riderName: true,
      startLatLon: true,
      stopLatLon: true,
      endLatLon: true,
      vehicleTypeId: true,
      driverQueue: true,
      car: true
    }
  });

  if (!currentRide || currentRide.driverId !== originalDriverId) {
    return false;
  }

  if (!['CONFIRMED', 'DISPATCHED', 'ONGOING', 'IN_PROGRESS'].includes(currentRide.status)) {
    return false;
  }

  const availableCandidates = candidates && candidates.length
    ? candidates
    : await buildScheduledCandidates(currentRide);

  if (!availableCandidates || availableCandidates.length === 0) {
    scheduledLateReassignments.set(currentRide.id, {
      status: 'no_candidates',
      attemptedAt: Date.now(),
      driverId: originalDriverId
    });
    // (removed verbose log)
    // original: console.log(`Scheduled late reassignment skipped for ride ${currentRide.id} (no candidates)`);
    return false;
  }

  const allowedIds = normalizeDriverQueue(currentRide.driverQueue);
  let filteredCandidates = allowedIds.length
    ? availableCandidates.filter((candidate) => allowedIds.includes(candidate.driverId))
    : availableCandidates;

  const minutesToPickup = getMinutesUntilPickup(currentRide.pickupTime, new Date());
  if (minutesToPickup !== null) {
    filteredCandidates = filteredCandidates.filter((candidate) => {
      if (!Number.isFinite(candidate?.etaMinutes)) return false;
      const minutesBeforePickup = minutesToPickup - candidate.etaMinutes;
      return minutesBeforePickup >= -SCHEDULED_LATE_REASSIGN_THRESHOLD_MINUTES;
    });
  }

  filteredCandidates = filteredCandidates.filter((candidate) => candidate.driverId !== originalDriverId);

  if (filteredCandidates.length === 0) {
    scheduledLateReassignments.set(currentRide.id, {
      status: 'no_candidates',
      attemptedAt: Date.now(),
      driverId: originalDriverId
    });
    // (removed verbose log)
    // original: console.log(`Scheduled late reassignment skipped for ride ${currentRide.id} (no queued candidates)`);
    return false;
  }

  const selected = selectBestScheduledCandidate(filteredCandidates, currentRide.vehicleTypeId);
  if (!selected) {
    scheduledLateReassignments.set(currentRide.id, {
      status: 'no_candidates',
      attemptedAt: Date.now(),
      driverId: originalDriverId
    });
    return false;
  }

  const newDriverInfo = await prisma.comDriver.findUnique({
    where: { id: selected.driverId },
    select: { id: true, car: true, drFname: true, drLname: true }
  });

  await prisma.ride.update({
    where: { id: currentRide.id },
    data: {
      driverId: selected.driverId,
      car: newDriverInfo?.car || selected.car || null
    }
  });

  const shouldDispatch = currentRide.status !== 'CONFIRMED';
  if (shouldDispatch) {
    await prisma.comDriver.update({
      where: { id: selected.driverId },
      data: {
        currentRideId: currentRide.id,
        rideAccepted: 1,
        isBusy: true
      }
    });
  }

  const originalDriver = await prisma.comDriver.findUnique({
    where: { id: originalDriverId },
    select: { currentRideId: true }
  });
  if (originalDriver?.currentRideId === currentRide.id) {
    await prisma.comDriver.update({
      where: { id: originalDriverId },
      data: {
        currentRideId: null,
        isBusy: false,
        rideAccepted: 0
      }
    });
  }

  clearScheduledOfferState(currentRide.id, 'Scheduled ride reassigned due to late arrival');

  const proximityKey = `${currentRide.id}_${originalDriverId}`;
  if (global.pickupProximitySent?.has?.(proximityKey)) {
    global.pickupProximitySent.delete(proximityKey);
  }
  if (global.scheduledLateWarnings?.has?.(proximityKey)) {
    global.scheduledLateWarnings.delete(proximityKey);
  }

  const penaltyUntilValue = await applyLatePenaltyToDriver(originalDriverId);
  const penaltyUntil = penaltyUntilValue || new Date(Date.now() + SCHEDULED_LATE_PENALTY_MINUTES * 60000);

  const io = global.io;
  const timestamp = new Date().toISOString();
  if (io) {
    io.to(`driver_${originalDriverId}`).emit('rideCancelled', {
      rideId: currentRide.id,
      reason: 'Scheduled ride reassigned due to late arrival'
    });

    io.to(`driver_${originalDriverId}`).emit('driverStatusUpdate', {
      currentRideId: null,
      isBusy: false,
      rideAccepted: 0,
      bannedUntil: penaltyUntil.toISOString()
    });

    const rideData = buildRidePayload(currentRide);
    if (shouldDispatch) {
      io.to(`driver_${selected.driverId}`).emit('rideAccepted', { rideId: currentRide.id });
      io.to(`driver_${selected.driverId}`).emit('driverStatusUpdate', {
        currentRideId: currentRide.id,
        isBusy: true,
        rideAccepted: 1
      });
      io.to(`driver_${selected.driverId}`).emit('ride-update', {
        rideId: currentRide.id,
        status: currentRide.status,
        timestamp
      });
    }
    io.to(`driver_${selected.driverId}`).emit('scheduledOfferResult', {
      rideId: currentRide.id,
      selected: true,
      pickupTime: currentRide.pickupTime,
      rideData
    });

    io.to(`booking_${currentRide.id}`).emit('bookingUpdate', {
      bookingId: currentRide.id,
      status: currentRide.status,
      driverId: selected.driverId,
      driver: newDriverInfo
        ? {
            id: newDriverInfo.id,
            firstName: newDriverInfo.drFname,
            lastName: newDriverInfo.drLname,
            name: `${newDriverInfo.drFname} ${newDriverInfo.drLname}`,
            car: newDriverInfo.car
          }
        : null,
      timestamp
    });
    io.to(`booking_${currentRide.id}`).emit('driverInfoUpdate', {
      bookingId: currentRide.id,
      driverId: selected.driverId,
      driver: newDriverInfo
        ? {
            id: newDriverInfo.id,
            drFname: newDriverInfo.drFname,
            drLname: newDriverInfo.drLname,
            car: newDriverInfo.car
          }
        : null,
      location: null,
      eta: null,
      timestamp
    });
  }

  try {
    realtimeService.sendBookingUpdate(currentRide.id, {
      bookingId: currentRide.id,
      status: currentRide.status,
      driverId: selected.driverId,
      driver: newDriverInfo || undefined,
      timestamp
    });
  } catch (error) {
    console.error('Error sending realtime booking update for scheduled reassignment:', error);
  }

  scheduledLateReassignments.set(currentRide.id, {
    status: 'reassigned',
    attemptedAt: Date.now(),
    driverId: originalDriverId,
    newDriverId: selected.driverId
  });

  console.log(`Scheduled ride ${currentRide.id} reassigned from driver ${originalDriverId} to ${selected.driverId}`);
  return true;
}

async function getScheduledDispatchLeadMinutes(ride) {
  if (!ride?.driverId || !ride?.startLatLon) {
    return SCHEDULED_IMMEDIATE_WINDOW_MINUTES;
  }

  const driverLocation = await resolveDriverLocation(ride.driverId);
  if (!driverLocation) {
    return SCHEDULED_IMMEDIATE_WINDOW_MINUTES;
  }

  const eta = await calculateETA(driverLocation, ride.startLatLon.lat, ride.startLatLon.lon);
  if (!eta || !Number.isFinite(eta.timeMinutes)) {
    return SCHEDULED_IMMEDIATE_WINDOW_MINUTES;
  }

  const leadMinutes = Math.max(1, eta.timeMinutes + SCHEDULED_PICKUP_BUFFER_MINUTES);
  return Math.max(SCHEDULED_IMMEDIATE_WINDOW_MINUTES, leadMinutes);
}

function clearScheduledOfferState(rideId, reason) {
  const offerState = scheduledOffers.get(rideId);
  if (!offerState) return;
  if (offerState.timerId) {
    clearTimeout(offerState.timerId);
  }
  scheduledOffers.delete(rideId);
  emitScheduledUpcomingOffersUpdate(offerState.candidates.map((candidate) => candidate.driverId));
  const io = global.io;
  if (io && offerState?.candidates?.length) {
    offerState.candidates.forEach((candidate) => {
      io.to(`driver_${candidate.driverId}`).emit('rideCancelled', {
        rideId,
        reason: reason || 'Ride cancelled'
      });
    });
  }
}

async function cancelRideWithRefund(ride, options = {}) {
  const reason = options.reason || 'No vehicles available for this ride';
  const canceledBy = options.canceledBy || 'system';
  const io = global.io;
  const timestamp = new Date().toISOString();

  let paymentStatus = ride.paymentStatus;
  let explanation = reason;

  if (ride.paymentMethod === 'card' || ride.paymentMethod === 'invoice') {
    try {
      const result = await applyCancellationPayment(
        { ...ride, savedPaymentMethod: ride.savedPaymentMethod },
        0
      );
      if (result.success && result.refunded) {
        paymentStatus = 'REFUNDED';
        explanation = result.chargedFeeDkk > 0
          ? `Cancellation fee ${result.chargedFeeDkk} DKK applied`
          : 'Refunded - no vehicles available';
      } else if (result.success && result.chargedFeeDkk > 0) {
        paymentStatus = 'PAID';
        explanation = `Cancellation fee ${result.chargedFeeDkk} DKK applied`;
      }
    } catch (error) {
      console.error(`Error handling refund/authorization cancel for ride ${ride.id}:`, error);
    }
  }

  await prisma.ride.update({
    where: { id: ride.id },
    data: {
      status: 'CANCELED',
      cancellationReason: reason,
      canceledBy,
      explanation,
      paymentStatus,
      car: null
    }
  });

  if (ride.driverId) {
    const driverRecord = await prisma.comDriver.findUnique({
      where: { id: ride.driverId },
      select: { currentRideId: true }
    });

    if (driverRecord?.currentRideId === ride.id) {
      await prisma.comDriver.update({
        where: { id: ride.driverId },
        data: {
          currentRideId: null,
          isBusy: false,
          rideAccepted: 0
        }
      });
    }
  }

  clearScheduledOfferState(ride.id, reason);

  if (global.activeOffers?.has?.(ride.id)) {
    const driverId = global.activeOffers.get(ride.id);
    if (io && driverId) {
      io.to(`driver_${driverId}`).emit('rideCancelled', { rideId: ride.id, reason });
    }
    global.activeOffers.delete(ride.id);
    global.activeOfferTokens?.delete?.(ride.id);
    // تنظيف على مستوى الرحلة: يقرأ الـ token الحالي ويحرر القفلين
    offerLocks.releaseOfferByRide(ride.id).catch(() => {});
  }

  if (global.proposalPending?.has?.(ride.id)) {
    const pendingProposal = global.proposalPending.get(ride.id);
    if (pendingProposal?.timeoutId) clearTimeout(pendingProposal.timeoutId);
    const proposalDriverId = pendingProposal?.driverId;
    global.proposalPending.delete(ride.id);
    if (io && proposalDriverId) {
      io.to(`driver_${proposalDriverId}`).emit('rideProposalCancelled', { rideId: ride.id, reason });
    }
  }

  if (global.chainPending?.has?.(ride.id)) {
    const pendingChain = global.chainPending.get(ride.id);
    if (pendingChain?.timeoutId) clearTimeout(pendingChain.timeoutId);
    const chainDriverId = pendingChain?.driverId;
    global.chainPending.delete(ride.id);
    if (io && chainDriverId) {
      io.to(`driver_${chainDriverId}`).emit('chainRideOfferCancelled', { rideId: ride.id, reason });
    }
  }

  // If this ride was queued to a busy driver, release their queuedRideId.
  if (ride.driverId && String(ride.status || '').toUpperCase() === 'QUEUED') {
    await prisma.comDriver.updateMany({
      where: { id: ride.driverId, queuedRideId: ride.id },
      data: { queuedRideId: null }
    }).catch(() => {});
    if (io) {
      io.to(`driver_${ride.driverId}`).emit('chainRideCancelled', { rideId: ride.id, reason });
    }
  }

  if (global.rejectedRides?.has?.(ride.id)) {
    global.rejectedRides.delete(ride.id);
  }

  if (global.scheduledLateReassignments?.has?.(ride.id)) {
    global.scheduledLateReassignments.delete(ride.id);
  }

  if (ride.driverId && global.pickupProximitySent?.has?.(`${ride.id}_${ride.driverId}`)) {
    global.pickupProximitySent.delete(`${ride.id}_${ride.driverId}`);
  }
  if (ride.driverId && global.scheduledLateWarnings?.has?.(`${ride.id}_${ride.driverId}`)) {
    global.scheduledLateWarnings.delete(`${ride.id}_${ride.driverId}`);
  }

  if (ride.driverQueue && Array.isArray(ride.driverQueue)) {
    for (const queuedDriverId of ride.driverQueue) {
      if (queuedDriverId && global.pickupProximitySent?.has?.(`${ride.id}_${queuedDriverId}`)) {
        global.pickupProximitySent.delete(`${ride.id}_${queuedDriverId}`);
      }
      if (queuedDriverId && global.scheduledLateWarnings?.has?.(`${ride.id}_${queuedDriverId}`)) {
        global.scheduledLateWarnings.delete(`${ride.id}_${queuedDriverId}`);
      }
    }
  }

  if (io) {
    if (ride.driverId) {
      io.to(`driver_${ride.driverId}`).emit('rideCancelled', { rideId: ride.id, reason });
    }
    io.to(`booking_${ride.id}`).emit('bookingUpdate', {
      bookingId: ride.id,
      status: 'CANCELED',
      explanation,
      timestamp
    });
    io.to(`user_${ride.userId}`).emit('rideCancelled', {
      rideId: ride.id,
      reason,
      canceledBy,
      message: 'Booking canceled due to unavailability'
    });
  }

  try {
    realtimeService.sendBookingUpdate(ride.id, {
      bookingId: ride.id,
      status: 'CANCELED',
      explanation,
      timestamp
    });
  } catch (error) {
    console.error('Error sending realtime booking update:', error);
  }

  if (ride?.user?.email) {
    const pickupTimeText = ride.pickupTime
      ? new Date(ride.pickupTime).toLocaleString('en-DK')
      : '';
    let lang = 'en';
    let customerName = ride.user?.firstName || ride.user?.lastName || 'Customer';
    try {
      const userRecord = await prisma.user.findUnique({
        where: { id: ride.userId },
        select: { language: true, firstName: true, lastName: true }
      });
      if (userRecord) {
        lang = normalizeLang(userRecord.language);
        customerName = userRecord.firstName || userRecord.lastName || customerName;
      }
    } catch (e) {
      console.warn(`[mail] failed to resolve user language for ride ${ride.id}`, e);
    }

    const { subject, html } = emailSystemNoDriver(lang, customerName, ride.id, pickupTimeText);

    try {
      await sendEmail(ride.user.email, subject, html);
    } catch (emailError) {
      console.error(`[mail] Failed to send cancellation email for ride ${ride.id}:`, emailError);
    }
  }

  // Send a WhatsApp apology/confirmation if the customer has a phone number.
  try {
    const userForWa = await prisma.user.findUnique({
      where: { id: ride.userId },
      select: { phone: true, language: true }
    });
    if (userForWa?.phone) {
      const lang = normalizeLang(userForWa.language);
      const waMsg = MSG.noDriverCancellation[lang]
        ? MSG.noDriverCancellation[lang](ride.id)
        : MSG.noDriverCancellation.en(ride.id);
      await sendWAText(userForWa.phone, waMsg);
    }
  } catch (waError) {
    console.error(`[wa] Failed to send no-driver cancellation message for ride ${ride.id}:`, waError);
  }
}

// Function to auto-assign ride to the closest available driver
async function autoAssignRide(ride, vehicleInfo) {
  try {
    // حماية fail-closed: عند انقطاع Redis (وكان مُهيأً) لا نرسل عروضاً جديدة —
    // أقفال الذاكرة لا تحمي عبر نسخ متعددة. الرحلات النشطة لا تتأثر.
    if (!offerLocks.canOfferSafely()) {
      console.warn(`[Dispatch] Skipping auto-offer for ride ${ride.id}: Redis unavailable (fail-closed)`);
      return;
    }

    // Atomically claim the ride for assignment. This check-and-set is
    // synchronous (no await before it) so it cannot interleave with another
    // dispatcher (e.g. checkForNewRides vs reassignRide) assigning the same ride.
    if (global.activeOffers.has(ride.id)) return;
    global.activeOffers.set(ride.id, -1); // sentinel: assignment in progress

    // (removed verbose log)
    // original: console.log(`Starting auto-assign for ride ${ride.id} with ${vehicleInfo.length} potential vehicles`);
    // Parse vehicle info to get driver IDs and times
    const availableDrivers = [];
    for (const info of vehicleInfo) {
      const match = info.match(/car\d+: \[(\d+), (\d+), (\d+)\]/);
      if (match) {
        const [, vehicleId, driverId, timeMinutes] = match;
        availableDrivers.push({
          vehicleId: parseInt(vehicleId),
          driverId: parseInt(driverId),
          timeMinutes: parseInt(timeMinutes)
        });
      }
    }

    const etaWindows = new Set(availableDrivers.map((driver) => getEtaWindowKey(driver.timeMinutes)));
    if (etaWindows.size > 1) {
      availableDrivers.sort((a, b) => a.timeMinutes - b.timeMinutes);
    }

    // Get rejected drivers for this ride
    const rejectedDrivers = global.rejectedRides?.get(ride.id) || new Set();

    // Try to assign to the closest driver
    for (const driver of availableDrivers) {
      try {
        // Check if driver has rejected this ride
        if (rejectedDrivers.has(driver.driverId)) {
          // (removed verbose log)
          // original: console.log(`Skipping driver ${driver.driverId} - previously rejected ride ${ride.id}`);
          continue;
        }

        // Check driver conditions
        const driverData = await prisma.comDriver.findUnique({
          where: { id: driver.driverId },
          select: {
            currentRideId: true,
            isOnline: true,
            isBusy: true,
            bannedUntil: true
          }
        });

        if (!driverData) continue;

        if (isDriverInActiveOffer(driver.driverId)) {
          if (PERF_COUNTERS_ENABLED) console.log(`[Dispatch-DBG] ride ${ride.id}: skip driver=${driver.driverId} (in active offer)`);
          // (removed verbose log)
          // original: console.log(`Skipping driver ${driver.driverId} - already has active offer`);
          continue;
        }

        if (isDriverInPendingProposal(driver.driverId)) {
          if (PERF_COUNTERS_ENABLED) console.log(`[Dispatch-DBG] ride ${ride.id}: skip driver=${driver.driverId} (pending proposal)`);
          // (removed verbose log)
          // original: console.log(`Skipping driver ${driver.driverId} - has a pending open proposal`);
          continue;
        }

        // Check if driver is banned
        const now = new Date();
        if (driverData.bannedUntil && driverData.bannedUntil > now) {
          if (PERF_COUNTERS_ENABLED) console.log(`[Dispatch-DBG] ride ${ride.id}: skip driver=${driver.driverId} (banned)`);
          if (isDriverOfferRestrictedByBan(driverData.bannedUntil, now)) {
            // (removed verbose log)
            // original: console.log(`Driver ${driver.driverId} has short ban (${driverData.bannedUntil}) - login allowed but offers restricted`);
          } else {
            // (removed verbose log)
            // original: console.log(`Driver ${driver.driverId} is banned until ${driverData.bannedUntil}`);
          }
          continue; // Driver cannot receive immediate offers while ban is active
        }

        // Check conditions: currentRideId = null, isOnline = 1, isBusy = 0
        if (driverData.currentRideId !== null || !driverData.isOnline || driverData.isBusy) {
          if (PERF_COUNTERS_ENABLED) console.log(`[Dispatch-DBG] ride ${ride.id}: skip driver=${driver.driverId} (ride=${driverData.currentRideId} online=${driverData.isOnline} busy=${driverData.isBusy})`);
          continue; // Driver not available
        }

        // منع التراكب: لا يُعرض على سائق لديه عرض نشط (أو عرض/سلسلة مرحلة
        // ثانية معلّقة) لرحلة أخرى — وإلا يستلم عدة إسنادات متزامنة، وعند
        // قبول أحدها تبقى البقية وتسبب تقييداً بلا داعٍ.
        if (
          isDriverInActiveOffer(driver.driverId) ||
          isDriverInPendingProposal(driver.driverId) ||
          isDriverInPendingChain(driver.driverId)
        ) {
          if (PERF_COUNTERS_ENABLED) console.log(`[Dispatch-DBG] ride ${ride.id}: skip driver=${driver.driverId} (already has pending offer)`);
          continue;
        }

        // Immediate rides: ignore configured schedule windows; require online + not busy only.
        // لا يُشترط اتصال السوكيت: السائق في الخلفية يبقى مؤهلاً ويستلم العرض عبر push.

        const scheduledCheck = await canDriverAcceptImmediateRide(
          driver.driverId,
          ride,
          driver.timeMinutes,
          now
        );
        if (!scheduledCheck.ok) {
          if (PERF_COUNTERS_ENABLED) console.log(`[Dispatch-DBG] ride ${ride.id}: skip driver=${driver.driverId} (schedule: ${scheduledCheck.reason || '-'})`);
          continue;
        }

        const skipByPreferences = await shouldSkipDriverByPreferences(
          driver.driverId, ride, driver.timeMinutes
        );
        if (skipByPreferences) {
          if (PERF_COUNTERS_ENABLED) console.log(`[Dispatch-DBG] ride ${ride.id}: skip driver=${driver.driverId} (preferences)`);
          continue;
        }

        // Send ride offer to driver (سوكيت كمسار سريع عند الاتصال، وpush كبديل خلاف ذلك)
        const driverSocket = connectedDrivers.get(driver.driverId);
        const isConnected = Boolean(driverSocket && driverSocket.socketId);

        const rideOfferData = {
          type: 'newRide',
          rideId: ride.id,
          rideData: {
            id: ride.id,
            pickupAddress: ride.pickupAddress,
            dropoffAddress: ride.dropoffAddress,
            price: ride.price,
            distanceKm: ride.distanceKm,
            riderName: ride.riderName,
            startLatLon: ride.startLatLon,
            endLatLon: ride.endLatLon,
            vehicleTypeId: ride.vehicleTypeId,
            paymentMethod: ride.paymentMethod
          },
          timestamp: Date.now(),
          timeoutMs: 30000 // 30 seconds timeout
        };

        // Mark as active offer before sending (قفل موزّع عبر Redis + خريطة محلية)
        const lockResult = await offerLocks.acquireOffer(ride.id, driver.driverId);
        if (!lockResult.ok) {
          continue;
        }
        global.activeOffers.set(ride.id, driver.driverId);
        if (lockResult.token) {
          global.activeOfferTokens.set(ride.id, lockResult.token);
        }

        const io = global.io;
        if (isConnected && io) {
          io.to(`driver_${driver.driverId}`).emit('rideOffer', rideOfferData);
        } else {
          // السائق في الخلفية/منقطع: إشعار دفع لاستيقاظ التطبيق. لا نرسل
          // الإشعار للمتصل — وإلا استلم الرحلة مرتين (سوكيت + push).
          try {
            await sendPushToDriver(driver.driverId, 'New Ride Available!', `Pickup: ${ride.pickupAddress} → Dropoff: ${ride.dropoffAddress}`, {
              type: 'newRide',
              rideId: ride.id
            });
          } catch (pushError) {
            console.error(`Error sending push notification to driver ${driver.driverId}:`, pushError);
          }
        }
        return true; // Successfully assigned
      } catch (error) {
        console.error(`Error checking driver ${driver.driverId}:`, error);
        continue;
      }
    }

    // (removed verbose log)
    // original: console.log(`No available drivers found for ride ${ride.id} - checked ${availableDrivers.length} drivers`);
    if (global.activeOffers.get(ride.id) === -1) global.activeOffers.delete(ride.id);
    return false;
  } catch (error) {
    if (global.activeOffers.get(ride.id) === -1) global.activeOffers.delete(ride.id);
    console.error('Error in auto-assign ride:', error);
    // فشل مؤقت (DB/Redis/شبكة): يُرمى بعلامة retryable حتى يميز المتصل
    // بين "لا سائق متاح" و"خطأ قابل للاستعادة" ولا يُتعامل مع المهمة كمكتملة.
    throw Object.assign(new Error(`auto-assign failed for ride ${ride?.id}: ${error?.message || error}`), { retryable: true });
  }
}

// Function to reassign a ride to another driver
// النتيجة: { ok:true, assigned:boolean } — لا سائق متاح ليس فشلاً (المجدول
// الدوري يتولى المحاولات اللاحقة).
//        { ok:false, retryable:true } — فشل مؤقت يستحق إعادة المحاولة.
async function reassignRide(rideId) {
  try {
    // Check if ride is still available
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      select: {
        id: true,
        status: true,
        driverId: true,
        openToAll: true,
        pickupAddress: true,
        dropoffAddress: true,
        price: true,
        distanceKm: true,
        durationMin: true,
        riderName: true,
        startLatLon: true,
        endLatLon: true,
        vehicleTypeId: true
      }
    });

    if (!ride || ride.status !== 'CONFIRMED' || ride.driverId) {
      // (removed verbose log)
      // original: console.log(`Ride ${rideId} is no longer available for reassignment`);
      return { ok: true, assigned: false, reason: 'no_longer_assignable' };
    }

    // الرحلة المفتوحة للجميع لا يُعاد عرضها لسائق واحد — أي إعادة توزيع هنا
    // ستعيد قفل العرض (activeOffers) وتمنع بقية السائقين من قبولها من قائمة
    // الرحلات المفتوحة (سباق انتهاء العرض المعلق).
    if (ride.openToAll) {
      return { ok: true, assigned: false, reason: 'open_to_all' };
    }

    // (removed verbose log)
    // original: console.log(`Reassigning ride ${rideId} to another driver`);
    let vehicleInfo = await getAvailableVehiclesForRide(ride);

    // If all currently excluded drivers were already tried, refresh candidates from strategy
    // to get the latest locations instead of waiting for rejection TTL expiry.
    const rejectedDrivers = global.rejectedRides?.get(rideId);
    if (vehicleInfo.length === 0 && rejectedDrivers && rejectedDrivers.size > 0) {
      // (removed verbose log)
      // original: console.log(
      //   `Ride ${rideId} exhausted current candidate list (${rejectedDrivers.size} rejected/timed out) - refreshing strategy candidates`
      // );
      global.rejectedRides.delete(rideId);
      vehicleInfo = await getAvailableVehiclesForRide(ride);
    }

    if (vehicleInfo.length > 0) {
      const assigned = await autoAssignRide(ride, vehicleInfo);
      return { ok: true, assigned: Boolean(assigned) };
    }

    // (removed verbose log)
    // original: console.log(`No alternative drivers available for ride ${rideId} after strategy refresh`);
    return { ok: true, assigned: false, reason: 'no_drivers' };
  } catch (error) {
    console.error(`Error reassigning ride ${rideId}:`, error);
    // فشل مؤقت قابل للاستعادة — لا يُعامل كمهمة مكتملة عند الاستدعاء من
    // معالج انتهاء العروض (offer-locks) الذي يعيد المحاولة بعد انتهاء العقد.
    return { ok: false, retryable: true, error };
  }
}

// === Phase 2 (relaxed-preference proposals) & Phase 3 (open-to-all rides) ===

function buildOpenRidePayload(ride) {
  return {
    id: ride.id,
    pickupAddress: ride.pickupAddress,
    stopAddress: ride.stopAddress || null,
    dropoffAddress: ride.dropoffAddress,
    price: ride.price,
    distanceKm: ride.distanceKm,
    durationMin: ride.durationMin || null,
    riderName: ride.riderName,
    startLatLon: ride.startLatLon,
    stopLatLon: ride.stopLatLon || null,
    endLatLon: ride.endLatLon,
    vehicleTypeId: ride.vehicleTypeId,
    paymentMethod: ride.paymentMethod,
    createdAt: ride.createdAt
  };
}

async function loadRideForProposal(rideId) {
  return prisma.ride.findUnique({
    where: { id: Number(rideId) },
    select: {
      id: true, status: true, driverId: true, scheduled: true, createdAt: true, openToAll: true,
      pickupAddress: true, stopAddress: true, dropoffAddress: true,
      price: true, distanceKm: true, durationMin: true, riderName: true,
      startLatLon: true, stopLatLon: true, endLatLon: true,
      vehicleTypeId: true, paymentMethod: true
    }
  });
}

async function getRelaxedProposalCandidates(ride) {
  if (!ride?.startLatLon) return [];
  const rejectedDrivers = global.rejectedRides?.get(ride.id) || new Set();
  const excludedDriverIds = Array.from(
    new Set([...rejectedDrivers, ...getPendingProposalDriverIds()])
  );

  let response;
  try {
    response = await fetch(`${INTERNAL_BASE_URL}/api/vehicle-selection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-api-key': getInternalApiKey()
      },
      body: JSON.stringify({
        pickupLat: ride.startLatLon.lat,
        pickupLon: ride.startLatLon.lon,
        vehicleTypeId: ride.vehicleTypeId,
        maxVehicles: 10,
        excludedDriverIds,
        relaxedPreference: true,
        relaxMinutes: IMMEDIATE_PHASE2_PREF_RELAX_MINUTES,
        relaxKm: IMMEDIATE_PHASE2_PREF_RELAX_KM
      })
    });
  } catch (error) {
    console.error(`Error requesting relaxed candidates for ride ${ride.id}:`, error);
    return [];
  }

  if (!response.ok) return [];
  const data = await response.json();
  const scores = Array.isArray(data?.scores) ? data.scores : [];
  return scores
    .map((s) => ({
      driverId: Number(s.driverId),
      distanceKm: Number(s.distanceKm),
      etaMinutes: Number(s.etaMinutes)
    }))
    .filter((s) => Number.isFinite(s.driverId) && s.driverId > 0);
}

async function processRelaxedProposal(ride) {
  if (!ride || ride.scheduled || ride.driverId || ride.status !== 'CONFIRMED') return;
  if (global.proposalPending?.has(ride.id)) return;
  if (global.activeOffers?.has(ride.id)) return; // a normal ride offer is still pending

  const elapsedMs = Date.now() - new Date(ride.createdAt).getTime();
  if (elapsedMs < IMMEDIATE_PHASE1_DURATION_MS || elapsedMs >= IMMEDIATE_OPEN_TO_ALL_AFTER_MS) return;

  const candidates = await getRelaxedProposalCandidates(ride);
  if (!candidates.length) return false;

  for (const target of candidates) {
    const driver = await prisma.comDriver.findUnique({
      where: { id: target.driverId },
      select: { id: true, currentRideId: true, isOnline: true, isBusy: true, bannedUntil: true }
    });
    if (!driver || driver.currentRideId !== null || !driver.isOnline || driver.isBusy) continue;
    if (driver.bannedUntil && driver.bannedUntil > new Date()) continue;
    if (isDriverInActiveOffer(target.driverId)) continue;
    if (isDriverInPendingProposal(target.driverId)) continue;

    global.proposalPending.set(ride.id, {
      driverId: target.driverId,
      startedAt: Date.now(),
      timeoutId: null
    });

    const io = global.io;
    if (io && connectedDrivers.has(target.driverId)) {
      io.to(`driver_${target.driverId}`).emit('rideProposal', {
        type: 'openProposal',
        rideId: ride.id,
        rideData: {
          id: ride.id,
          pickupAddress: ride.pickupAddress,
          dropoffAddress: ride.dropoffAddress,
          price: ride.price,
          distanceKm: ride.distanceKm,
          riderName: ride.riderName,
          startLatLon: ride.startLatLon,
          endLatLon: ride.endLatLon,
          vehicleTypeId: ride.vehicleTypeId,
          paymentMethod: ride.paymentMethod
        },
        distanceKm: Number(target.distanceKm || 0),
        etaMinutes: Number(target.etaMinutes || 0),
        timestamp: Date.now(),
        timeoutMs: IMMEDIATE_PHASE2_OFFER_TIMEOUT_MS
      });
    } else {
      try {
        await sendPushToDriver(target.driverId, 'Ride available nearby', `Pickup: ${ride.pickupAddress}`, {
          type: 'openProposal',
          rideId: ride.id
        });
      } catch (pushError) {
        console.error(`Error sending proposal push to driver ${target.driverId}:`, pushError);
      }
    }

    const timeoutId = setTimeout(async () => {
      const pending = global.proposalPending?.get(ride.id);
      if (!pending || pending.driverId !== target.driverId) return;
      global.proposalPending.delete(ride.id);
      const io2 = global.io;
      io2?.to(`driver_${target.driverId}`).emit('rideProposalTimeout', { rideId: ride.id });
      if (!global.rejectedRides.has(ride.id)) global.rejectedRides.set(ride.id, new Set());
      global.rejectedRides.get(ride.id).add(target.driverId);
      setTimeout(() => {
        if (global.rejectedRides.has(ride.id)) {
          global.rejectedRides.get(ride.id).delete(target.driverId);
          if (global.rejectedRides.get(ride.id).size === 0) global.rejectedRides.delete(ride.id);
        }
      }, 30000);
      const freshRide = await loadRideForProposal(ride.id);
      if (freshRide) processRelaxedProposal(freshRide).catch(() => {});
    }, IMMEDIATE_PHASE2_SERVER_TIMEOUT_MS);

    const pending = global.proposalPending.get(ride.id);
    if (pending) pending.timeoutId = timeoutId;
    return true;
  }
  return false;
}

// === Chain rides: offer a new immediate ride to a busy driver finishing their current ride ===

async function canDriverFitChainInShift(driverId, totalExtraMinutes, now = new Date()) {
  try {
    const shift = await prisma.driversvagt.findFirst({
      where: { drId: driverId, endVagt: { gte: now } },
      orderBy: { startVagt: 'desc' },
      select: { startVagt: true, endVagt: true }
    });
    const finishTime = new Date(now.getTime() + totalExtraMinutes * 60000);
    if (shift?.endVagt) {
      return finishTime.getTime() <= new Date(shift.endVagt).getTime();
    }
    if (shift?.startVagt) {
      return (finishTime.getTime() - new Date(shift.startVagt).getTime()) <= SHIFT_WARNING_THRESHOLD_HOURS * 3600000;
    }
    return true;
  } catch (error) {
    console.error(`Error checking shift window for chain driver ${driverId}:`, error);
    return true;
  }
}

async function findChainCandidates(ride) {
  if (!ride?.startLatLon) return [];
  const now = new Date();

  const busyDrivers = await prisma.comDriver.findMany({
    where: {
      isBusy: true,
      isOnline: true,
      currentRideId: { not: null },
      queuedRideId: null
    },
    select: { id: true, currentRideId: true }
  });
  if (!busyDrivers.length) return [];

  const candidates = [];
  const pendingChain = getPendingChainDriverIds();
  const pendingProposal = getPendingProposalDriverIds();
  const pickupLat = typeof ride.startLatLon === 'object' ? (ride.startLatLon.lat ?? ride.startLatLon[0]) : ride.startLatLon[0];
  const pickupLon = typeof ride.startLatLon === 'object' ? (ride.startLatLon.lon ?? ride.startLatLon[1]) : ride.startLatLon[1];
  if (pickupLat == null || pickupLon == null) return [];

  for (const driver of busyDrivers) {
    if (pendingChain.has(driver.id) || pendingProposal.has(driver.id)) continue;
    if (isDriverInActiveOffer(driver.id)) continue;

    const driverLocation = await resolveDriverLocation(driver.id);
    if (!driverLocation?.lat || !driverLocation?.lng) continue;

    const currentRide = await prisma.ride.findUnique({
      where: { id: driver.currentRideId },
      select: { id: true, status: true, endLatLon: true, scheduled: true }
    });
    if (!currentRide || !currentRide.endLatLon) continue;
    if (!['DISPATCHED', 'ONGOING', 'IN_PROGRESS', 'PICKED_UP'].includes(String(currentRide.status || '').toUpperCase())) continue;

    const endLatLon = currentRide.endLatLon;
    const endLat = typeof endLatLon === 'object' ? (endLatLon.lat ?? endLatLon[0]) : endLatLon[0];
    const endLon = typeof endLatLon === 'object' ? (endLatLon.lon ?? endLatLon[1]) : endLatLon[1];
    if (endLat == null || endLon == null) continue;

    // Step 1: remaining time to finish the current ride must be < CHAIN_MAX_REMAINING_MINUTES.
    const remainingEta = await calculateETA(driverLocation, endLat, endLon);
    const remainingMinutes = Number(remainingEta?.timeMinutes ?? NaN);
    if (!Number.isFinite(remainingMinutes) || remainingMinutes < 0) continue;
    if (remainingMinutes >= CHAIN_MAX_REMAINING_MINUTES) continue;

    // Step 2: distance/time from current dropoff to new pickup vs driver preferences.
    const chainDistanceKm = calculateDistanceKm(endLat, endLon, pickupLat, pickupLon);
    const chainEtaMinutes = estimateEtaMinutesFromDistance(chainDistanceKm);

    const prefs = await getDriverRidePreferences(driver.id);
    if (prefs) {
      if (prefs.maxPickupTimeMinutes > 0 && chainEtaMinutes > prefs.maxPickupTimeMinutes) continue;
      if (prefs.maxPickupDistanceKm > 0 && chainDistanceKm > prefs.maxPickupDistanceKm) continue;
    }

    // Shift check: finish current + travel + deliver new must fit in the shift.
    const newRideDuration = getRideDurationMinutes(ride);
    const totalExtraMinutes = remainingMinutes + chainEtaMinutes + newRideDuration;
    const shiftOk = await canDriverFitChainInShift(driver.id, totalExtraMinutes, now);
    if (!shiftOk) continue;

    candidates.push({
      driverId: driver.id,
      currentRideId: currentRide.id,
      remainingMinutes,
      chainDistanceKm,
      chainEtaMinutes,
      totalExtraMinutes
    });
  }

  candidates.sort((a, b) => (a.remainingMinutes + a.chainEtaMinutes) - (b.remainingMinutes + b.chainEtaMinutes));
  return candidates;
}

async function processChainOffer(ride) {
  if (!ride || ride.scheduled || ride.driverId || ride.status !== 'CONFIRMED') return false;
  if (global.chainPending?.has(ride.id)) return false;
  if (global.proposalPending?.has(ride.id)) return false;
  if (global.activeOffers?.has(ride.id)) return false;

  const elapsedMs = Date.now() - new Date(ride.createdAt).getTime();
  if (elapsedMs < 0 || elapsedMs >= IMMEDIATE_OPEN_TO_ALL_AFTER_MS) return false;

  const candidates = await findChainCandidates(ride);
  if (!candidates.length) return false;

  for (const target of candidates) {
    const driver = await prisma.comDriver.findUnique({
      where: { id: target.driverId },
      select: { id: true, currentRideId: true, isOnline: true, isBusy: true, queuedRideId: true, bannedUntil: true }
    });
    if (!driver || !driver.isBusy || !driver.isOnline || !driver.currentRideId || driver.queuedRideId !== null) continue;
    if (driver.bannedUntil && driver.bannedUntil > new Date()) continue;
    if (isDriverInPendingChain(target.driverId) || isDriverInPendingProposal(target.driverId) || isDriverInActiveOffer(target.driverId)) continue;

    global.chainPending.set(ride.id, {
      driverId: target.driverId,
      currentRideId: target.currentRideId,
      startedAt: Date.now(),
      timeoutId: null
    });

    const io = global.io;
    if (io && connectedDrivers.has(target.driverId)) {
      io.to(`driver_${target.driverId}`).emit('chainRideOffer', {
        type: 'chain',
        rideId: ride.id,
        rideData: {
          id: ride.id,
          pickupAddress: ride.pickupAddress,
          dropoffAddress: ride.dropoffAddress,
          price: ride.price,
          distanceKm: ride.distanceKm,
          riderName: ride.riderName,
          startLatLon: ride.startLatLon,
          endLatLon: ride.endLatLon,
          vehicleTypeId: ride.vehicleTypeId,
          paymentMethod: ride.paymentMethod
        },
        currentRideId: target.currentRideId,
        remainingMinutes: Number(target.remainingMinutes || 0),
        pickupEtaMinutes: Number(target.chainEtaMinutes || 0),
        pickupDistanceKm: Number(target.chainDistanceKm || 0),
        timestamp: Date.now(),
        timeoutMs: CHAIN_OFFER_TIMEOUT_MS
      });
    } else {
      try {
        await sendPushToDriver(target.driverId, 'Next ride available', `After your current ride: ${ride.pickupAddress}`, {
          type: 'chainRideOffer',
          rideId: ride.id
        });
      } catch (pushError) {
        console.error(`Error sending chain push to driver ${target.driverId}:`, pushError);
      }
    }

    const timeoutId = setTimeout(async () => {
      const pending = global.chainPending?.get(ride.id);
      if (!pending || pending.driverId !== target.driverId) return;
      global.chainPending.delete(ride.id);
      const io2 = global.io;
      io2?.to(`driver_${target.driverId}`).emit('chainRideOfferTimeout', { rideId: ride.id });
      if (!global.rejectedRides.has(ride.id)) global.rejectedRides.set(ride.id, new Set());
      global.rejectedRides.get(ride.id).add(target.driverId);
      setTimeout(() => {
        if (global.rejectedRides.has(ride.id)) {
          global.rejectedRides.get(ride.id).delete(target.driverId);
          if (global.rejectedRides.get(ride.id).size === 0) global.rejectedRides.delete(ride.id);
        }
      }, 30000);
      const freshRide = await loadRideForProposal(ride.id);
      if (freshRide) processChainOffer(freshRide).catch(() => {});
    }, CHAIN_SERVER_TIMEOUT_MS);

    const pending = global.chainPending.get(ride.id);
    if (pending) pending.timeoutId = timeoutId;
    return true;
  }
  return false;
}

async function openRideToAllDrivers(ride) {
  if (!ride || ride.scheduled || ride.driverId || ride.status !== 'CONFIRMED') return;

  // تنظيف أي عرض معلق متبقٍ قبل فتح الرحلة للجميع — لولاه يبقى قفل
  // العرض (activeOffers) ويمنع قبول الرحلة من قائمة الرحلات المفتوحة.
  const lingeringDriverId = global.activeOffers?.get(ride.id);
  if (global.activeOffers?.has(ride.id)) {
    global.activeOffers.delete(ride.id);
    const lingeringToken = global.activeOfferTokens?.get(ride.id);
    if (lingeringToken) {
      global.activeOfferTokens.delete(ride.id);
      offerLocks.releaseOffer(ride.id, lingeringDriverId, lingeringToken).catch(() => {});
    } else {
      offerLocks.releaseOffer(ride.id, lingeringDriverId).catch(() => {});
    }
    offerLocks.removeOfferRecord(ride.id).catch(() => {});
  }

  const updated = await prisma.ride.updateMany({
    where: { id: ride.id, status: 'CONFIRMED', driverId: null, openToAll: false },
    data: { openToAll: true }
  });
  if (updated.count > 0) {
    await emitOpenRidesUpdate();
  }
}

async function emitOpenRidesUpdate() {
  const io = global.io;
  if (!io) return;

  const openRides = await prisma.ride.findMany({
    where: {
      openToAll: true,
      driverId: null,
      status: 'CONFIRMED',
      scheduled: false
    },
    select: {
      id: true, pickupAddress: true, stopAddress: true, dropoffAddress: true,
      price: true, distanceKm: true, durationMin: true, riderName: true,
      startLatLon: true, stopLatLon: true, endLatLon: true,
      vehicleTypeId: true, paymentMethod: true, createdAt: true
    },
    orderBy: { createdAt: 'asc' }
  });

  const payload = {
    openRidesCount: openRides.length,
    openRides: openRides.map(buildOpenRidePayload)
  };

  for (const driverId of connectedDrivers.keys()) {
    io.to(`driver_${driverId}`).emit('openRidesUpdate', payload);
  }
}

// Function to get rejection timeout based on available vehicles
async function getRejectionTimeoutMs(rideId) {
  try {
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      select: {
        startLatLon: true,
        vehicleTypeId: true
      }
    });

    if (!ride || !ride.startLatLon) return 120000; // Default 2 minutes

    const vehicleInfo = await getAvailableVehiclesForRide(ride);
    const availableCount = vehicleInfo.length;

    if (availableCount === 0) return 120000; // 2 minutes if no vehicles available
    if (availableCount === 1) return 60000; // 1 minute for 1 vehicle
    if (availableCount === 2) return 30000; // 30 seconds for 2 vehicles
    return 60000; // 1 minute for 3+ vehicles
  } catch (error) {
    console.error(`Error calculating rejection timeout for ride ${rideId}:`, error);
    return 120000; // Default 2 minutes
  }
}

// Function to calculate ETA for driver to pickup location
async function calculateETA(driverLocation, pickupLat, pickupLon) {
  if (!driverLocation || !pickupLat || !pickupLon) return null;

  const lat1 = driverLocation.lat;
  const lon1 = driverLocation.lng;
  const lat2 = pickupLat;
  const lon2 = pickupLon;

  const R = 6371; // Earth's radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  const distanceKmRaw = R * c;
  const timeMinutes = Math.ceil(distanceKmRaw * 2); // Assuming 30 km/h average speed

  return {
    distanceKm: Number(distanceKmRaw.toFixed(3)),
    distanceKmRaw,
    timeMinutes: timeMinutes,
    timeText: timeMinutes <= 1 ? 'Arriving now' : `${timeMinutes} min`
  };
}

// =============================================================================
// مصداقية موقع السائق: سرعة غير واقعية بين تحديثين متتاليين تشير إلى موقع
// مزيف — لا يُشغَّل عدّاد الالتقاط (المؤثر مالياً في رسوم الإلغاء المتأخر)
// بناءً على موقع غير معقول. إضافةً لذلك: نافذة ملاحظة دنيا (تحديثان على
// الأقل ممتدان على 30 ثانية) قبل بدء العدّاد — أول تحديث قرب الالتقاط لا
// يشغّل العدّاد فوراً. فحص خفيف مناسب لبيئة التطوير (ذاكرة العملية).
// =============================================================================
const MAX_DRIVER_SPEED_KMH = 160;
const MIN_TRACK_UPDATES = 2;
const MIN_TRACK_MS = 30 * 1000;

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isDriverLocationPlausible(driverId, driverLocation) {
  if (!driverLocation || !Number.isFinite(driverLocation.lat) || !Number.isFinite(driverLocation.lng)) {
    return false;
  }
  if (!global.driverLocationHistory) {
    global.driverLocationHistory = new Map();
  }
  const history = global.driverLocationHistory;
  const prev = history.get(driverId);
  const now = Date.now();

  if (prev) {
    const dtSec = (now - prev.ts) / 1000;
    if (dtSec >= 3) {
      const km = haversineKm(prev.lat, prev.lng, driverLocation.lat, driverLocation.lng);
      const speedKmh = km / (dtSec / 3600);
      if (speedKmh > MAX_DRIVER_SPEED_KMH) {
        console.warn(`[PickupCountdown] implausible driver location for driver ${driverId}: ${speedKmh.toFixed(0)} km/h — countdown not started`);
        // إعادة تعيين سجل الملاحظة بعد القفزة غير الواقعية
        history.set(driverId, { lat: driverLocation.lat, lng: driverLocation.lng, ts: now, updates: 1, firstTs: now });
        return false;
      }
    }
  }

  const entry = prev
    ? { lat: driverLocation.lat, lng: driverLocation.lng, ts: now, updates: (prev.updates || 1) + 1, firstTs: prev.firstTs || now }
    : { lat: driverLocation.lat, lng: driverLocation.lng, ts: now, updates: 1, firstTs: now };
  history.set(driverId, entry);

  // نافذة ملاحظة دنيا: لا عدّاد من أول تحديث ولا من مسار قصير مبتور
  if (entry.updates < MIN_TRACK_UPDATES || now - entry.firstTs < MIN_TRACK_MS) {
    return false;
  }
  return true;
}

async function maybeSendPickupProximity(rideId, driverId, driverLocation, startLatLon, rideCtx) {
  if (!rideId || !driverId || !driverLocation || !startLatLon) return;

  // يُستخدم سياق الرحلة المحمّل مسبقاً (كاش) عند توفره لتجنب قراءة MySQL
  let ride = rideCtx || null;
  if (!ride) {
    try {
      ride = await prisma.ride.findUnique({
        where: { id: rideId },
        select: { status: true, scheduled: true, pickupTime: true }
      });
    } catch (error) {
      console.error(`Error checking ride ${rideId} status for pickup proximity:`, error);
      return;
    }
  }

  if (!ride || !['DISPATCHED', 'ONGOING', 'IN_PROGRESS'].includes(ride.status)) {
    return;
  }
  if (!canStartPickupCountdown(ride)) {
    return;
  }

  // موقع السائق يجب أن يكون معقولاً (لا قفزة بسرعة مستحيلة) قبل بدء العدّاد
  if (!isDriverLocationPlausible(driverId, driverLocation)) {
    return;
  }

  const eta = await calculateETA(driverLocation, startLatLon.lat, startLatLon.lon);
  if (!eta) return;

  const distanceMeters = Math.round((eta.distanceKmRaw ?? eta.distanceKm) * 1000);
  // (removed verbose log)
  // original: console.log(`Driver ${driverId} has a distance of ${distanceMeters} meters to the pickup location of ride ${rideId}`);

  if (distanceMeters < PICKUP_PROXIMITY_THRESHOLD_METERS) {
    const proximityKey = `${rideId}_${driverId}`;
    const io = global.io;

    if (!pickupProximitySent.has(proximityKey)) {
      const countdownStart = Date.now();

      if (io) {
        io.to(`driver_${driverId}`).emit('pickupProximity', {
          rideId,
          distanceMeters,
          countdownStart,
          countdownDuration: PICKUP_COUNTDOWN_DURATION_SEC
        });
        // (removed verbose log)
        // original: console.log(`Sent pickupProximity to driver ${driverId} for ride ${rideId}: ${distanceMeters} meters, countdown start: ${new Date(countdownStart).toISOString()}`);
      }

      const countdownTimeout = setTimeout(() => {
        const driverSocket = connectedDrivers?.get(driverId);
        const activeIo = global.io;
        const existing = pickupProximitySent.get(proximityKey);
        if (!existing || existing.expiredAt) return;
        if (driverSocket && driverSocket.socketId && activeIo) {
          activeIo.to(`driver_${driverId}`).emit('pickupCountdownExpired', { rideId });
          // (removed verbose log)
          // original: console.log(`Sent pickupCountdownExpired to driver ${driverId} for ride ${rideId}`);
        }
        pickupProximitySent.set(proximityKey, {
          ...existing,
          expiredAt: Date.now(),
          timeoutId: undefined
        });
      }, PICKUP_COUNTDOWN_DURATION_SEC * 1000);

      pickupProximitySent.set(proximityKey, {
        driverId,
        sentAt: Date.now(),
        countdownStart,
        countdownDuration: PICKUP_COUNTDOWN_DURATION_SEC,
        distanceMeters,
        startLocation: {
          lat: startLatLon.lat,
          lng: startLatLon.lon
        },
        expiredAt: null,
        timeoutId: countdownTimeout
      });
    } else {
      const proximityData = pickupProximitySent.get(proximityKey);
      if (proximityData && proximityData.countdownStart) {
        const duration = proximityData.countdownDuration || PICKUP_COUNTDOWN_DURATION_SEC;
        const elapsed = Math.floor((Date.now() - proximityData.countdownStart) / 1000);
        if (elapsed >= duration && !proximityData.expiredAt) {
          if (io) {
            io.to(`driver_${driverId}`).emit('pickupCountdownExpired', { rideId });
            // (removed verbose log)
            // original: console.log(`Sent pickupCountdownExpired (on proximity re-check) to driver ${driverId} for ride ${rideId}`);
          }
          pickupProximitySent.set(proximityKey, {
            ...proximityData,
            expiredAt: Date.now(),
            timeoutId: undefined
          });
        }
      }
    }
  }
}

// Function to cleanup stale currentRideId assignments
async function cleanupStaleRideAssignments() {
  try {
    // Find drivers with currentRideId set but ride is not in active state
    const staleAssignments = await prisma.comDriver.findMany({
      where: {
        currentRideId: { not: null }
      },
      select: {
        id: true,
        currentRideId: true
      }
    });

    for (const driver of staleAssignments) {
      if (driver.currentRideId) {
        const ride = await prisma.ride.findUnique({
          where: { id: driver.currentRideId },
          select: {
            id: true,
            status: true,
            driverId: true,
            scheduled: true
          }
        });

        // إذا الرحلة مفقودة/منتهية/لغير هذا السائق — حرر السائق
        if (!ride ||
            ['COMPLETED', 'CANCELED', 'REFUNDED'].includes(ride.status) ||
            (ride.driverId && ride.driverId !== driver.id)) {
          // (removed verbose log)
          // original: console.log(`Cleaning up stale currentRideId for driver ${driver.id} (ride ${driver.currentRideId})`);
          await prisma.comDriver.update({
            where: { id: driver.id },
            data: {
              currentRideId: null,
              isBusy: false,
              rideAccepted: 0
            }
          });

          // Clean up pickup proximity sent
          const proximityKey = `${driver.currentRideId}_${driver.id}`;
        if (global.pickupProximitySent.has(proximityKey)) {
          global.pickupProximitySent.delete(proximityKey);
          // (removed verbose log)
          // original: console.log(`Cleaned up pickup proximity for ride ${driver.currentRideId}, driver ${driver.id}`);
        }
        if (global.scheduledLateWarnings?.has?.(proximityKey)) {
          global.scheduledLateWarnings.delete(proximityKey);
        }
        }

        // =========================================================================
        // استرداد رحلة DISPATCHED لسائق منقطع: السائق بلا اتصال منذ أكثر من
        // المهلة والرحلة لم تتقدم → إعادة إسناد (CONFIRMED) وإشعار العميل —
        // لا رحلة معلقة للأبد ولا سائق مجمد "مشغولاً".
        // =========================================================================
        if (
          ride &&
          ['DISPATCHED', 'ONGOING'].includes(ride.status) &&
          ride.driverId === driver.id
        ) {
          const isDriverConnected = connectedDrivers.get(driver.id) === true;
          const isDriverOnline = await prisma.comDriver.findUnique({
            where: { id: driver.id },
            select: { isOnline: true },
          });
          if (!isDriverConnected && !(isDriverOnline?.isOnline)) {
            // إشارة النشاط: آخر موقع حي أرسله السائق — مهلة 10 دقائق على الأقل
            // لاستيعاب انقطاع شبكة عابر وإعادة فتح التطبيق.
            const lastLoc = await liveLocations.getLiveLocation(driver.id);
            const lastSeen = lastLoc ? Number(lastLoc.ts) : 0;
            const stuckMs = Date.now() - lastSeen;
            const RECONNECT_GRACE_MS = 10 * 60 * 1000;
            if (lastSeen > 0 && stuckMs > RECONNECT_GRACE_MS) {
              console.warn(`[Dispatch] Reassigning ride ${ride.id} — driver ${driver.id} disconnected for ${Math.round(stuckMs / 60000)}min`);
              const released = await prisma.ride.updateMany({
                where: { id: ride.id, status: ride.status, driverId: driver.id },
                data: {
                  status: 'CONFIRMED',
                  driverId: null,
                  car: null,
                  acceptedAt: null,
                  cancellationReason: 'driver_disconnected',
                  explanation: 'Driver disconnected — ride returned to dispatch'
                }
              });
              if (released.count === 1) {
                await prisma.comDriver.update({
                  where: { id: driver.id },
                  data: { currentRideId: null, isBusy: false, rideAccepted: 0 }
                });
                const proximityKey = `${ride.id}_${driver.id}`;
                if (global.pickupProximitySent.has(proximityKey)) {
                  global.pickupProximitySent.delete(proximityKey);
                }
                await releaseDriverAndRequeueQueuedRide(prisma, driver.id);
                if (io) {
                  io.to(`booking_${ride.id}`).emit('bookingUpdate', {
                    bookingId: ride.id,
                    status: 'CONFIRMED',
                    timestamp: new Date().toISOString()
                  });
                }
              }
            }
          }
        }
      }
    }
  } catch (error) {
    console.error('Error in cleanupStaleRideAssignments:', error);
  }
}

let checkForNewRidesRunning = false;

// Function to check for new rides and log them
async function checkForNewRides() {
  if (checkForNewRidesRunning) return;
  checkForNewRidesRunning = true;
  try {
    // First, cleanup any stale assignments
    await cleanupStaleRideAssignments();

    // Cleanup scheduled offers if ride no longer valid
    if (scheduledOffers.size > 0) {
      for (const [offerRideId, offerState] of scheduledOffers.entries()) {
        const rideCheck = await prisma.ride.findUnique({
          where: { id: offerRideId },
          select: { id: true, status: true, driverId: true }
        });

        if (!rideCheck || rideCheck.status !== 'CONFIRMED' || rideCheck.driverId) {
          if (offerState?.timerId) {
            clearTimeout(offerState.timerId);
          }
          scheduledOffers.delete(offerRideId);
          const io = global.io;
          if (io && offerState?.candidates?.length) {
            offerState.candidates.forEach((candidate) => {
              io.to(`driver_${candidate.driverId}`).emit('rideCancelled', { rideId: offerRideId });
            });
          }
        }
      }
    }

    const now = new Date();
    const newRides = await prisma.ride.findMany({
      where: {
        status: 'CONFIRMED',
        paymentMethod: {
          not: null
        },
        OR: [
          {
            driverId: null,
            car: null
          },
          {
            scheduled: true,
            driverId: { not: null }
          }
        ]
      },
      select: {
        id: true,
        userId: true,
        status: true,
        pickupAddress: true,
        stopAddress: true,
        dropoffAddress: true,
        price: true,
        createdAt: true,
        distanceKm: true,
        durationMin: true,
        riderName: true,
        startLatLon: true,
        stopLatLon: true,
        endLatLon: true,
        vehicleTypeId: true,
        pickupTime: true,
        scheduled: true,
        paymentStatus: true,
        paymentRef: true,
        savedPaymentMethodId: true,
        savedPaymentMethod: true,
        driverId: true,
        car: true,
        driverQueue: true,
        openToAll: true,
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true
          }
        }
      }
    });

    for (const ride of newRides) {
      // (removed verbose log)
      // original: console.log(`A new ride detected, ride id: ${ride.id}, status: ${ride.status}`);

      // Check if ride is still valid (not cancelled)
      if (ride.status !== 'CONFIRMED') {
        // (removed verbose log)
        // original: console.log(`Ride ${ride.id} is no longer confirmed (status: ${ride.status}) - removing from active offers if present`);
        if (global.activeOffers.has(ride.id)) {
          const driverId = global.activeOffers.get(ride.id);
          // Notify the driver to clear the offer
          const io = global.io;
          if (io) {
            io.to(`driver_${driverId}`).emit('rideCancelled', { rideId: ride.id });
          }
          global.activeOffers.delete(ride.id);
          global.activeOfferTokens?.delete?.(ride.id);
          offerLocks.releaseOfferByRide(ride.id).catch(() => {});
        }
        continue;
      }

      const minutesToPickup = getMinutesUntilPickup(ride.pickupTime, now);
      let scheduledDispatchLeadMinutes = SCHEDULED_IMMEDIATE_WINDOW_MINUTES;

      if (ride.scheduled) {
        if (minutesToPickup !== null && minutesToPickup <= 0) {
          // (removed verbose log)
          // original: console.log(`Scheduled ride ${ride.id} expired (${minutesToPickup} min) - canceling`);
          await cancelRideWithRefund(ride, { reason: 'Scheduled pickup time has passed' });
          continue;
        }

        if (minutesToPickup !== null) {
          scheduledDispatchLeadMinutes = await getScheduledDispatchLeadMinutes(ride);
        }

        const withinScheduledOfferWindow =
          minutesToPickup !== null &&
          minutesToPickup <= SCHEDULED_OFFER_WINDOW_MINUTES &&
          minutesToPickup > scheduledDispatchLeadMinutes;

        const withinScheduledStage2Window =
          minutesToPickup !== null &&
          minutesToPickup > SCHEDULED_OFFER_WINDOW_MINUTES &&
          minutesToPickup <= SCHEDULED_STAGE2_MAX_WINDOW_MINUTES;

        const withinScheduledStage3Window =
          minutesToPickup !== null &&
          minutesToPickup > SCHEDULED_STAGE2_MAX_WINDOW_MINUTES;

        if (withinScheduledStage3Window) {
          if (scheduledOffers.has(ride.id)) {
            continue;
          }

          if (!ride.driverId) {
            await broadcastScheduledRideOfferStage3(ride);
          }
          continue;
        }

        if (withinScheduledStage2Window) {
          if (scheduledOffers.has(ride.id)) {
            continue;
          }

          if (!ride.driverId) {
            await broadcastScheduledRideOfferStage2(ride);
          }
          continue;
        }

        if (withinScheduledOfferWindow) {
          if (scheduledOffers.has(ride.id)) {
            continue;
          }

          if (!ride.driverId) {
            await broadcastScheduledRideOffer(ride);
          }
          continue;
        }

        if (minutesToPickup !== null && minutesToPickup > scheduledDispatchLeadMinutes) {
          if (scheduledOffers.has(ride.id)) {
            continue;
          }

          if (!ride.driverId && minutesToPickup > SCHEDULED_OFFER_WINDOW_MINUTES) {
            const assigned = await assignScheduledRideFromQueue(ride);
            if (assigned) {
              const updatedRide = await prisma.ride.findUnique({
                where: { id: ride.id },
                select: {
                  id: true,
                  driverId: true,
                  car: true,
                  driverQueue: true,
                  status: true,
                  pickupAddress: true,
                  stopAddress: true,
                  dropoffAddress: true,
                  price: true,
                  distanceKm: true,
                  riderName: true,
                  startLatLon: true,
                  stopLatLon: true,
                  endLatLon: true,
                  vehicleTypeId: true,
                  pickupTime: true
                }
              });
              if (updatedRide) {
                ride.driverId = updatedRide.driverId;
                ride.car = updatedRide.car;
                ride.driverQueue = updatedRide.driverQueue;
              }
            }
          }

          if (!ride.driverId && minutesToPickup <= SCHEDULED_OFFER_WINDOW_MINUTES) {
            await broadcastScheduledRideOffer(ride);
          }
          continue;
        }

        clearScheduledOfferState(ride.id, 'Scheduled ride dispatching');

        if (ride.driverId) {
          const dispatched = await dispatchScheduledRide(ride, minutesToPickup);
          if (dispatched) {
            continue;
          }

          // لا نفك تعيين السائق المقبول للرحلة المجدولة إلا داخل دائرة الخطر
          // دائرة الخطر هنا: قبل ساعة من وقت الالتقاط (أو إذا وقت الالتقاط غير معروف)
          const shouldReleaseAssignedDriver =
            minutesToPickup === null || minutesToPickup <= SCHEDULED_OFFER_WINDOW_MINUTES;

          if (!shouldReleaseAssignedDriver) {
            // (removed verbose log)
            // original: console.log(
            //   `Keeping scheduled ride ${ride.id} assigned to driver ${ride.driverId} (outside danger window: ${minutesToPickup} min to pickup)`
            // );
            continue;
          }

          await prisma.ride.update({
            where: { id: ride.id },
            data: { driverId: null, car: null }
          });
          ride.driverId = null;
          ride.car = null;
        }

        if (ride.scheduled && minutesToPickup !== null && minutesToPickup <= scheduledDispatchLeadMinutes) {
          // Use persisted queue before fallback assignment only outside the upcoming-offer window
          if (
            !ride.driverId &&
            minutesToPickup > SCHEDULED_OFFER_WINDOW_MINUTES &&
            normalizeDriverQueue(ride.driverQueue).length > 0
          ) {
            const reassigned = await assignScheduledRideFromQueue(ride);
            if (reassigned) {
              const updatedRide = await prisma.ride.findUnique({
                where: { id: ride.id },
                select: { driverId: true, car: true, driverQueue: true }
              });
              if (updatedRide) {
                ride.driverId = updatedRide.driverId;
                ride.car = updatedRide.car;
                ride.driverQueue = updatedRide.driverQueue;
              }
            }
          }
        }
      }

      // Immediate-ride phase progression: 0-3min normal search, 3-6min relaxed
      // proposals, 6-15min open to all drivers, >15min cancel + refund.
      // During the first 6 minutes a busy driver finishing their current ride
      // soon can also be offered the ride as a "chain" (next ride).
      if (!ride.scheduled) {
        const elapsedMs = now.getTime() - new Date(ride.createdAt).getTime();
        if (elapsedMs >= IMMEDIATE_NO_DRIVER_CANCEL_AFTER_MS) {
          await cancelRideWithRefund(ride, { reason: 'No driver found within 15 minutes' });
          continue;
        }
        if (ride.openToAll) {
          // Already exposed to all drivers; wait for a driver to accept it.
          continue;
        }
        if (elapsedMs >= IMMEDIATE_OPEN_TO_ALL_AFTER_MS) {
          await openRideToAllDrivers(ride);
          continue;
        }
        if (elapsedMs >= IMMEDIATE_PHASE1_DURATION_MS) {
          const offered = await processRelaxedProposal(ride);
          if (!offered) await processChainOffer(ride);
          continue;
        }
      }

      // Check if this ride has an active offer or has been offered to any driver
      if (global.activeOffers.has(ride.id)) {
        // (removed verbose log)
        // original: console.log(`Ride ${ride.id} has active offer to driver: ${global.activeOffers.get(ride.id)} - skipping`);
        continue;
      }

      const driverWithRide = await prisma.comDriver.findFirst({
        where: {
          currentRideId: ride.id
        },
        select: {
          id: true
        }
      });

      if (driverWithRide) {
        // (removed verbose log)
        // original: console.log(`Ride ${ride.id} has been offered to driver: ${driverWithRide.id}`);
      } else {
        // (removed verbose log)
        // original: console.log(`Ride ${ride.id} has not been offered to any driver yet`);
        // Check if this ride was rejected by any driver
        const rejectedDrivers = global.rejectedRides?.get(ride.id);
        if (rejectedDrivers && rejectedDrivers.size > 0) {
          // (removed verbose log)
          // original: console.log(
          //   `Ride ${ride.id} has temporary rejected/timed-out drivers: ${Array.from(rejectedDrivers).join(', ')}`
          // );
        }

        // Additional check: verify no driver is currently busy with this ride
        const busyDriver = await prisma.comDriver.findFirst({
          where: {
            currentRideId: ride.id,
            isBusy: true
          },
          select: { id: true }
        });

        if (busyDriver) {
          console.log(`Ride ${ride.id} is currently assigned to busy driver: ${busyDriver.id}`);
          continue;
        }
        // Get available vehicles for this ride
        try {
          let vehicleInfo = await getAvailableVehiclesForRide(ride);

          // Immediate rides: once the current strategy candidate list is exhausted,
          // refresh from strategy to use latest driver coordinates.
          if (!ride.scheduled && vehicleInfo.length === 0 && rejectedDrivers && rejectedDrivers.size > 0) {
            // (removed verbose log)
            // original: console.log(
            //   `Ride ${ride.id} exhausted current strategy candidates (${rejectedDrivers.size}) - requesting fresh candidates`
            // );
            global.rejectedRides.delete(ride.id);
            vehicleInfo = await getAvailableVehiclesForRide(ride);
          }

          if (vehicleInfo.length > 0) {
            // For immediate rides: filter out drivers too far from pickup
            if (!ride.scheduled) {
              vehicleInfo = vehicleInfo.filter((info) => {
                const match = info.match(/\[(\d+),\s*(\d+),\s*(\d+|unknown)\]/);
                if (match) {
                  const etaMin = parseInt(match[3]);
                  if (!isNaN(etaMin) && etaMin > IMMEDIATE_MAX_PICKUP_ETA_MINUTES) {
                    // (removed verbose log)
                    // original: console.log(`  Skipping vehicle ${match[1]} — ETA ${etaMin}min exceeds limit ${IMMEDIATE_MAX_PICKUP_ETA_MINUTES}min`);
                    return false;
                  }
                }
                return true;
              });
            }

            if (vehicleInfo.length > 0) {
              // (removed verbose log)
              // original: console.log(`Ride ${ride.id} will get one of these: ${vehicleInfo.join(', ')}`);
              await autoAssignRide(ride, vehicleInfo);
              continue;
            }
          }

          if (ride.scheduled && minutesToPickup !== null && minutesToPickup <= scheduledDispatchLeadMinutes) {
            // (removed verbose log)
            // original: console.log(`No vehicles available for scheduled ride ${ride.id} (${minutesToPickup} min) - canceling`);
            await cancelRideWithRefund(ride, { reason: 'No vehicles available for scheduled ride' });
          } else if (!ride.scheduled) {
            // No idle car found during the first 6 minutes: try chaining to a
            // busy driver who is about to finish their current ride.
            await processChainOffer(ride);
          } else {
              // (removed verbose log)
              // original: console.log(`Ride ${ride.id} has not been offered to any driver yet (no vehicles available)`);
          }
        } catch (error) {
          console.error(`Error getting available vehicles for ride ${ride.id}:`, error);
          // (removed verbose log)
          // original: console.log(`Ride ${ride.id} has not been offered to any driver yet`);
        }
      }
    }
  } catch (error) {
    console.error('Error checking for new rides:', error);
  } finally {
    checkForNewRidesRunning = false;
  }
}

// Function to check ongoing rides distances
async function checkScheduledLateWarnings() {
  try {
    const now = new Date();
  const scheduledRides = await prisma.ride.findMany({
    where: {
      scheduled: true,
      driverId: { not: null },
      status: { in: ['CONFIRMED', 'DISPATCHED', 'ONGOING', 'IN_PROGRESS'] }
    },
    select: {
      id: true,
        driverId: true,
        pickupTime: true,
        startLatLon: true,
        status: true,
        driverQueue: true,
        vehicleTypeId: true
      }
    });

    const activeKeys = new Set(
      scheduledRides
        .filter((ride) => ride.driverId)
        .map((ride) => `${ride.id}_${ride.driverId}`)
    );

    for (const key of scheduledLateWarnings.keys()) {
      if (!activeKeys.has(key)) {
        scheduledLateWarnings.delete(key);
      }
    }

    const activeRideIds = new Set(scheduledRides.map((ride) => ride.id));
    for (const [rideId] of scheduledLateReassignments.entries()) {
      if (!activeRideIds.has(rideId)) {
        scheduledLateReassignments.delete(rideId);
      }
    }

    for (const ride of scheduledRides) {
      const driverId = ride.driverId;
      if (!driverId || !ride.startLatLon) continue;

      const warningKey = `${ride.id}_${driverId}`;
      const proximityKey = `${ride.id}_${driverId}`;

      if (!connectedDrivers?.has?.(driverId)) {
        continue;
      }

      const driverLocation = await resolveDriverLocation(driverId);
      if (!driverLocation) continue;

      const eta = await calculateETA(driverLocation, ride.startLatLon.lat, ride.startLatLon.lon);
      if (!eta) continue;

      const distanceMeters = Math.round((eta.distanceKmRaw ?? eta.distanceKm) * 1000);
      if (distanceMeters < PICKUP_PROXIMITY_THRESHOLD_METERS) {
        scheduledLateWarnings.delete(warningKey);
        continue;
      }

      if (pickupProximitySent.has(proximityKey)) {
        scheduledLateWarnings.delete(warningKey);
        continue;
      }

      const minutesToPickup = getMinutesUntilPickup(ride.pickupTime, now);
      if (minutesToPickup === null) {
        scheduledLateWarnings.delete(warningKey);
        continue;
      }

      const minutesBeforePickup = minutesToPickup - eta.timeMinutes;
      if (minutesBeforePickup >= SCHEDULED_LATE_BUFFER_MINUTES) {
        scheduledLateWarnings.delete(warningKey);
        continue;
      }

      if (minutesBeforePickup <= -SCHEDULED_LATE_REASSIGN_THRESHOLD_MINUTES) {
        const reassignState = scheduledLateReassignments.get(ride.id);
        if (!reassignState || reassignState.status === 'no_candidates') {
          const candidates = await buildScheduledCandidates(ride);
          const reassigned = await reassignScheduledRideDueToLate(ride, driverId, candidates);
          if (reassigned) {
            scheduledLateWarnings.delete(warningKey);
          }
        }
        continue;
      }

      const stage = getScheduledLateStage(minutesBeforePickup);
      if (!stage) continue;

      const previous = scheduledLateWarnings.get(warningKey);
      const lastStage = previous?.lastStage || 0;
      if (stage <= lastStage) continue;

      const remainingMinutes = Math.max(0, SCHEDULED_LATE_MAX_STAGE - stage);
      const io = global.io;
      if (io) {
        io.to(`driver_${driverId}`).emit('scheduledLateWarning', {
          rideId: ride.id,
          lateMinutes: stage,
          remainingMinutes,
          etaMinutes: eta.timeMinutes,
          minutesBeforePickup: Number(minutesBeforePickup.toFixed(2)),
          pickupTime: ride.pickupTime
        });
      }

      scheduledLateWarnings.set(warningKey, {
        lastStage: stage,
        lastSentAt: Date.now()
      });
    }
  } catch (error) {
    console.error('Error in checkScheduledLateWarnings:', error);
  }
}

// Function to check ongoing rides distances
async function checkOngoingRidesDistances() {
  try {
    const ongoingRides = await prisma.ride.findMany({
      where: {
        // DISPATCHED هي الحالة القياسية بعد القبول — كانت غائبة عن شبكة
        // الأمان الدورية فتعتمد حصرياً على تحديثات Socket الحية؛ إضافتها
        // تضمن نبضاً دورياً للقرب/العدّاد حتى لو توقف تطبيق السائق.
        // (maybeSendPickupProximity خاملة التكرار — خريطة الحالة تحرسها)
        status: { in: ['ONGOING', 'DISPATCHED'] },
        driverId: { not: null }
      },
      select: {
        id: true,
        driverId: true,
        startLatLon: true
      }
    });

    for (const ride of ongoingRides) {
      const driverId = ride.driverId;
      const rideId = ride.id;
      const startLatLon = ride.startLatLon;

      if (!driverId || !startLatLon) continue;

      // Get driver location (live sources first, MySQL fallback, freshness-aware)
      const driverLocation = await resolveDriverLocation(driverId);

    if (driverLocation) {
      await maybeSendPickupProximity(rideId, driverId, driverLocation, startLatLon);
    }
    }
  } catch (error) {
    console.error('Error in checkOngoingRidesDistances:', error);
  }
}

// Make functions globally available
global.checkForNewRides = checkForNewRides;
global.checkOngoingRidesDistances = checkOngoingRidesDistances;
global.checkScheduledLateWarnings = checkScheduledLateWarnings;

  app.prepare().then(() => {
  const server = createServer((req, res) => {
    const parsedUrl = parse(req.url, true);
    // نقطة إغلاق آمنة داخلية (معطلة افتراضياً):
    // - لا تعمل إلا إذا ضُبط ENABLE_INTERNAL_SHUTDOWN=1 صراحةً
    // - ترفض مفتاح التطوير الافتراضي: يتطلب INTERNAL_API_KEY حقيقياً مضبوطاً
    // - مقارنة ثابتة الزمن للمفتاح، و404 عند التعطيل حتى لا تكشف وجودها
    if (parsedUrl.pathname === '/api/internal/shutdown' && req.method === 'POST') {
      if (process.env.ENABLE_INTERNAL_SHUTDOWN !== '1') {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      const configuredKey = process.env.INTERNAL_API_KEY || '';
      const providedKey = String(req.headers['x-internal-api-key'] || '');
      const keyIsSafe =
        configuredKey.length >= 24 &&
        configuredKey !== 'dev-internal-key' &&
        configuredKey !== 'development-internal-key' &&
        providedKey.length > 0 &&
        safeKeysEqual(configuredKey, providedKey);
      if (!keyIsSafe) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, message: 'Shutting down gracefully' }));
      shutdownFlush('HTTP');
      return;
    }
    handle(req, res, parsedUrl);
  });

  const io = new Server(server);
  setSocketServer(io);

  // تهيئة وحدة المواقع الحية: Redis (GEO + meta) + الحفظ الدوري في MySQL.
  // تعمل بوضع الذاكرة الداخلية تلقائياً عند غياب REDIS_URL أو تعطله.
  liveLocations.init({ prisma, redisUrl: process.env.REDIS_URL || null });

  // تهيئة وحدة مواقع العملاء الحية (Redis فقط — بدون MySQL) لمرحلة التقاط العميل
  customerLocations.init({ redisUrl: process.env.REDIS_URL || null });

  // تهيئة حارس إعادة إرسال رسائل واتسآب (Redis 24h + احتياط ذاكرة)
  waReplayGuard.init({ redisUrl: process.env.REDIS_URL || null });

  // تهيئة أقفال عروض الرحلات (منع عروض متعارضة عبر نسخ الخادم)
  offerLocks.init({ redisUrl: process.env.REDIS_URL || null });

  // معالج انتهاء العرض من جهة الخادم: يُستدعى عندما تنتهي صلاحية عرض فوري
  // لم يستجب له السائق (أو لم يصل رفضه) — تنظيف + تنبيه + إعادة توزيع.
  // يعتمد على ZSET في Redis فلا يضيع عند إعادة تشغيل نسخة: النسخة الباقية
  // تتولى المعالجة في جولتها التالية.
  offerLocks.registerExpiryHandler(async (rideId, driverId, token) => {
    // (removed verbose log)
    // original: console.log(`[OfferExpiry] Immediate offer ${rideId} expired (driver ${driverId})`);
    // تنظيف الخرائط المحلية (قد تكون النسخة الأخرى هي من عالجت القفل)
    if (global.activeOffers instanceof Map) {
      global.activeOffers.delete(rideId);
    }
    if (global.activeOfferTokens instanceof Map) {
      global.activeOfferTokens.delete(rideId);
    }

    // منع حلقة إعادة البث لنفس السائق: بعد انتهاء مهلة العرض، يُضاف مؤقتاً
    // إلى قائمة الرافضين لهذه الرحلة حتى لا يعيد التوزيع عرضها له فوراً
    // (خاصة سائق الخلفية الذي لا يستجيب)، فتتكرر الإشعارات المزعجة.
    const expiredDriverId = Number(driverId);
    const expiredRideId = Number(rideId);
    if (Number.isFinite(expiredDriverId) && expiredDriverId > 0 && Number.isFinite(expiredRideId)) {
      if (!global.rejectedRides.has(expiredRideId)) global.rejectedRides.set(expiredRideId, new Set());
      global.rejectedRides.get(expiredRideId).add(expiredDriverId);
      setTimeout(() => {
        const set = global.rejectedRides.get(expiredRideId);
        if (set) {
          set.delete(expiredDriverId);
          if (set.size === 0) global.rejectedRides.delete(expiredRideId);
        }
      }, 60000);
    }

    // إعلام تطبيق السائق بإغلاق العرض (العميل يتعامل مع rideOfferTimeout أصلاً)
    const ioRef = global.io;
    if (ioRef && Number.isFinite(Number(driverId)) && Number(driverId) > 0) {
      ioRef.to(`driver_${driverId}`).emit('rideOfferTimeout', { rideId });
    }

    // التأكد من أن الرحلة ما زالت معلقة (CONFIRMED وغير مسندة) ثم إعادة التوزيع.
    // النتيجة تُميَّز بين:
    //   - نجاح/لا سائق/لم تعد قابلة للإسناد → المهمة مكتملة (processed).
    //   - فشل مؤقت قابل للاستعادة → يُرمى الخطأ حتى لا تُعلَّم المهمة
    //     processed، فيستعيدها مجدول الانتهاء بعد انتهاء عقد المعالجة ويعيد
    //     المحاولة — المعالج آمن للتكرار (أقفال العرض + معاملة القبول).
    try {
      const ride = await prisma.ride.findUnique({
        where: { id: Number(rideId) },
        select: { id: true, status: true, driverId: true, scheduled: true }
      });
      if (ride && ride.status === 'CONFIRMED' && !ride.driverId && !ride.scheduled) {
        const result = await reassignRide(Number(rideId));
        if (!result.ok && result.retryable) {
          throw Object.assign(
            new Error(`Reassign temporarily failed for ride ${rideId}: ${result.error?.message || 'unknown'}`),
            { retryable: true }
          );
        }
      }
    } catch (error) {
      // خطأ قابل للاستعادة: أعد رميه — offer-locks يترك المهمة في قائمة
      // المعالجة حتى انتهاء عقدها ثم تعاد المحاولة.
      console.error(`[OfferExpiry] reassign after expiry failed for ride ${rideId} (will retry):`, error?.message || error);
      throw error;
    }
  });

  // Redis adapter لمشاركة الغرف بين نسخ الخادم (multi-instance).
  // يتراجع تلقائياً إلى المحول الداخلي عند غياب REDIS_URL.
  async function initSocketRedis(ioInstance) {
    // علم خاص باختبارات الانقطاع: تعطيل المحول فقط مع إبقاء مخزن المواقع على Redis
    if (process.env.SOCKET_REDIS_ADAPTER_DISABLED === '1') {
      console.log('[Socket] SOCKET_REDIS_ADAPTER_DISABLED=1 — running with in-memory adapter (test mode)');
      return;
    }
    if (!process.env.REDIS_URL) {
      console.log('[Socket] REDIS_URL not set — running with in-memory adapter (single instance)');
      return;
    }

    try {
      const Redis = require('ioredis');
      const { createAdapter } = require('@socket.io/redis-adapter');
      // lazyConnect إلزامي: ioredis يتصل تلقائياً عند الإنشاء، واستدعاء connect()
      // بعده كان يرمي "already connected" ويعطّل المحول تماماً (خطأ سابق).
      const pubClient = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null, lazyConnect: true });
      const subClient = pubClient.duplicate();
      await Promise.all([pubClient.connect(), subClient.connect()]);
      ioInstance.adapter(createAdapter(pubClient, subClient));
      console.log('[Socket] Redis adapter attached (multi-instance enabled)');
    } catch (error) {
      console.error('[Socket] Failed to init Redis adapter, continuing in-memory:', error.message);
    }
  }

  initSocketRedis(io);

  // Initialize driver status monitor (يتتبع السائقين المتصلين فقط + يحدّث السياق)
  const driverStatusMonitor = new DriverStatusMonitor(io, prisma, connectedDrivers, liveLocations);

  // ===========================================================================
  // توحيد مصادقة Socket.IO مع REST عبر middleware (io.use):
  // توقيع HS256 + نوع الرمز + jti وقائمة الإلغاء + حساب نشط + شركة نشطة
  // (سائق) أو جلسة مستخدم غير ملغاة. الهوية تأتي من الرمز الموثق فقط —
  // لا يُقبل أي معرّف يرسله العميل كدليل هوية.
  //
  // مهم: استخدام middleware بدلاً من جعل معالج الاتصال async يضمن اكتمال
  // التحقق قبل إصدار حدث 'connection' وتسجيل مستمعي الأحداث — وإلا فُقدت
  // أحداث 'join' القادمة فور الاتصال (سباق كان يكسر تدفق تطبيق السائق).
  // ===========================================================================
  io.use(async (socket, next) => {
    const authToken = socket.handshake.auth?.token;
    if (!authToken) {
      console.log('Connection rejected: missing token');
      return next(new Error('missing_token'));
    }

    const auth = await verifySocketAuth(prisma, authToken);
    if (auth.error) {
      console.log(`Connection rejected: ${auth.error}${auth.reason ? ` (${auth.reason})` : ''}`);
      return next(new Error('unauthorized'));
    }

    socket.data = socket.data || {};
    socket.data.driverId = auth.type === 'driver' ? auth.driverId : null;
    // Only derive a user id for user tokens; driver tokens must never be
    // treated as user ids (prevents cross-entity IDOR in canAccessBooking).
    socket.data.userId = auth.type === 'user' ? auth.userId : null;
    socket.data.jti = auth.jti || null;
    next();
  });

  io.on('connection', (socket) => {
    // (removed verbose log)
    // original: console.log('Client connected:', socket.id);

    socket.on('join', async (data) => {
      const authDriverId = socket.data?.driverId;

      if (!authDriverId) {
        console.log('Join rejected: driverId missing in token');
        socket.disconnect();
        return;
      }

      if (data?.driverId && Number(data.driverId) !== Number(authDriverId)) {
        console.log('Join rejected: driverId mismatch between token and payload');
        socket.disconnect();
        return;
      }

      if (data?.vehicleTypeId) {
        const driverId = Number(authDriverId);
        socket.join(`driver_${driverId}`);
        // (removed verbose log)
        // original: console.log(`Driver ${driverId} joined room with vehicle type ${data.vehicleTypeId}`);

        let driverBanStatus = null;
        try {
          driverBanStatus = await prisma.comDriver.findUnique({
            where: { id: driverId },
            select: {
              bannedUntil: true,
              car: true,
              currentRideId: true,
              drFname: true,
              drLname: true
            }
          });
          const now = new Date();
          const isRestricted = !!(
            driverBanStatus?.bannedUntil &&
            driverBanStatus.bannedUntil > now &&
            isDriverOfferRestrictedByBan(driverBanStatus.bannedUntil, now)
          );
          if (isRestricted) {
            socket.emit('driverStatusUpdate', {
              restrictedOffers: true,
              restrictedOffersUntil: driverBanStatus.bannedUntil.toISOString(),
              bannedUntil: driverBanStatus.bannedUntil.toISOString(),
              timestamp: Date.now()
            });
          }
        } catch (banStatusError) {
          console.error('Error checking driver ban status on join:', banStatusError);
        }

        // Add to connected drivers (مع سياق السائق لتجنب قراءات MySQL المتكررة)
        const driverContext = {
          car: driverBanStatus?.car ?? null,
          currentRideId: driverBanStatus?.currentRideId ?? null,
          driverInfo: driverBanStatus
            ? {
                id: driverId,
                drFname: driverBanStatus.drFname ?? null,
                drLname: driverBanStatus.drLname ?? null,
                car: driverBanStatus.car ?? null
              }
            : null
        };
        connectedDrivers.set(driverId, {
          socketId: socket.id,
          location: data.location || null,
          lastUpdate: Date.now(),
          vehicleTypeId: data.vehicleTypeId,
          ...driverContext
        });

        // تسجيل الموقع الحي (Redis GEO + meta + ذاكرة العملية) عند توفر موقع join
        if (data?.location) {
          liveLocations
            .recordLiveLocation(driverId, data.location, {
              ts: Date.now(),
              vehicleTypeId: data.vehicleTypeId,
              ...driverContext
            })
            .catch(() => {});
        }

        // (removed verbose log)
        // original: console.log(`Connected drivers now: ${Array.from(connectedDrivers.keys()).join(', ')}`);

        // =====================================================================
        // تحديث حالة السائق عند الاتصال دون تصفير isBusy عشوائياً:
        // حالة الانشغال تُشتق من حقيقة الرحلة الحالية في MySQL — سائق لديه
        // رحلة نشطة يبقى مشغولاً بعد إعادة الاتصال، ويُحافظ على currentRideId.
        // عند فشل التحقق من حالة الرحلة: لا نفترض أن السائق متاح — لا نلمس
        // isBusy إطلاقاً (تبقى آخر حالة موثوقة في قاعدة البيانات)، وتُعاد
        // المزامنة تلقائياً عند نجاح الاتصال (مراقب الحالة كل 5 ثوانٍ).
        // =====================================================================
        let joinBusyState = null; // null = غير معروفة (لا تحديث لـ isBusy)
        if (driverBanStatus?.currentRideId) {
          try {
            const activeRide = await prisma.ride.findUnique({
              where: { id: driverBanStatus.currentRideId },
              select: { status: true },
            });
            const rideStatus = String(activeRide?.status || '').toUpperCase();
            joinBusyState = rideStatus !== 'COMPLETED' && rideStatus !== 'CANCELED';
          } catch (rideCheckError) {
            console.error('Error resolving driver busy state on join:', rideCheckError);
            // فشل الاستعلام: الحالة غير معروفة — لا تصفير ولا افتراض توفر
            joinBusyState = null;
          }
        } else if (driverBanStatus) {
          // لا رحلة حالية مسجلة — حالة خاملة مؤكدة
          joinBusyState = false;
        }

        try {
          await prisma.comDriver.update({
            where: { id: driverId },
            data: {
              isOnline: true,
              // فقط عند معرفة الحالة الفعلية — وإلا تبقى قيمة قاعدة البيانات كما هي
              ...(joinBusyState === null ? {} : { isBusy: joinBusyState })
            }
          });
          invalidateDriverScheduleCache(driverId);
          // (removed verbose log)
          // original: console.log(`Driver ${driverId} status updated to online`);

          // مزامنة الحالة الفعلية مع التطبيق فور الاتصال
          socket.emit('driverStatusUpdate', {
            isBusy: joinBusyState,
            currentRideId: driverBanStatus?.currentRideId ?? null,
            unknownState: joinBusyState === null,
            timestamp: Date.now()
          });

          emitScheduledUpcomingOffersUpdate([driverId]);

          // إعادة إرسال عرض نشط معلق لهذا السائق عند إعادة الاتصال (مثلاً بعد
          // العودة من الخلفية) — العرض كان أُرسل أثناء الانقطاع عبر push ولم
          // يصل عبر السوكيت، فيُستعاد هنا ليظهر في الواجهة فوراً مع عداد المهلة.
          try {
            for (const [rideId, activeDriverId] of global.activeOffers.entries()) {
              if (Number(activeDriverId) !== driverId) continue;
              const pendingRide = await prisma.ride.findUnique({
                where: { id: Number(rideId) },
                select: {
                  id: true, status: true, driverId: true, pickupAddress: true,
                  dropoffAddress: true, price: true, distanceKm: true,
                  riderName: true, startLatLon: true, endLatLon: true,
                  vehicleTypeId: true, paymentMethod: true
                }
              });
              if (!pendingRide || pendingRide.status !== 'CONFIRMED' || pendingRide.driverId) continue;
              socket.emit('rideOffer', {
                type: 'newRide',
                rideId: pendingRide.id,
                rideData: {
                  id: pendingRide.id,
                  pickupAddress: pendingRide.pickupAddress,
                  dropoffAddress: pendingRide.dropoffAddress,
                  price: pendingRide.price,
                  distanceKm: pendingRide.distanceKm,
                  riderName: pendingRide.riderName,
                  startLatLon: pendingRide.startLatLon,
                  endLatLon: pendingRide.endLatLon,
                  vehicleTypeId: pendingRide.vehicleTypeId,
                  paymentMethod: pendingRide.paymentMethod
                },
                timestamp: Date.now(),
                timeoutMs: 30000
              });
            }
          } catch (reofferError) {
            console.error(`Error re-sending active offer on join for driver ${driverId}:`, reofferError);
          }

          // استعادة موقع العميل الحي عند إعادة اتصال السائق برحلة في مرحلة التقاط
          // (حجوزات واتسآب مستثناة — لا موقع حي للعميل)
          if (driverBanStatus?.currentRideId) {
            const customerRide = await getRideContext(driverBanStatus.currentRideId, driverId);
            if (
              customerRide &&
              ['DISPATCHED', 'ONGOING', 'IN_PROGRESS'].includes(String(customerRide.status || '').toUpperCase()) &&
              String(customerRide.bookingSource || 'app').toLowerCase() !== 'whatsapp'
            ) {
              const customerLoc = await customerLocations.getCustomerLocation(customerRide.id);
              if (customerLoc) {
                socket.emit('customerLocationUpdate', {
                  rideId: customerRide.id,
                  location: { lat: customerLoc.lat, lng: customerLoc.lng },
                  ts: customerLoc.ts
                });
              }
            }
          }
        } catch (error) {
          console.error('Error updating driver status:', error);
        }

        // Check if driver has an ongoing ride with expired pickup countdown
        try {
          const driver = driverBanStatus; // أُحضر سابقاً في نفس المعالج — لا قراءة إضافية

          if (driver && driver.currentRideId) {
            const ride = await prisma.ride.findUnique({
              where: { id: driver.currentRideId },
              select: { id: true, status: true, driverId: true }
            });

            if (ride && (ride.status === 'ONGOING' || ride.status === 'DISPATCHED')) {
              const proximityKey = `${ride.id}_${driverId}`;
              if (pickupProximitySent.has(proximityKey)) {
                const proximityData = pickupProximitySent.get(proximityKey);
                if (proximityData && proximityData.countdownStart) {
                  const duration = proximityData.countdownDuration || PICKUP_COUNTDOWN_DURATION_SEC;
                  const elapsed = Math.floor((Date.now() - proximityData.countdownStart) / 1000);
                  if (elapsed >= duration) {
                    // Countdown already expired, send expired event
                    socket.emit('pickupCountdownExpired', { rideId: ride.id });
                    // (removed verbose log)
                    // original: console.log(`Sent pickupCountdownExpired on reconnect to driver ${driverId} for ride ${ride.id}`);
                  } else {
                    socket.emit('pickupProximity', {
                      rideId: ride.id,
                      distanceMeters: proximityData.distanceMeters ?? 0,
                      countdownStart: proximityData.countdownStart,
                      countdownDuration: duration
                    });
                    // (removed verbose log)
                    // original: console.log(`Re-sent pickupProximity on reconnect to driver ${driverId} for ride ${ride.id}`);
                  }
                }
              }
            }
          }
        } catch (error) {
          console.error('Error checking pickup countdown status on reconnect:', error);
        }
      }
    });

    socket.on('updateLocation', async (data, ack) => {
      const startedAt = Date.now();
      const authDriverId = socket.data?.driverId;
      if (!authDriverId) return;
      if (data.driverId && data.driverId !== authDriverId) {
        // (removed verbose log)
        // original: console.log(`Ignoring updateLocation for mismatched driverId. token driver: ${authDriverId}, payload driver: ${data.driverId}`);
        return;
      }
      if (!connectedDrivers.has(authDriverId)) return;
      const conn = connectedDrivers.get(authDriverId);
      const now = Date.now();

      // 1) تسجيل الموقع الحي: ذاكرة العملية + Redis (GEO + meta) — دون أي كتابة MySQL
      const record = await liveLocations.recordLiveLocation(authDriverId, data?.location, {
        ts: now,
        vehicleTypeId: conn.vehicleTypeId,
        car: conn.car,
        currentRideId: conn.currentRideId,
        driverInfo: conn.driverInfo
      });

      if (!record.accepted) {
        // تجاهل التحديثات غير الصالحة أو المتأخرة حتى لا نُظهر للسائق موقعاً خاطئاً
        if (typeof ack === 'function') ack({ ok: false, reason: record.reason });
        return;
      }

      const lat = Number(data.location.lat);
      const lng = Number(data.location.lng);
      conn.location = { lat, lng };
      conn.lastUpdate = now;

      // 2) التتبع المباشر للعميل أثناء الرحلة — بدون قراءات MySQL (كاش السياق)
      if (conn.currentRideId) {
        try {
          const rideCtx = await getRideContext(conn.currentRideId, authDriverId);
          if (rideCtx) {
            let eta = null;
            if (
              rideCtx.startLatLon &&
              (rideCtx.status === 'ONGOING' || rideCtx.status === 'IN_PROGRESS' || rideCtx.status === 'DISPATCHED')
            ) {
              eta = await calculateETA({ lat, lng }, rideCtx.startLatLon.lat, rideCtx.startLatLon.lon);
            }

            const driverInfo = conn.driverInfo || {
              id: authDriverId,
              drFname: null,
              drLname: null,
              car: conn.car ?? null
            };

            io.to(`booking_${conn.currentRideId}`).emit('driverInfoUpdate', {
              bookingId: conn.currentRideId,
              driverId: authDriverId,
              driver: driverInfo,
              location: { lat, lng },
              eta: eta,
              timestamp: new Date(now).toISOString()
            });

            if (rideCtx.startLatLon && (rideCtx.status === 'ONGOING' || rideCtx.status === 'DISPATCHED')) {
              await maybeSendPickupProximity(conn.currentRideId, authDriverId, { lat, lng }, rideCtx.startLatLon, rideCtx);
            }
          }
        } catch (error) {
          global.perfStats.location.errors += 1;
          console.error('Error processing live location update:', error);
        }
      }

      const elapsedMs = Date.now() - startedAt;
      global.perfStats.location.updates += 1;
      global.perfStats.location.totalMs += elapsedMs;
      if (elapsedMs > global.perfStats.location.maxMs) global.perfStats.location.maxMs = elapsedMs;
      if (typeof ack === 'function') ack({ ok: true, ts: now });
    });

    // =========================================================================
    // موقع العميل الحي أثناء مرحلة التقاط العميل فقط (DISPATCHED / ONGOING).
    // يُخزَّن في Redis فقط (دون MySQL) ويُبث لسائق الرحلة في غرفة driver_{id}.
    // لا يقبل إلا توكن مستخدم مالك للحجز — ولا يُقبل خارج مرحلة التقاط.
    // =========================================================================
    socket.on('updateCustomerLocation', async (data, ack) => {
      const userId = socket.data?.userId;
      if (!userId) return; // توكن سائق لا يجوز له إرسال موقع عميل

      const bookingId = Number(data?.bookingId);
      if (!Number.isFinite(bookingId) || bookingId <= 0) return;

      const authorized = await canAccessBooking(bookingId, socket);
      if (!authorized) return;

      let ride;
      try {
        ride = await prisma.ride.findUnique({
          where: { id: bookingId },
          select: { id: true, status: true, driverId: true, bookingSource: true }
        });
      } catch (error) {
        console.error('Error loading ride for customer location:', error);
        return;
      }
      if (!ride || !ride.driverId) return;

      // حجوزات واتسآب لا تملك موقعاً حياً للعميل — لا نقبل تحديثاً ولا نبث شيئاً
      if (String(ride.bookingSource || 'app').toLowerCase() === 'whatsapp') {
        if (typeof ack === 'function') ack({ ok: false, reason: 'whatsapp_booking' });
        return;
      }

      const rideStatus = String(ride.status || '').toUpperCase();
      if (!['DISPATCHED', 'ONGOING', 'IN_PROGRESS'].includes(rideStatus)) {
        // خارج مرحلة التقاط: لا نخزن ولا نبث موقع العميل
        if (typeof ack === 'function') ack({ ok: false, reason: 'not_in_pickup_phase' });
        return;
      }

      const result = await customerLocations.recordCustomerLocation(bookingId, data?.location, {
        userId,
        ts: Date.now()
      });
      if (!result.accepted) {
        if (typeof ack === 'function') ack({ ok: false, reason: result.reason });
        return;
      }

      io.to(`driver_${ride.driverId}`).emit('customerLocationUpdate', {
        rideId: bookingId,
        location: { lat: result.lat, lng: result.lng },
        ts: result.ts
      });
      if (typeof ack === 'function') ack({ ok: true });
    });

    socket.on('acceptChainRide', async (data) => {
      const driverId = Number(socket.data?.driverId);
      if (!Number.isFinite(driverId) || driverId <= 0) {
        socket.emit('chainAcceptFailed', { rideId: data?.rideId, reason: 'Unauthorized driver' });
        return;
      }

      const pending = global.chainPending?.get(data?.rideId);
      if (!pending || pending.driverId !== driverId) {
        socket.emit('chainAcceptFailed', { rideId: data?.rideId, reason: 'Offer expired or not for this driver' });
        return;
      }

      if (pending.timeoutId) clearTimeout(pending.timeoutId);
      global.chainPending.delete(data.rideId);

      try {
        const driver = await prisma.comDriver.findUnique({
          where: { id: driverId },
          select: { id: true, currentRideId: true, isBusy: true, isOnline: true, queuedRideId: true, drFname: true, drLname: true, drPhone: true }
        });
        if (!driver || !driver.isBusy || !driver.isOnline || !driver.currentRideId || driver.queuedRideId !== null) {
          socket.emit('chainAcceptFailed', { rideId: data.rideId, reason: 'Driver no longer available' });
          return;
        }

        const now = new Date();

        // =====================================================================
        // معاملة ذرية واحدة (lib/chain-acceptance): ادعاء الرحلة
        // (CONFIRMED → QUEUED) وربطها بـ queuedRideId معاً — إذا فشل أحدهما
        // يتراجع الاثنان. شروط ذرية تمنع سباق القبول ورحلتين متسلسلتين
        // متعارضتين، وqueuedRideId يطابق الرحلة المرتبطة دائماً.
        // =====================================================================
        const chainResult = await acceptChainRide(prisma, {
          rideId: data.rideId,
          driverId,
          expectedCurrentRideId: driver.currentRideId,
        });

        if (!chainResult.ok) {
          socket.emit('chainAcceptFailed', { rideId: data.rideId, reason: chainResult.reason });
          return;
        }

        socket.emit('chainAccepted', { rideId: data.rideId });

        // Notify the customer that a driver is assigned (finishing current ride first).
        try {
          const rideForNotif = await prisma.ride.findUnique({
            where: { id: data.rideId },
            select: { id: true, pickupAddress: true, dropoffAddress: true, userId: true }
          });
          if (rideForNotif) {
            const user = await prisma.user.findUnique({ where: { id: rideForNotif.userId }, select: { phone: true, language: true } });
            const driverName = `${driver.drFname || ''} ${driver.drLname || ''}`.trim() || 'Driver';
            if (user?.phone) {
              const lang = normalizeLang(user.language);
              const msg = waDriverAssigned(lang, {
                driverName,
                car: driver.car,
                driverPhone: driver.drPhone,
                rideId: rideForNotif.id,
                pickupAddress: rideForNotif.pickupAddress,
                dropoffAddress: rideForNotif.dropoffAddress,
                chain: true,
              });
              sendWAText(user.phone, msg).catch(() => {});
            }
          }
        } catch (notifError) {
          console.error(`Error notifying customer for chain ride ${data.rideId}:`, notifError);
        }
      } catch (error) {
        console.error(`Error accepting chain ride ${data.rideId}:`, error);
        socket.emit('chainAcceptFailed', { rideId: data.rideId, reason: 'Internal error' });
      }
    });

    socket.on('acceptRide', async (data) => {
      const authDriverId = Number(socket.data?.driverId);
      const requestedDriverId = Number(data?.driverId);

      if (!Number.isFinite(authDriverId) || authDriverId <= 0) {
        socket.emit('rideAcceptFailed', { rideId: data?.rideId, reason: 'Unauthorized driver' });
        return;
      }

      if (Number.isFinite(requestedDriverId) && requestedDriverId > 0 && requestedDriverId !== authDriverId) {
        console.warn(
          `Rejecting acceptRide for mismatched driverId. token driver: ${authDriverId}, payload driver: ${requestedDriverId}`
        );
        socket.emit('rideAcceptFailed', { rideId: data?.rideId, reason: 'Unauthorized driver' });
        return;
      }

      const driverId = authDriverId;

      try {
        console.log(`Driver ${driverId} accepted ride ${data.rideId}`);

        const scheduledOffer = scheduledOffers.get(data.rideId);
        if (scheduledOffer) {
          const candidate = scheduledOffer.candidates.find((c) => c.driverId === driverId);
          if (!candidate) {
            socket.emit('rideAcceptFailed', { rideId: data.rideId, reason: 'Driver not eligible for scheduled ride' });
            return;
          }

          if (Number(scheduledOffer.stage) === 3) {
            const activeDriverId = Number(scheduledOffer.activeDriverId);
            if (!Number.isFinite(activeDriverId) || activeDriverId !== driverId) {
              socket.emit('rideAcceptFailed', {
                rideId: data.rideId,
                reason: 'Scheduled offer is currently assigned to another driver',
                stage: 3
              });
              return;
            }
          }

          const scheduledCheckAt = scheduledOffer.pickupTime
            ? new Date(scheduledOffer.pickupTime)
            : new Date();
          const scheduledEligibility = await canDriverReceiveRide(prisma, driverId, {
            // Scheduled offer acceptance validates pickup-time window membership.
            strict: false,
            now: scheduledCheckAt
          });
          if (!scheduledEligibility?.eligible) {
            socket.emit('rideAcceptFailed', {
              rideId: data.rideId,
              reason: 'Driver is outside configured work schedule'
            });
            return;
          }

          if (scheduledOffer.rejected?.has?.(driverId)) {
            scheduledOffer.rejected.delete(driverId);
          }

          scheduledOffer.accepted.set(driverId, {
            driverId,
            distanceKm: candidate.distanceKm,
            etaMinutes: candidate.etaMinutes,
            rating: candidate.rating,
            vehicleTypeId: candidate.vehicleTypeId,
            car: candidate.car,
            chainPriority: Boolean(candidate.chainPriority),
            chainGapMinutes: candidate.chainGapMinutes ?? null,
            chainEtaMinutes: candidate.chainEtaMinutes ?? null,
            threshold: Number.isFinite(candidate.threshold) ? candidate.threshold : null,
            pricePerHour: Number.isFinite(candidate.pricePerHour) ? candidate.pricePerHour : null,
            totalMinutes: Number.isFinite(candidate.totalMinutes) ? candidate.totalMinutes : null,
            stage: Number(scheduledOffer.stage || 1),
            acceptedAt: Date.now()
          });

          try {
            const existingQueue = await prisma.ride.findUnique({
              where: { id: data.rideId },
              select: { driverQueue: true }
            });
            const queueIds = normalizeDriverQueue(existingQueue?.driverQueue);
            if (!queueIds.includes(driverId)) {
              queueIds.push(driverId);
              await prisma.ride.update({
                where: { id: data.rideId },
                data: { driverQueue: queueIds }
              });
            }
            // Also set driverId/car on the ride so it appears in upcoming rides lists
            if (candidate.car) {
              await prisma.ride.update({
                where: { id: data.rideId, driverId: null },
                data: { driverId, car: candidate.car }
              });
            }
          } catch (error) {
            console.error(`Failed to persist scheduled acceptance for ride ${data.rideId}:`, error);
          }

          socket.emit('scheduledOfferAcknowledged', {
            rideId: data.rideId,
            stage: Number(scheduledOffer.stage || 1)
          });
          emitScheduledUpcomingOffersUpdate([driverId]);

          if (Number(scheduledOffer.stage) === 3) {
            advanceScheduledStage3Offer(data.rideId, 'accepted').catch((error) => {
              console.error(`Error advancing stage3 offer after acceptance for ride ${data.rideId}:`, error);
            });
          }
          return;
        }

        // Check if ride is still available
        const ride = await prisma.ride.findUnique({
          where: { id: data.rideId },
          include: { vehicleType: true }
        });

        if (!ride || ride.driverId || ride.status !== 'CONFIRMED') {
          socket.emit('rideAcceptFailed', { rideId: data.rideId, reason: 'Ride not available' });
          return;
        }

        if (!ride.openToAll && global.activeOffers.has(data.rideId) && global.activeOffers.get(data.rideId) !== driverId) {
          socket.emit('rideAcceptFailed', { rideId: data.rideId, reason: 'Ride already offered to another driver' });
          return;
        }

        // Get driver info
        const driver = await prisma.comDriver.findUnique({
          where: { id: driverId },
          select: {
            id: true, drFname: true, drLname: true, car: true, drPhone: true,
            currentRideId: true, isOnline: true, isBusy: true,
          },
        });

        if (!driver) {
          socket.emit('rideAcceptFailed', { rideId: data.rideId, reason: 'Driver not found' });
          return;
        }

        if (!ride.scheduled) {
          let driverPickupEtaMinutes = 0;
          const driverLocation = await resolveDriverLocation(driverId);
          if (driverLocation && ride.startLatLon) {
            const eta = await calculateETA(driverLocation, ride.startLatLon.lat, ride.startLatLon.lon);
            if (eta && Number.isFinite(eta.timeMinutes)) {
              driverPickupEtaMinutes = eta.timeMinutes;
            }
          }

          const scheduledCheck = await canDriverAcceptImmediateRide(
            driverId,
            ride,
            driverPickupEtaMinutes,
            new Date()
          );
          if (!scheduledCheck.ok) {
            socket.emit('rideAcceptFailed', {
              rideId: data.rideId,
              reason: 'Cannot accept ride due to upcoming scheduled ride'
            });
            return;
          }
        }

        // =====================================================================
        // القبول المركزي الموحد (نفس مسار REST /api/rides/[id]/accept):
        // - فحص Pending Offer صارم عبر Redis المشترك (إلا openToAll والرحلات
        //   المجدولة وعرض المرحلة الثانية proposal المستهدف — هذه لا تملك
        //   عرضاً فردياً في activeOffers، بل proposalPending مخصص للمستهدف).
        // - تعطل Redis في الوضع الصارم → رفض offer_state_unavailable (fail-closed)
        //   بدلاً من السماح بتجاوز قواعد العروض.
        // - معاملة MySQL ذرية واحدة تمنع الإسناد المزدوج ورحلتين متعارضتين.
        // =====================================================================
        const isProposalTarget =
          global.proposalPending?.has(data.rideId) &&
          global.proposalPending.get(data.rideId)?.driverId === driverId;

        const acceptResult = await acceptImmediateRide(prisma, data.rideId, driver, {
          allowScheduled: ride.scheduled,
          pendingCheckMode:
            ride.scheduled || ride.openToAll || isProposalTarget ? 'skip' : 'strict',
        });

        if (!acceptResult.ok) {
          const reasonMap = {
            offer_expired: 'Offer expired',
            offered_to_another_driver: 'Ride offered to another driver',
            no_active_offer: 'No active offer for this ride',
            offer_state_unavailable: 'Cannot verify offer state right now — try again',
            not_available: 'Ride not available',
            scheduled_ride: 'Ride not available',
            driver_not_available: 'Driver is currently busy with another ride',
          };
          socket.emit('rideAcceptFailed', {
            rideId: data.rideId,
            reason: reasonMap[acceptResult.reason] || 'Ride not available'
          });
          return;
        }

        // Clear active offer (خريطة محلية + قفل Redis الموزّع بالـ token + سجل العرض)
        const acceptOfferToken = global.activeOfferTokens?.get(data.rideId);
        global.activeOffers.delete(data.rideId);
        global.activeOfferTokens?.delete?.(data.rideId);
        await finalizeAcceptedRide(data.rideId, driverId, acceptOfferToken || undefined);

        // إزالة أي عروض أخرى معلقة لنفس السائق (دفاعاً ضد أي تراكب متبقٍ):
        // بعد قبوله رحلة، يجب أن تختفي أي عروض متبقية ولا تُسبب تقييداً.
        for (const [otherRideId, otherDriverId] of global.activeOffers.entries()) {
          if (Number(otherDriverId) === driverId && Number(otherRideId) !== data.rideId) {
            global.activeOffers.delete(otherRideId);
            const otherToken = global.activeOfferTokens?.get(otherRideId);
            global.activeOfferTokens?.delete?.(otherRideId);
            if (otherToken) {
              offerLocks.releaseOffer(otherRideId, driverId, otherToken).catch(() => {});
            }
            offerLocks.removeOfferRecord(otherRideId).catch(() => {});
            io.to(`driver_${driverId}`).emit('rideOfferTimeout', { rideId: Number(otherRideId) });
          }
        }

        // Clear any pending phase-2 proposal for this ride
        if (global.proposalPending?.has(data.rideId)) {
          const pendingProposal = global.proposalPending.get(data.rideId);
          if (pendingProposal?.timeoutId) clearTimeout(pendingProposal.timeoutId);
          global.proposalPending.delete(data.rideId);
        }
        // Refresh open rides for other drivers (in case this was an open ride)
        emitOpenRidesUpdate().catch(() => {});

        // Clear pickup proximity sent
        const proximityKey = `${data.rideId}_${driverId}`;
        if (global.pickupProximitySent.has(proximityKey)) {
          global.pickupProximitySent.delete(proximityKey);
          // (removed verbose log)
          // original: console.log(`Cleared pickup proximity for accepted ride ${data.rideId}, driver ${driverId}`);
        }
        if (global.scheduledLateWarnings?.has?.(proximityKey)) {
          global.scheduledLateWarnings.delete(proximityKey);
        }

        // Notify driver of success
        socket.emit('rideAccepted', { rideId: data.rideId });

        // Notify driver app of status update
        socket.emit('driverStatusUpdate', {
          currentRideId: data.rideId,
          isBusy: true,
          rideAccepted: 1
        });

        // Notify driver of ride update
        socket.emit('ride-update', {
          rideId: data.rideId,
          status: 'DISPATCHED',
          timestamp: new Date().toISOString()
        });

        // Notify passenger of booking update
        io.to(`booking_${data.rideId}`).emit('bookingUpdate', {
          bookingId: data.rideId,
          status: 'DISPATCHED',
          driverId,
          // كائن سائق مطهّر للعميل: بلا هاتف/أسرار (إشعار واتسآب هو القناة
          // المقصودة لتوصيل رقم السائق للعميل)
          driver: driver
            ? { id: driver.id, drFname: driver.drFname, drLname: driver.drLname, car: driver.car }
            : null,
          timestamp: new Date().toISOString()
        });

        // WhatsApp notification: driver accepted with ETA
        // (removed verbose log)
        // original: console.log(`[WA Notify] Attempting notification for ride #${data.rideId}, driver ${driverId}`);
        try {
          const rideForNotif = await prisma.ride.findUnique({
            where: { id: data.rideId },
            select: { id: true, pickupAddress: true, dropoffAddress: true, userId: true, startLatLon: true, createdAt: true, acceptedAt: true },
          });
          // (removed verbose log)
          // original: console.log(`[WA Notify] rideForNotif found:`, !!rideForNotif, 'userId:', rideForNotif?.userId);
          if (rideForNotif) {
            const user = await prisma.user.findUnique({
              where: { id: rideForNotif.userId },
              select: { phone: true, firstName: true, language: true },
            });
            // (removed verbose log)
            // original: console.log(`[WA Notify] user found:`, !!user, 'phone:', user?.phone);
            if (user?.phone) {
              const lang = normalizeLang(user.language);
              const driverName = `${driver.drFname || ''} ${driver.drLname || ''}`.trim() || 'Driver';
              const carInfo = driver.car || 'N/A';

              // Calculate ETA and distance from the driver to the pickup point
              let etaMinutes = 0;
              let etaDistanceKm = null;
              const driverLocation = connectedDrivers.get(driverId)?.location;
              if (driverLocation && rideForNotif.startLatLon) {
                try {
                  const eta = await calculateETA(
                    { lat: driverLocation.lat, lon: driverLocation.lng },
                    rideForNotif.startLatLon.lat,
                    rideForNotif.startLatLon.lon
                  );
                  if (eta && Number.isFinite(eta.timeMinutes)) {
                    etaMinutes = Math.round(eta.timeMinutes);
                    etaDistanceKm = Number.isFinite(Number(eta.distanceKm)) ? Number(eta.distanceKm) : null;
                  }
                } catch {}
              }

              const msg = waDriverAssigned(lang, {
                driverName,
                car: carInfo,
                etaMinutes,
                etaDistanceKm,
                driverPhone: driver.drPhone,
                rideId: rideForNotif.id,
                pickupAddress: rideForNotif.pickupAddress,
                dropoffAddress: rideForNotif.dropoffAddress,
              });

              // The rider can cancel within 3 minutes of the driver accepting the
              // ride (not of booking). Since acceptance just happened, show the
              // cancel button now; otherwise include the support phone number.
              const withinCancelWindow = rideForNotif.acceptedAt
                ? (Date.now() - new Date(rideForNotif.acceptedAt).getTime()) / 1000 <= 180
                : false;

              if (withinCancelWindow) {
                await sendWAButtons(user.phone, msg, [
                  { id: `cancel_ride_${rideForNotif.id}`, title: CANCEL_BUTTON_LABEL[lang] }
                ]);
              } else {
                let supportPhone = '26444944';
                try {
                  const s = await prisma.settings.findFirst({ select: { contactPhone: true } });
                  if (s?.contactPhone) supportPhone = String(s.contactPhone);
                } catch {}
                await sendWAText(user.phone, `${msg}\n\n${SUPPORT_CANCEL_HINT[lang](supportPhone)}`);
              }
            } else {
              // (removed verbose log)
            // original: console.log('[WA Notify] No user phone found — skipping');
            }
          } else {
            // (removed verbose log)
            // original: console.log('[WA Notify] rideForNotif not found — skipping');
          }
        } catch (waErr) { console.error('[WA Notify] Accept error:', waErr); }

        // Send initial driver info update
        const driverInfo = await prisma.comDriver.findUnique({
          where: { id: driverId },
          select: {
            id: true,
            drFname: true,
            drLname: true,
            car: true
          }
        });

        io.to(`booking_${data.rideId}`).emit('driverInfoUpdate', {
          bookingId: data.rideId,
          driverId,
          driver: driverInfo,
          location: null,
          eta: null,
          timestamp: new Date().toISOString()
        });

        // Also send SSE update
        realtimeService.sendBookingUpdate(data.rideId, {
          bookingId: data.rideId,
          status: 'DISPATCHED',
          driverId,
          driver: driver,
          timestamp: new Date().toISOString()
        });

        console.log(`Ride ${data.rideId} assigned to driver ${driverId}`);

        // تحديث سياق السائق فوراً ليبدأ التتبع المباشر دون انتظار دورة المراقب،
        // + حفظ فوري لآخر موقع في MySQL (حدث مهم) + إبطال كاش سياق الرحلة
        invalidateRideContext(data.rideId);
        const connEntry = connectedDrivers.get(driverId);
        if (connEntry) {
          connEntry.currentRideId = data.rideId;
          liveLocations.setDriverContext(driverId, { currentRideId: data.rideId });
        }
        liveLocations.flushDriverLocation(driverId, { force: true }).catch(() => {});

      } catch (error) {
        console.error('Error accepting ride:', error);
        socket.emit('rideAcceptFailed', { rideId: data.rideId, reason: 'Server error' });
      }
    });

    socket.on('rejectRide', async (data) => {
      const authDriverId = Number(socket.data?.driverId);
      const requestedDriverId = Number(data?.driverId);

      if (!Number.isFinite(authDriverId) || authDriverId <= 0) {
        return;
      }

      if (Number.isFinite(requestedDriverId) && requestedDriverId > 0 && requestedDriverId !== authDriverId) {
        console.warn(
          `Rejecting rejectRide payload driverId mismatch. token driver: ${authDriverId}, payload driver: ${requestedDriverId}`
        );
        return;
      }

      const driverId = authDriverId;

      // Phase-2 proposal rejection is a soft "no": no ban, just advance to the
      // next relaxed candidate.
      if (global.proposalPending?.has(data.rideId)) {
        const pendingProposal = global.proposalPending.get(data.rideId);
        if (pendingProposal?.driverId === driverId) {
          if (pendingProposal?.timeoutId) clearTimeout(pendingProposal.timeoutId);
          global.proposalPending.delete(data.rideId);
          if (!global.rejectedRides.has(data.rideId)) global.rejectedRides.set(data.rideId, new Set());
          global.rejectedRides.get(data.rideId).add(driverId);
          setTimeout(() => {
            if (global.rejectedRides.has(data.rideId)) {
              global.rejectedRides.get(data.rideId).delete(driverId);
              if (global.rejectedRides.get(data.rideId).size === 0) global.rejectedRides.delete(data.rideId);
            }
          }, 30000);
          socket.emit('rideProposalRejected', { rideId: data.rideId });
          setTimeout(async () => {
            const freshRide = await loadRideForProposal(data.rideId);
            if (freshRide) processRelaxedProposal(freshRide).catch(() => {});
          }, 1000);
        }
        return;
      }

      // Chain offer rejection is a soft "no": no ban, just advance to the next
      // busy-driver candidate.
      if (global.chainPending?.has(data.rideId)) {
        const pendingChain = global.chainPending.get(data.rideId);
        if (pendingChain?.driverId === driverId) {
          if (pendingChain?.timeoutId) clearTimeout(pendingChain.timeoutId);
          global.chainPending.delete(data.rideId);
          if (!global.rejectedRides.has(data.rideId)) global.rejectedRides.set(data.rideId, new Set());
          global.rejectedRides.get(data.rideId).add(driverId);
          setTimeout(() => {
            if (global.rejectedRides.has(data.rideId)) {
              global.rejectedRides.get(data.rideId).delete(driverId);
              if (global.rejectedRides.get(data.rideId).size === 0) global.rejectedRides.delete(data.rideId);
            }
          }, 30000);
          socket.emit('chainRideOfferRejected', { rideId: data.rideId });
          setTimeout(async () => {
            const freshRide = await loadRideForProposal(data.rideId);
            if (freshRide) processChainOffer(freshRide).catch(() => {});
          }, 1000);
        }
        return;
      }

      // (removed verbose log)
      // original: console.log(`Driver ${driverId} rejected ride ${data.rideId}`);
      try {
        const scheduledOffer = scheduledOffers.get(data.rideId);
        if (scheduledOffer) {
          const isStage3 = Number(scheduledOffer.stage) === 3;
          if (isStage3) {
            const activeDriverId = Number(scheduledOffer.activeDriverId);
            if (Number.isFinite(activeDriverId) && activeDriverId > 0 && activeDriverId !== driverId) {
              return;
            }
          }

          if (scheduledOffer.accepted?.has?.(driverId)) {
            scheduledOffer.accepted.delete(driverId);
          }
          scheduledOffer.rejected.add(driverId);

          if (isStage3) {
            scheduledOffer.currentIndex = Math.max(Number(scheduledOffer.currentIndex || 0) + 1, 1);
            scheduledOffer.activeDriverId = null;
            advanceScheduledStage3Offer(data.rideId, 'rejected').catch((error) => {
              console.error(`Error advancing stage3 offer after rejection for ride ${data.rideId}:`, error);
            });
          }

          socket.emit('rideOfferRejected', {
            rideId: data.rideId,
            stage: Number(scheduledOffer.stage || 1)
          });
          emitScheduledUpcomingOffersUpdate([driverId]);
          return;
        }
        // Clear currentRideId and ban driver for 2 minutes
        const proposedBannedUntil = new Date(Date.now() + 120000); // 2 minutes from now
        const bannedUntil = await getMergedBanUntil(driverId, proposedBannedUntil);
        await prisma.comDriver.update({
          where: { id: driverId },
          data: {
            currentRideId: null,
            bannedUntil,
            rideAccepted: 0,
            isBusy: false,
            rejectedRides: { increment: 1 },
            acceptedStreak: 0
          }
        });
        invalidateDriverScheduleCache(driverId);
        // (removed verbose log)
        // original: console.log(`Banned driver ${driverId} until ${bannedUntil} after ride rejection`);

        // Send status update to driver app
        socket.emit('driverStatusUpdate', {
          currentRideId: null,
          bannedUntil: bannedUntil.toISOString(),
          rideAccepted: null
        });

        // Auto-unban after 2 minutes (if no longer banned)
        scheduleAutoUnban(driverId, 120000);
      } catch (error) {
        console.error(`Error updating driver ${driverId} after rejection:`, error);
      }

      // Add to rejected rides to avoid re-offering
      if (!global.rejectedRides.has(data.rideId)) {
        global.rejectedRides.set(data.rideId, new Set());
      }
      global.rejectedRides.get(data.rideId).add(driverId);

      // Set timeout to remove rejection after 30 seconds for each driver
      const timeoutMs = 30000; // 30 seconds
      setTimeout(() => {
        if (global.rejectedRides.has(data.rideId)) {
          global.rejectedRides.get(data.rideId).delete(driverId);
          if (global.rejectedRides.get(data.rideId).size === 0) {
            global.rejectedRides.delete(data.rideId);
          }
        }
      }, timeoutMs);

        // Clear active offer (خريطة محلية + قفل Redis الموزّع بالـ token + سجل العرض) — السائق رفض العرض
        global.activeOffers.delete(data.rideId);
        const rejectOfferToken = global.activeOfferTokens?.get(data.rideId);
        if (rejectOfferToken) {
          global.activeOfferTokens.delete(data.rideId);
          offerLocks.releaseOffer(data.rideId, driverId, rejectOfferToken).catch(() => {});
        } else {
          offerLocks.releaseOffer(data.rideId, driverId).catch(() => {});
        }
        offerLocks.removeOfferRecord(data.rideId).catch(() => {});

      // Clear pickup proximity sent
      const proximityKey = `${data.rideId}_${driverId}`;
      if (global.pickupProximitySent.has(proximityKey)) {
        global.pickupProximitySent.delete(proximityKey);
        // (removed verbose log)
        // original: console.log(`Cleared pickup proximity for rejected ride ${data.rideId}, driver ${driverId}`);
      }
      if (global.scheduledLateWarnings?.has?.(proximityKey)) {
        global.scheduledLateWarnings.delete(proximityKey);
      }
      if (global.scheduledLateReassignments?.has?.(data.rideId)) {
        global.scheduledLateReassignments.delete(data.rideId);
      }

      // Send rejection confirmation to clear offer on client side
      socket.emit('rideOfferRejected', {
        rideId: data.rideId
      });

      // Try to reassign to another driver
      setTimeout(() => reassignRide(data.rideId), 1000);
    });

    socket.on('rideTimeout', async (data) => {
      const authDriverId = Number(socket.data?.driverId);
      const requestedDriverId = Number(data?.driverId);

      if (!Number.isFinite(authDriverId) || authDriverId <= 0) {
        return;
      }

      if (Number.isFinite(requestedDriverId) && requestedDriverId > 0 && requestedDriverId !== authDriverId) {
        console.warn(
          `Rejecting rideTimeout payload driverId mismatch. token driver: ${authDriverId}, payload driver: ${requestedDriverId}`
        );
        return;
      }

      const driverId = authDriverId;

      // Phase-2 proposal timeout is a soft "no": no ban, just advance.
      if (global.proposalPending?.has(data.rideId)) {
        const pendingProposal = global.proposalPending.get(data.rideId);
        if (pendingProposal?.driverId === driverId) {
          if (pendingProposal?.timeoutId) clearTimeout(pendingProposal.timeoutId);
          global.proposalPending.delete(data.rideId);
          if (!global.rejectedRides.has(data.rideId)) global.rejectedRides.set(data.rideId, new Set());
          global.rejectedRides.get(data.rideId).add(driverId);
          setTimeout(() => {
            if (global.rejectedRides.has(data.rideId)) {
              global.rejectedRides.get(data.rideId).delete(driverId);
              if (global.rejectedRides.get(data.rideId).size === 0) global.rejectedRides.delete(data.rideId);
            }
          }, 30000);
          socket.emit('rideProposalTimeout', { rideId: data.rideId });
          setTimeout(async () => {
            const freshRide = await loadRideForProposal(data.rideId);
            if (freshRide) processRelaxedProposal(freshRide).catch(() => {});
          }, 1000);
        }
        return;
      }

      // Chain offer timeout is a soft "no": no ban, just advance.
      if (global.chainPending?.has(data.rideId)) {
        const pendingChain = global.chainPending.get(data.rideId);
        if (pendingChain?.driverId === driverId) {
          if (pendingChain?.timeoutId) clearTimeout(pendingChain.timeoutId);
          global.chainPending.delete(data.rideId);
          if (!global.rejectedRides.has(data.rideId)) global.rejectedRides.set(data.rideId, new Set());
          global.rejectedRides.get(data.rideId).add(driverId);
          setTimeout(() => {
            if (global.rejectedRides.has(data.rideId)) {
              global.rejectedRides.get(data.rideId).delete(driverId);
              if (global.rejectedRides.get(data.rideId).size === 0) global.rejectedRides.delete(data.rideId);
            }
          }, 30000);
          socket.emit('chainRideOfferTimeout', { rideId: data.rideId });
          setTimeout(async () => {
            const freshRide = await loadRideForProposal(data.rideId);
            if (freshRide) processChainOffer(freshRide).catch(() => {});
          }, 1000);
        }
        return;
      }

      // (removed verbose log)
      // original: console.log(`Driver ${driverId} timed out on ride ${data.rideId}`);
      try {
        const scheduledOffer = scheduledOffers.get(data.rideId);
        if (scheduledOffer) {
          const isStage3 = Number(scheduledOffer.stage) === 3;
          if (isStage3) {
            const activeDriverId = Number(scheduledOffer.activeDriverId);
            if (Number.isFinite(activeDriverId) && activeDriverId > 0 && activeDriverId !== driverId) {
              return;
            }
          }

          if (scheduledOffer.accepted?.has?.(driverId)) {
            scheduledOffer.accepted.delete(driverId);
          }
          scheduledOffer.rejected.add(driverId);

          if (isStage3) {
            scheduledOffer.currentIndex = Math.max(Number(scheduledOffer.currentIndex || 0) + 1, 1);
            scheduledOffer.activeDriverId = null;
            advanceScheduledStage3Offer(data.rideId, 'timeout').catch((error) => {
              console.error(`Error advancing stage3 offer after timeout for ride ${data.rideId}:`, error);
            });
          }

          socket.emit('rideOfferTimeout', {
            rideId: data.rideId,
            stage: Number(scheduledOffer.stage || 1)
          });
          emitScheduledUpcomingOffersUpdate([driverId]);
          return;
        }
        // مهلة عرض الرحلة = "رفض ناعم" وليس رفضاً فعلياً: لا تقييد للسائق.
        // (كان التقييد يحدث حتى بعد قبول السائق للرحلة بسبب عدّاد متأخر/عرض
        // أُعيد إرساله عند إعادة الاتصال — وهو سبب التقييد الخاطئ لمدة دقيقتين).
        const timeoutRide = await prisma.ride.findUnique({
          where: { id: Number(data.rideId) },
          select: { id: true, status: true, driverId: true }
        });

        // الرحلة أُسندت/قُبلت بالفعل (سباق مع قبول السائق) → تجاهل المهلة بلا أي عقوبة
        // (عدّاد متأخر/عرض أُعيد إرساله، وليس مهلة فعلية).
        if (timeoutRide && (timeoutRide.status !== 'CONFIRMED' || timeoutRide.driverId)) {
          socket.emit('rideOfferTimeout', { rideId: data.rideId });
          return;
        }

        // مهلة فعلية: السائق لم يرد والرحلة ما زالت معلقة → تقييد دقيقتين
        // لإتاحة الفرصة للسائقين الباقين لاستلام الرحلة.
        const proposedBannedUntil = new Date(Date.now() + 120000); // 2 minutes
        const bannedUntil = await getMergedBanUntil(driverId, proposedBannedUntil);
        await prisma.comDriver.update({
          where: { id: driverId },
          data: { currentRideId: null, bannedUntil, isBusy: false }
        });
        invalidateDriverScheduleCache(driverId);
        scheduleAutoUnban(driverId, 120000);
        socket.emit('driverStatusUpdate', {
          currentRideId: null,
          bannedUntil: bannedUntil.toISOString(),
          rideAccepted: null
        });

        // Add to rejected rides to avoid re-offering (temporary)
        if (!global.rejectedRides.has(data.rideId)) {
          global.rejectedRides.set(data.rideId, new Set());
        }
        global.rejectedRides.get(data.rideId).add(driverId);

        // Set timeout to remove rejection after 30 seconds
        const timeoutMs = 30000; // 30 seconds
        setTimeout(() => {
          if (global.rejectedRides.has(data.rideId)) {
            global.rejectedRides.get(data.rideId).delete(driverId);
            if (global.rejectedRides.get(data.rideId).size === 0) {
              global.rejectedRides.delete(data.rideId);
            }
          }
        }, timeoutMs);

        // Clear active offer (خريطة محلية + قفل Redis الموزّع بالـ token + سجل العرض) — انتهت مهلة العرض
        global.activeOffers.delete(data.rideId);
        const timeoutOfferToken = global.activeOfferTokens?.get(data.rideId);
        if (timeoutOfferToken) {
          global.activeOfferTokens.delete(data.rideId);
          offerLocks.releaseOffer(data.rideId, driverId, timeoutOfferToken).catch(() => {});
        } else {
          offerLocks.releaseOffer(data.rideId, driverId).catch(() => {});
        }
        offerLocks.removeOfferRecord(data.rideId).catch(() => {});

        // Clear pickup proximity sent
        const proximityKey = `${data.rideId}_${driverId}`;
        if (global.pickupProximitySent.has(proximityKey)) {
          global.pickupProximitySent.delete(proximityKey);
          // (removed verbose log)
          // original: console.log(`Cleared pickup proximity for timed out ride ${data.rideId}, driver ${driverId}`);
        }
        if (global.scheduledLateWarnings?.has?.(proximityKey)) {
          global.scheduledLateWarnings.delete(proximityKey);
        }
        if (global.scheduledLateReassignments?.has?.(data.rideId)) {
          global.scheduledLateReassignments.delete(data.rideId);
        }

        // Send timeout event to stop the sound and clear offer
        socket.emit('rideOfferTimeout', {
          rideId: data.rideId
        });

        // Try to reassign to another driver
        setTimeout(() => reassignRide(data.rideId), 1000);
      } catch (error) {
        console.error('Error resetting driver status after timeout:', error);
      }
    });

    // Booking updates functionality
    socket.on('joinBooking', async (data) => {
      if (!data?.bookingId) return;
      const authorized = await canAccessBooking(data.bookingId, socket);
      if (!authorized) {
        // (removed verbose log)
        // original: console.log(`Unauthorized booking join attempt for booking ${data.bookingId}`);
        socket.emit('error', { type: 'unauthorized_booking', message: 'Not allowed to join this booking' });
        return;
      }
      socket.join(`booking_${data.bookingId}`);
      // (removed verbose log)
      // original: console.log(`User joined booking updates for booking ${data.bookingId}`);
    });

    socket.on('disconnect', () => {
      // Remove from connected drivers
      for (const [driverId, driverData] of connectedDrivers.entries()) {
        if (driverData.socketId === socket.id) {
          connectedDrivers.delete(driverId);
          // (removed verbose log)
          // original: console.log(`Driver ${driverId} disconnected`);
          // (removed verbose log)
          // original: console.log(`Connected drivers now: ${Array.from(connectedDrivers.keys()).join(', ')}`);

          // حفظ فوري لآخر موقع في MySQL فقط — دون إزالة الموقع من Redis/الذاكرة
          // حتى يبقى سائق الخلفية مؤهلاً للتوزيع (موقعه يتحدّث عبر مهمة الخلفية)،
          // بينما يتكفّل حاصد السائقين الخاملين بإطفاء من توقف موقعه فعلاً.
          liveLocations.flushDriverLocation(driverId, { force: true }).catch(() => {});

          const clearedRideIds = [];
          if (global.activeOffers?.size) {
            for (const [rideId, activeDriverId] of global.activeOffers.entries()) {
              if (activeDriverId === driverId) {
                global.activeOffers.delete(rideId);
                const disconnectOfferToken = global.activeOfferTokens?.get(rideId);
                if (disconnectOfferToken) {
                  global.activeOfferTokens.delete(rideId);
                  offerLocks.releaseOffer(rideId, activeDriverId, disconnectOfferToken).catch(() => {});
                } else {
                  offerLocks.releaseOffer(rideId, activeDriverId).catch(() => {});
                }
                offerLocks.removeOfferRecord(rideId).catch(() => {});
                clearedRideIds.push(rideId);
              }
            }
          }

          if (clearedRideIds.length) {
            // (removed verbose log)
          // original: console.log(`Cleared active offers for disconnected driver ${driverId}: ${clearedRideIds.join(', ')}`);
            clearedRideIds.forEach((rideId) => {
              setTimeout(() => reassignRide(rideId), 1000);
            });
          }

          // Clear any pending phase-2 proposal for this driver.
          for (const [proposalRideId, pending] of global.proposalPending?.entries?.() || []) {
            if (pending?.driverId === driverId) {
              if (pending.timeoutId) clearTimeout(pending.timeoutId);
              global.proposalPending.delete(proposalRideId);
              setTimeout(async () => {
                const freshRide = await loadRideForProposal(proposalRideId);
                if (freshRide) processRelaxedProposal(freshRide).catch(() => {});
              }, 1000);
            }
          }

          // Clear any pending chain offer for this driver.
          for (const [chainRideId, pending] of global.chainPending?.entries?.() || []) {
            if (pending?.driverId === driverId) {
              if (pending.timeoutId) clearTimeout(pending.timeoutId);
              global.chainPending.delete(chainRideId);
              setTimeout(async () => {
                const freshRide = await loadRideForProposal(chainRideId);
                if (freshRide) processChainOffer(freshRide).catch(() => {});
              }, 1000);
            }
          }

          try {
          const warningKeys = Array.from(scheduledLateWarnings.keys());
          warningKeys.forEach((key) => {
            if (key.endsWith(`_${driverId}`)) {
              scheduledLateWarnings.delete(key);
            }
          });
          const reassignmentKeys = Array.from(scheduledLateReassignments.keys());
          reassignmentKeys.forEach((rideId) => {
            const reassignment = scheduledLateReassignments.get(rideId);
            if (reassignment?.driverId === driverId) {
              scheduledLateReassignments.delete(rideId);
            }
          });
        } catch (error) {
          console.error('Error clearing scheduled late warnings on disconnect:', error);
        }

          // إطفاء السائق غير الحي (لا اتصال سوكيت ولا موقع حديث) يتم عبر
          // الحاصد الدوري reapStaleOnlineDrivers المُسجَّل أسفل.
          break;
        }
      }
    });
  });

  // Make io available globally for the robot
  // =========================================================================
  // حاصد السائقين الخاملين: يطفئ isOnline للسائقين غير المتصلين بالسوكيت
  // وغير المُحدِّثين لموقعهم خلال نافذة الحداثة — يمنع بقاء سائق مقتول
  // تطبيقه "متاحاً" بينما يبقي سائق الخلفية (موقعه يتدفق عبر REST) متاحاً.
  // =========================================================================
  async function reapStaleOnlineDrivers() {
    try {
      const onlineDrivers = await prisma.comDriver.findMany({
        where: { isOnline: true, isActive: true, currentRideId: null, isBusy: false },
        select: { id: true },
      });

      for (const row of onlineDrivers) {
        const driverId = Number(row.id);
        if (!Number.isFinite(driverId) || driverId <= 0) continue;

        // متصل بالسوكيت → حي
        if (connectedDrivers.has(driverId)) continue;

        // موقع حديث (ذاكرة/Redis) → حي عبر مهمة الخلفية
        let hasFreshLocation = false;
        try {
          const live = await liveLocations.getLiveLocation(driverId);
          hasFreshLocation = Boolean(live);
        } catch {}

        if (hasFreshLocation) continue;

        try {
          await prisma.comDriver.update({
            where: { id: driverId },
            data: { isOnline: false },
          });
          io.to(`driver_${driverId}`).emit('driverStatusUpdate', {
            isOnline: false,
            currentRideId: null,
            isBusy: false,
            timestamp: Date.now(),
          });
        } catch (error) {
          console.error(`Error flipping stale driver ${driverId} offline:`, error);
        }
      }
    } catch (error) {
      console.error('Error reaping stale online drivers:', error);
    }
  }

  global.io = io;

  server.listen(PORT, async (err) => {
    if (err) throw err;
    console.log(`> Ready on http://localhost:${PORT}`);

    try {
      await ensureDriverScheduleTables(prisma);
      console.log('Driver schedule tables are ready');
    } catch (scheduleError) {
      console.error('Failed to ensure driver schedule tables:', scheduleError);
    }

    // Start driver status monitor
    driverStatusMonitor.start();

    // Check for existing new rides on server start
    if (process.env.DISABLE_AUTO_DISPATCHER !== '1') {
      setTimeout(() => {
        if (global.checkForNewRides) {
          global.checkForNewRides();
        }
      }, 2000); // Wait 2 seconds for database connection

      // Check for new rides every 3 seconds
      setInterval(() => {
        if (global.checkForNewRides) {
          global.checkForNewRides();
        }
      }, 3000);
    } else {
      console.log('[Dispatch] DISABLE_AUTO_DISPATCHER=1 — periodic auto-dispatch disabled (test mode)');
    }

    // Check ongoing rides distances every 30 seconds
    setInterval(() => {
      if (global.checkOngoingRidesDistances) {
        global.checkOngoingRidesDistances();
      }
    }, 30000);

    // إطفاء السائقين الخاملين (لا اتصال سوكيت ولا موقع حديث) كل دقيقة
    setInterval(() => {
      reapStaleOnlineDrivers().catch(() => {});
    }, 60000);

    // ===== Ride Reminders ====
    async function checkRideReminders() {
      try {
        const now = new Date();
        const windowStart = new Date(now.getTime() + 14 * 60 * 1000);
        const windowEnd = new Date(now.getTime() + 16 * 60 * 1000);

        const rides = await prisma.ride.findMany({
          where: {
            status: 'CONFIRMED',
            scheduled: true,
            pickupTime: { gte: windowStart, lte: windowEnd },
          },
          select: { id: true, pickupTime: true, userId: true, explanation: true },
        });

        for (const ride of rides) {
          try {
            if (ride.explanation?.includes('[REMINDED]')) continue;

            const user = await prisma.user.findUnique({
              where: { id: ride.userId },
              select: { phone: true, language: true },
            });
            if (!user?.phone) continue;

            const pickupTime = new Date(ride.pickupTime);
            const timeStr = pickupTime.toLocaleTimeString('da-DK', { hour: '2-digit', minute: '2-digit' });
            const msg = waRideReminder(normalizeLang(user.language), ride.id, timeStr);

            sendWAText(user.phone, msg).catch(() => {});

            await prisma.ride.update({
              where: { id: ride.id },
              data: { explanation: `[REMINDED] ${ride.explanation || ''}` },
            });

            // (removed verbose log)
            // original: console.log(`[Reminder] Sent to booking #${ride.id}`);
          } catch (e) {
            console.error(`[Reminder] Error for ride #${ride.id}:`, e);
          }
        }
      } catch (e) {
        // (removed verbose log)
        // original: console.error('[Reminder] Check failed:', e);
      }
    }

    // Check ride reminders every 45 seconds
    setInterval(checkRideReminders, 45000);

    // =========================================================================
    // عامل التسوية المالية (Transactional Outbox): يعالج مهمات RideSettlement
    // المستحقة كل 30 ثانية. المهام دائمة في MySQL — يعمل هنا في كل نسخة
    // خادم، والمطالبة الذرية لكل مهمة تمنع المعالجة المزدوجة، والاستعادة
    // بعد إعادة التشغيل تلقائية.
    // =========================================================================
    const settlementSweep = () => {
      settlePendingSettlements()
        .then((summary) => {
          if (summary.processed > 0) {
            console.log(`[Settlement] sweep: ${summary.processed} processed, ${summary.succeeded} paid, ${summary.failed} failed`);
          }
        })
        .catch((err) => console.error('[Settlement] sweep error:', err?.message || err));
    };
    global.settleRideSettlements = settlementSweep;
    setInterval(settlementSweep, 30000);
    settlementSweep(); // معالجة فورية عند الإقلاع (استعادة مهام سابقة)

    // Check scheduled ride late warnings every 20 seconds
    setInterval(() => {
      if (global.checkScheduledLateWarnings) {
        global.checkScheduledLateWarnings();
      }
    }, 20000);

    // Check shift violations: فحص فوري عند الإقلاع (لا تفقد مخالفات أثناء توقف الخادم)
    // ثم كل 5 دقائق لإنفاذ مهلة الساعة بدقة بدلاً من تأخير يصل لساعة كاملة.
    checkShiftViolations();
    setInterval(() => {
      checkShiftViolations();
    }, 5 * 60 * 1000);
  });

  // ===========================================================================
  // الإغلاق الآمن: حفظ آخر المواقع الحية في MySQL قبل إنهاء العملية
  // حتى لا نفقد آخر موقع مهم عند إعادة تشغيل الخادم.
  // ===========================================================================
  function safeKeysEqual(a, b) {
    const crypto = require('crypto');
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) {
      // إخفاء فرق الطول: قارن هاش الطولين بزمن ثابت
      const hash = (buf) => crypto.createHash('sha256').update(buf).digest();
      return crypto.timingSafeEqual(hash(bufA), hash(bufB));
    }
    return crypto.timingSafeEqual(bufA, bufB);
  }
  let shuttingDown = false;
  async function shutdownFlush(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Shutdown] ${signal} received — flushing live locations to MySQL...`);
    try {
      const timeout = setTimeout(() => process.exit(1), 15000);
      const flushed = await liveLocations.flushAllDrivers();
      clearTimeout(timeout);
      console.log(`[Shutdown] Flushed ${flushed} live locations.`);
      process.exit(0);
    } catch (error) {
      console.error('[Shutdown] Flush failed:', error.message);
      process.exit(1);
    }
  }
  process.on('SIGINT', () => shutdownFlush('SIGINT'));
  process.on('SIGTERM', () => shutdownFlush('SIGTERM'));
});
