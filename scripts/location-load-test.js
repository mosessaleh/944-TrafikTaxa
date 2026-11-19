// =============================================================================
// location-load-test.js — محاكاة حمل تحديثات المواقع (GPS) على الخادم
// -----------------------------------------------------------------------------
// يحاكي N سائقاً متصلاً يرسلون تحديثات مواقع كل 30 ثانية عبر نفس مسار
// Socket.IO المستخدم في التطبيقات، ويقيس: زمن معالجة الخادم (ack)، زمن
// الوصول، أخطاء، عدادات MySQL/Redis من /api/internal/perf-stats، تتبع
// العملاء (driverInfoUpdate) وعدد driverStatusUpdate.
//
// الاستخدام:
//   node scripts/location-load-test.js
//
// متغيرات البيئة:
//   LOAD_TEST_URL               عنوان الخادم (افتراضي http://localhost:3000)
//   LOAD_TEST_DRIVERS           عدد السائقين (100 / 300 / 500)
//   LOAD_TEST_SECRET            نفس AUTH_SECRET/JWT_SECRET الخاص بالخادم
//   LOAD_TEST_INTERNAL_KEY      INTERNAL_API_KEY لقراءة الإحصاءات (اختياري)
//   LOAD_TEST_DRIVER_START_ID   معرف أول سائق (افتراضي 1 — قاعدة الاختبار)
//   LOAD_TEST_USER_START_ID     معرف أول مستخدم وهمي (افتراضي 1)
//   LOAD_TEST_INTERVAL_MS       فترة تحديث GPS (افتراضي 30000)
//   LOAD_TEST_DURATION_MS       مدة الاختبار (0 = مستمر حتى Ctrl+C)
//   LOAD_TEST_VEHICLE_TYPE_ID   نوع المركبة للانضمام (افتراضي 1)
//   LOAD_TEST_RIDE_DRIVERS      عدد السائقين الذين لديهم رحلة نشطة (تحريك نحو الوجهة)
//   LOAD_TEST_CUSTOMERS         عدد عملاء التتبع (ينضمون لرحلات 1..N عبر joinBooking)
//
// ملاحظة أمان: هذا الاختبار مخصص لقاعدة بيانات اختبار منفصلة وبيئة تطوير.
// السائقون الوهميون لا يقبلون عروضاً ولا يلمسون بيانات الإنتاج.
// =============================================================================

const { io } = require('socket.io-client');
const jwt = require('jsonwebtoken');

const URL = process.env.LOAD_TEST_URL || 'http://localhost:3000';
const DRIVERS = parseInt(process.env.LOAD_TEST_DRIVERS || '100', 10);
const SECRET = process.env.LOAD_TEST_SECRET;
const INTERNAL_KEY = process.env.LOAD_TEST_INTERNAL_KEY || '';
const START_ID = parseInt(process.env.LOAD_TEST_DRIVER_START_ID || '1', 10);
const USER_START_ID = parseInt(process.env.LOAD_TEST_USER_START_ID || '1', 10);
const INTERVAL_MS = parseInt(process.env.LOAD_TEST_INTERVAL_MS || '30000', 10);
const DURATION_MS = parseInt(process.env.LOAD_TEST_DURATION_MS || '0', 10);
const VEHICLE_TYPE_ID = parseInt(process.env.LOAD_TEST_VEHICLE_TYPE_ID || '1', 10);
const RIDE_DRIVERS = parseInt(process.env.LOAD_TEST_RIDE_DRIVERS || '0', 10);
const CUSTOMERS = parseInt(process.env.LOAD_TEST_CUSTOMERS || '0', 10);
const REPORT_INTERVAL_MS = 30000;

if (!SECRET) {
  console.error('خطأ: يجب ضبط LOAD_TEST_SECRET (نفس سر التوكنات في الخادم)');
  process.exit(1);
}
if (!Number.isFinite(DRIVERS) || DRIVERS <= 0) {
  console.error('خطأ: LOAD_TEST_DRIVERS يجب أن يكون رقماً موجباً');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// الإحصاءات
// ---------------------------------------------------------------------------
const stats = {
  connected: 0,
  updatesSent: 0,
  acksReceived: 0,
  ackErrors: 0,
  latencies: [],
  errors: 0,
  disconnects: 0,
  statusUpdatesReceived: 0,
  statusUpdateDrivers: new Set(),
  customerDriverInfo: 0,
  customerEtaSamples: [],
  startedAt: Date.now(),
  firstPerf: null,
  lastPerf: null
};

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function fetchPerfStats() {
  if (!INTERNAL_KEY) return null;
  try {
    const res = await fetch(`${URL}/api/internal/perf-stats`, {
      headers: { 'x-internal-api-key': INTERNAL_KEY }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function printReport() {
  const elapsedMin = (Date.now() - stats.startedAt) / 60000;
  const sorted = [...stats.latencies].sort((a, b) => a - b);
  const avg = stats.latencies.length
    ? stats.latencies.reduce((a, b) => a + b, 0) / stats.latencies.length
    : 0;

  console.log('\n==================== تقرير لحظي ====================');
  console.log(`السائقون المتصلون: ${stats.connected}/${DRIVERS} | انقطاعات: ${stats.disconnects}`);
  console.log(`التحديثات المرسلة: ${stats.updatesSent} (${Math.round(stats.updatesSent / Math.max(elapsedMin, 0.01))} تحديث/دقيقة)`);
  console.log(`زمن معالجة الخادم: avg=${avg.toFixed(1)}ms p50=${percentile(sorted, 50).toFixed(1)}ms p95=${percentile(sorted, 95).toFixed(1)}ms p99=${percentile(sorted, 99).toFixed(1)}ms max=${(stats.latencies.length ? Math.max(...stats.latencies) : 0).toFixed(1)}ms`);
  console.log(`أخطاء ack: ${stats.ackErrors} | أخطاء عامة: ${stats.errors}`);
  console.log(`driverStatusUpdate: ${stats.statusUpdatesReceived} (وصلت لـ ${stats.statusUpdateDrivers.size} سائقاً)`);
  if (CUSTOMERS > 0) {
    const etas = stats.customerEtaSamples.filter((e) => e != null);
    const etaAvg = etas.length ? (etas.reduce((a, b) => a + b, 0) / etas.length).toFixed(1) : '-';
    console.log(`تتبع العملاء: driverInfoUpdate=${stats.customerDriverInfo} | عينات ETA=${etas.length} (متوسط ${etaAvg} دقيقة)`);
  }

  const perf = stats.lastPerf;
  if (perf?.mysql) {
    const deltaReads = stats.firstPerf ? perf.mysql.reads - stats.firstPerf.mysql.reads : perf.mysql.reads;
    const deltaWrites = stats.firstPerf ? perf.mysql.writes - stats.firstPerf.mysql.writes : perf.mysql.writes;
    const deltaMin = stats.firstPerf ? (perf.uptimeMs - stats.firstPerf.uptimeMs) / 60000 : elapsedMin;
    console.log(`MySQL (منذ بداية الاختبار): قراءات ${deltaReads} (${Math.round(deltaReads / Math.max(deltaMin, 0.01))}/دقيقة) | كتابات ${deltaWrites} (${Math.round(deltaWrites / Math.max(deltaMin, 0.01))}/دقيقة)`);
  }
  if (perf?.location) {
    console.log(`موقع الخادم: avg=${perf.location.avgProcessingMs}ms max=${perf.location.maxProcessingMs}ms errors=${perf.location.errors}`);
  }
  if (perf?.liveLocations) {
    console.log(`LiveLocations: ${perf.liveLocations.liveCount} حياً | redisHealthy=${perf.liveLocations.redisHealthy} | redisWrites=${perf.liveLocations.redisWrites} | redisErrors=${perf.liveLocations.redisErrors} | mysqlLocationWrites=${perf.liveLocations.mysqlLocationWrites} | forcedFlushes=${perf.liveLocations.forcedFlushes} | sweeperRuns=${perf.liveLocations.sweeperRuns} | updatesAccepted=${perf.liveLocations.updatesAccepted}`);
  }
  if (perf?.memory) {
    console.log(`ذاكرة الخادم: rss=${perf.memory.rssMB}MB heapUsed=${perf.memory.heapUsedMB}MB`);
  }
  console.log('====================================================\n');
}

// ---------------------------------------------------------------------------
// التوكنات
// ---------------------------------------------------------------------------
function signDriverToken(driverId) {
  return jwt.sign({ driverId, type: 'driver', id: driverId }, SECRET, { algorithm: 'HS256' });
}
function signUserToken(userId) {
  return jwt.sign({ id: userId, type: 'user' }, SECRET, { algorithm: 'HS256' });
}

// ---------------------------------------------------------------------------
// السائقون الوهميون
// ---------------------------------------------------------------------------
function createFakeDriver(driverId, index) {
  return new Promise((resolve) => {
    const socket = io(URL, {
      auth: { token: signDriverToken(driverId) },
      transports: ['websocket'],
      reconnection: false,
      timeout: 10000
    });

    let joined = false;
    let tickTimer = null;
    let lat = 55.6761 + (Math.random() - 0.5) * 0.05;
    let lng = 12.5683 + (Math.random() - 0.5) * 0.05;
    const isRideDriver = index < RIDE_DRIVERS;
    // سائقو الرحلات يتحركون نحو الشمال الشرقي بمحاكاة واقعية (سرعة ~30 كم/س)
    const moveLat = isRideDriver ? 0.00085 : 0;
    const moveLng = isRideDriver ? 0.00105 : 0;

    const sendUpdate = () => {
      if (!socket.connected) return;
      // محاكاة حركة: خطوات صغيرة كل 30 ثانية
      lat += moveLat;
      lng += moveLng;
      const now = Date.now();
      stats.updatesSent += 1;
      socket.emit(
        'updateLocation',
        { driverId, location: { lat, lng } },
        (resp) => {
          if (resp?.ok) {
            stats.acksReceived += 1;
            stats.latencies.push(Date.now() - now);
            if (stats.latencies.length > 30000) stats.latencies.shift();
          } else {
            stats.ackErrors += 1;
          }
        }
      );
    };

    socket.on('connect', () => {
      socket.emit('join', { driverId, vehicleTypeId: VEHICLE_TYPE_ID, location: { lat, lng } });
    });

    socket.on('connect_error', (err) => {
      stats.errors += 1;
      if (err?.message?.includes('jwt') || err?.message?.includes('Invalid token')) {
        console.error(`[خطأ] توكن مرفوض للسائق ${driverId} — تأكد من LOAD_TEST_SECRET`);
      }
      cleanup();
      resolve();
    });

    socket.on('driverStatusUpdate', () => {
      stats.statusUpdatesReceived += 1;
      stats.statusUpdateDrivers.add(driverId);
    });

    socket.on('disconnect', () => {
      stats.disconnects += 1;
      cleanup();
    });

    const startTick = () => {
      sendUpdate();
      tickTimer = setTimeout(startTick, INTERVAL_MS);
    };

    const cleanup = () => {
      if (joined) stats.connected = Math.max(0, stats.connected - 1);
      joined = false;
      if (tickTimer) clearTimeout(tickTimer);
      if (socket.connected) socket.disconnect();
      socket.removeAllListeners();
    };

    setTimeout(() => {
      if (socket.connected && !joined) {
        joined = true;
        stats.connected += 1;
        startTick();
      } else if (!joined) {
        stats.errors += 1;
      }
      resolve();
    }, 1500);

    socket.on('rideOffer', () => {});
    socket.on('rideOfferTimeout', () => {});
    socket.on('rideCancelled', () => {});
    socket.on('scheduledOfferResult', () => {});
  });
}

// ---------------------------------------------------------------------------
// عملاء التتبع (يستقبلون driverInfoUpdate عبر نفس مسار العميل الحقيقي)
// ---------------------------------------------------------------------------
function createCustomer(index) {
  return new Promise((resolve) => {
    // رحلات الاختبار موزعة دورياً على 10 مستخدمين (user i%10 + 1)
    const userId = USER_START_ID + (index % 10);
    const bookingId = index + 1; // رحلات الاختبار 1..N
    const socket = io(URL, {
      auth: { token: signUserToken(userId) },
      transports: ['websocket'],
      reconnection: false,
      timeout: 10000
    });

    socket.on('connect', () => {
      socket.emit('joinBooking', { bookingId });
    });

    socket.on('driverInfoUpdate', (payload) => {
      stats.customerDriverInfo += 1;
      const etaMinutes = payload?.eta?.timeMinutes;
      if (typeof etaMinutes === 'number') {
        stats.customerEtaSamples.push(etaMinutes);
        if (stats.customerEtaSamples.length > 5000) stats.customerEtaSamples.shift();
      }
    });

    socket.on('connect_error', () => {
      stats.errors += 1;
      resolve();
    });
    socket.on('disconnect', () => resolve());

    setTimeout(() => resolve(), 2500);
  });
}

// ---------------------------------------------------------------------------
// التشغيل
// ---------------------------------------------------------------------------
async function main() {
  console.log(`[LoadTest] البدء: ${DRIVERS} سائقاً (منهم ${RIDE_DRIVERS} برحلة نشطة) + ${CUSTOMERS} عميل تتبع → ${URL} (تحديث كل ${INTERVAL_MS}ms)`);

  stats.firstPerf = await fetchPerfStats();

  // عملاء التتبع أولاً (ينضمون لغرف الحجوزات)
  for (let i = 0; i < CUSTOMERS; i++) {
    await createCustomer(i);
  }

  // اتصال تدريجي للسائقين (دفعات من 25 كل 200ms)
  const BATCH = 25;
  for (let i = 0; i < DRIVERS; i += BATCH) {
    const batch = Array.from({ length: Math.min(BATCH, DRIVERS - i) }, (_, j) => i + j);
    await Promise.all(batch.map((idx) => createFakeDriver(START_ID + idx, idx)));
    await new Promise((r) => setTimeout(r, 200));
  }

  console.log(`[LoadTest] اكتمل الإطلاق — ${stats.connected} سائقاً متصلاً`);

  const reportTimer = setInterval(async () => {
    stats.lastPerf = await fetchPerfStats();
    printReport();
  }, REPORT_INTERVAL_MS);

  const finish = async () => {
    clearInterval(reportTimer);
    stats.lastPerf = await fetchPerfStats();
    printReport();
    const elapsedMin = (Date.now() - stats.startedAt) / 60000;
    console.log(`\n[LoadTest] انتهى بعد ${elapsedMin.toFixed(1)} دقيقة.`);
    console.log(`إجمالي التحديثات: ${stats.updatesSent} | استقبلها الخادم: ${stats.acksReceived} | أخطاء: ${stats.ackErrors + stats.errors}`);
    console.log(`driverStatusUpdate: ${stats.statusUpdatesReceived} | driverInfoUpdate للعملاء: ${stats.customerDriverInfo}`);
    process.exit(0);
  };

  if (DURATION_MS > 0) {
    setTimeout(finish, DURATION_MS);
  } else {
    process.on('SIGINT', finish);
  }
}

main().catch((err) => {
  console.error('[LoadTest] فشل:', err);
  process.exit(1);
});
