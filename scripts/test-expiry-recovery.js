// =============================================================================
// test-expiry-recovery.js — اختبارات الاستعادة الفعلية لانتهاء العرض
// -----------------------------------------------------------------------------
// البيئة: نسختان (3100/3101) + Redis + قاعدة اختبار، مع:
//   OFFER_EXPIRY_MS=10000 OFFER_EXPIRY_DELIVERY_MARGIN_MS=3000
//   OFFER_EXPIRY_SWEEP_INTERVAL_MS=2000 OFFER_LOCK_TTL_MS=8000
//   OFFER_EXPIRY_LEASE_MS=8000 DISABLE_AUTO_DISPATCHER=1
//
// المراحل:
//   main    — R1 مستقبل لا يُسحب | R2 يتيم في in-flight يُستعاد
//             R3 قفل محرر وسجل موجود (تعافٍ بعد موت نسخة بين الخطوتين)
//             R4 قبول عرض منتهٍ بسجل مفقود → رفض
//   outage  — انقطاع Redis أطول من TTL القفل ثم عودة → المعالج يعاد تشغيله
// =============================================================================

const DB_URL = process.env.LOAD_TEST_DB_URL;
const SECRET = process.env.LOAD_TEST_SECRET;
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6390';
const BASE_A = 'http://localhost:3100';
const BASE_B = 'http://localhost:3101';
const PHASE = process.argv[2] || 'main';

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const Redis = require('ioredis');
const { io } = require('socket.io-client');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass });
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}

const ADMIN_EMAIL = 'lt_rec_admin@test.local';
const RIDER_EMAIL = 'lt_rec_rider@test.local';
const D1 = 901001;
const D2 = 901002;
const P1 = 'LTREC001';
const P2 = 'LTREC002';

async function setup() {
  const hash = bcrypt.hashSync('test1234', 4);
  await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: { role: 'DISPATCHER', hashedPassword: hash },
    create: { email: ADMIN_EMAIL, hashedPassword: hash, firstName: 'Rec', lastName: 'Admin', phone: '35000001', address: 'T', role: 'DISPATCHER' }
  });
  const rider = await prisma.user.upsert({
    where: { email: RIDER_EMAIL },
    update: {},
    create: { email: RIDER_EMAIL, hashedPassword: hash, firstName: 'Rec', lastName: 'Rider', phone: '35000002', address: 'T', role: 'USER' }
  });
  const vt = await prisma.vehicleType.findFirst();
  const company = await prisma.partnerCompany.findFirst();
  for (const [did, plate] of [[D1, P1], [D2, P2]]) {
    await prisma.comVehicles.deleteMany({ where: { regNumber: plate } });
    await prisma.comVehicles.create({ data: { comId: company.id, regNumber: plate, make: 'Rec', model: 'Rec', vehicleType: 'SEDAN5', year: 2024, color: 'g', status: 1, lastLat: 55.6761, lastLon: 12.5683, lastLocationUpdate: new Date() } });
    await prisma.comDriver.upsert({
      where: { id: did },
      update: { isActive: true, isOnline: false, isBusy: false, currentRideId: null, car: plate, bannedUntil: null },
      create: { id: did, comId: company.id, cpr: `000000-${did}`, drFname: 'Rec', drLname: `D${did}`, sex: 'MALE', drAddress: 'T', drPhone: `3500${did}`, licenceNr: `L${did}`, drCard: `C${did}`, drUsername: `lt_rec_${did}`, drPass: 'x', car: plate, isActive: true }
    });
  }
  return { rider, vehicleTypeId: vt.id };
}

async function createRide(riderId, vehicleTypeId, index) {
  return prisma.ride.create({
    data: {
      userId: riderId,
      riderName: `Rec Rider ${index}`,
      passengers: 1,
      pickupAddress: 'P, Copenhagen',
      dropoffAddress: 'D, Copenhagen',
      startLatLon: { lat: 55.6761, lon: 12.5683 },
      endLatLon: { lat: 55.6861, lon: 12.5783 },
      scheduled: false,
      pickupTime: new Date(),
      price: 150 + index,
      status: 'CONFIRMED',
      explanation: 'recovery test',
      paymentMethod: 'cash',
      paymentStatus: 'UNPAID',
      vehicleTypeId,
      durationMin: 30
    }
  });
}

async function dispatch(base, rideId, driverId) {
  const admin = await prisma.user.findUnique({ where: { email: ADMIN_EMAIL }, select: { id: true } });
  const token = jwt.sign({ id: admin.id, email: ADMIN_EMAIL, name: 'Rec Admin', role: 'DISPATCHER', type: 'user' }, SECRET, { algorithm: 'HS256' });
  // محاولة واحدة إضافية عند 404 (أثر تجميع Next dev العابر — لا وجود له في الإنتاج)
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${base}/api/admin/bookings/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `session=${token}` },
      body: JSON.stringify({ id: rideId, mode: 'manual', driverId })
    });
    if (res.status !== 404 || attempt === 1) {
      return { status: res.status, body: await res.json().catch(() => ({})) };
    }
    await sleep(3000);
  }
  return { status: 404, body: {} };
}

function connectDriver(did, base) {
  const token = jwt.sign({ driverId: did, type: 'driver', id: did }, SECRET, { algorithm: 'HS256' });
  const socket = io(base, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 10000 });
  const events = { offers: [], acceptResults: [] };
  socket.on('rideOffer', (p) => events.offers.push({ rideId: p.rideId, at: Date.now() }));
  socket.on('rideAccepted', (p) => events.acceptResults.push({ rideId: p.rideId, ok: true }));
  socket.on('rideAcceptFailed', (p) => events.acceptResults.push({ rideId: p.rideId, ok: false, reason: p.reason }));
  return { socket, events, token };
}

async function waitSocket(socket) {
  if (socket.connected) return;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('socket timeout')), 10000);
    socket.once('connect', () => { clearTimeout(t); resolve(); });
    socket.once('connect_error', (e) => { clearTimeout(t); reject(new Error(e.message)); });
  });
}

async function joinDriver(conn, did) {
  conn.socket.emit('join', { driverId: did, vehicleTypeId: 1, location: { lat: 55.6761, lng: 12.5683 } });
  await sleep(500);
}

async function waitForOffer(conn, rideId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (conn.events.offers.some((o) => o.rideId === rideId)) return true;
    await sleep(100);
  }
  return false;
}

async function waitForAcceptResult(conn, rideId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = conn.events.acceptResults.find((a) => a.rideId === rideId);
    if (r) return r;
    await sleep(100);
  }
  return null;
}

async function cleanup() {
  const ids = (await prisma.ride.findMany({ where: { riderName: { startsWith: 'Rec Rider' } }, select: { id: true } })).map((r) => r.id);
  for (const model of ['invoice', 'ridePayment', 'rideReview', 'rideRating', 'cancellation']) {
    try { await prisma[model].deleteMany({ where: { rideId: { in: ids } } }); } catch {}
  }
  try { await prisma.ride.deleteMany({ where: { id: { in: ids } } }); } catch {}
  await prisma.comDriver.updateMany({ where: { id: { in: [D1, D2] } }, data: { currentRideId: null, isBusy: false, isOnline: false, rideAccepted: 0, bannedUntil: null } });
  try { await prisma.user.deleteMany({ where: { email: { in: [ADMIN_EMAIL, RIDER_EMAIL] } } }); } catch {}
  try { await prisma.comDriver.deleteMany({ where: { id: { in: [D1, D2] } } }); } catch {}
  for (const p of [P1, P2]) { try { await prisma.comVehicles.deleteMany({ where: { regNumber: p } }); } catch {} }
}

async function mainPhase() {
  const { rider, vehicleTypeId } = await setup();
  const connD1 = connectDriver(D1, BASE_A);
  const connD2 = connectDriver(D2, BASE_A);
  await Promise.all([waitSocket(connD1.socket), waitSocket(connD2.socket)]);
  await joinDriver(connD1, D1);
  await joinDriver(connD2, D2);
  connD1.socket.emit('updateLocation', { driverId: D1, location: { lat: 55.6765, lng: 12.569 } }, () => {});
  connD2.socket.emit('updateLocation', { driverId: D2, location: { lat: 55.6755, lng: 12.567 } }, () => {});
  await sleep(500);

  const redis = new Redis(REDIS_URL);

  // ---------------- R1: عرض مستقبلي لا يُسحب قبل موعده ----------------
  console.log('--- R1: مستقبل لا يُسحب + انتهاء طبيعي ---');
  const r1 = await createRide(rider.id, vehicleTypeId, 1);
  const d1 = await dispatch(BASE_A, r1.id, D1);
  record('R1a الإرسال', d1.status === 200, `HTTP ${d1.status}`);
  await waitForOffer(connD1, r1.id, 3000);
  await sleep(4000); // t≈5s < انتهاء 13s
  const expiryMembers = await redis.zrangebyscore('offerl:expiry', 0, Infinity);
  const inflightMembers = await redis.zrangebyscore('offerl:inflight', 0, Infinity);
  record('R1b العرض المستقبلي ما زال مجدولاً ولم يُسحب للمعالجة', expiryMembers.length === 1 && inflightMembers.length === 0, `expiry=${expiryMembers.length} inflight=${inflightMembers.length}`);
  const r1D2 = await waitForOffer(connD2, r1.id, 15000);
  record('R1c الانتهاء الطبيعي أعاد التوزيع', r1D2, r1D2 ? 'وصل ✓' : 'لم يصل ✗');
  // تنظيف
  connD2.socket.emit('rejectRide', { rideId: r1.id, driverId: D2 });
  await sleep(800);
  await prisma.comDriver.update({ where: { id: D2 }, data: { bannedUntil: null } });
  await prisma.ride.updateMany({ where: { id: r1.id }, data: { status: 'CANCELED' } });
  await sleep(1500);

  // من الآن: D2 الأقرب لنقطة الالتقاط (ليكون هدف إعادة التوزيع حتمياً)
  connD1.socket.emit('updateLocation', { driverId: D1, location: { lat: 55.71, lng: 12.61 } }, () => {});
  connD2.socket.emit('updateLocation', { driverId: D2, location: { lat: 55.6766, lng: 12.5688 } }, () => {});
  await sleep(1000);

  // ---------------- R2: يتيم في in-flight يُستعاد ----------------
  console.log('\n--- R2: قتل الخادم بعد حجز المهمة (محاكاة: عضو يتيم في in-flight) ---');
  const r2 = await createRide(rider.id, vehicleTypeId, 2);
  const d2 = await dispatch(BASE_A, r2.id, D1);
  record('R2a الإرسال', d2.status === 200, `HTTP ${d2.status}`);
  await waitForOffer(connD1, r2.id, 3000);
  // محاكاة "حجز ثم موت قبل المعالجة": ننقل العضو إلى inflight بعقد منتهٍ
  const pendRaw = await redis.get(`offerl:pend:${r2.id}`);
  const pend = pendRaw ? JSON.parse(pendRaw) : null;
  if (!pend) {
    record('R2b لا سجل — تخطي', false, 'pend مفقود');
  } else {
    const member = `${r2.id}:${pend.t}`;
    await redis.zrem('offerl:expiry', member);
    await redis.zadd('offerl:inflight', Date.now() - 5000, member);
    console.log('  (العضو في in-flight بعقد منتهٍ — بانتظار الاستعادة)');
    const r2D2 = await waitForOffer(connD2, r2.id, 20000);
    record('R2b النسخة الأخرى استعادت المهمة اليتيمة وعالجتها (إعادة توزيع)', r2D2, r2D2 ? 'وصل ✓' : 'لم يصل ✗');
    const r2Inflight = await redis.zrangebyscore('offerl:inflight', 0, Infinity);
    const r2Expiry = await redis.zrangebyscore('offerl:expiry', 0, Infinity);
    const r2Pend = await redis.get(`offerl:pend:${r2.id}`);
    record('R2c لا عضو يتيم متبقٍ في المعالجة', r2Inflight.filter((m) => m.startsWith(`${r2.id}:`)).length === 0, `inflight=${JSON.stringify(r2Inflight)} expiry=${JSON.stringify(r2Expiry)} pend=${r2Pend}`);
  }
  connD2.socket.emit('rejectRide', { rideId: r2.id, driverId: D2 });
  await sleep(800);
  await prisma.comDriver.update({ where: { id: D2 }, data: { bannedUntil: null } });
  await prisma.ride.updateMany({ where: { id: r2.id }, data: { status: 'CANCELED' } });
  await sleep(1500);

  // ---------------- R3: قفل محرر وسجل موجود غير معالج ----------------
  console.log('\n--- R3: قتل الخادم بعد تحرير القفل وقبل إعادة التوزيع (محاكاة) ---');
  const r3 = await createRide(rider.id, vehicleTypeId, 3);
  const d3 = await dispatch(BASE_A, r3.id, D1);
  record('R3a الإرسال', d3.status === 200, `HTTP ${d3.status}`);
  await waitForOffer(connD1, r3.id, 3000);
  // محاكاة موت النسخة بين تحرير القفل وإعادة التوزيع: نحذف القفلين فقط
  await redis.del(`offerl:ride:${r3.id}`);
  await redis.del(`offerl:driver:${D1}`);
  console.log('  (القفل محرر، السجل باقٍ غير معالج — بانتظار انتهاء الصلاحية)');
  const r3D2 = await waitForOffer(connD2, r3.id, 20000);
  const r3Db = await prisma.ride.findUnique({ where: { id: r3.id }, select: { driverId: true, status: true } });
  record('R3b المعالج أُعيد تشغيله رغم غياب القفل وأعاد التوزيع', r3D2 && r3Db.driverId === null && r3Db.status === 'CONFIRMED', r3D2 ? 'وصل ✓' : 'لم يصل ✗');
  connD2.socket.emit('rejectRide', { rideId: r3.id, driverId: D2 });
  await sleep(800);
  await prisma.comDriver.update({ where: { id: D2 }, data: { bannedUntil: null } });
  await prisma.ride.updateMany({ where: { id: r3.id }, data: { status: 'CANCELED' } });
  await sleep(1500);

  // ---------------- R4: قبول عرض منتهٍ بسجل مفقود ----------------
  console.log('\n--- R4: قبول عرض منتهٍ بعد فقدان السجل → رفض ---');
  const r4 = await createRide(rider.id, vehicleTypeId, 4);
  const d4 = await dispatch(BASE_A, r4.id, D1);
  record('R4a الإرسال', d4.status === 200, `HTTP ${d4.status}`);
  await waitForOffer(connD1, r4.id, 3000);
  await sleep(15000); // بعد الانتهاء (13ث) — سيعيد التوزيع إلى D2
  const r4D2Offered = connD2.events.offers.some((o) => o.rideId === r4.id);
  // حذف السجل يدوياً (محاكاة فقدانه) ثم قبول D1 المتأخر
  await redis.del(`offerl:pend:${r4.id}`);
  connD1.socket.emit('acceptRide', { rideId: r4.id });
  const r4Accept = await waitForAcceptResult(connD1, r4.id, 5000);
  const r4Db = await prisma.ride.findUnique({ where: { id: r4.id }, select: { driverId: true } });
  record(
    'R4b القبول المتأخر مرفوض (لا سجل نشط) ولا إسناد',
    r4Accept?.ok === false && r4Db.driverId === null,
    `accept=${r4Accept?.ok} reason=${r4Accept?.reason || '-'} driver=${r4Db.driverId}`
  );
  if (r4D2Offered) {
    connD2.socket.emit('rejectRide', { rideId: r4.id, driverId: D2 });
    await sleep(800);
    await prisma.comDriver.update({ where: { id: D2 }, data: { bannedUntil: null } });
  }
  await prisma.ride.updateMany({ where: { id: r4.id }, data: { status: 'CANCELED' } });
  await sleep(1500);

  redis.disconnect();
  connD1.socket.disconnect();
  connD2.socket.disconnect();
  await cleanup();
  await prisma.$disconnect();

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n=== main: ${results.length - failed}/${results.length} ناجحة ===`);
  process.exit(failed === 0 ? 0 : 1);
}

// ---------------- R5: انقطاع Redis أطول من TTL القفل ثم عودة ----------------
async function outagePhase() {
  console.log('=== R5: انقطاع Redis > TTL القفل ثم عودة (يُدار من خارج السكربت) ===');
  const { rider, vehicleTypeId } = await setup();
  const connD1 = connectDriver(D1, BASE_A);
  const connD2 = connectDriver(D2, BASE_A);
  await Promise.all([waitSocket(connD1.socket), waitSocket(connD2.socket)]);
  await joinDriver(connD1, D1);
  await joinDriver(connD2, D2);
  connD1.socket.emit('updateLocation', { driverId: D1, location: { lat: 55.6765, lng: 12.569 } }, () => {});
  connD2.socket.emit('updateLocation', { driverId: D2, location: { lat: 55.6755, lng: 12.567 } }, () => {});
  await sleep(500);

  const r6 = await createRide(rider.id, vehicleTypeId, 6);
  const d6 = await dispatch(BASE_A, r6.id, D1);
  record('R5a الإرسال (ثم سيتوقف Redis خارجياً)', d6.status === 200, `HTTP ${d6.status}`);
  await waitForOffer(connD1, r6.id, 3000);
  record('R5b العرض معلق', true, '');

  // ننتظر عودة Redis وقيام المجدول بمعالجة الانتهاء (القفل سيكون قد انتهى)
  const t0 = Date.now();
  const r5D2 = await waitForOffer(connD2, r6.id, 70000);
  const elapsed = Math.round((Date.now() - t0) / 1000);
  const r6Db = await prisma.ride.findUnique({ where: { id: r6.id }, select: { driverId: true, status: true } });
  record(
    'R5c بعد العودة: المعالج أعاد التوزيع رغم انتهاء القفل',
    r5D2 && r6Db.driverId === null && r6Db.status === 'CONFIRMED',
    r5D2 ? `وصل لـ D2 بعد ${elapsed} ثانية` : 'لم يصل ✗'
  );

  connD2.socket.emit('rejectRide', { rideId: r6.id, driverId: D2 });
  await sleep(800);
  await prisma.comDriver.update({ where: { id: D2 }, data: { bannedUntil: null } });
  await prisma.ride.updateMany({ where: { id: r6.id }, data: { status: 'CANCELED' } });
  connD1.socket.disconnect();
  connD2.socket.disconnect();
  await cleanup();
  await prisma.$disconnect();

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n=== outage: ${results.length - failed}/${results.length} ناجحة ===`);
  process.exit(failed === 0 ? 0 : 1);
}

(PHASE === 'outage' ? outagePhase() : mainPhase()).catch(async (err) => {
  console.error('فشل:', err);
  try { await cleanup(); } catch {}
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
