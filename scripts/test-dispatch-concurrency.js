// =============================================================================
// test-dispatch-concurrency.js — اختبارات التزامن على توزيع الرحلات
// -----------------------------------------------------------------------------
// يختبر عبر المسارات الحقيقية (HTTP + Socket.IO):
//   T1  إسنادان يدويان متزامنان لنفس السائق → واحد فقط ينجح
//   T2  عرض واحد فقط يصل للسائق
//   T3  القبول لا يسمح برحلة ثانية نشطة
//   T4  إسناد يدوي لسائق مشغول → رفض
//   T5  توزيعان تلقائيان متزامنان → عرض واحد فقط
//   T6  سباق قبول (Socket مقابل REST) → قبول واحد فقط
//   T7  زمن وصول أول لقطة تتبع للعميل بعد القبول
//
// البيئة المطلوبة: قاعدة اختبار منفصلة + خادم اختبار + Redis اختباري.
// =============================================================================

const DB_URL = process.env.LOAD_TEST_DB_URL;
const BASE = process.env.LOAD_TEST_URL || 'http://localhost:3100';
const SECRET = process.env.LOAD_TEST_SECRET;
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6390';

if (!DB_URL || !SECRET) {
  console.error('خطأ: يجب ضبط LOAD_TEST_DB_URL و LOAD_TEST_SECRET');
  process.exit(1);
}

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { io } = require('socket.io-client');
const { PrismaClient } = require('@prisma/client');
const Redis = require('ioredis');
const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
const redisClient = new Redis(REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 1 });
redisClient.on('error', () => {});

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const ADMIN_EMAIL = 'lt_dispatch_conc@test.local';
const ADMIN_PASS = 'test1234';
const DRIVER_ID = 900501;
const USER_EMAIL = 'lt_conc_rider@test.local';

async function setup() {
  const passHash = bcrypt.hashSync(ADMIN_PASS, 4);
  await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: { role: 'DISPATCHER', hashedPassword: passHash },
    create: {
      email: ADMIN_EMAIL,
      hashedPassword: passHash,
      firstName: 'Conc',
      lastName: 'Admin',
      phone: '30000001',
      address: 'Testvej 1',
      role: 'DISPATCHER'
    }
  });

  await prisma.user.upsert({
    where: { email: USER_EMAIL },
    update: {},
    create: {
      email: USER_EMAIL,
      hashedPassword: passHash,
      firstName: 'Conc',
      lastName: 'Rider',
      phone: '30000002',
      address: 'Testvej 1',
      role: 'USER'
    }
  });

  const company = await prisma.partnerCompany.findFirst();
  const vehicleType = await prisma.vehicleType.findFirst();

  await prisma.comVehicles.deleteMany({ where: { regNumber: 'LTCONC01' } });
  await prisma.comVehicles.create({
    data: {
      comId: company.id,
      regNumber: 'LTCONC01',
      make: 'ConcTest',
      model: 'Sim',
      vehicleType: 'SEDAN5',
      year: 2024,
      color: 'gray',
      status: 1,
      lastLat: 55.6761,
      lastLon: 12.5683,
      lastLocationUpdate: new Date()
    }
  });

  await prisma.comDriver.upsert({
    where: { id: DRIVER_ID },
    update: { isActive: true, isOnline: false, isBusy: false, currentRideId: null },
    create: {
      id: DRIVER_ID,
      comId: company.id,
      cpr: '000000-9999',
      drFname: 'Conc',
      drLname: 'Driver',
      sex: 'MALE',
      drAddress: 'Testvej 1',
      drPhone: '30000003',
      licenceNr: 'LICCONC',
      drCard: 'CARDCONC',
      drUsername: 'lt_conc_driver',
      drPass: 'unused',
      car: 'LTCONC01',
      isActive: true,
      isOnline: false,
      isBusy: false
    }
  });

  return { vehicleTypeId: vehicleType.id };
}

async function createConfirmedRide(userId, vehicleTypeId, index) {
  return prisma.ride.create({
    data: {
      userId,
      riderName: `Conc Rider ${index}`,
      passengers: 1,
      pickupAddress: `Pickup ${index}, Copenhagen`,
      dropoffAddress: `Dropoff ${index}, Copenhagen`,
      startLatLon: { lat: 55.6761 + index * 0.001, lon: 12.5683 },
      endLatLon: { lat: 55.6861, lon: 12.5783 },
      scheduled: false,
      pickupTime: new Date(),
      price: 150 + index,
      status: 'CONFIRMED',
      explanation: 'Concurrency test',
      paymentMethod: 'cash',
      paymentStatus: 'UNPAID',
      vehicleTypeId
    }
  });
}

function adminCookie() {
  const token = jwt.sign(
    { id: 1, email: ADMIN_EMAIL, name: 'Conc Admin', role: 'DISPATCHER', type: 'user' },
    SECRET,
    { algorithm: 'HS256' }
  );
  return token;
}

async function adminDispatch(rideId, driverIdOrMode) {
  const cookie = adminCookie();
  // fetch user id of the admin from DB (id may not be 1 — refresh)
  const admin = await prisma.user.findUnique({ where: { email: ADMIN_EMAIL }, select: { id: true } });
  const token = jwt.sign(
    { id: admin.id, email: ADMIN_EMAIL, name: 'Conc Admin', role: 'DISPATCHER', type: 'user' },
    SECRET,
    { algorithm: 'HS256' }
  );
  const res = await fetch(`${BASE}/api/admin/bookings/dispatch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `session=${token}`
    },
    body: JSON.stringify(
      typeof driverIdOrMode === 'string'
        ? { id: rideId, mode: driverIdOrMode }
        : { id: rideId, mode: 'manual', driverId: driverIdOrMode }
    )
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function cleanup() {
  // حذف بالترتيب الصحيح: السجلات التابعة ثم الرحلات ثم المستخدمين
  const rideIds = (await prisma.ride.findMany({ where: { riderName: { startsWith: 'Conc Rider' } }, select: { id: true } })).map((r) => r.id);
  if (rideIds.length) {
    for (const model of ['invoice', 'ridePayment', 'rideReview', 'rideRating', 'cancellation']) {
      try {
        await prisma[model].deleteMany({ where: { rideId: { in: rideIds } } });
      } catch {}
    }
  }
  try { await prisma.ride.deleteMany({ where: { id: { in: rideIds } } }); } catch {}
  await prisma.comDriver.updateMany({
    where: { id: DRIVER_ID },
    data: { currentRideId: null, isBusy: false, isOnline: false, rideAccepted: 0 }
  });
  try { await prisma.user.deleteMany({ where: { email: { in: [ADMIN_EMAIL, USER_EMAIL] } } }); } catch {}
  try { await prisma.comDriver.deleteMany({ where: { id: DRIVER_ID } }); } catch {}
  try { await prisma.comVehicles.deleteMany({ where: { regNumber: 'LTCONC01' } }); } catch {}
}

async function main() {
  console.log('=== إعداد بيانات الاختبار ===');
  const { vehicleTypeId } = await setup();
  const rider = await prisma.user.findUnique({ where: { email: USER_EMAIL } });

  // ---------------------------------------------------------------------------
  // T1 + T2 + T3: إسنادان يدويان متزامنان + عرض واحد + قبول
  // ---------------------------------------------------------------------------
  console.log('\n=== T1/T2/T3: إسنادان يدويان متزامنان لنفس السائق ===');
  const rideA = await createConfirmedRide(rider.id, vehicleTypeId, 1);
  const rideB = await createConfirmedRide(rider.id, vehicleTypeId, 2);

  const driverToken = jwt.sign({ driverId: DRIVER_ID, type: 'driver', id: DRIVER_ID }, SECRET, { algorithm: 'HS256' });
  const socket = io(BASE, { auth: { token: driverToken }, transports: ['websocket'], reconnection: false, timeout: 10000 });

  let offersReceived = [];
  let acceptResults = [];
  socket.on('rideOffer', (payload) => offersReceived.push(payload.rideId));
  socket.on('rideAccepted', (payload) => acceptResults.push(payload.rideId));
  socket.on('rideAcceptFailed', (payload) => acceptResults.push(`FAIL:${payload.rideId}:${payload.reason}`));

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('socket timeout')), 10000);
    socket.on('connect', () => {
      clearTimeout(t);
      socket.emit('join', { driverId: DRIVER_ID, vehicleTypeId: 1, location: { lat: 55.6761, lng: 12.5683 } });
      resolve();
    });
    socket.on('connect_error', (e) => { clearTimeout(t); reject(new Error(e.message)); });
  });
  await sleep(800);
  socket.emit('updateLocation', { driverId: DRIVER_ID, location: { lat: 55.6765, lng: 12.569 } }, () => {});

  // إسنادان يدويان متزامنان (لوحة الإدارة)
  const t0 = Date.now();
  const [resA, resB] = await Promise.all([
    adminDispatch(rideA.id, DRIVER_ID),
    adminDispatch(rideB.id, DRIVER_ID)
  ]);
  const okCount = [resA, resB].filter((r) => r.status === 200 && r.body.ok).length;
  const conflictCount = [resA, resB].filter((r) => r.status === 409).length;

  record(
    'T1 إسنادان متزامنان → واحد فقط ينجح',
    okCount === 1 && conflictCount === 1,
    `ok=${okCount} 409=${conflictCount} (${resA.status}/${resB.status})`
  );

  await sleep(1500);
  record('T2 عرض واحد فقط وصل للسائق', offersReceived.length === 1, `عروض مستلمة: ${offersReceived.length}`);

  // قبول العرض الوحيد
  const offeredRideId = offersReceived[0];
  if (offeredRideId) {
    socket.emit('acceptRide', { rideId: offeredRideId });
    await sleep(2500);
    const accepted = acceptResults.includes(offeredRideId);
    const dbDriver = await prisma.comDriver.findUnique({ where: { id: DRIVER_ID }, select: { currentRideId: true, isBusy: true } });
    const otherRide = offeredRideId === rideA.id ? rideB : rideA;
    const otherDb = await prisma.ride.findUnique({ where: { id: otherRide.id }, select: { driverId: true, status: true } });
    record(
      'T3 قبول واحد فقط + لا رحلة نشطة ثانية',
      accepted && dbDriver.currentRideId === offeredRideId && otherDb.driverId === null && otherDb.status === 'CONFIRMED',
      `currentRideId=${dbDriver.currentRideId} | الرحلة الأخرى driverId=${otherDb.driverId} status=${otherDb.status}`
    );
  }

  // ---------------------------------------------------------------------------
  // T4: إسناد يدوي لسائق مشغول → رفض
  // ---------------------------------------------------------------------------
  console.log('\n=== T4: إسناد يدوي لسائق مشغول ===');
  const busyTry = await adminDispatch(otherRideIdOrNew(), DRIVER_ID);
  function otherRideIdOrNew() { return rideA.id === (offersReceived[0] || rideA.id) ? rideB.id : rideA.id; }
  record('T4 إسناد لسائق مشغول يُرفض', busyTry.status === 409, `HTTP ${busyTry.status} — ${busyTry.body.error || ''}`);

  // إنهاء الرحلة المقبولة لتحرير السائق (عبر REST حقيقي)
  const acceptedRideId = (await prisma.comDriver.findUnique({ where: { id: DRIVER_ID }, select: { currentRideId: true } })).currentRideId;
  if (acceptedRideId) {
    for (const st of ['PICKED_UP', 'COMPLETED']) {
      await fetch(`${BASE}/api/driver/rides/${acceptedRideId}/status`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: st })
      });
      await sleep(400);
    }
  }

  // ---------------------------------------------------------------------------
  // T5: توزيعان تلقائيان متزامنان (auto) → عرض واحد فقط
  // ---------------------------------------------------------------------------
  console.log('\n=== T5: توزيعان تلقائيان متزامنان ===');
  await prisma.ride.updateMany({ where: { riderName: { startsWith: 'Conc Rider' }, status: 'CONFIRMED' }, data: { status: 'CANCELED' } });
  const autoRideA = await createConfirmedRide(rider.id, vehicleTypeId, 11);
  const autoRideB = await createConfirmedRide(rider.id, vehicleTypeId, 12);
  const offersBefore = offersReceived.length;

  const [autoA, autoB] = await Promise.all([
    adminDispatch(autoRideA.id, 'auto'),
    adminDispatch(autoRideB.id, 'auto')
  ]);
  await sleep(3000);
  const newOffers = offersReceived.length - offersBefore;
  record(
    'T5 توزيعان تلقائيان متزامنان → عرض واحد فقط',
    newOffers === 1,
    `عروض جديدة: ${newOffers} | ردود HTTP: ${autoA.status}/${autoB.status}`
  );

  // تنظيف العروض المعلقة وإلغاء رحلات T5
  if (offersReceived.length > offersBefore) {
    socket.emit('rideOfferRejected', { rideId: offersReceived[offersReceived.length - 1] });
  }
  await prisma.ride.updateMany({ where: { riderName: { startsWith: 'Conc Rider' } }, data: { status: 'CANCELED' } });
  // إطلاق قفل السائق المعلق في Redis (الرفض أعلاه no-op متعمد — الرفض الحقيقي
  // يفرض حظراً دقيقتين). يبقى قفل السائق 120 ثانية بموجب التصميم؛ نحرره هنا
  // حتى تستطيع T6 إنشاء عروض جديدة بموجب القواعد الموحدة.
  try {
    await redisClient.del(`offerl:driver:${DRIVER_ID}`);
    const pendingKeys = await redisClient.keys('offerl:pend:*');
    if (pendingKeys.length) await redisClient.del(...pendingKeys);
    const rideKeys = await redisClient.keys('offerl:ride:*');
    if (rideKeys.length) await redisClient.del(...rideKeys);
  } catch (e) { /* ignore */ }
  await sleep(1000);

  // ---------------------------------------------------------------------------
  // T6: سباق القبول — Socket acceptRide مقابل REST /api/rides/[id]/accept
  // ---------------------------------------------------------------------------
  console.log('\n=== T6: سباق قبول (Socket مقابل REST) ===');
  await prisma.ride.updateMany({ where: { riderName: { startsWith: 'Conc Rider' } }, data: { status: 'CANCELED' } });
  const raceA = await createConfirmedRide(rider.id, vehicleTypeId, 21);
  const raceB = await createConfirmedRide(rider.id, vehicleTypeId, 22);

  // قواعد القبول الموحدة تتطلب سجل عرض معلق صالحاً (strictMissing):
  // ننشئ عرضين حقيقيين — عرض لكل رحلة — ثم نتسابق على القبولين.
  const dspA = await adminDispatch(raceA.id, DRIVER_ID);
  const dspB = await adminDispatch(raceB.id, DRIVER_ID);
  await sleep(500);

  const acceptViaRest = async (rideId) => {
    const res = await fetch(`${BASE}/api/rides/${rideId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${driverToken}` }
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  const beforeAcceptResults = acceptResults.length;
  socket.emit('acceptRide', { rideId: raceA.id });
  const restPromise = acceptViaRest(raceB.id);
  const restRes = await restPromise;
  await sleep(2500);

  const dbDriverAfter = await prisma.comDriver.findUnique({ where: { id: DRIVER_ID }, select: { currentRideId: true } });
  const socketAccepted = acceptResults.slice(beforeAcceptResults).includes(raceA.id);
  const socketFailed = acceptResults.slice(beforeAcceptResults).some((r) => String(r).startsWith(`FAIL:${raceA.id}`));
  const restSucceeded = restRes.status === 200;

  const winnerCount = [socketAccepted ? 1 : 0, restSucceeded ? 1 : 0].reduce((a, b) => a + b, 0);
  const oneWinner = winnerCount === 1;
  const finalRide = dbDriverAfter.currentRideId;
  const loserRide = finalRide === raceA.id ? raceB : raceA;
  const loserDb = await prisma.ride.findUnique({ where: { id: loserRide.id }, select: { driverId: true, status: true } });

  record(
    'T6 سباق القبول → قبول واحد فقط ولا رحلة نشطة ثانية',
    oneWinner && loserDb.driverId === null && loserDb.status === 'CONFIRMED',
    `عروض: ${dspA.status}/${dspB.status} | فائز: ${finalRide} (socket=${socketAccepted ? 'yes' : socketFailed ? 'failed' : 'no'} / rest=${restSucceeded ? 'ok:' + restRes.status : 'fail:' + restRes.status}) | خاسر: ${loserRide.id} driverId=${loserDb.driverId}`
  );

  // إلغاء رحلات T6 المتبقية حتى لا يتدخل التوزيع التلقائي الدوري في T7
  await prisma.ride.updateMany({ where: { riderName: { startsWith: 'Conc Rider' }, status: 'CONFIRMED' }, data: { status: 'CANCELED' } });

  // ---------------------------------------------------------------------------
  // T7: زمن وصول أول لقطة تتبع للعميل بعد القبول
  // ---------------------------------------------------------------------------
  console.log('\n=== T7: زمن أول driverInfoUpdate للعميل بعد القبول ===');
  const latencies = [];
  for (let round = 0; round < 3; round++) {
    // إلغاء أي رحلات مؤكدة متبقية (منع تدخل التوزيع الدوري)
    await prisma.ride.updateMany({ where: { riderName: { startsWith: 'Conc Rider' }, status: 'CONFIRMED' }, data: { status: 'CANCELED' } });

    // إنهاء الرحلة الحالية ثم إنشاء رحلة جديدة
    const currentId = (await prisma.comDriver.findUnique({ where: { id: DRIVER_ID }, select: { currentRideId: true } })).currentRideId;
    if (currentId) {
      for (const st of ['PICKED_UP', 'COMPLETED']) {
        await fetch(`${BASE}/api/driver/rides/${currentId}/status`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${driverToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: st })
        });
        await sleep(400);
      }
    }

    const ride = await createConfirmedRide(rider.id, vehicleTypeId, 30 + round);

    // عميل التتبع ينضم لغرفة الحجز
    const userToken = jwt.sign({ id: rider.id, type: 'user' }, SECRET, { algorithm: 'HS256' });
    const customerSocket = io(BASE, { auth: { token: userToken }, transports: ['websocket'], reconnection: false, timeout: 10000 });
    let firstUpdateAt = null;
    let firstLocation = null;
    let firstEta = null;
    customerSocket.on('driverInfoUpdate', (p) => {
      if (firstUpdateAt === null) {
        firstUpdateAt = Date.now();
        firstLocation = p.location;
        firstEta = p.eta;
      }
    });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('customer socket timeout')), 10000);
      customerSocket.on('connect', () => {
        clearTimeout(t);
        customerSocket.emit('joinBooking', { bookingId: ride.id });
        resolve();
      });
      customerSocket.on('connect_error', (e) => { clearTimeout(t); reject(new Error(e.message)); });
    });
    await sleep(500);

    // عرض يدوي ثم قبول فوري عبر الـ socket
    const dispatchRes = await adminDispatch(ride.id, DRIVER_ID);
    await sleep(400);
    socket.emit('acceptRide', { rideId: ride.id });
    const acceptT0 = Date.now();

    // انتظار أول تحديث للعميل
    const deadline = Date.now() + 10000;
    while (firstUpdateAt === null && Date.now() < deadline) {
      await sleep(50);
    }

    const latencyMs = firstUpdateAt !== null ? firstUpdateAt - acceptT0 : null;
    latencies.push(latencyMs);
    const hasValidLocation = firstLocation && Number.isFinite(firstLocation.lat) && Number.isFinite(firstLocation.lng);
    record(
      `T7 جولة ${round + 1}: أول لقطة تتبع للعميل`,
      latencyMs !== null && latencyMs >= 0 && hasValidLocation,
      `زمن=${latencyMs}ms | موقع حي=${hasValidLocation ? `(${firstLocation.lat.toFixed(4)}, ${firstLocation.lng.toFixed(4)})` : 'لا'} | ETA=${firstEta ? firstEta.timeMinutes : '-'}`
    );

    customerSocket.disconnect();
    await sleep(600);
  }

  const avgLatency = latencies.filter((l) => l !== null).length
    ? Math.round(latencies.filter((l) => l !== null).reduce((a, b) => a + b, 0) / latencies.filter((l) => l !== null).length)
    : null;
  if (avgLatency !== null) {
    console.log(`\nمتوسط زمن أول لقطة تتبع للعميل: ${avgLatency}ms`);
  }

  socket.disconnect();
  await cleanup();
  await prisma.$disconnect();

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n=== الملخص: ${results.length - failed}/${results.length} ناجحة ===`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('فشل:', err);
  try { await cleanup(); } catch {}
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
