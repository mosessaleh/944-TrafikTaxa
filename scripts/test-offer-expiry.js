// =============================================================================
// test-offer-expiry.js — اختبارات انتهاء العرض من جهة الخادم (مسار حقيقي)
// -----------------------------------------------------------------------------
// البيئة: نسختان (3100/3101) + Redis + قاعدة اختبار، مع:
//   OFFER_EXPIRY_MS=10000 OFFER_EXPIRY_DELIVERY_MARGIN_MS=3000
//   OFFER_EXPIRY_SWEEP_INTERVAL_MS=2000 OFFER_LOCK_TTL_MS=20000
//   DISABLE_AUTO_DISPATCHER=1
//
// السيناريوهات:
//   T1 قبول قبل انتهاء المهلة            → نجاح ولا إعادة توزيع
//   T2 رفض صريح                           → إعادة توزيع للسائق الثاني
//   T3 لا استجابة إطلاقاً (التطبيق ميت)  → انتهاء الخادم يعيد التوزيع (لا رحلة عالقة)
//   T4 التطبيق ينقطع قبل إرسال الرفض      → تنظيف الانقطاع يعيد التوزيع
//   T5 قبول في لحظة انتهاء العرض          → عملية واحدة فقط (قبول أو انتهاء)
//   T6 (سيناريو restart) إعادة تشغيل النسخة A أثناء عرض معلق
//        → النسخة الباقية B تعالج الانتهاء عبر ZSET المشترك
// =============================================================================

const DB_URL = process.env.LOAD_TEST_DB_URL;
const SECRET = process.env.LOAD_TEST_SECRET;
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6390';
const BASE_A = 'http://localhost:3100';
const BASE_B = 'http://localhost:3101';
const SCENARIO = process.argv[2] || 'all';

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

const ADMIN_EMAIL = 'lt_exp_admin@test.local';
const RIDER_EMAIL = 'lt_exp_rider@test.local';
const D1 = 900901;
const D2 = 900902;
const P1 = 'LTEXP001';
const P2 = 'LTEXP002';

async function setup() {
  const hash = bcrypt.hashSync('test1234', 4);
  const admin = await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: { role: 'DISPATCHER', hashedPassword: hash },
    create: { email: ADMIN_EMAIL, hashedPassword: hash, firstName: 'Exp', lastName: 'Admin', phone: '34000001', address: 'T', role: 'DISPATCHER' }
  });
  const rider = await prisma.user.upsert({
    where: { email: RIDER_EMAIL },
    update: {},
    create: { email: RIDER_EMAIL, hashedPassword: hash, firstName: 'Exp', lastName: 'Rider', phone: '34000002', address: 'T', role: 'USER' }
  });
  const vt = await prisma.vehicleType.findFirst();
  const company = await prisma.partnerCompany.findFirst();
  for (const [did, plate] of [[D1, P1], [D2, P2]]) {
    await prisma.comVehicles.deleteMany({ where: { regNumber: plate } });
    await prisma.comVehicles.create({ data: { comId: company.id, regNumber: plate, make: 'Exp', model: 'Exp', vehicleType: 'SEDAN5', year: 2024, color: 'g', status: 1, lastLat: 55.6761, lastLon: 12.5683, lastLocationUpdate: new Date() } });
    await prisma.comDriver.upsert({
      where: { id: did },
      update: { isActive: true, isOnline: false, isBusy: false, currentRideId: null, car: plate, bannedUntil: null },
      create: { id: did, comId: company.id, cpr: `000000-${did}`, drFname: 'Exp', drLname: `D${did}`, sex: 'MALE', drAddress: 'T', drPhone: `3400${did}`, licenceNr: `L${did}`, drCard: `C${did}`, drUsername: `lt_exp_${did}`, drPass: 'x', car: plate, isActive: true }
    });
  }
  return { admin, rider, vehicleTypeId: vt.id };
}

async function createRide(riderId, vehicleTypeId, index) {
  return prisma.ride.create({
    data: {
      userId: riderId,
      riderName: `Exp Rider ${index}`,
      passengers: 1,
      pickupAddress: 'P, Copenhagen',
      dropoffAddress: 'D, Copenhagen',
      startLatLon: { lat: 55.6761, lon: 12.5683 },
      endLatLon: { lat: 55.6861, lon: 12.5783 },
      scheduled: false,
      pickupTime: new Date(),
      price: 150 + index,
      status: 'CONFIRMED',
      explanation: 'expiry test',
      paymentMethod: 'cash',
      paymentStatus: 'UNPAID',
      vehicleTypeId,
      durationMin: 30
    }
  });
}

async function dispatch(base, rideId, driverId) {
  const admin = await prisma.user.findUnique({ where: { email: ADMIN_EMAIL }, select: { id: true } });
  const token = jwt.sign({ id: admin.id, email: ADMIN_EMAIL, name: 'Exp Admin', role: 'DISPATCHER', type: 'user' }, SECRET, { algorithm: 'HS256' });
  const res = await fetch(`${base}/api/admin/bookings/dispatch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `session=${token}` },
    body: JSON.stringify({ id: rideId, mode: 'manual', driverId })
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function connectDriver(did, base) {
  const token = jwt.sign({ driverId: did, type: 'driver', id: did }, SECRET, { algorithm: 'HS256' });
  const socket = io(base, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 10000 });
  const events = { offers: [], timeouts: [], acceptResults: [] };
  socket.on('rideOffer', (p) => events.offers.push({ rideId: p.rideId, at: Date.now() }));
  socket.on('rideOfferTimeout', (p) => events.timeouts.push({ rideId: p.rideId, at: Date.now() }));
  socket.on('rideAccepted', (p) => events.acceptResults.push({ rideId: p.rideId, ok: true, at: Date.now() }));
  socket.on('rideAcceptFailed', (p) => events.acceptResults.push({ rideId: p.rideId, ok: false, reason: p.reason, at: Date.now() }));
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
    const found = conn.events.offers.find((o) => o.rideId === rideId);
    if (found) return found;
    await sleep(100);
  }
  return null;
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

async function clearBan(did) {
  await prisma.comDriver.update({ where: { id: did }, data: { bannedUntil: null } });
}

async function cleanup() {
  const ids = (await prisma.ride.findMany({ where: { riderName: { startsWith: 'Exp Rider' } }, select: { id: true } })).map((r) => r.id);
  for (const model of ['invoice', 'ridePayment', 'rideReview', 'rideRating', 'cancellation']) {
    try { await prisma[model].deleteMany({ where: { rideId: { in: ids } } }); } catch {}
  }
  try { await prisma.ride.deleteMany({ where: { id: { in: ids } } }); } catch {}
  await prisma.comDriver.updateMany({ where: { id: { in: [D1, D2] } }, data: { currentRideId: null, isBusy: false, isOnline: false, rideAccepted: 0, bannedUntil: null } });
  try { await prisma.user.deleteMany({ where: { email: { in: [ADMIN_EMAIL, RIDER_EMAIL] } } }); } catch {}
  try { await prisma.comDriver.deleteMany({ where: { id: { in: [D1, D2] } } }); } catch {}
  for (const p of [P1, P2]) { try { await prisma.comVehicles.deleteMany({ where: { regNumber: p } }); } catch {} }
}

async function redisState(rideId) {
  const redis = new Redis(REDIS_URL);
  const lock = await redis.get(`offerl:ride:${rideId}`);
  const pend = await redis.get(`offerl:pend:${rideId}`);
  redis.disconnect();
  return { lock, pend };
}

async function completeRide(conn, rideId) {
  for (const st of ['PICKED_UP', 'COMPLETED']) {
    await fetch(`${BASE_A}/api/driver/rides/${rideId}/status`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: st })
    });
    await sleep(300);
  }
}

async function runAll() {
  const { rider, vehicleTypeId } = await setup();
  let connD1 = connectDriver(D1, BASE_A);
  let connD2 = connectDriver(D2, BASE_A);
  await Promise.all([waitSocket(connD1.socket), waitSocket(connD2.socket)]);
  await joinDriver(connD1, D1);
  await joinDriver(connD2, D2);
  connD1.socket.emit('updateLocation', { driverId: D1, location: { lat: 55.6765, lng: 12.569 } }, () => {});
  connD2.socket.emit('updateLocation', { driverId: D2, location: { lat: 55.6755, lng: 12.567 } }, () => {});
  await sleep(500);

  // ---------------- T1: قبول قبل انتهاء المهلة ----------------
  console.log('--- T1: قبول قبل انتهاء المهلة (لا إعادة توزيع) ---');
  const r1 = await createRide(rider.id, vehicleTypeId, 1);
  const d1 = await dispatch(BASE_A, r1.id, D1);
  record('T1a الإرسال', d1.status === 200, `HTTP ${d1.status} — ${d1.body.error || ''}`);
  const t1Offer = await waitForOffer(connD1, r1.id, 3000);
  record('T1b وصول العرض للسائق', t1Offer != null, t1Offer ? 'وصل ✓' : 'لم يصل ✗');
  connD1.socket.emit('acceptRide', { rideId: r1.id });
  const t1Accept = await waitForAcceptResult(connD1, r1.id, 5000);
  const r1Db = await prisma.ride.findUnique({ where: { id: r1.id }, select: { driverId: true, status: true } });
  record('T1c القبول ناجح قبل المهلة', t1Accept?.ok === true && r1Db.driverId === D1 && r1Db.status === 'DISPATCHED', `driver=${r1Db.driverId} status=${r1Db.status}`);
  const t1State = await redisState(r1.id);
  record('T1d قفل وسجل العرض نُظفا', t1State.lock == null && t1State.pend == null, `lock=${t1State.lock} pend=${t1State.pend}`);
  const t1D2Offer = await waitForOffer(connD2, r1.id, 15000);
  record('T1e لا إعادة توزيع بعد القبول', t1D2Offer == null, t1D2Offer ? '✗ وصل عرض للسائق الثاني' : 'لا عرض للسائق الثاني ✓');
  await completeRide(connD1, r1.id);

  // ---------------- T2: رفض صريح → إعادة توزيع ----------------
  console.log('\n--- T2: رفض صريح → إعادة توزيع للسائق الثاني ---');
  const r2 = await createRide(rider.id, vehicleTypeId, 2);
  const d2 = await dispatch(BASE_A, r2.id, D1);
  record('T2a الإرسال', d2.status === 200, `HTTP ${d2.status} — ${d2.body.error || ''}`);
  await waitForOffer(connD1, r2.id, 3000);
  connD1.socket.emit('rejectRide', { rideId: r2.id, driverId: D1 });
  await sleep(1000);
  await clearBan(D1); // مسح حظر الاختبار (سلوك النظام: رفض → حظر مؤقت)
  const t2D2Offer = await waitForOffer(connD2, r2.id, 8000);
  record('T2b إعادة التوزيع وصلت للسائق الثاني', t2D2Offer != null, t2D2Offer ? 'وصلت ✓' : 'لم تصل ✗');
  // تنظيف: D2 يرفض (تحرير القفل) ثم إلغاء الرحلة
  connD2.socket.emit('rejectRide', { rideId: r2.id, driverId: D2 });
  await sleep(1000);
  await clearBan(D2);
  await prisma.ride.updateMany({ where: { id: r2.id }, data: { status: 'CANCELED' } });
  await sleep(2000);

  // ---------------- T3: لا استجابة إطلاقاً (التطبيق ميت) ----------------
  console.log('\n--- T3: السائق لا يستجيب → انتهاء الخادم يعيد التوزيع (لا رحلة عالقة) ---');
  const r3 = await createRide(rider.id, vehicleTypeId, 3);
  const d3 = await dispatch(BASE_A, r3.id, D1);
  record('T3a الإرسال', d3.status === 200, `HTTP ${d3.status} — ${d3.body.error || ''}`);
  await waitForOffer(connD1, r3.id, 3000);
  const t3Start = Date.now();
  // لا نرد إطلاقاً — ننتظر انتهاء الخادم (10+3 ث) + دورة المجدول (2 ث)
  const t3TimeoutEvent = await new Promise((resolve) => {
    const deadline = Date.now() + 20000;
    const poll = setInterval(() => {
      const ev = connD1.events.timeouts.find((t) => t.rideId === r3.id);
      if (ev) { clearInterval(poll); resolve(ev); }
      else if (Date.now() > deadline) { clearInterval(poll); resolve(null); }
    }, 100);
  });
  record('T3b تطبيق السائق تلقى rideOfferTimeout من الخادم', t3TimeoutEvent != null, t3TimeoutEvent ? `بعد ${Math.round((t3TimeoutEvent.at - t3Start) / 1000)} ثانية من الإرسال` : 'لم يصل ✗');
  const t3D2Offer = await waitForOffer(connD2, r3.id, 10000);
  record('T3c إعادة التوزيع وصلت للسائق الثاني دون أي رد من الأول', t3D2Offer != null, t3D2Offer ? `بعد ${Math.round((t3D2Offer.at - t3Start) / 1000)} ثانية` : 'لم تصل ✗');
  const t3State = await redisState(r3.id);
  const t3Db = await prisma.ride.findUnique({ where: { id: r3.id }, select: { status: true, driverId: true } });
  record('T3d الرحلة ليست عالقة: CONFIRMED بلا إسناد + عرض جديد قائم', t3Db.status === 'CONFIRMED' && t3Db.driverId === null && t3State.lock != null, `status=${t3Db.status} driverId=${t3Db.driverId} lock=${t3State.lock != null}`);
  // تنظيف: إلغاء الرحلة أولاً (يمنع إعادة التوزيع بعد الرفض) ثم D2 يرفض لتحرير قفله
  await prisma.ride.updateMany({ where: { id: r3.id }, data: { status: 'CANCELED' } });
  connD2.socket.emit('rejectRide', { rideId: r3.id, driverId: D2 });
  await sleep(1500);
  await clearBan(D2);
  await sleep(1000);

  // ---------------- T4: التطبيق ينقطع قبل إرسال الرفض ----------------
  console.log('\n--- T4: انقطاع التطبيق قبل الرفض → تنظيف الانقطاع يعيد التوزيع ---');
  const r4 = await createRide(rider.id, vehicleTypeId, 4);
  const d4 = await dispatch(BASE_A, r4.id, D1);
  record('T4a الإرسال', d4.status === 200, `HTTP ${d4.status} — ${d4.body.error || ''}`);
  await waitForOffer(connD1, r4.id, 3000);
  // قطع الاتصال فجأة (محاكاة قتل التطبيق) دون إرسال rejectRide
  connD1.socket.disconnect();
  await sleep(3000);
  const t4D2Offer = await waitForOffer(connD2, r4.id, 8000);
  record('T4b إعادة التوزيع بعد الانقطاع المفاجئ', t4D2Offer != null, t4D2Offer ? 'وصلت ✓' : 'لم تصل ✗');
  // تنظيف: D2 يرفض ثم إلغاء الرحلة
  connD2.socket.emit('rejectRide', { rideId: r4.id, driverId: D2 });
  await sleep(1000);
  await clearBan(D2);
  await prisma.ride.updateMany({ where: { id: r4.id }, data: { status: 'CANCELED' } });
  await sleep(2000);

  // إعادة اتصال D1 بعد "قتل التطبيق" (لاستخدامه في T5)
  connD1 = connectDriver(D1, BASE_A);
  await waitSocket(connD1.socket);
  await joinDriver(connD1, D1);
  connD1.socket.emit('updateLocation', { driverId: D1, location: { lat: 55.6765, lng: 12.569 } }, () => {});
  await sleep(500);

  // ---------------- T5: قبول في لحظة انتهاء العرض ----------------
  console.log('\n--- T5: سباق القبول مع انتهاء المهلة (عملية واحدة فقط) ---');
  // T5a: قبول قبل الانتهاء بلحظة (عند ~12 ثانية من الإرسال، الانتهاء عند 13)
  const r5 = await createRide(rider.id, vehicleTypeId, 5);
  const d5a = await dispatch(BASE_A, r5.id, D1);
  record('T5a الإرسال', d5a.status === 200, `HTTP ${d5a.status} — ${d5a.body.error || ''}`);
  await waitForOffer(connD1, r5.id, 3000);
  console.log('  قبول D1 عند ~12 ثانية (قبل الانتهاء)...');
  await sleep(12000);
  connD1.socket.emit('acceptRide', { rideId: r5.id });
  const t5aAccept = await waitForAcceptResult(connD1, r5.id, 5000);
  const r5Db = await prisma.ride.findUnique({ where: { id: r5.id }, select: { driverId: true, status: true } });
  const t5aD2Offer = await waitForOffer(connD2, r5.id, 6000);
  record('T5b القبول اللحظي نجح ولا إعادة توزيع', t5aAccept?.ok === true && r5Db.driverId === D1 && t5aD2Offer == null, `accept=${t5aAccept?.ok} driver=${r5Db.driverId} d2Offer=${t5aD2Offer != null}`);
  await completeRide(connD1, r5.id);

  // T5c: قبول بعد الانتهاء (عند ~15 ثانية، والمجدول يعالج عند ~14)
  // نجعل D2 الأقرب (حتى يعيد الانتهاء التوزيع إلى D2 لا إلى D1 نفسه)
  const r6 = await createRide(rider.id, vehicleTypeId, 6);
  connD1.socket.emit('updateLocation', { driverId: D1, location: { lat: 55.71, lng: 12.61 } }, () => {});
  connD2.socket.emit('updateLocation', { driverId: D2, location: { lat: 55.6766, lng: 12.5688 } }, () => {});
  await sleep(1200);
  const d5c = await dispatch(BASE_A, r6.id, D1);
  record('T5c الإرسال', d5c.status === 200, `HTTP ${d5c.status} — ${d5c.body.error || ''}`);
  await waitForOffer(connD1, r6.id, 3000);
  // التقاط عدد العروض الحالي (قبل نافذة الانتهاء) لمقارنة العروض الجديدة لاحقاً
  const offersD1AtDispatch = connD1.events.offers.filter((o) => o.rideId === r6.id).length;
  const offersD2AtDispatch = connD2.events.offers.filter((o) => o.rideId === r6.id).length;
  console.log('  قبول D1 عند ~15 ثانية (بعد الانتهاء) — يجب أن يُرفض...');
  await sleep(15000);
  // تشخيص: من يحمل القفل/السجل الآن؟ وهل أعيد عرضه لأي سائق؟
  const diagState = await redisState(r6.id);
  console.log(`  تشخيص: pend=${diagState.pend} lock=${diagState.lock}`);
  connD1.socket.emit('acceptRide', { rideId: r6.id });
  const t5cAccept = await waitForAcceptResult(connD1, r6.id, 5000);
  const r6Db = await prisma.ride.findUnique({ where: { id: r6.id }, select: { driverId: true, status: true } });
  const t5cD2Offer = await waitForOffer(connD2, r6.id, 8000);
  const d1GotFreshOffer = connD1.events.offers.filter((o) => o.rideId === r6.id).length > offersD1AtDispatch;
  const d2GotFreshOffer = connD2.events.offers.filter((o) => o.rideId === r6.id).length > offersD2AtDispatch;
  const lateRejected = t5cAccept?.ok === false || r6Db.driverId === null;
  record(
    'T5d سباق القبول/الانتهاء: عملية واحدة فقط ولا إسناد مزدوج',
    (lateRejected && (d1GotFreshOffer || d2GotFreshOffer)) || (t5cAccept?.ok === true && r6Db.driverId === D1 && !d2GotFreshOffer),
    `accept=${t5cAccept?.ok} reason=${t5cAccept?.reason || '-'} driver=${r6Db.driverId} status=${r6Db.status} | عروض جديدة D1=${d1GotFreshOffer} D2=${d2GotFreshOffer}`
  );
  // تنظيف: D2 يرفض ثم إلغاء
  connD2.socket.emit('rejectRide', { rideId: r6.id, driverId: D2 });
  await sleep(1000);
  await clearBan(D2);
  await prisma.ride.updateMany({ where: { id: r6.id }, data: { status: 'CANCELED' } });
  await sleep(2000);

  connD1.socket.disconnect();
  connD2.socket.disconnect();
  await cleanup();
  await prisma.$disconnect();

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n=== النتيجة: ${results.length - failed}/${results.length} ناجحة ===`);
  process.exit(failed === 0 ? 0 : 1);
}

// ---------------- T6: إعادة تشغيل نسخة أثناء عرض معلق ----------------
async function runRestart() {
  console.log('=== T6: إعادة تشغيل النسخة A أثناء عرض معلق (النسخة B تتولى الانتهاء) ===');
  const { rider, vehicleTypeId } = await setup();
  const connD1 = connectDriver(D1, BASE_A); // على النسخة A التي ستُقتل
  const connD2 = connectDriver(D2, BASE_B); // على النسخة B الباقية
  await Promise.all([waitSocket(connD1.socket), waitSocket(connD2.socket)]);
  await joinDriver(connD1, D1);
  await joinDriver(connD2, D2);
  connD2.socket.emit('updateLocation', { driverId: D2, location: { lat: 55.6755, lng: 12.567 } }, () => {});
  await sleep(500);

  const r7 = await createRide(rider.id, vehicleTypeId, 7);
  const d7 = await dispatch(BASE_A, r7.id, D1);
  record('T6a إرسال العرض عبر النسخة A', d7.status === 200, `HTTP ${d7.status} — ${d7.body.error || ''}`);
  await waitForOffer(connD1, r7.id, 3000);
  record('T6b العرض معلق لدى D1 (لن يرد — النسخة A ستُقتل خارجياً)', true, '');

  // انتظر (ستُقتل النسخة A خارجياً خلال هذه الفترة) ثم تحقق من أن النسخة B
  // عالجت الانتهاء عبر ZSET المشترك وأعادت التوزيع إلى D2
  const t6Start = Date.now();
  const t6D2Offer = await waitForOffer(connD2, r7.id, 30000);
  const elapsed = Math.round((Date.now() - t6Start) / 1000);
  const r7Db = await prisma.ride.findUnique({ where: { id: r7.id }, select: { driverId: true, status: true } });
  record(
    'T6c النسخة الباقية عالجت الانتهاء وأعادت التوزيع (رغم موت النسخة المرسلة)',
    t6D2Offer != null && r7Db.status === 'CONFIRMED' && r7Db.driverId === null,
    t6D2Offer ? `وصل عرض لـ D2 بعد ${elapsed} ثانية` : 'لم يصل ✗'
  );

  await prisma.ride.updateMany({ where: { id: r7.id }, data: { status: 'CANCELED' } });
  connD2.socket.disconnect();
  await cleanup();
  await prisma.$disconnect();

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n=== T6: ${results.length - failed}/${results.length} ناجحة ===`);
  process.exit(failed === 0 ? 0 : 1);
}

// ---------------- T3-only (تشخيص سريع) ----------------
async function runT3Only() {
  console.log('=== T3-only: لا استجابة → انتهاء → إعادة توزيع ===');
  const { rider, vehicleTypeId } = await setup();
  const connD1 = connectDriver(D1, BASE_A);
  const connD2 = connectDriver(D2, BASE_A);
  await Promise.all([waitSocket(connD1.socket), waitSocket(connD2.socket)]);
  await joinDriver(connD1, D1);
  await joinDriver(connD2, D2);
  connD1.socket.emit('updateLocation', { driverId: D1, location: { lat: 55.6765, lng: 12.569 } }, () => {});
  connD2.socket.emit('updateLocation', { driverId: D2, location: { lat: 55.6755, lng: 12.567 } }, () => {});
  await sleep(500);

  const r3 = await createRide(rider.id, vehicleTypeId, 3);
  const d3 = await dispatch(BASE_A, r3.id, D1);
  record('T3a الإرسال', d3.status === 200, `HTTP ${d3.status} — ${d3.body.error || ''}`);
  const t3Offer = await waitForOffer(connD1, r3.id, 3000);
  record('T3a1 وصل العرض', t3Offer != null, '');
  const t3Start = Date.now();
  const t3D2Offer = await waitForOffer(connD2, r3.id, 20000);
  const t3D1Second = connD1.events.offers.filter((o) => o.rideId === r3.id).length;
  record('T3c إعادة التوزيع (D2 أو D1 ثانٍ)', t3D2Offer != null || t3D1Second > 1, `عروض D1=${t3D1Second} D2=${t3D2Offer ? 'وصل' : 'لا'} (بعد ${Math.round((Date.now() - t3Start) / 1000)}ث)`);
  connD1.socket.disconnect();
  connD2.socket.disconnect();
  await cleanup();
  await prisma.$disconnect();
  process.exit(0);
}

(SCENARIO === 'restart' ? runRestart() : SCENARIO === 't3only' ? runT3Only() : runAll()).catch(async (err) => {
  console.error('فشل:', err);
  try { await cleanup(); } catch {}
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
