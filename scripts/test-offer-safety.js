// =============================================================================
// test-offer-safety.js — اختبارات أمان أقفال العروض عبر نسختين من الخادم
// -----------------------------------------------------------------------------
// يعمل ضد نسختين مستقلتين (PORT_A=3100 و PORT_B=3101) تشتركان في نفس
// قاعدة الاختبار وRedis، مع OFFER_LOCK_TTL_MS=6000 وDISABLE_AUTO_DISPATCHER=1.
//
// المراحل (عبر الوسيط argv):
//   node scripts/test-offer-safety.js phase1   (Redis يعمل: TTL/تحرير متأخر/قبول لحظي/رحلات مجدولة)
//   node scripts/test-offer-safety.js phase2   (Redis متوقف: fail-closed + استمرار التتبع)
//   node scripts/test-offer-safety.js phase3   (بعد عودة Redis: استعادة الإرسال)
// =============================================================================

const DB_URL = process.env.LOAD_TEST_DB_URL;
const SECRET = process.env.LOAD_TEST_SECRET;
const PORT_A = process.env.PORT_A || '3100';
const PORT_B = process.env.PORT_B || '3101';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6390';
const BASE_A = `http://localhost:${PORT_A}`;
const BASE_B = `http://localhost:${PORT_B}`;
const PHASE = process.argv[2] || 'phase1';

if (!DB_URL || !SECRET) {
  console.error('خطأ: يجب ضبط LOAD_TEST_DB_URL و LOAD_TEST_SECRET');
  process.exit(1);
}

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const Redis = require('ioredis');
const { io } = require('socket.io-client');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const ADMIN_EMAIL = 'lt_offer_admin@test.local';
const RIDER_EMAIL = 'lt_offer_rider@test.local';
const DRIVER_ID = 900601;
const DRIVER2_ID = 900602;
const DRIVER_PLATE = 'LTOFFER1';
const DRIVER2_PLATE = 'LTOFFER2';

async function setup() {
  const hash = bcrypt.hashSync('test1234', 4);
  await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: { role: 'DISPATCHER', hashedPassword: hash },
    create: { email: ADMIN_EMAIL, hashedPassword: hash, firstName: 'Offer', lastName: 'Admin', phone: '31000001', address: 'Testvej 1', role: 'DISPATCHER' }
  });
  await prisma.user.upsert({
    where: { email: RIDER_EMAIL },
    update: {},
    create: { email: RIDER_EMAIL, hashedPassword: hash, firstName: 'Offer', lastName: 'Rider', phone: '31000002', address: 'Testvej 1', role: 'USER' }
  });
  const company = await prisma.partnerCompany.findFirst();
  const vt = await prisma.vehicleType.findFirst();
  for (const [did, plate] of [[DRIVER_ID, DRIVER_PLATE], [DRIVER2_ID, DRIVER2_PLATE]]) {
    await prisma.comVehicles.deleteMany({ where: { regNumber: plate } });
    await prisma.comVehicles.create({
      data: { comId: company.id, regNumber: plate, make: 'OfferTest', model: 'Sim', vehicleType: 'SEDAN5', year: 2024, color: 'gray', status: 1, lastLat: 55.6761, lastLon: 12.5683, lastLocationUpdate: new Date() }
    });
    await prisma.comDriver.upsert({
      where: { id: did },
      update: { isActive: true, isOnline: false, isBusy: false, currentRideId: null, car: plate },
      create: { id: did, comId: company.id, cpr: `000000-${did}`, drFname: 'Offer', drLname: `Driver${did}`, sex: 'MALE', drAddress: 'Testvej 1', drPhone: `3100${did}`, licenceNr: `LIC${did}`, drCard: `CARD${did}`, drUsername: `lt_offer_driver_${did}`, drPass: 'unused', car: plate, isActive: true, isOnline: false, isBusy: false }
    });
  }
  return { rider: await prisma.user.findUnique({ where: { email: RIDER_EMAIL } }), vehicleTypeId: vt.id };
}

async function createRide(riderId, vehicleTypeId, { scheduled = false, pickupTime, index }) {
  return prisma.ride.create({
    data: {
      userId: riderId,
      riderName: `Offer Rider ${index}`,
      passengers: 1,
      pickupAddress: `Pickup ${index}, Copenhagen`,
      dropoffAddress: `Dropoff ${index}, Copenhagen`,
      startLatLon: { lat: 55.6761, lon: 12.5683 },
      endLatLon: { lat: 55.6861, lon: 12.5783 },
      scheduled,
      pickupTime,
      price: 150 + index,
      status: 'CONFIRMED',
      explanation: 'Offer safety test',
      paymentMethod: 'cash',
      paymentStatus: 'UNPAID',
      vehicleTypeId,
      durationMin: 30
    }
  });
}

function adminToken() {
  return prisma.user.findUnique({ where: { email: ADMIN_EMAIL }, select: { id: true } })
    .then((a) => jwt.sign({ id: a.id, email: ADMIN_EMAIL, name: 'Offer Admin', role: 'DISPATCHER', type: 'user' }, SECRET, { algorithm: 'HS256' }));
}

async function adminDispatch(base, rideId, driverIdOrMode) {
  const token = await adminToken();
  const res = await fetch(`${base}/api/admin/bookings/dispatch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `session=${token}` },
    body: JSON.stringify(typeof driverIdOrMode === 'string' ? { id: rideId, mode: driverIdOrMode } : { id: rideId, mode: 'manual', driverId: driverIdOrMode })
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

function connectDriver(driverId, base) {
  const token = jwt.sign({ driverId, type: 'driver', id: driverId }, SECRET, { algorithm: 'HS256' });
  const socket = io(base, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 10000 });
  const offers = [];
  socket.on('rideOffer', (p) => offers.push(p.rideId));
  return { socket, offers, token };
}

// الرفض عبر الحدث الحقيقي الذي يستخدمه تطبيق السائق (rejectRide)
// — يؤدي لحظر مؤقت للسائق، لذا نمسح الحظر من قاعدة الاختبار بعده.
function driverReject(conn, rideId, driverId) {
  conn.socket.emit('rejectRide', { rideId, driverId });
  return sleep(400);
}

async function clearDriverBan(driverId) {
  await prisma.comDriver.update({ where: { id: driverId }, data: { bannedUntil: null } });
}

function connectCustomer(riderId, base) {
  const token = jwt.sign({ id: riderId, type: 'user' }, SECRET, { algorithm: 'HS256' });
  const socket = io(base, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 10000 });
  const updates = [];
  socket.on('driverInfoUpdate', (p) => updates.push(p));
  return { socket, updates, token };
}

async function waitForSocket(socket) {
  if (socket.connected) return;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('socket timeout')), 10000);
    socket.once('connect', () => { clearTimeout(t); resolve(); });
    socket.once('connect_error', (e) => { clearTimeout(t); reject(new Error(e.message)); });
  });
}

async function cleanup() {
  const ids = (await prisma.ride.findMany({ where: { riderName: { startsWith: 'Offer Rider' } }, select: { id: true } })).map((r) => r.id);
  for (const model of ['invoice', 'ridePayment', 'rideReview', 'rideRating', 'cancellation']) {
    try { await prisma[model].deleteMany({ where: { rideId: { in: ids } } }); } catch {}
  }
  try { await prisma.ride.deleteMany({ where: { id: { in: ids } } }); } catch {}
  await prisma.comDriver.updateMany({ where: { id: { in: [DRIVER_ID, DRIVER2_ID] } }, data: { currentRideId: null, isBusy: false, isOnline: false, rideAccepted: 0 } });
  try { await prisma.user.deleteMany({ where: { email: { in: [ADMIN_EMAIL, RIDER_EMAIL] } } }); } catch {}
  try { await prisma.comDriver.deleteMany({ where: { id: { in: [DRIVER_ID, DRIVER2_ID] } } }); } catch {}
  for (const p of [DRIVER_PLATE, DRIVER2_PLATE]) {
    try { await prisma.comVehicles.deleteMany({ where: { regNumber: p } }); } catch {}
  }
}

async function phase1() {
  console.log(`=== Phase 1 (Redis يعمل): TTL / تحرير متأخر / قبول لحظي / رحلات مجدولة ===`);
  const { rider, vehicleTypeId } = await setup();

  // السائق متصل بالنسختين معاً (مثل جهازين/جلستين)
  const connA = connectDriver(DRIVER_ID, BASE_A);
  const connB = connectDriver(DRIVER_ID, BASE_B);
  await Promise.all([waitForSocket(connA.socket), waitForSocket(connB.socket)]);
  connA.socket.emit('join', { driverId: DRIVER_ID, vehicleTypeId: 1, location: { lat: 55.6761, lng: 12.5683 } });
  connB.socket.emit('join', { driverId: DRIVER_ID, vehicleTypeId: 1, location: { lat: 55.6761, lng: 12.5683 } });
  await sleep(800);
  connA.socket.emit('updateLocation', { driverId: DRIVER_ID, location: { lat: 55.6765, lng: 12.569 } }, () => {});
  await sleep(500);

  const redis = new Redis(REDIS_URL);
  const lockValue = (rideId) => redis.get(`offerl:ride:${rideId}`);

  // ---------------- S1: انتهاء TTL ثم عرض جديد ----------------
  console.log('\n--- S1: انتهاء TTL القفل ثم عرض جديد لنفس السائق والرحلة ---');
  const r1 = await createRide(rider.id, vehicleTypeId, { scheduled: false, pickupTime: new Date(), index: 1 });
  const d1 = await adminDispatch(BASE_A, r1.id, DRIVER_ID);
  const s1First = d1.status === 200 && d1.body.ok;
  record('S1a إرسال العرض الأول', s1First, `HTTP ${d1.status}`);
  const lockBefore = await lockValue(r1.id);
  record('S1b القفل موجود في Redis', lockBefore != null, lockBefore ? `token=${JSON.parse(lockBefore).t.slice(0, 8)}...` : 'لا قفل');

  console.log('  انتظار انتهاء TTL (6 ثوانٍ)...');
  await sleep(7000);
  const d2 = await adminDispatch(BASE_B, r1.id, DRIVER_ID);
  record('S1c عرض جديد بعد انتهاء TTL', d2.status === 200 && d2.body.ok, `HTTP ${d2.status}`);
  const lockAfter = await lockValue(r1.id);
  const newToken = lockAfter ? JSON.parse(lockAfter).t : null;
  record('S1d قفل جديد مختلف عن القديم', newToken !== JSON.parse(lockBefore).t, newToken ? `token=${newToken.slice(0, 8)}...` : 'لا قفل');

  // تنظيف عرض S1: إلغاء الرحلة ثم انتظار انتهاء TTL (لا رفض حتى لا يُحظر السائق)
  await prisma.ride.updateMany({ where: { id: r1.id }, data: { status: 'CANCELED' } });
  console.log('  انتظار انتهاء TTL لقفل S1...');
  await sleep(7000);

  // ---------------- S2: تحرير متأخر من العرض القديم ----------------
  console.log('\n--- S2: حدث تحرير قديم لا يمس القفل الجديد (عبر نسختين) ---');
  const r2 = await createRide(rider.id, vehicleTypeId, { scheduled: false, pickupTime: new Date(), index: 2 });
  const oldDispatch = await adminDispatch(BASE_A, r2.id, DRIVER_ID);
  record('S2a عرض قديم من النسخة A', oldDispatch.status === 200, `HTTP ${oldDispatch.status}`);
  const oldLock = JSON.parse(await lockValue(r2.id));
  console.log('  انتظار انتهاء TTL...');
  await sleep(7000);
  const newDispatch = await adminDispatch(BASE_B, r2.id, DRIVER_ID);
  record('S2b عرض جديد من النسخة B بعد TTL', newDispatch.status === 200, `HTTP ${newDispatch.status}`);

  // رفض العرض القديم متأخراً عبر جلسة السائق على النسخة A (الـ token القديم عندها)
  await driverReject(connA, r2.id, DRIVER_ID);
  await clearDriverBan(DRIVER_ID);
  await sleep(800);
  const lockAfterOldReject = await lockValue(r2.id);
  record('S2c رفض قديم متأخر لم يمس القفل الجديد', lockAfterOldReject != null && JSON.parse(lockAfterOldReject).t !== oldLock.t, `القفل ما زال بـ token جديد`);

  const thirdDispatch = await adminDispatch(BASE_A, r2.id, DRIVER_ID);
  record('S2d محاولة عرض ثالثة تُرفض (القفل الجديد ما زال قائماً)', thirdDispatch.status === 409, `HTTP ${thirdDispatch.status} — ${thirdDispatch.body.error || ''}`);

  // الرفض الصحيح عبر النسخة المالكة للـ token الحالي (B) → يحرر القفل
  await driverReject(connB, r2.id, DRIVER_ID);
  await clearDriverBan(DRIVER_ID);
  await sleep(800);
  const lockAfterCorrectReject = await lockValue(r2.id);
  record('S2e الرفض الصحيح (token الجديد) يحرر القفل', lockAfterCorrectReject == null, 'لا قفل ✓');
  await prisma.ride.updateMany({ where: { id: r2.id }, data: { status: 'CANCELED' } });

  // ---------------- S3: قبول في آخر لحظة (قبل TTL) ----------------
  console.log('\n--- S3: قبول السائق في آخر لحظة عبر النسخة الأخرى ---');
  const r3 = await createRide(rider.id, vehicleTypeId, { scheduled: false, pickupTime: new Date(), index: 3 });
  const d3 = await adminDispatch(BASE_A, r3.id, DRIVER_ID);
  record('S3a عرض من النسخة A', d3.status === 200, `HTTP ${d3.status}`);
  const customer = connectCustomer(rider.id, BASE_A);
  await waitForSocket(customer.socket);
  customer.socket.emit('joinBooking', { bookingId: r3.id });
  await sleep(500);
  console.log('  قبول عند TTL-1 ثانية...');
  await sleep(5000);
  const acceptT0 = Date.now();
  connB.socket.emit('acceptRide', { rideId: r3.id });
  // انتظار تأكيد القبول عبر وصول لقطة تتبع للعميل
  const deadline = Date.now() + 8000;
  while (customer.updates.length === 0 && Date.now() < deadline) await sleep(50);
  const gotSnapshot = customer.updates.length > 0;
  const snapshotLatencyMs = gotSnapshot ? Date.now() - acceptT0 : null;
  const rideAfter = await prisma.ride.findUnique({ where: { id: r3.id }, select: { driverId: true, status: true } });
  const driverAfter = await prisma.comDriver.findUnique({ where: { id: DRIVER_ID }, select: { currentRideId: true } });
  record(
    'S3b قبول لحظي ناجح + لقطة تتبع للعميل',
    gotSnapshot && rideAfter.driverId === DRIVER_ID && rideAfter.status === 'DISPATCHED' && driverAfter.currentRideId === r3.id,
    `ride=${rideAfter.status} driver=${rideAfter.driverId} snapshot=${gotSnapshot ? `وصل خلال ${snapshotLatencyMs}ms ✓` : 'لم يصل'}`
  );
  const lockAfterAccept = await lockValue(r3.id);
  record('S3c القفل حُرر بعد القبول (لا قفل متبقٍ)', lockAfterAccept == null, 'لا قفل ✓');
  customer.socket.disconnect();

  // إنهاء رحلة S3 لتحرير السائق
  for (const st of ['PICKED_UP', 'COMPLETED']) {
    await fetch(`${BASE_A}/api/driver/rides/${r3.id}/status`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${connA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: st })
    });
    await sleep(400);
  }

  // ---------------- S5: حماية الرحلات المجدولة ----------------
  console.log('\n--- S5: حماية الإسناد اليدوي للرحلات المجدولة ---');
  const in6h = new Date(Date.now() + 6 * 3600 * 1000);
  const in10h = new Date(Date.now() + 10 * 3600 * 1000);
  const sch1 = await createRide(rider.id, vehicleTypeId, { scheduled: true, pickupTime: in6h, index: 101 });
  const sch2 = await createRide(rider.id, vehicleTypeId, { scheduled: true, pickupTime: in6h, index: 102 }); // نفس الوقت
  const sch3 = await createRide(rider.id, vehicleTypeId, { scheduled: true, pickupTime: in10h, index: 103 });
  const sch4 = await createRide(rider.id, vehicleTypeId, { scheduled: true, pickupTime: new Date(Date.now() + 8 * 3600 * 1000), index: 104 });

  const s5a = await adminDispatch(BASE_A, sch1.id, DRIVER_ID);
  record('S5a إسناد مجدول أول', s5a.status === 200 && s5a.body.ok, `HTTP ${s5a.status}`);

  const s5b = await adminDispatch(BASE_B, sch2.id, DRIVER_ID);
  record('S5b تعارض زمني لنفس السائق يُرفض', s5b.status === 409 && /conflict/i.test(s5b.body.error || ''), `HTTP ${s5b.status} — ${s5b.body.error || ''}`);

  // إسنادان متزامنان لنفس الرحلة المجدولة من نسختين (لسائقين مختلفين)
  const s5cRes = await Promise.all([
    adminDispatch(BASE_A, sch4.id, DRIVER_ID),
    adminDispatch(BASE_B, sch4.id, DRIVER2_ID)
  ]);
  const okCount = s5cRes.filter((r) => r.status === 200 && r.body.ok).length;
  const conflictCount = s5cRes.filter((r) => r.status === 409).length;
  const sch4After = await prisma.ride.findUnique({ where: { id: sch4.id }, select: { driverId: true, status: true } });
  record('S5c إسنادان متزامنان لنفس الرحلة المجدولة → واحد فقط', okCount === 1 && conflictCount === 1 && sch4After.driverId != null, `ok=${okCount} 409=${conflictCount} الفائز=${sch4After.driverId}`);

  const s5d = await adminDispatch(BASE_A, sch3.id, DRIVER_ID);
  record('S5d حجز مستقبلي غير متعارض يُقبل (امتلاك عدة حجوزات)', s5d.status === 200 && s5d.body.ok, `HTTP ${s5d.status}`);

  const s5e = await adminDispatch(BASE_A, sch1.id, DRIVER2_ID);
  record('S5e إعادة إسناد لسائق آخر تُرفض (فك الإسناد أولاً)', s5e.status === 409 && /already assigned/i.test(s5e.body.error || ''), `HTTP ${s5e.status} — ${s5e.body.error || ''}`);

  connA.socket.disconnect();
  connB.socket.disconnect();
  redis.disconnect();
  await cleanup();
  await prisma.$disconnect();

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n=== Phase 1: ${results.length - failed}/${results.length} ناجحة ===`);
  process.exit(failed === 0 ? 0 : 1);
}

async function phase2() {
  console.log('=== Phase 2 (Redis متوقف): fail-closed + استمرار التتبع ===');
  const { rider, vehicleTypeId } = await setup();

  // الرحلة النشطة تُنشأ قبل اتصال السائق حتى يلتقط currentRideId عند join
  const activeRide = await prisma.ride.create({
    data: {
      userId: rider.id,
      riderName: 'Offer Rider 201',
      passengers: 1,
      pickupAddress: 'Active, Copenhagen',
      dropoffAddress: 'Drop, Copenhagen',
      startLatLon: { lat: 55.6761, lon: 12.5683 },
      endLatLon: { lat: 55.6861, lon: 12.5783 },
      scheduled: false,
      pickupTime: new Date(),
      price: 200,
      status: 'ONGOING',
      explanation: 'Offer safety active ride',
      paymentMethod: 'cash',
      paymentStatus: 'UNPAID',
      vehicleTypeId,
      driverId: DRIVER_ID,
      car: DRIVER_PLATE
    }
  });
  await prisma.comDriver.update({ where: { id: DRIVER_ID }, data: { currentRideId: activeRide.id, isBusy: true } });

  const connA = connectDriver(DRIVER_ID, BASE_A);
  await waitForSocket(connA.socket);
  connA.socket.emit('join', { driverId: DRIVER_ID, vehicleTypeId: 1, location: { lat: 55.6761, lng: 12.5683 } });
  await sleep(1200);

  const customer = connectCustomer(rider.id, BASE_A);
  await waitForSocket(customer.socket);
  customer.socket.emit('joinBooking', { bookingId: activeRide.id });
  await sleep(800);

  // تتبع نشط أثناء انقطاع Redis
  connA.socket.emit('updateLocation', { driverId: DRIVER_ID, location: { lat: 55.677, lng: 12.5695 } }, () => {});
  const deadline = Date.now() + 6000;
  while (customer.updates.length === 0 && Date.now() < deadline) await sleep(50);
  record('P2a التتبع المباشر مستمر أثناء انقطاع Redis', customer.updates.length > 0, `تحديثات العميل: ${customer.updates.length}`);

  // إنهاء الرحلة النشطة (يعمل أثناء الانقطاع — قاعدة البيانات مصدرها مستقل)
  for (const st of ['PICKED_UP', 'COMPLETED']) {
    await fetch(`${BASE_A}/api/driver/rides/${activeRide.id}/status`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${connA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: st })
    });
    await sleep(500);
  }
  const driverFree = await prisma.comDriver.findUnique({ where: { id: DRIVER_ID }, select: { isBusy: true, currentRideId: true } });
  record('P2a2 إنهاء الرحلة النشطة أثناء الانقطاع', !driverFree.isBusy && driverFree.currentRideId === null, `isBusy=${driverFree.isBusy}`);

  // إنشاء عروض جديدة يجب أن يُرفض (fail-closed)
  const r = await createRide(rider.id, vehicleTypeId, { scheduled: false, pickupTime: new Date(), index: 202 });
  const manual = await adminDispatch(BASE_A, r.id, DRIVER_ID);
  record('P2b إرسال يدوي أثناء الانقطاع → 503 (fail-closed)', manual.status === 503, `HTTP ${manual.status} — ${manual.body.error || ''}`);

  const auto = await adminDispatch(BASE_A, r.id, 'auto');
  record('P2c توزيع تلقائي أثناء الانقطاع → لا عروض جديدة', auto.status !== 200, `HTTP ${auto.status} — ${auto.body.error || auto.body.message || ''}`);

  await prisma.ride.deleteMany({ where: { id: r.id } });
  customer.socket.disconnect();
  connA.socket.disconnect();
  await cleanup();
  await prisma.$disconnect();

  const failed = results.filter((x) => !x.pass).length;
  console.log(`\n=== Phase 2: ${results.length - failed}/${results.length} ناجحة ===`);
  process.exit(failed === 0 ? 0 : 1);
}

async function phase3() {
  console.log('=== Phase 3 (بعد عودة Redis): استعادة إرسال العروض ===');
  const { rider, vehicleTypeId } = await setup();
  const connA = connectDriver(DRIVER_ID, BASE_A);
  await waitForSocket(connA.socket);
  connA.socket.emit('join', { driverId: DRIVER_ID, vehicleTypeId: 1, location: { lat: 55.6761, lng: 12.5683 } });
  await sleep(800);

  const r = await createRide(rider.id, vehicleTypeId, { scheduled: false, pickupTime: new Date(), index: 301 });
  const d = await adminDispatch(BASE_A, r.id, DRIVER_ID);
  record('P3 إرسال عرض بعد عودة Redis', d.status === 200 && d.body.ok, `HTTP ${d.status}`);

  await prisma.ride.updateMany({ where: { id: r.id }, data: { status: 'CANCELED' } });
  connA.socket.disconnect();
  await cleanup();
  await prisma.$disconnect();

  const failed = results.filter((x) => !x.pass).length;
  console.log(`\n=== Phase 3: ${results.length - failed}/${results.length} ناجحة ===`);
  process.exit(failed === 0 ? 0 : 1);
}

const phases = { phase1, phase2, phase3 };
phases[PHASE]().catch(async (err) => {
  console.error('فشل:', err);
  try { await cleanup(); } catch {}
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
