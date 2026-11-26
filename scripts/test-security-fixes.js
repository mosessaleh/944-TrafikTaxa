// =============================================================================
// test-security-fixes.js — اختبارات تكامل أمنية وتشغيلية على الخادم
// -----------------------------------------------------------------------------
// يختبر عبر المسارات الحقيقية (HTTP + Socket.IO) ضد قاعدة بيانات وRedis
// اختباريين وخادم حقيقي:
//
//   AUTH    حماية مسارات الرحلات (قراءة/تعديل) والمصادقة والصلاحيات
//   WA      منع انتحال الهوية في حجز WhatsApp
//   DRS     drivers/[driverId]/ride — منع التلاعب بحالة السائق
//   ACC     توحيد قبول العروض بين REST وSocket (pending صارم + ذرية)
//   SOCK    توحيد مصادقة Socket.IO مع REST (jti / حساب معطل / شركة معطلة)
//   GPS     توحيد تحديث GPS مع Redis (ترتيب/تكرار/هوية)
//   EXP     انتهاء العرض → إعادة توزيع لسائق آخر (E2E)
//   REDIS   تعطل Redis أثناء عرض نشط → رفض آمن ثم عودة
//   LIFE    دورة حياة كاملة (تأكيد → توزيع → قبول → وصول → إنهاء + إلغاء)
//
// ملاحظة: لا تُرسل أي رسائل WhatsApp أو إشعارات حقيقية (بدون بيانات اعتماد).
// =============================================================================

const DB_URL = process.env.LOAD_TEST_DB_URL;
const BASE = process.env.LOAD_TEST_URL || 'http://localhost:3100';
const SECRET = process.env.LOAD_TEST_SECRET;
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6390';
const INTERNAL_KEY = process.env.INTERNAL_API_KEY || 'test-internal-api-key-for-sec-tests-123456';
const REDIS_CONTAINER = process.env.REDIS_CONTAINER || '944trafik-redis-test';

if (!DB_URL || !SECRET) {
  console.error('خطأ: يجب ضبط LOAD_TEST_DB_URL و LOAD_TEST_SECRET');
  process.exit(1);
}

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { io } = require('socket.io-client');
const { PrismaClient } = require('@prisma/client');
const Redis = require('ioredis');
const { execSync } = require('child_process');

const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
const redisClient = new Redis(REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 1 });
redisClient.on('error', () => {});

const results = [];
let failures = 0;
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  if (!pass) failures++;
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function driverJwt(driverId, extra = {}) {
  return jwt.sign({ driverId, type: 'driver', id: driverId, ...extra }, SECRET, { algorithm: 'HS256' });
}
function userCookie(userId, role = 'USER') {
  const token = jwt.sign({ id: userId, email: `u${userId}@test.local`, name: 'Test User', role, type: 'user' }, SECRET, { algorithm: 'HS256' });
  return `session=${token}`;
}
function adminCookie(adminId) {
  const token = jwt.sign({ id: adminId, email: 'lt_sec_admin@test.local', name: 'Sec Admin', role: 'DISPATCHER', type: 'user' }, SECRET, { algorithm: 'HS256' });
  return `session=${token}`;
}

async function api(method, path, { headers = {}, body, cookie } = {}) {
  const h = { 'Content-Type': 'application/json', ...headers };
  if (cookie) h.Cookie = cookie;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
}

// تسخين المسارات مسبقاً (وضع التطوير يترجم عند أول طلب — ومنع سباق الترجمة
// عند وجود نسختين تشتركان في مجلد .next نفسه)
async function warmRoutes() {
  const warmups = [
    ['GET', '/api/rides/1'],
    ['POST', '/api/rides/1/pickup', { body: {} }],
    ['POST', '/api/rides/1/deliver', { body: {} }],
    ['POST', '/api/bookings/whatsapp', { body: { userId: 1, riderName: 'x', pickupAddress: 'x', dropoffAddress: 'x', vehicleTypeId: 1, scheduled: false, pickupTime: new Date().toISOString() } }],
    ['PUT', '/api/drivers/1/ride', { body: {} }],
    ['POST', '/api/rides/1/accept', { body: {} }],
    ['GET', '/api/driver/rides/1'],
    ['POST', '/api/driver/location-update', { body: { latitude: 1, longitude: 1 } }],
    ['POST', '/api/admin/bookings/dispatch', { body: { id: 1, mode: 'manual', driverId: 1 } }],
    ['POST', '/api/admin/bookings/confirm', { body: { id: 1, dispatchNow: false } }],
    ['POST', '/api/bookings/1/cancel', { body: { reason: 'warm' } }],
    ['GET', '/api/dev/health'],
  ];
  for (const [method, path, opts = {}] of warmups) {
    try { await api(method, path, opts); } catch {}
  }
}

function connectSocket(token, base = BASE) {
  return new Promise((resolve) => {
    const s = io(base, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      timeout: 8000,
    });
    let settled = false;
    const finish = (connected) => {
      if (settled) return;
      settled = true;
      resolve({ socket: s, connected });
      if (!connected) s.close();
    };
    const timer = setTimeout(() => finish(false), 9000);
    s.on('connect', () => {
      // الخادم قد يرفض فور الاتصال (رمز ملغى/حساب معطل): انتظر لحظة
      // وتحقق من عدم انقطاع الاتصال قبل اعتباره ناجحاً.
      setTimeout(() => {
        if (!settled) {
          clearTimeout(timer);
          finish(true);
        }
      }, 700);
    });
    s.on('connect_error', () => { clearTimeout(timer); finish(false); });
    s.on('disconnect', () => {
      if (!settled) {
        clearTimeout(timer);
        finish(false);
      }
    });
  });
}

async function createRide({ userId, status = 'CONFIRMED', driverId = null, scheduled = false, openToAll = false, paymentMethod = 'cash', paymentStatus = 'UNPAID', extra = {} }) {
  return prisma.ride.create({
    data: {
      userId,
      riderName: 'Sec Rider',
      passengers: 1,
      pickupAddress: 'Testvej 1, København',
      dropoffAddress: 'Testvej 2, København',
      startLatLon: { lat: 55.6761, lon: 12.5683 },
      endLatLon: { lat: 55.6861, lon: 12.5783 },
      scheduled,
      openToAll,
      pickupTime: new Date(),
      price: 150,
      status,
      driverId,
      explanation: 'security test',
      paymentMethod,
      paymentStatus,
      vehicleTypeId: VEHICLE_TYPE_ID,
      ...extra,
    },
  });
}

function resetDriver(id) {
  return prisma.comDriver.update({
    where: { id },
    data: { currentRideId: null, isBusy: false, rideAccepted: 0, bannedUntil: null, isActive: true, isOnline: false },
  });
}

let VEHICLE_TYPE_ID = 1;
let OWNER, OTHER, ADMIN, D1, D2, D3;

async function setup() {
  const passHash = bcrypt.hashSync('test1234', 4);

  const admin = await prisma.user.upsert({
    where: { email: 'lt_sec_admin@test.local' },
    update: { role: 'DISPATCHER', hashedPassword: passHash },
    create: { email: 'lt_sec_admin@test.local', hashedPassword: passHash, firstName: 'Sec', lastName: 'Admin', phone: '30000101', address: 'Testvej 1', role: 'DISPATCHER' },
  });
  const owner = await prisma.user.upsert({
    where: { email: 'lt_sec_owner@test.local' },
    update: { emailVerified: true },
    create: { email: 'lt_sec_owner@test.local', hashedPassword: passHash, firstName: 'Sec', lastName: 'Owner', phone: '30000102', address: 'Testvej 1', role: 'USER', emailVerified: true },
  });
  const other = await prisma.user.upsert({
    where: { email: 'lt_sec_other@test.local' },
    update: {},
    create: { email: 'lt_sec_other@test.local', hashedPassword: passHash, firstName: 'Sec', lastName: 'Other', phone: '30000103', address: 'Testvej 1', role: 'USER' },
  });

  const company = await prisma.partnerCompany.findFirst();
  const vehicleType = await prisma.vehicleType.findFirst();
  VEHICLE_TYPE_ID = vehicleType.id;

  const drivers = [
    { id: 900701, car: 'LTSEC01', name: 'SecDriver1' },
    { id: 900702, car: 'LTSEC02', name: 'SecDriver2' },
    { id: 900703, car: 'LTSEC03', name: 'SecDriver3' },
  ];
  for (const d of drivers) {
    await prisma.comVehicles.deleteMany({ where: { regNumber: d.car } });
    await prisma.comVehicles.create({
      data: { comId: company.id, regNumber: d.car, make: 'SecTest', model: 'Sim', vehicleType: 'SEDAN5', year: 2024, color: 'gray', status: 1, lastLat: 55.6761, lastLon: 12.5683, lastLocationUpdate: new Date() },
    });
    await prisma.comDriver.upsert({
      where: { id: d.id },
      update: { comId: company.id, isActive: true, isOnline: false, isBusy: false, currentRideId: null, bannedUntil: null, car: d.car },
      create: { id: d.id, comId: company.id, cpr: '000000-9999', drFname: d.name, drLname: 'Test', sex: 'MALE', drAddress: 'Testvej 1', drPhone: '30000110', licenceNr: `LIC${d.id}`, drCard: `CARD${d.id}`, drUsername: `lt_sec_${d.id}`, drPass: 'unused', car: d.car, isActive: true, isOnline: false, isBusy: false },
    });
    await resetDriver(d.id);
  }

  // تنظيف رحلات الاختبار القديمة (الأبناء أولاً بسبب قيود المفاتيح الأجنبية)
  const staleSecRides = await prisma.ride.findMany({ where: { explanation: 'security test' }, select: { id: true } });
  if (staleSecRides.length) {
    const staleSecIds = staleSecRides.map((r) => r.id);
    await prisma.invoice.deleteMany({ where: { rideId: { in: staleSecIds } } });
    await prisma.priceAdjustment.deleteMany({ where: { rideId: { in: staleSecIds } } });
    await prisma.priceDispute.deleteMany({ where: { rideId: { in: staleSecIds } } });
    await prisma.rideSettlement.deleteMany({ where: { rideId: { in: staleSecIds } } });
  }
  await prisma.ride.deleteMany({ where: { explanation: 'security test' } });
  // تنظيف أي رحلات قديمة متبقية للسائقين
  await prisma.comDriver.updateMany({ where: { id: { in: drivers.map((d) => d.id) } }, data: { currentRideId: null, isBusy: false, rideAccepted: 0 } });

  OWNER = owner;
  OTHER = other;
  ADMIN = admin;
  D1 = drivers[0];
  D2 = drivers[1];
  D3 = drivers[2];
}

// =============================================================================
// 1) AUTH — حماية مسارات الرحلات
// =============================================================================
async function testAuthRoutes() {
  console.log('\n===== AUTH: حماية مسارات الرحلات =====');

  const rideOwner = await createRide({ userId: OWNER.id, status: 'CONFIRMED' });
  const rideAssigned = await createRide({ userId: OWNER.id, status: 'DISPATCHED', driverId: D1.id, extra: { car: 'LTSEC01' } });
  await prisma.comDriver.update({ where: { id: D1.id }, data: { currentRideId: rideAssigned.id, isBusy: true, rideAccepted: 1 } });
  const rideCanceled = await createRide({ userId: OWNER.id, status: 'CANCELED', driverId: D1.id });

  // A1: مجهول يقرأ رحلة → 401
  const a1 = await api('GET', `/api/rides/${rideOwner.id}`);
  record('A1 مجهول يقرأ رحلة → 401', a1.status === 401, `HTTP ${a1.status}`);

  // A2: عميل يقرأ رحلة عميل آخر → 403
  const a2 = await api('GET', `/api/rides/${rideOwner.id}`, { cookie: userCookie(OTHER.id) });
  record('A2 عميل يقرأ رحلة عميل آخر → 403', a2.status === 403, `HTTP ${a2.status}`);

  // A3: المالك يقرأ رحلته → 200 مع بياناته الكاملة
  const a3 = await api('GET', `/api/rides/${rideOwner.id}`, { cookie: userCookie(OWNER.id) });
  const a3ok = a3.status === 200 && a3.body?.ok === true && a3.body?.ride?.user?.phone !== undefined && a3.body?.ride?.user?.email !== undefined;
  record('A3 المالك يقرأ رحلته → 200 مع بياناته', a3ok, `HTTP ${a3.status}`);

  // A4: السائق المسند يقرأ الرحلة → 200 لكن دون هاتف/بريد العميل
  const a4 = await api('GET', `/api/rides/${rideAssigned.id}`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` } });
  const a4ok = a4.status === 200 && a4.body?.ride?.user && a4.body?.ride?.user?.phone === undefined && a4.body?.ride?.user?.email === undefined;
  record('A4 السائق المسند يقرأ دون بيانات حساسة للعميل', a4ok, `HTTP ${a4.status} phone=${a4.body?.ride?.user?.phone ?? 'مخفية'}`);

  // A5: سائق غير مسند يقرأ رحلة → 403
  const a5 = await api('GET', `/api/rides/${rideOwner.id}`, { headers: { Authorization: `Bearer ${driverJwt(D2.id)}` } });
  record('A5 سائق غير مسند يقرأ رحلة → 403', a5.status === 403, `HTTP ${a5.status}`);

  // A6: مجهول يعدّل (pickup) → 401
  const a6 = await api('POST', `/api/rides/${rideAssigned.id}/pickup`, { body: {} });
  record('A6 مجهول يعدّل رحلة (pickup) → 401', a6.status === 401, `HTTP ${a6.status}`);

  // A7: سائق غير مسند يحاول pickup → 403
  const a7 = await api('POST', `/api/rides/${rideAssigned.id}/pickup`, { headers: { Authorization: `Bearer ${driverJwt(D2.id)}` }, body: {} });
  record('A7 سائق غير مسند يحاول pickup → 403', a7.status === 403, `HTTP ${a7.status}`);

  // A8: انتقال حالة غير مسموح (pickup على رحلة ملغاة) → 409
  const a8 = await api('POST', `/api/rides/${rideCanceled.id}/pickup`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} });
  record('A8 انتقال حالة غير مسموح (ملغاة → pickup) → 409', a8.status === 409, `HTTP ${a8.status}`);

  // A9: deliver على رحلة CONFIRMED غير مفوّضة للسائق → 403 ثم 409 للسائق المسند
  const a9a = await api('POST', `/api/rides/${rideAssigned.id}/deliver`, { headers: { Authorization: `Bearer ${driverJwt(D3.id)}` }, body: {} });
  record('A9a سائق آخر يحاول deliver → 403', a9a.status === 403, `HTTP ${a9a.status}`);

  // A10: المسار السعيد — pickup ثم deliver للسائق المسند
  const a10a = await api('POST', `/api/rides/${rideAssigned.id}/pickup`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} });
  const rideAfterPickup = await prisma.ride.findUnique({ where: { id: rideAssigned.id }, select: { status: true } });
  const driverAfterPickup = await prisma.comDriver.findUnique({ where: { id: D1.id }, select: { currentRideId: true, isBusy: true, rideAccepted: true } });
  record('A10a pickup للسائق المسند → 200 + DISPATCHED + سائق مشغول', a10a.status === 200 && rideAfterPickup.status === 'DISPATCHED' && driverAfterPickup.isBusy === true && driverAfterPickup.rideAccepted === 1 && driverAfterPickup.currentRideId === rideAssigned.id, `HTTP ${a10a.status} status=${rideAfterPickup.status}`);

  const a10b = await api('POST', `/api/rides/${rideAssigned.id}/deliver`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} });
  const rideAfterDeliver = await prisma.ride.findUnique({ where: { id: rideAssigned.id }, select: { status: true } });
  const driverAfterDeliver = await prisma.comDriver.findUnique({ where: { id: D1.id }, select: { currentRideId: true, isBusy: true, rideAccepted: true } });
  record('A10b deliver للسائق المسند → 200 + COMPLETED + تحرير السائق', a10b.status === 200 && rideAfterDeliver.status === 'COMPLETED' && driverAfterDeliver.currentRideId === null && driverAfterDeliver.isBusy === false && driverAfterDeliver.rideAccepted === 0, `HTTP ${a10b.status} status=${rideAfterDeliver.status}`);

  // A11: deliver مرتين → المرة الثانية Idempotent (200 alreadyCompleted) وبدون فاتورة ثانية
  const a11 = await api('POST', `/api/rides/${rideAssigned.id}/deliver`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} });
  const invoicesA11 = await prisma.invoice.findMany({ where: { rideId: rideAssigned.id, status: 1 } });
  record('A11 deliver لرحلة مكتملة → Idempotent + فاتورة واحدة', a11.status === 200 && a11.body?.alreadyCompleted === true && invoicesA11.length <= 1, `HTTP ${a11.status} invoices=${invoicesA11.length}`);

  await resetDriver(D1.id);
  return { rideOwner };
}

// =============================================================================
// 2) WA — منع انتحال الهوية في حجز WhatsApp
// =============================================================================
async function testWhatsApp() {
  console.log('\n===== WA: حجز WhatsApp والهوية =====');

  const bookingBody = {
    riderName: 'WA Test Rider',
    pickupAddress: 'Testvej 1, København',
    dropoffAddress: 'Testvej 2, København',
    pickupLat: 55.6761,
    pickupLon: 12.5683,
    dropoffLat: 55.6861,
    dropoffLon: 12.5783,
    vehicleTypeId: VEHICLE_TYPE_ID,
    scheduled: false,
    pickupTime: new Date().toISOString(),
  };

  // W1: x-whatsapp-user-id وحده (بدون جلسة/مفتاح) → 401
  const w1 = await api('POST', '/api/bookings/whatsapp', {
    headers: { 'x-whatsapp-user-id': String(OWNER.id) },
    body: bookingBody,
  });
  record('W1 هدر x-whatsapp-user-id وحده → 401', w1.status === 401, `HTTP ${w1.status}`);

  // W2: جلسة مزيفة → 401
  const w2 = await api('POST', '/api/bookings/whatsapp', {
    headers: { 'x-whatsapp-session-token': 'forged-session-token-123' },
    body: bookingBody,
  });
  record('W2 جلسة WhatsApp مزيفة → 401', w2.status === 401, `HTTP ${w2.status}`);

  // W3: جلسة حقيقية مرتبطة بالمالك → 201 باسم المالك
  const waToken = 'sec_test_session_' + Math.random().toString(36).slice(2);
  const waPhone = '30009901';
  const sessionJson = JSON.stringify({
    phone: waPhone, stage: 'booking', userId: OWNER.id, userExists: true,
    firstName: 'Sec', collected: {}, chatHistory: [], sessionToken: waToken, ts: Date.now(),
  });
  await redisClient.setex(`wa:token:${waToken}`, 1800, waPhone);
  await redisClient.setex(`wa:sess:${waPhone}`, 1800, sessionJson);

  const w3 = await api('POST', '/api/bookings/whatsapp', {
    headers: { 'x-whatsapp-session-token': waToken },
    body: bookingBody,
  });
  let w3ok = false;
  if (w3.status === 201 || w3.status === 200) {
    const w3BookingId = w3.body?.ride?.id ?? w3.body?.booking?.id;
    if (Number.isFinite(Number(w3BookingId))) {
      const w3Ride = await prisma.ride.findUnique({ where: { id: Number(w3BookingId) }, select: { userId: true } });
      w3ok = w3Ride?.userId === OWNER.id;
    }
  }
  record('W3 جلسة WhatsApp موثقة → إنشاء حجز باسم صاحب الجلسة', w3ok, `HTTP ${w3.status}`);

  // W4: مفتاح داخلي + userId صريح → 201
  const w4 = await api('POST', '/api/bookings/whatsapp', {
    headers: { 'x-internal-api-key': INTERNAL_KEY },
    body: { ...bookingBody, userId: OWNER.id },
  });
  record('W4 مفتاح داخلي + userId صريح → إنشاء حجز', w4.status === 201 || w4.status === 200, `HTTP ${w4.status}`);

  // W5: مفتاح داخلي خاطئ + userId → 401
  const w5 = await api('POST', '/api/bookings/whatsapp', {
    headers: { 'x-internal-api-key': 'wrong-key' },
    body: { ...bookingBody, userId: OWNER.id },
  });
  record('W5 مفتاح داخلي خاطئ → 401', w5.status === 401, `HTTP ${w5.status}`);

  // W6: مفتاح داخلي صحيح لكن بدون userId → 401 (المفتاح لا يحدد الهوية)
  const w6 = await api('POST', '/api/bookings/whatsapp', {
    headers: { 'x-internal-api-key': INTERNAL_KEY },
    body: bookingBody,
  });
  record('W6 مفتاح داخلي بدون userId → 401', w6.status === 401, `HTTP ${w6.status}`);

  // تنظيف الحجوزات المنشأة
  await prisma.ride.deleteMany({ where: { riderName: 'WA Test Rider' } });
  await redisClient.del(`wa:token:${waToken}`, `wa:sess:${waPhone}`);
}

// =============================================================================
// 3) DRS — drivers/[driverId]/ride
// =============================================================================
async function testDriverRideState() {
  console.log('\n===== DRS: حالة السائق ورحلته =====');

  const rideActive = await createRide({ userId: OWNER.id, status: 'DISPATCHED', driverId: D1.id, extra: { car: 'LTSEC01' } });
  await prisma.comDriver.update({ where: { id: D1.id }, data: { currentRideId: rideActive.id, isBusy: true, rideAccepted: 1 } });
  const rideOther = await createRide({ userId: OWNER.id, status: 'DISPATCHED', driverId: D2.id });

  const put = (driverId, body, tokenDriverId = driverId) =>
    api('PUT', `/api/drivers/${driverId}/ride`, { headers: { Authorization: `Bearer ${driverJwt(tokenDriverId)}` }, body });

  // R1: ربط نفسه برحلة غير مسندة إليه → 403
  const r1 = await put(D1.id, { currentRideId: rideOther.id, isBusy: true, rideAccepted: 1 });
  record('R1 ربط نفسه برحلة غير مسندة → 403', r1.status === 403, `HTTP ${r1.status}`);

  // R2: ربط نفسه برحلة منتهية → 409
  const rideDone = await createRide({ userId: OWNER.id, status: 'COMPLETED', driverId: D1.id });
  const r2 = await put(D1.id, { currentRideId: rideDone.id, isBusy: true, rideAccepted: 1 });
  record('R2 ربط نفسه برحلة مكتملة → 409', r2.status === 409, `HTTP ${r2.status}`);

  // R3: مسح رحلة نشطة → 409
  const r3 = await put(D1.id, { currentRideId: null, isBusy: false, rideAccepted: 0 });
  record('R3 مسح رحلة نشطة → 409', r3.status === 409, `HTTP ${r3.status}`);

  // R4: isBusy=true دون رحلة → 409
  const r4 = await put(D3.id, { isBusy: true });
  record('R4 isBusy=true دون رحلة → 409', r4.status === 409, `HTTP ${r4.status}`);

  // R5: تعديل سائق آخر → 403
  const r5 = await put(D2.id, { currentRideId: null }, D3.id);
  record('R5 تعديل سائق آخر → 403', r5.status === 403, `HTTP ${r5.status}`);

  // R6: بعد اكتمال الرحلة — المسح مسموح → 200
  await prisma.ride.update({ where: { id: rideActive.id }, data: { status: 'COMPLETED', droppedAt: new Date() } });
  const r6 = await put(D1.id, { currentRideId: null, isBusy: false, rideAccepted: 0 });
  const d1After = await prisma.comDriver.findUnique({ where: { id: D1.id }, select: { currentRideId: true, isBusy: true, rideAccepted: true } });
  record('R6 مسح بعد الاكتمال → 200 + تحرير فعلي', r6.status === 200 && d1After.currentRideId === null && d1After.isBusy === false && d1After.rideAccepted === 0, `HTTP ${r6.status}`);

  // R7: تأكيد قيم متعارضة (isBusy=false أثناء رحلة نشطة) → 409
  const rideActive2 = await createRide({ userId: OWNER.id, status: 'DISPATCHED', driverId: D1.id, extra: { car: 'LTSEC01' } });
  await prisma.comDriver.update({ where: { id: D1.id }, data: { currentRideId: rideActive2.id, isBusy: true, rideAccepted: 1 } });
  const r7 = await put(D1.id, { currentRideId: rideActive2.id, isBusy: false, rideAccepted: 1 });
  record('R7 isBusy يتعارض مع الحالة الفعلية → 409', r7.status === 409, `HTTP ${r7.status}`);

  await prisma.ride.update({ where: { id: rideActive2.id }, data: { status: 'COMPLETED' } });
  await resetDriver(D1.id);
}

// =============================================================================
// 4) ACC — توحيد قبول العروض
// =============================================================================
async function testAcceptUnified() {
  console.log('\n===== ACC: توحيد قبول العروض =====');

  // A1: REST accept بدون سجل عرض معلق → 409 (وضع صارم)
  const rideNoOffer = await createRide({ userId: OWNER.id, status: 'CONFIRMED' });
  const a1 = await api('POST', `/api/rides/${rideNoOffer.id}/accept`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} });
  record('A1 REST accept بدون عرض معلق → 409', a1.status === 409, `HTTP ${a1.status}`);

  // A2: Socket accept بدون عرض → rideAcceptFailed
  const d1socket = await connectSocket(driverJwt(D1.id));
  record('A2pre اتصال سائق للاختبارات', d1socket.connected, 'socket connect');
  if (d1socket.connected) {
    d1socket.socket.emit('join', { driverId: D1.id, location: { lat: 55.6761, lng: 12.5683 }, vehicleTypeId: VEHICLE_TYPE_ID });
    await sleep(1000);
  }
  const failEvent = new Promise((resolve) => {
    d1socket.socket.on('rideAcceptFailed', (d) => resolve(d));
    d1socket.socket.emit('acceptRide', { rideId: rideNoOffer.id });
  });
  const failResult = await Promise.race([failEvent, sleep(5000).then(() => null)]);
  record('A2 Socket accept بدون عرض → rideAcceptFailed', !!failResult && /offer/i.test(String(failResult.reason || '')), `reason=${failResult?.reason || 'لا حدث'}`);

  // A3: عرض يدوي للسائق D1 ثم قبول D2 عبر REST → 409 (عرض لسائق آخر)
  await prisma.comDriver.update({ where: { id: D1.id }, data: { isOnline: true, isBusy: false, currentRideId: null } });
  const d1socket2 = await connectSocket(driverJwt(D1.id));
  if (d1socket2.connected) {
    d1socket2.socket.emit('join', { driverId: D1.id, location: { lat: 55.6761, lng: 12.5683 }, vehicleTypeId: VEHICLE_TYPE_ID });
    await sleep(1000);
  }
  const dispatchRes = await api('POST', '/api/admin/bookings/dispatch', {
    cookie: adminCookie(ADMIN.id),
    body: { id: rideNoOffer.id, mode: 'manual', driverId: D1.id },
  });
  record('A3pre إرسال عرض يدوي', dispatchRes.status === 200 && dispatchRes.body?.ok, `HTTP ${dispatchRes.status} — ${dispatchRes.body?.error || ''}`);
  const a3 = await api('POST', `/api/rides/${rideNoOffer.id}/accept`, { headers: { Authorization: `Bearer ${driverJwt(D2.id)}` }, body: {} });
  record('A3 قبول REST من سائق آخر → 409', a3.status === 409, `HTTP ${a3.status}`);

  // A4: قبول REST من السائق الصحيح → 200 (توحيد REST/Socket)
  const a4 = await api('POST', `/api/rides/${rideNoOffer.id}/accept`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} });
  const rideAfterAccept = await prisma.ride.findUnique({ where: { id: rideNoOffer.id }, select: { status: true, driverId: true } });
  const driverAfterAccept = await prisma.comDriver.findUnique({ where: { id: D1.id }, select: { currentRideId: true, isBusy: true } });
  record('A4 قبول REST من السائق الصحيح → 200 + إسناد ذري', a4.status === 200 && rideAfterAccept.status === 'DISPATCHED' && rideAfterAccept.driverId === D1.id && driverAfterAccept.currentRideId === rideNoOffer.id, `HTTP ${a4.status}`);

  // A5: قبول مزدوج متزامن لنفس الرحلة (سائقان) → فائز واحد
  const rideRace = await createRide({ userId: OWNER.id, status: 'CONFIRMED' });
  await prisma.comDriver.update({ where: { id: D2.id }, data: { isOnline: true, isBusy: false, currentRideId: null } });
  const d2socket = await connectSocket(driverJwt(D2.id));
  if (d2socket.connected) {
    d2socket.socket.emit('join', { driverId: D2.id, location: { lat: 55.6761, lng: 12.5683 }, vehicleTypeId: VEHICLE_TYPE_ID });
    await sleep(1000);
  }
  const dispatchRace = await api('POST', '/api/admin/bookings/dispatch', { cookie: adminCookie(ADMIN.id), body: { id: rideRace.id, mode: 'manual', driverId: D2.id } });
  record('A5pre عرض لسائق D2', dispatchRace.status === 200 && dispatchRace.body?.ok, `HTTP ${dispatchRace.status} — ${dispatchRace.body?.error || ''}`);
  // الحكم النهائي للمعاملة الذرية في MySQL عند قبولين متزامنين.
  const [r1, r2] = await Promise.all([
    api('POST', `/api/rides/${rideRace.id}/accept`, { headers: { Authorization: `Bearer ${driverJwt(D2.id)}` }, body: {} }),
    api('POST', `/api/rides/${rideRace.id}/accept`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  const raceRide = await prisma.ride.findUnique({ where: { id: rideRace.id }, select: { driverId: true } });
  const exactlyOne = statuses[0] === 200 && statuses[1] === 409 && raceRide.driverId !== null;
  record('A5 قبولان متزامنان → فائز واحد فقط (409+200)', exactlyOne, `HTTP ${r1.status}/${r2.status} winner=${raceRide.driverId}`);

  // A6: سائق مشغول (من A4) يحاول قبول رحلة أخرى → 409
  const rideBusy = await createRide({ userId: OWNER.id, status: 'CONFIRMED', openToAll: true });
  const a6 = await api('POST', `/api/rides/${rideBusy.id}/accept`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} });
  record('A6 سائق مشغول يحاول قبول رحلة أخرى → 409', a6.status === 409, `HTTP ${a6.status}`);

  // A7: openToAll — قبول بدون سجل عرض (استثناء شرعي) → 200 لسائق متاح
  const a7 = await api('POST', `/api/rides/${rideBusy.id}/accept`, { headers: { Authorization: `Bearer ${driverJwt(D3.id)}` }, body: {} });
  const rideOpenAll = await prisma.ride.findUnique({ where: { id: rideBusy.id }, select: { status: true, driverId: true } });
  record('A7 openToAll قبول سائق متاح → 200', a7.status === 200 && rideOpenAll.status === 'DISPATCHED' && rideOpenAll.driverId === D3.id, `HTTP ${a7.status}`);

  // تنظيف
  if (rideOpenAll && rideOpenAll.id) {
    await prisma.ride.update({ where: { id: rideOpenAll.id }, data: { status: 'COMPLETED' } });
  } else if (rideBusy && rideBusy.id) {
    await prisma.ride.update({ where: { id: rideBusy.id }, data: { status: 'COMPLETED' } });
  }
  await resetDriver(D3.id);
  // تحرير D1 (من A4) وD2 (من A5)
  const d1Ride = await prisma.comDriver.findUnique({ where: { id: D1.id }, select: { currentRideId: true } });
  if (d1Ride?.currentRideId) await prisma.ride.update({ where: { id: d1Ride.currentRideId }, data: { status: 'COMPLETED' } });
  const d2Ride = await prisma.comDriver.findUnique({ where: { id: D2.id }, select: { currentRideId: true } });
  if (d2Ride?.currentRideId) await prisma.ride.update({ where: { id: d2Ride.currentRideId }, data: { status: 'COMPLETED' } });
  await resetDriver(D1.id);
  await resetDriver(D2.id);
  d1socket.socket?.close?.();
  d1socket2.socket?.close?.();
  d2socket.socket?.close?.();
}

// =============================================================================
// 5) SOCK — توحيد مصادقة Socket.IO
// =============================================================================
async function testSocketAuth() {
  console.log('\n===== SOCK: مصادقة Socket.IO =====');

  // S1: رمز غير صالح → رفض
  const s1 = await connectSocket('garbage.token.value');
  record('S1 رمز غير صالح → رفض الاتصال', !s1.connected);

  // S2: رمز سائق صالح → اتصال ناجح
  const s2 = await connectSocket(driverJwt(D1.id));
  record('S2 رمز سائق صالح → اتصال ناجح', s2.connected);
  s2.socket.close();

  // S3: jti ملغى → رفض (توحيد مع REST)
  const revokedJti = 'sec-test-jti-revoked-' + Date.now();
  await prisma.tokenBlacklist.create({ data: { jti: revokedJti, expiresAt: new Date(Date.now() + 60000) } });
  const s3 = await connectSocket(driverJwt(D1.id, { jti: revokedJti }));
  record('S3 jti في قائمة الإلغاء → رفض', !s3.connected);
  await prisma.tokenBlacklist.deleteMany({ where: { jti: revokedJti } });

  // S4: حساب سائق معطل → رفض
  await prisma.comDriver.update({ where: { id: D2.id }, data: { isActive: false } });
  const s4 = await connectSocket(driverJwt(D2.id));
  record('S4 حساب سائق معطل → رفض الاتصال', !s4.connected);
  await prisma.comDriver.update({ where: { id: D2.id }, data: { isActive: true } });

  // S5: رمز مستخدم صالح → اتصال ناجح (دون driverId)
  const s5 = await connectSocket(jwt.sign({ id: OWNER.id, type: 'user' }, SECRET, { algorithm: 'HS256' }));
  record('S5 رمز مستخدم صالح → اتصال ناجح', s5.connected);
  s5.socket.close();

  // S6: رمز بدون نوع → رفض
  const s6 = await connectSocket(jwt.sign({ id: OWNER.id }, SECRET, { algorithm: 'HS256' }));
  record('S6 رمز بدون type → رفض', !s6.connected);

  // S7: رفض REST للرمز الملغى (توحيد الاتجاهين) — مسار سائق حقيقي
  const revokedJti2 = 'sec-test-jti-revoked2-' + Date.now();
  await prisma.tokenBlacklist.create({ data: { jti: revokedJti2, expiresAt: new Date(Date.now() + 60000) } });
  const s7 = await api('GET', '/api/driver/rides/999999', { headers: { Authorization: `Bearer ${driverJwt(D1.id, { jti: revokedJti2 })}` } });
  record('S7 REST يرفض jti الملغى أيضاً → 401', s7.status === 401, `HTTP ${s7.status}`);
  await prisma.tokenBlacklist.deleteMany({ where: { jti: revokedJti2 } });

  // S8: سائق معطل عبر REST → 403
  await prisma.comDriver.update({ where: { id: D2.id }, data: { isActive: false } });
  const s8 = await api('GET', '/api/driver/rides/999999', { headers: { Authorization: `Bearer ${driverJwt(D2.id)}` } });
  record('S8 REST يرفض حساب السائق المعطل → 403', s8.status === 403, `HTTP ${s8.status}`);
  await prisma.comDriver.update({ where: { id: D2.id }, data: { isActive: true } });
}

// =============================================================================
// 6) GPS — توحيد تحديث GPS
// =============================================================================
async function testGps() {
  console.log('\n===== GPS: تحديث الموقع =====');

  const gps = (body, token = driverJwt(D1.id)) =>
    api('POST', '/api/driver/location-update', { headers: { Authorization: `Bearer ${token}` }, body });

  // G1: بدون مصادقة → 401
  const g1 = await gps({ latitude: 55.6761, longitude: 12.5683, timestamp: Date.now() }, 'bad');
  record('G1 تحديث GPS بدون مصادقة → 401', g1.status === 401, `HTTP ${g1.status}`);

  // G2: إحداثيات غير صالحة → 400
  const g2 = await gps({ latitude: 999, longitude: 12.5683, timestamp: Date.now() });
  record('G2 إحداثيات غير صالحة → 400', g2.status === 400, `HTTP ${g2.status}`);

  // G3: تحديث صالح → 200 + الكتابة في Redis (وليست MySQL فورية)
  const now = Date.now();
  const g3 = await gps({ latitude: 55.6900, longitude: 12.5900, timestamp: now });
  const geo = await redisClient.geopos('driver:locations', String(D1.id));
  const inRedis = Array.isArray(geo) && geo.length > 0 && geo[0] !== null;
  const vehicleBefore = await prisma.comVehicles.findFirst({ where: { regNumber: 'LTSEC01' }, select: { lastLat: true } });
  record('G3 تحديث صالح → 200 + وصوله إلى Redis', g3.status === 200 && inRedis, `HTTP ${g3.status}`);

  // G4: تحديث قديم (timestamp أقدم) → رفض التحديث القديم فوق الأحدث
  const g4 = await gps({ latitude: 55.6700, longitude: 12.5800, timestamp: now - 60000 });
  const geoAfter = await redisClient.geopos('driver:locations', String(D1.id));
  const stillNew = geoAfter && geoAfter[0] && Math.abs(Number(geoAfter[0][1]) - 55.6900) < 0.0001;
  record('G4 تحديث قديم لا يتجاوز الأحدث', g4.status === 200 && stillNew, `HTTP ${g4.status} stale=${g4.body?.stale}`);

  // G5: تحديث مكرر بنفس الطابع → مقبول دون إفساد الحالة
  const g5 = await gps({ latitude: 55.6900, longitude: 12.5900, timestamp: now });
  record('G5 تحديث مكرر → 200 دون خطأ', g5.status === 200, `HTTP ${g5.status}`);

  // G6: لا كتابة MySQL فورية (الموقع يبقى القديم — الحفظ الدوري فقط)
  const vehicleAfter = await prisma.comVehicles.findFirst({ where: { regNumber: 'LTSEC01' }, select: { lastLat: true } });
  record('G6 لا كتابة MySQL فورية لكل تحديث GPS', vehicleAfter.lastLat === vehicleBefore.lastLat, `lastLat=${vehicleAfter.lastLat}`);
}

// =============================================================================
// 7) EXP — انتهاء العرض → إعادة التوزيع (E2E)
// =============================================================================
async function testExpiryReassign() {
  console.log('\n===== EXP: انتهاء العرض وإعادة التوزيع =====');

  const ride = await createRide({ userId: OWNER.id, status: 'CONFIRMED' });

  await prisma.comDriver.updateMany({ where: { id: { in: [D1.id, D2.id] } }, data: { isOnline: true, isBusy: false, currentRideId: null, bannedUntil: null } });

  const s1 = await connectSocket(driverJwt(D1.id));
  const s2 = await connectSocket(driverJwt(D2.id));
  if (s1.connected) s1.socket.emit('join', { driverId: D1.id, location: { lat: 55.6761, lng: 12.5683 }, vehicleTypeId: VEHICLE_TYPE_ID });
  if (s2.connected) s2.socket.emit('join', { driverId: D2.id, location: { lat: 55.6800, lng: 12.5700 }, vehicleTypeId: VEHICLE_TYPE_ID });
  await sleep(800);

  const d1offers = [];
  const d2offers = [];
  s1.socket.on('rideOffer', (d) => d1offers.push(d));
  s2.socket.on('rideOffer', (d) => d2offers.push(d));

  // عرض يدوي للسائق الأول الذي لن يقبل
  const dispatchRes = await api('POST', '/api/admin/bookings/dispatch', { cookie: adminCookie(ADMIN.id), body: { id: ride.id, mode: 'manual', driverId: D1.id } });
  record('EXP1 إرسال عرض أول', dispatchRes.status === 200 && dispatchRes.body?.ok, `HTTP ${dispatchRes.status}`);

  // D1 لا يقبل ثم يغلق اتصاله (يصبح غير متاح) — انتهاء العرض يطلق إعادة التوزيع
  const d1GotOffer = await Promise.race([
    (async () => {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        if (d1offers.length > 0) return true;
        await sleep(300);
      }
      return false;
    })(),
  ]);
  record('EXP1b وصول العرض للسائق الأول', d1GotOffer, `d1Offers=${d1offers.length}`);
  await sleep(800);
  s1.socket.close();

  // لا قبول — انتظار انتهاء العرض (OFFER_EXPIRY_MS قصير) ثم إعادة التوزيع لسائق آخر
  const reassigned = await Promise.race([
    (async () => {
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        if (d2offers.length > 0) return true;
        await sleep(400);
      }
      return false;
    })(),
  ]);
  record('EXP2 بعد الانتهاء → وصول عرض لسائق آخر (إعادة توزيع)', reassigned === true, `d2Offers=${d2offers.length}`);

  const rideAfter = await prisma.ride.findUnique({ where: { id: ride.id }, select: { status: true, driverId: true } });
  record('EXP3 الرحلة لم تُسنَد مسبقاً (قبول واحد فقط بعد إعادة التوزيع)', rideAfter.status === 'CONFIRMED' && rideAfter.driverId === null, `status=${rideAfter.status}`);

  s1.socket.close();
  s2.socket.close();
  await prisma.comDriver.updateMany({ where: { id: { in: [D1.id, D2.id] } }, data: { isOnline: false } });

  // تنظيف حاسم: إلغاء الرحلة المتبقية + تحرير أقفال العروض حتى لا يلوث
  // التوزيع التلقائي أقسام الاختبار التالية (قفل سائق العرض يعيش 120 ثانية
  // بموجب التصميم — نحتاج تحريره هنا لأن الاختبار انتهى).
  await prisma.ride.update({ where: { id: ride.id }, data: { status: 'CANCELED' } });
  try {
    await redisClient.del(`offerl:pend:${ride.id}`, `offerl:ride:${ride.id}`);
    await redisClient.del(`offerl:drvlock:${D1.id}`, `offerl:drvlock:${D2.id}`, `offerl:drvlock:${D3.id}`);
  } catch { /* ignore */ }
}

// =============================================================================
// 8) REDIS — تعطل Redis أثناء عرض نشط
// =============================================================================
async function testRedisOutage() {
  console.log('\n===== REDIS: تعطل Redis والعودة =====');

  if (!process.env.ENABLE_REDIS_OUTAGE_TEST) {
    console.log('   (تخطى — لم يُضبط ENABLE_REDIS_OUTAGE_TEST=1)');
    return;
  }

  const ride = await createRide({ userId: OWNER.id, status: 'CONFIRMED' });
  await prisma.comDriver.updateMany({ where: { id: { in: [D1.id, D2.id] } }, data: { isOnline: true, isBusy: false, currentRideId: null } });
  const s1 = await connectSocket(driverJwt(D1.id));
  const s2 = await connectSocket(driverJwt(D2.id));
  if (s1.connected) s1.socket.emit('join', { driverId: D1.id, location: { lat: 55.6761, lng: 12.5683 }, vehicleTypeId: VEHICLE_TYPE_ID });
  if (s2.connected) s2.socket.emit('join', { driverId: D2.id, location: { lat: 55.6800, lng: 12.5700 }, vehicleTypeId: VEHICLE_TYPE_ID });
  await sleep(800);

  // عرض قبل التعطل
  const dispatchRes = await api('POST', '/api/admin/bookings/dispatch', { cookie: adminCookie(ADMIN.id), body: { id: ride.id, mode: 'manual', driverId: D1.id } });
  record('RD1 عرض قبل تعطل Redis', dispatchRes.status === 200 && dispatchRes.body?.ok, `HTTP ${dispatchRes.status}`);

  // إيقاف Redis
  try {
    execSync(`docker stop ${REDIS_CONTAINER}`, { stdio: 'pipe' });
  } catch (e) {
    record('RD2 إيقاف حاوية Redis', false, e.message);
    return;
  }
  await sleep(3000);

  // محاولة القبول أثناء التعطل → رفض آمن (fail-closed)
  const failEvent = new Promise((resolve) => {
    s1.socket.on('rideAcceptFailed', (d) => resolve(d));
    s1.socket.emit('acceptRide', { rideId: ride.id });
  });
  const failResult = await Promise.race([failEvent, sleep(6000).then(() => null)]);
  record('RD3 قبول أثناء تعطل Redis → رفض آمن (fail-closed)', !!failResult && /unavailable|cannot verify/i.test(String(failResult.reason || '')), `reason=${failResult?.reason || 'لا حدث'}`);

  // الرحلة لم تُسنَد أثناء التعطل
  const rideDuring = await prisma.ride.findUnique({ where: { id: ride.id }, select: { driverId: true } });
  record('RD4 الرحلة لم تُسنَد أثناء التعطل', rideDuring.driverId === null, `driverId=${rideDuring.driverId}`);

  // إعادة تشغيل Redis والانتظار لاستعادة الصحة
  try {
    execSync(`docker start ${REDIS_CONTAINER}`, { stdio: 'pipe' });
  } catch (e) {
    record('RD5 إعادة تشغيل حاوية Redis', false, e.message);
    return;
  }
  await sleep(13000); // OFFER_LOCK_REDIS_HEALTH_CHECK_MS ~10s

  // العرض القديم انتهى أثناء التعطل: القبول يُرفض (لا تجاوز للقواعد) —
  // ثم رحلة جديدة بعرض جديد تُثبت التعافي الكامل (إعادة التوزيع التلقائية
  // قد تكون أعادت عرض الرحلة القديمة للسائق نفسه أثناء التعافي).
  const staleAccept = await api('POST', `/api/rides/${ride.id}/accept`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} });
  record('RD5b قبول عرض انتهى أثناء التعطل → مرفوض (لا تجاوز)', staleAccept.status === 409 || staleAccept.status === 503, `HTTP ${staleAccept.status}`);

  const rideNew = await createRide({ userId: OWNER.id, status: 'CONFIRMED' });
  const dispatch2 = await api('POST', '/api/admin/bookings/dispatch', { cookie: adminCookie(ADMIN.id), body: { id: rideNew.id, mode: 'manual', driverId: D1.id } });
  record('RD5c عرض جديد بعد عودة Redis → ناجح', dispatch2.status === 200 && dispatch2.body?.ok, `HTTP ${dispatch2.status} — ${dispatch2.body?.error || ''}`);

  await sleep(500);
  const acceptRes = await api('POST', `/api/rides/${rideNew.id}/accept`, { headers: { Authorization: `Bearer ${driverJwt(D1.id)}` }, body: {} });
  const rideAfter = await prisma.ride.findUnique({ where: { id: rideNew.id }, select: { status: true, driverId: true } });
  record('RD5 القبول بعد عودة Redis → ناجح (تعافٍ كامل)', acceptRes.status === 200 && rideAfter.status === 'DISPATCHED' && rideAfter.driverId === D1.id, `HTTP ${acceptRes.status}`);

  await prisma.ride.update({ where: { id: rideNew.id }, data: { status: 'COMPLETED' } });

  await prisma.ride.update({ where: { id: ride.id }, data: { status: 'COMPLETED' } });
  await resetDriver(D1.id);
  s1.socket.close();
  s2.socket.close();
}

// =============================================================================
// 9) LIFE — دورة حياة كاملة
// =============================================================================
async function testLifecycle() {
  console.log('\n===== LIFE: دورة حياة كاملة =====');

  const ride = await createRide({ userId: OWNER.id, status: 'PENDING', paymentStatus: 'PAID', paymentMethod: 'cash' });

  // L1: تأكيد الحجز من لوحة الإدارة (المسار الحقيقي)
  const confirmRes = await api('POST', '/api/admin/bookings/confirm', { cookie: adminCookie(ADMIN.id), body: { id: ride.id, dispatchNow: false } });
  let confirmed = false;
  try {
    const rideNow = await prisma.ride.findUnique({ where: { id: ride.id }, select: { status: true } });
    confirmed = rideNow.status === 'CONFIRMED';
  } catch {}
  record('L1 تأكيد الحجز (PENDING → CONFIRMED)', (confirmRes.status === 200 || confirmRes.status === 201) && confirmed, `HTTP ${confirmRes.status}`);

  // L2: توزيع — التوزيع التلقائي (checkForNewRides من تأكيد الحجز) قد يعرض
  // الرحلة تلقائياً للسائق بمجرد انضمامه؛ ننتظر العرض التلقائي أولاً،
  // وإن لم يصل نستخدم التوزيع اليدوي كمسار احتياطي.
  const lifeDriver = D3;
  await prisma.comDriver.update({ where: { id: lifeDriver.id }, data: { isOnline: true, isBusy: false, currentRideId: null } });
  const s1 = await connectSocket(driverJwt(lifeDriver.id));
  const autoOffer = [];
  if (s1.connected) {
    // التوزيع التلقائي قد يعرض رحلات أخرى معلقة (متبقيات اختبارات سابقة) —
    // ننتظر عرض رحلة LIFE تحديداً.
    s1.socket.on('rideOffer', (d) => {
      if (Number(d?.rideId) === Number(ride.id)) autoOffer.push(d);
    });
    s1.socket.emit('join', { driverId: lifeDriver.id, location: { lat: 55.6761, lng: 12.5683 }, vehicleTypeId: VEHICLE_TYPE_ID });
  }
  await sleep(800);

  let dispatchRes = null;
  const autoOffered = await Promise.race([
    (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (autoOffer.length > 0) return true;
        await sleep(400);
      }
      return false;
    })(),
  ]);

  if (!autoOffered) {
    dispatchRes = await api('POST', '/api/admin/bookings/dispatch', { cookie: adminCookie(ADMIN.id), body: { id: ride.id, mode: 'manual', driverId: lifeDriver.id } });
  }
  record(
    'L2 توزيع الرحلة للسائق (تلقائي أو يدوي)',
    autoOffered === true || (dispatchRes && dispatchRes.status === 200 && dispatchRes.body?.ok),
    autoOffered ? 'عرض تلقائي' : `HTTP ${dispatchRes?.status} — ${dispatchRes?.body?.error || ''}`
  );

  // L3: قبول عبر Socket.IO (المسار الحقيقي للسائق)
  const acceptEvent = new Promise((resolve) => {
    s1.socket.on('rideAccepted', (d) => resolve(d));
    s1.socket.emit('acceptRide', { rideId: ride.id });
  });
  const accepted = await Promise.race([acceptEvent, sleep(6000).then(() => null)]);
  const rideAccepted = await prisma.ride.findUnique({ where: { id: ride.id }, select: { status: true, driverId: true } });
  record('L3 قبول السائق → DISPATCHED', !!accepted && rideAccepted.status === 'DISPATCHED' && rideAccepted.driverId === lifeDriver.id, `status=${rideAccepted.status}`);

  // L4: الوصول (pickup عبر المسار الجديد المحمي)
  const pickupRes = await api('POST', `/api/rides/${ride.id}/pickup`, { headers: { Authorization: `Bearer ${driverJwt(lifeDriver.id)}` }, body: {} });
  record('L4 وصول السائق (pickup) → 200', pickupRes.status === 200, `HTTP ${pickupRes.status}`);

  // L5: الإنهاء (deliver عبر المسار الجديد المحمي)
  const deliverRes = await api('POST', `/api/rides/${ride.id}/deliver`, { headers: { Authorization: `Bearer ${driverJwt(lifeDriver.id)}` }, body: {} });
  const rideDone = await prisma.ride.findUnique({ where: { id: ride.id }, select: { status: true, droppedAt: true } });
  const driverDone = await prisma.comDriver.findUnique({ where: { id: lifeDriver.id }, select: { currentRideId: true, isBusy: true } });
  record('L5 إنهاء الرحلة → COMPLETED + تحرير السائق', deliverRes.status === 200 && rideDone.status === 'COMPLETED' && !!rideDone.droppedAt && driverDone.currentRideId === null && driverDone.isBusy === false, `HTTP ${deliverRes.status}`);

  // L6: إلغاء رحلة من العميل (المسار الحقيقي مع CSRF)
  const ride2 = await createRide({ userId: OWNER.id, status: 'CONFIRMED' });
  const csrf = 'a'.repeat(64) + Math.random().toString(36).slice(2);
  const cancelRes = await api('POST', `/api/bookings/${ride2.id}/cancel`, {
    cookie: userCookie(OWNER.id) + `; csrf_token=${csrf}`,
    headers: { 'x-csrf-token': csrf },
    body: { reason: 'changed mind' },
  });
  const ride2After = await prisma.ride.findUnique({ where: { id: ride2.id }, select: { status: true } });
  record('L6 إلغاء العميل لحجزه → CANCELED', (cancelRes.status === 200 || cancelRes.status === 201) && ride2After.status === 'CANCELED', `HTTP ${cancelRes.status} — ${cancelRes.body?.error || ''}`);

  s1.socket.close();
  await resetDriver(lifeDriver.id);
}

// =============================================================================
// تشغيل
// =============================================================================
(async () => {
  try {
    await setup();
    await warmRoutes();
    await testAuthRoutes();
    await testWhatsApp();
    await testDriverRideState();
    await testAcceptUnified();
    await testSocketAuth();
    await testGps();
    await testExpiryReassign();
    await testRedisOutage();
    await testLifecycle();
  } catch (e) {
    console.error('خطأ غير متوقع أثناء الاختبارات:', e);
    failures++;
  } finally {
    const passed = results.filter((r) => r.pass).length;
    console.log('\n========================================');
    console.log(`النتيجة: ${passed}/${results.length} ناجح — ${failures} فاشل`);
    console.log('========================================');
    try { await redisClient.quit(); } catch {}
    try { await prisma.$disconnect(); } catch {}
    process.exit(failures > 0 ? 1 : 0);
  }
})();
