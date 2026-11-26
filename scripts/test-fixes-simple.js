// =============================================================================
// test-fixes-simple.js — فحوصات مبسطة للإصلاحات الجديدة
// -----------------------------------------------------------------------------
// التشغيل (عبر tsx لدعم استيراد وحدات TS):
//   وضع الوحدة (بدون خادم):   npx tsx scripts/test-fixes-simple.js unit
//   وضع مباشر (خادم على 3100): npx tsx scripts/test-fixes-simple.js live
//
// يغطي:
//   U1 قبول سلسلة ناجح (QUEUED + queuedRideId متطابقان)
//   U2 تراجع كامل عند فشل شرط السائق داخل المعاملة
//   U3 منع رحلتين متسلسلتين متعارضتين
//   U4 إكمال يحرر السائق فوراً حتى مع تعطل خدمة الدفع (Outbox)
//   U4b فشل مؤقت للتحصيل → مهمة FAILED قابلة للإعادة
//   U5 رفض انتقال حالة غير قانوني
//   U6 استعادة مهمة تسوية ناقصة (كاش) → PAID + فاتورة واحدة
//   U6b إعادة تشغيل العامل → لا تكرار فاتورة + مفتاح Idempotency ثابت
//   U7 دفع مسجل مسبقاً → لا تحصيل ثانٍ (محاكاة Stripe)
//   U8 ADMIN_COMPLETE عبر الخدمة المركزية مع توثيق المدير
//   U9 إغلاق إداري دون تحصيل (سبب موثق + لا دفع لاحق)
//   U9b إغلاق دون تحصيل لرحلة مدفوعة → رفض
//   U10 التحديث الذري لـ GPS الاحتياطي يمنع القديم من تجاوز الأحدث
//   L1 إعادة اتصال سائق مشغول لا تصفّر isBusy
//   L2 إعادة اتصال سائق خامل تصفّر isBusy
//   L3 رفض طابع GPS مستقبلي ورفض تحديث أقدم (HTTP)
//   L4 pickup من ONGOING → PICKED_UP (لا رجوع إلى DISPATCHED)
//   L5 deliver مرتين → Idempotent + تسوية غير متزامنة + فاتورة واحدة
// =============================================================================

// =============================================================================
// مفاتيح إيقاف الإرسالات الحقيقية قبل أي استيراد (اختبار معزول تماماً)
// =============================================================================
process.env.WHATSAPP_SENDING_ENABLED = '0';
process.env.EMAIL_SENDING_ENABLED = '0';
process.env.EXPO_SENDING_ENABLED = '0';
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
process.env.STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
// مهلة قرار العميل قصيرة للاختبار (عدم الاستجابة)
process.env.METER_DECISION_TIMEOUT_MS = process.env.METER_DECISION_TIMEOUT_MS || '2500';

const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');
const { PrismaClient } = require('@prisma/client');
const Redis = require('ioredis');

const DB_URL = process.env.LOAD_TEST_DB_URL;
const BASE = process.env.LOAD_TEST_URL || 'http://localhost:3100';
const SECRET = process.env.LOAD_TEST_SECRET;

if (!DB_URL || !SECRET) {
  console.error('يجب ضبط LOAD_TEST_DB_URL و LOAD_TEST_SECRET');
  process.exit(1);
}

const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
const redisClient = new Redis(process.env.REDIS_URL || 'redis://localhost:6390', { lazyConnect: false, maxRetriesPerRequest: 1 });
redisClient.on('error', () => {});

const results = [];
let failures = 0;
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  if (!pass) failures++;
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DRIVER_A = 900801;
const DRIVER_B = 900802;
const OWNER_ID = 100001;

function driverJwt(driverId) {
  return jwt.sign({ driverId, type: 'driver', id: driverId }, SECRET, { algorithm: 'HS256' });
}

async function seedRide({ status, driverId = null, scheduled = false, paymentMethod = 'cash', paymentStatus = 'UNPAID', savedPaymentMethodId = null }) {
  return prisma.ride.create({
    data: {
      userId: OWNER_ID,
      riderName: 'Simple Fix Rider',
      passengers: 1,
      pickupAddress: 'Testvej 1, København',
      dropoffAddress: 'Testvej 2, København',
      startLatLon: { lat: 55.6761, lon: 12.5683 },
      endLatLon: { lat: 55.6861, lon: 12.5783 },
      scheduled,
      pickupTime: new Date(),
      price: 120,
      status,
      driverId,
      explanation: 'simple-fix-test',
      paymentMethod,
      paymentStatus,
      savedPaymentMethodId,
      vehicleTypeId: 1,
    },
  });
}

async function resetDrivers() {
  const company = await prisma.partnerCompany.findFirst();
  for (const d of [{ id: DRIVER_A, car: 'LTFIXA' }, { id: DRIVER_B, car: 'LTFIXB' }]) {
    await prisma.comVehicles.deleteMany({ where: { regNumber: d.car } });
    await prisma.comVehicles.create({
      data: {
        comId: company.id, regNumber: d.car, make: 'FixTest', model: 'Sim', vehicleType: 'SEDAN5',
        year: 2024, color: 'gray', status: 1, lastLat: 55.6761, lastLon: 12.5683, lastLocationUpdate: new Date(),
      },
    });
    await prisma.comDriver.upsert({
      where: { id: d.id },
      update: { comId: company.id, isActive: true, car: d.car },
      create: {
        id: d.id, comId: company.id, cpr: '000000-9999', drFname: `Fix${d.id}`, drLname: 'Test', sex: 'MALE',
        drAddress: 'Testvej 1', drPhone: '30000119', licenceNr: `LIC${d.id}`, drCard: `CARD${d.id}`,
        drUsername: `lt_fix_${d.id}`, drPass: 'unused', car: d.car, isActive: true, isOnline: false, isBusy: false,
      },
    });
    await prisma.comDriver.updateMany({
      where: { id: d.id },
      data: { currentRideId: null, isBusy: false, rideAccepted: 0, queuedRideId: null, isOnline: false, isActive: true },
    });
  }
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

function connectSocket(token) {
  return new Promise((resolve) => {
    const s = io(BASE, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 8000 });
    let settled = false;
    const finish = (connected) => { if (!settled) { settled = true; resolve({ socket: s, connected }); if (!connected) s.close(); } };
    const timer = setTimeout(() => finish(false), 9000);
    s.on('connect', () => setTimeout(() => { if (!settled) { clearTimeout(timer); finish(true); } }, 700));
    s.on('connect_error', () => { clearTimeout(timer); finish(false); });
    s.on('disconnect', () => { if (!settled) { clearTimeout(timer); finish(false); } });
  });
}

// =============================================================================
// وضع الوحدة
// =============================================================================
async function runUnitTests() {
  console.log('===== وضع الوحدة (MySQL حقيقي، بدون خادم) =====');
  await resetDrivers();
  const staleRides = await prisma.ride.findMany({ where: { explanation: 'simple-fix-test' }, select: { id: true } });
  if (staleRides.length) {
    const ids = staleRides.map((r) => r.id);
    await prisma.invoice.deleteMany({ where: { rideId: { in: ids } } });
    await prisma.priceAdjustment.deleteMany({ where: { rideId: { in: ids } } });
    await prisma.priceDispute.deleteMany({ where: { rideId: { in: ids } } });
    await prisma.rideSettlement.deleteMany({ where: { rideId: { in: ids } } });
  }
  await prisma.ride.deleteMany({ where: { explanation: 'simple-fix-test' } });
  await prisma.userPaymentMethod.deleteMany({ where: { userId: OWNER_ID } });
  await prisma.user.upsert({
    where: { id: OWNER_ID },
    update: {},
    create: {
      id: OWNER_ID, email: 'lt_simplefix@test.local', hashedPassword: 'x', firstName: 'Simple', lastName: 'Fix',
      phone: '30000199', address: 'Testvej 1', role: 'USER',
    },
  });

  const { acceptChainRide } = require('../lib/chain-acceptance');
  const { completeRide } = require('../lib/ride-completion');
  const {
    settlePendingSettlements,
    settleSingleRide,
    applyMeterApproval,
    applyMeterDispute,
    resolvePriceDispute,
    reconcileMeterInvoice,
    recordCustomerPriceOnDispute,
    settlePriceAdjustment,
  } = require('../lib/ride-settlement');

  // U1: قبول سلسلة ناجح
  const currentRide = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A });
  const chainRide1 = await seedRide({ status: 'CONFIRMED' });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: currentRide.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });

  const r1 = await acceptChainRide(prisma, { rideId: chainRide1.id, driverId: DRIVER_A, expectedCurrentRideId: currentRide.id });
  const chainRide1Db = await prisma.ride.findUnique({ where: { id: chainRide1.id }, select: { status: true, driverId: true, chainFromRideId: true } });
  const driver1Db = await prisma.comDriver.findUnique({ where: { id: DRIVER_A }, select: { queuedRideId: true } });
  record(
    'U1 قبول سلسلة → QUEUED + queuedRideId مطابق',
    r1.ok === true && chainRide1Db.status === 'QUEUED' && chainRide1Db.driverId === DRIVER_A && driver1Db.queuedRideId === chainRide1.id && chainRide1Db.chainFromRideId === currentRide.id,
    JSON.stringify({ ok: r1.ok, status: chainRide1Db.status, queued: driver1Db.queuedRideId })
  );

  // U2: تراجع كامل عند فشل شرط السائق (currentRideId توقع قديم — محاكاة سباق)
  const chainRide2 = await seedRide({ status: 'CONFIRMED' });
  const r2 = await acceptChainRide(prisma, { rideId: chainRide2.id, driverId: DRIVER_A, expectedCurrentRideId: 999999 });
  const chainRide2Db = await prisma.ride.findUnique({ where: { id: chainRide2.id }, select: { status: true, driverId: true } });
  const driver2Db = await prisma.comDriver.findUnique({ where: { id: DRIVER_A }, select: { queuedRideId: true } });
  record(
    'U2 فشل شرط السائق → تراجع كامل (الرحلة تعود CONFIRMED)',
    r2.ok === false && chainRide2Db.status === 'CONFIRMED' && chainRide2Db.driverId === null && driver2Db.queuedRideId === chainRide1.id,
    JSON.stringify({ ok: r2.ok, status: chainRide2Db.status, driverId: chainRide2Db.driverId })
  );

  // U3: منع رحلتين متسلسلتين متعارضتين (queuedRideId محجوز مسبقاً)
  const chainRide3 = await seedRide({ status: 'CONFIRMED' });
  const r3 = await acceptChainRide(prisma, { rideId: chainRide3.id, driverId: DRIVER_A, expectedCurrentRideId: currentRide.id });
  const chainRide3Db = await prisma.ride.findUnique({ where: { id: chainRide3.id }, select: { status: true, driverId: true } });
  record(
    'U3 سلسلة ثانية متعارضة → مرفوضة مع تراجع الرحلة',
    r3.ok === false && chainRide3Db.status === 'CONFIRMED' && chainRide3Db.driverId === null,
    JSON.stringify({ ok: r3.ok, status: chainRide3Db.status })
  );

  // U4: الإكمال يحرر السائق فوراً حتى لو كانت خدمة الدفع غير متاحة
  // (موفر غير مدعوم = فشل تحصيل مؤكد بلا أي اتصال خارجي).
  const paypalMethod = await prisma.userPaymentMethod.create({
    data: { userId: OWNER_ID, type: 'paypal', provider: 'paypal', token: 'enc-test-token', isActive: true },
  });
  const rideCard = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card', savedPaymentMethodId: paypalMethod.id });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideCard.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });

  const c1 = await completeRide({ rideId: rideCard.id, driver: { id: DRIVER_A } });
  const driverAfterC1 = await prisma.comDriver.findUnique({ where: { id: DRIVER_A }, select: { currentRideId: true, isBusy: true } });
  const taskCard = await prisma.rideSettlement.findUnique({ where: { rideId: rideCard.id } });
  record(
    'U4 إكمال يحرر السائق فوراً مع مهمة تسوية PENDING (الدفع لا يعطّل الإكمال)',
    c1.ok === true && c1.settlementStatus === 'PENDING' && driverAfterC1.currentRideId === null && driverAfterC1.isBusy === false && taskCard?.status === 'PENDING' && taskCard.settlementKey === `settle_${rideCard.id}`,
    JSON.stringify({ settlement: c1.settlementStatus, task: taskCard?.status })
  );

  // U4b: تشغيل العامل — فشل التحصيل يُسجل كفشل قابل للإعادة والرحلة تبقى مكتملة
  await settlePendingSettlements();
  const taskCardAfter = await prisma.rideSettlement.findUnique({ where: { rideId: rideCard.id } });
  const rideCardAfter = await prisma.ride.findUnique({ where: { id: rideCard.id }, select: { status: true } });
  record(
    'U4b فشل مؤقت للتحصيل → مهمة FAILED قابلة للإعادة والرحلة تبقى COMPLETED',
    taskCardAfter?.status === 'FAILED' && taskCardAfter.nextRetryAt !== null && rideCardAfter.status === 'COMPLETED',
    JSON.stringify({ task: taskCardAfter?.status, attempts: taskCardAfter?.attempts })
  );

  // U5: رفض انتقال غير قانوني (CONFIRMED → COMPLETED)
  const rideBad = await seedRide({ status: 'CONFIRMED', driverId: DRIVER_A });
  const cBad = await completeRide({ rideId: rideBad.id, driver: { id: DRIVER_A } });
  record('U5 إكمال من CONFIRMED → رفض 409', cBad.ok === false && cBad.status === 409, JSON.stringify({ ok: cBad.ok, status: cBad.status, reason: cBad.reason }));

  // U6: استعادة مهمة تسوية ناقصة (كاش بإثبات استلام موثق) → PAID + فاتورة واحدة
  // (المبلغ الذي يدخله السائق عند الإكمال = تأكيد استلام النقد)
  const rideCash = await seedRide({ status: 'PICKED_UP', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideCash.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  const s1 = await completeRide({ rideId: rideCash.id, driver: { id: DRIVER_A }, meterPrice: 120 });
  const sweep1 = await settlePendingSettlements();
  const taskCash = await prisma.rideSettlement.findUnique({ where: { rideId: rideCash.id } });
  const invoicesCash = await prisma.invoice.findMany({ where: { rideId: rideCash.id, status: 1 } });
  const rideCashDb = await prisma.ride.findUnique({ where: { id: rideCash.id }, select: { paymentStatus: true } });
  record(
    'U6 استعادة تسوية كاش → PAID + فاتورة واحدة + دفع مسجل',
    s1.ok === true && taskCash?.status === 'PAID' && invoicesCash.length === 1 && invoicesCash[0].paymentStatus === 'PAID' && rideCashDb.paymentStatus === 'PAID' && sweep1.succeeded >= 1,
    JSON.stringify({ task: taskCash?.status, invoices: invoicesCash.length, paid: rideCashDb.paymentStatus })
  );

  // U6b: إعادة تشغيل العامل لا يكرر الفاتورة ولا يغيّر المفتاح الثابت
  const keyBefore = taskCash.settlementKey;
  const sweep2 = await settlePendingSettlements();
  const invoicesCash2 = await prisma.invoice.findMany({ where: { rideId: rideCash.id, status: 1 } });
  const taskCash2 = await prisma.rideSettlement.findUnique({ where: { rideId: rideCash.id } });
  record(
    'U6b إعادة تشغيل العامل → لا فاتورة ثانية ومفتاح Idempotency ثابت',
    sweep2.processed === 0 && invoicesCash2.length === 1 && taskCash2?.status === 'PAID' && taskCash2.settlementKey === keyBefore,
    JSON.stringify({ processed: sweep2.processed, invoices: invoicesCash2.length, key: taskCash2?.settlementKey })
  );

  // U7: منع تحصيل Stripe مرتين — رحلة مدفوعة فعلياً (paymentRef) → لا تحصيل
  const ridePrepaid = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card', paymentStatus: 'PAID', savedPaymentMethodId: paypalMethod.id });
  await prisma.ride.update({ where: { id: ridePrepaid.id }, data: { paymentRef: 'pi_simulated_123' } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: ridePrepaid.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: ridePrepaid.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const taskPrepaid = await prisma.rideSettlement.findUnique({ where: { rideId: ridePrepaid.id } });
  const ridePrepaidDb = await prisma.ride.findUnique({ where: { id: ridePrepaid.id }, select: { paymentRef: true } });
  const invoicesPrepaid = await prisma.invoice.findMany({ where: { rideId: ridePrepaid.id, status: 1 } });
  record(
    'U7 دفع مسجل مسبقاً → تسوية PAID دون تحصيل ثانٍ (نفس المرجع)',
    taskPrepaid?.status === 'PAID' && ridePrepaidDb.paymentRef === 'pi_simulated_123' && invoicesPrepaid.length === 1 && invoicesPrepaid[0].paymentRef === 'pi_simulated_123',
    JSON.stringify({ task: taskPrepaid?.status, ref: ridePrepaidDb.paymentRef })
  );

  // U8: إكمال إداري عبر الخدمة المركزية (بدون تجاوز التسوية)
  // (إثبات استلام النقد موثق عبر meterPrice — محاكاة إدخال السائق)
  const rideAdmin = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideAdmin.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  const cAdmin = await completeRide({ rideId: rideAdmin.id, driver: { id: DRIVER_A }, allowUnassigned: true, adminUserId: 999, adminNote: 'Completed by admin', meterPrice: 120 });
  const taskAdmin = await prisma.rideSettlement.findUnique({ where: { rideId: rideAdmin.id } });
  await settlePendingSettlements();
  const taskAdminAfter = await prisma.rideSettlement.findUnique({ where: { rideId: rideAdmin.id } });
  record(
    'U8 ADMIN_COMPLETE → مهمة تسوية عادية + توثيق المدير + تسوية ناجحة',
    cAdmin.ok === true && taskAdmin?.completedByAdminId === 999 && taskAdminAfter?.status === 'PAID',
    JSON.stringify({ task: taskAdminAfter?.status, adminId: taskAdmin?.completedByAdminId })
  );

  // U9: إغلاق إداري دون تحصيل — سبب موثق + لا تحصيل لاحق
  const rideClose = await seedRide({ status: 'PICKED_UP', driverId: DRIVER_A, paymentMethod: 'card', savedPaymentMethodId: paypalMethod.id });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideClose.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  const cClose = await completeRide({ rideId: rideClose.id, driver: { id: DRIVER_A }, closeWithoutCharge: true, closeReason: 'Test mistake - no charge', adminUserId: 999 });
  const taskClose = await prisma.rideSettlement.findUnique({ where: { rideId: rideClose.id } });
  await settlePendingSettlements();
  const taskCloseAfter = await prisma.rideSettlement.findUnique({ where: { rideId: rideClose.id } });
  const invoicesClose = await prisma.invoice.findMany({ where: { rideId: rideClose.id, status: 1 } });
  const rideCloseDb = await prisma.ride.findUnique({ where: { id: rideClose.id }, select: { status: true, paymentStatus: true } });
  record(
    'U9 إغلاق دون تحصيل → مهمة CANCELED + سبب موثق + لا فاتورة ولا دفع',
    cClose.ok === true && taskClose?.status === 'CANCELED' && taskClose.closedByAdmin === true && taskClose.closeReason === 'Test mistake - no charge' && taskCloseAfter?.status === 'CANCELED' && invoicesClose.length === 0 && rideCloseDb.status === 'COMPLETED' && rideCloseDb.paymentStatus !== 'PAID',
    JSON.stringify({ task: taskCloseAfter?.status, invoices: invoicesClose.length, reason: taskClose?.closeReason })
  );

  // U9b: إغلاق دون تحصيل لرحلة مدفوعة فعلياً → رفض (الاسترداد مسار منفصل)
  const cClosePaid = await completeRide({ rideId: ridePrepaid.id, driver: { id: DRIVER_A }, closeWithoutCharge: true, closeReason: 'x', adminUserId: 999 });
  record(
    'U9b إغلاق دون تحصيل لرحلة مدفوعة → رفض 409',
    cClosePaid.ok === false && cClosePaid.status === 409 && cClosePaid.reason === 'already_paid_use_refund_flow',
    JSON.stringify({ ok: cClosePaid.ok, status: cClosePaid.status, reason: cClosePaid.reason })
  );

  // U10: سباق مسار GPS الاحتياطي — التحديث الذري لا يكتب قديماً فوق أحدث
  const gpsVehicle = await prisma.comVehicles.findFirst({ where: { regNumber: 'LTFIXA' } });
  const tOld = new Date(Date.now() - 5000);
  const tNew = new Date(Date.now() + 5000);
  await prisma.comVehicles.update({ where: { id: gpsVehicle.id }, data: { lastLocationUpdate: tNew, lastLat: 55.7, lastLon: 12.6 } });
  const olderWrite = await prisma.comVehicles.updateMany({
    where: { id: gpsVehicle.id, lastLocationUpdate: { lt: tOld } },
    data: { lastLat: 55.1, lastLon: 12.1, lastLocationUpdate: tOld },
  });
  const gpsAfter = await prisma.comVehicles.findUnique({ where: { id: gpsVehicle.id }, select: { lastLat: true, lastLocationUpdate: true } });
  record(
    'U10 تحديث GPS الذري — الأقدم لا يتجاوز الأحدث (count=0)',
    olderWrite.count === 0 && gpsAfter.lastLat === 55.7,
    JSON.stringify({ older: olderWrite.count, lat: gpsAfter.lastLat })
  );

  // ===========================================================================
  // منطق النقد الثلاثي الحالات (سعر العداد)
  // ===========================================================================

  // S1: مبلغ السائق مطابق للتقدير → اعتماد فوري بلا تأكيد (لا WA)
  const cashEqual = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: cashEqual.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: cashEqual.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  const s1c = await completeRide({ rideId: cashEqual.id, driver: { id: DRIVER_A }, meterPrice: 300 });
  const cashEqualDb = await prisma.ride.findUnique({ where: { id: cashEqual.id } });
  record(
    'S1 نقد مطابق للتقدير → اعتماد فوري APPROVED بلا تأكيد',
    s1c.ok === true && s1c.meterConfirmationNeeded === false && s1c.meterDecision === 'APPROVED' &&
    cashEqualDb.meterPriceStatus === 'CONFIRMED' && cashEqualDb.finalPriceOre === 30000 && cashEqualDb.priceDifferenceOre === 0,
    JSON.stringify({ needed: s1c.meterConfirmationNeeded, decision: cashEqualDb.meterPriceDecision, finalOre: cashEqualDb.finalPriceOre })
  );
  await settlePendingSettlements();
  const cashEqualTask = await prisma.rideSettlement.findUnique({ where: { rideId: cashEqual.id } });
  const cashEqualInvoice = await prisma.invoice.findFirst({ where: { rideId: cashEqual.id, status: 1 } });
  record(
    'S1b تسوية النقد المطابق → PAID بفاتورة بالمبلغ المعتمد',
    cashEqualTask?.status === 'PAID' && cashEqualInvoice?.paymentAmount === 300,
    JSON.stringify({ task: cashEqualTask?.status, invoiceAmount: cashEqualInvoice?.paymentAmount })
  );

  // S2: مبلغ السائق مختلف (350) والعميل يوافق → اعتماد 350 مع حفظ القيم الثلاث
  const cashApprove = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: cashApprove.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: cashApprove.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  const s2c = await completeRide({ rideId: cashApprove.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  record(
    'S2pre مبلغ مختلف → بانتظار قرار العميل (PENDING + فرق +50)',
    s2c.ok === true && s2c.meterConfirmationNeeded === true && s2c.meterDecision === null,
    JSON.stringify({ needed: s2c.meterConfirmationNeeded })
  );
  const approval = await applyMeterApproval(cashApprove.id);
  const cashApproveDb = await prisma.ride.findUnique({ where: { id: cashApprove.id } });
  record(
    'S2 موافقة العميل → اعتماد 350 مع حفظ المقارنة (price=300, driver=350, final=350)',
    approval.ok === true && cashApproveDb.price === 300 && cashApproveDb.meterPriceDriver === 350 &&
    cashApproveDb.finalPriceOre === 35000 && cashApproveDb.meterPriceDecision === 'APPROVED' && cashApproveDb.priceDifferenceOre === 5000,
    JSON.stringify({ estimated: cashApproveDb.price, driver: cashApproveDb.meterPriceDriver, finalOre: cashApproveDb.finalPriceOre, diff: cashApproveDb.priceDifferenceOre })
  );
  await settlePendingSettlements();
  const cashApproveInvoice = await prisma.invoice.findFirst({ where: { rideId: cashApprove.id, status: 1 } });
  record(
    'S2b فاتورة الموافقة بالمبلغ المعتمد (350)',
    cashApproveInvoice?.paymentAmount === 350,
    JSON.stringify({ invoiceAmount: cashApproveInvoice?.paymentAmount })
  );

  // S2c: تكرار تأكيد العميل → Idempotent (لا تعديل ولا قضية ولا رسالة جديدة)
  const approvalAgain = await applyMeterApproval(cashApprove.id);
  const cashApproveDb2 = await prisma.ride.findUnique({ where: { id: cashApprove.id } });
  const disputesAfterApproval = await prisma.priceDispute.findMany({ where: { rideId: cashApprove.id } });
  record(
    'S2c تكرار التأكيد → مرفوض بأمان (لا تأثير)',
    approvalAgain.ok === false && cashApproveDb2.finalPriceOre === 35000 && disputesAfterApproval.length === 0,
    JSON.stringify({ ok: approvalAgain.ok, finalOre: cashApproveDb2.finalPriceOre })
  );

  // S3: مبلغ السائق مختلف (350) والعميل يعترض → اعتماد المقدر 300 + قضية إدارية
  const cashDispute = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: cashDispute.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: cashDispute.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: cashDispute.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  const dispute = await applyMeterDispute(cashDispute.id);
  const cashDisputeDb = await prisma.ride.findUnique({ where: { id: cashDispute.id } });
  const disputeCase = await prisma.priceDispute.findFirst({ where: { rideId: cashDispute.id } });
  record(
    'S3 اعتراض العميل → اعتماد المقدر 300 + قضية إدارية كاملة (350/300/فرق 50)',
    dispute.ok === true && cashDisputeDb.finalPriceOre === 30000 && cashDisputeDb.price === 300 &&
    cashDisputeDb.meterPriceDriver === 350 && cashDisputeDb.meterPriceDecision === 'DISPUTED' &&
    disputeCase != null && disputeCase.estimatedPriceOre === 30000 && disputeCase.driverPriceOre === 35000 &&
    disputeCase.differenceOre === 5000 && disputeCase.customerReply === 'DISPUTED',
    JSON.stringify({ finalOre: cashDisputeDb.finalPriceOre, driver: cashDisputeDb.meterPriceDriver, case: disputeCase?.decision })
  );
  await settlePendingSettlements();
  const cashDisputeInvoice = await prisma.invoice.findFirst({ where: { rideId: cashDispute.id, status: 1 } });
  record(
    'S3b فاتورة الاعتراض بالمبلغ المقدر (300) — لا فاتورة بالمبلغ المختلف عليه',
    cashDisputeInvoice?.paymentAmount === 300,
    JSON.stringify({ invoiceAmount: cashDisputeInvoice?.paymentAmount })
  );

  // S3c: تكرار الاعتراض → قضية واحدة فقط
  const disputeAgain = await applyMeterDispute(cashDispute.id);
  const disputeCases = await prisma.priceDispute.findMany({ where: { rideId: cashDispute.id } });
  record(
    'S3c تكرار الاعتراض → Idempotent (قضية واحدة)',
    disputeAgain.ok === false && disputeCases.length === 1,
    JSON.stringify({ ok: disputeAgain.ok, cases: disputeCases.length })
  );

  // S4: عدم استجابة العميل → اعتماد المقدر + قضية NO_RESPONSE (بعد المهلة)
  const cashNoResp = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: cashNoResp.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: cashNoResp.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  const s4c = await completeRide({ rideId: cashNoResp.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  // جعل وقت الإكمال قديماً لتجاوز مهلة عدم الاستجابة (2500ms)
  await prisma.ride.update({ where: { id: cashNoResp.id }, data: { droppedAt: new Date(Date.now() - 10000) } });
  const taskBeforeTimeout = await prisma.rideSettlement.findUnique({ where: { rideId: cashNoResp.id } });
  const sweepTimeout = await settlePendingSettlements();
  const cashNoRespDb = await prisma.ride.findUnique({ where: { id: cashNoResp.id } });
  const noRespCase = await prisma.priceDispute.findFirst({ where: { rideId: cashNoResp.id } });
  const noRespTask = await prisma.rideSettlement.findUnique({ where: { rideId: cashNoResp.id } });
  record(
    'S4 عدم استجابة العميل → اعتماد المقدر مؤقتاً + قضية NO_RESPONSE + اكتمال التسوية',
    s4c.ok === true && s4c.meterConfirmationNeeded === true &&
    taskBeforeTimeout?.status === 'PENDING' && cashNoRespDb.meterPriceDecision === 'NO_RESPONSE' &&
    cashNoRespDb.finalPriceOre === 30000 && noRespCase?.decision === 'NO_RESPONSE' && noRespTask?.status === 'PAID',
    JSON.stringify({ decision: cashNoRespDb.meterPriceDecision, case: noRespCase?.decision, task: noRespTask?.status })
  );

  // S5: الإكمال الإداري دون سائق (لا معرف وهمي)
  const adminNoDriver = await seedRide({ status: 'DISPATCHED', driverId: null });
  const s5c = await completeRide({ rideId: adminNoDriver.id, driver: null, allowUnassigned: true, adminUserId: 999, adminNote: 'Admin completed unassigned ride' });
  const adminNoDriverDb = await prisma.ride.findUnique({ where: { id: adminNoDriver.id } });
  const adminNoDriverTask = await prisma.rideSettlement.findUnique({ where: { rideId: adminNoDriver.id } });
  record(
    'S5 إكمال إداري بلا سائق → COMPLETED + مهمة تسوية موثقة (لا تحديث سائق وهمي)',
    s5c.ok === true && adminNoDriverDb.status === 'COMPLETED' && adminNoDriverTask?.completedByAdminId === 999 && s5c.driver === null,
    JSON.stringify({ ok: s5c.ok, status: adminNoDriverDb.status, adminId: adminNoDriverTask?.completedByAdminId })
  );

  // S6: منع الإكمال الإداري بلا سائق من غير مدير (guard 403)
  const s6c = await completeRide({ rideId: adminNoDriver.id, driver: null, allowUnassigned: true });
  record(
    'S6 allowUnassigned بلا هوية إدارية → رفض 403',
    s6c.ok === false && s6c.status === 403 && s6c.reason === 'admin_required_for_unassigned_completion',
    JSON.stringify({ ok: s6c.ok, status: s6c.status })
  );

  // S7: إغلاق إداري مع تفويض Stripe قيد التنفيذ → رفض (غير محسوم)
  const rideAuthorized = await seedRide({ status: 'PICKED_UP', driverId: DRIVER_A, paymentMethod: 'card', paymentStatus: 'AUTHORIZED', savedPaymentMethodId: paypalMethod.id });
  await prisma.ride.update({ where: { id: rideAuthorized.id }, data: { paymentRef: 'pi_authorized_test' } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideAuthorized.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  const s7c = await completeRide({ rideId: rideAuthorized.id, driver: { id: DRIVER_A }, closeWithoutCharge: true, closeReason: 'x', adminUserId: 999 });
  record(
    'S7 إغلاق دون تحصيل مع تفويض Stripe قيد التنفيذ → رفض 409',
    s7c.ok === false && s7c.status === 409 && s7c.reason === 'payment_authorization_in_flight',
    JSON.stringify({ ok: s7c.ok, status: s7c.status, reason: s7c.reason })
  );
  // تنظيف الرحلة المعلقة
  await prisma.ride.update({ where: { id: rideAuthorized.id }, data: { paymentRef: null, paymentStatus: 'UNPAID' } });
  const s7b = await completeRide({ rideId: rideAuthorized.id, driver: { id: DRIVER_A }, closeWithoutCharge: true, closeReason: 'cleared auth', adminUserId: 999 });
  record(
    'S7b بعد زوال التفويض → إغلاق ناجح',
    s7b.ok === true,
    JSON.stringify({ ok: s7b.ok })
  );

  // S8: settleSingleRide إداري — Idempotent بلا تحصيل ثانٍ لرحلة مدفوعة
  const rideAdminSingle = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card', paymentStatus: 'PAID', savedPaymentMethodId: paypalMethod.id });
  await prisma.ride.update({ where: { id: rideAdminSingle.id }, data: { paymentRef: 'pi_admin_single' } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideAdminSingle.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: rideAdminSingle.id, driver: { id: DRIVER_A } });
  const single1 = await settleSingleRide(rideAdminSingle.id);
  const single2 = await settleSingleRide(rideAdminSingle.id);
  const rideAdminSingleDb = await prisma.ride.findUnique({ where: { id: rideAdminSingle.id }, select: { paymentRef: true } });
  const singleInvoices = await prisma.invoice.findMany({ where: { rideId: rideAdminSingle.id, status: 1 } });
  record(
    'S8 معالجة إدارية واحدة مكررة → لا تحصيل ثانٍ ولا فاتورة ثانية',
    single1.ok === true && single2.ok === true && rideAdminSingleDb.paymentRef === 'pi_admin_single' && singleInvoices.length === 1,
    JSON.stringify({ s1: single1.settlementStatus, s2: single2.settlementStatus, invoices: singleInvoices.length })
  );

  // ===========================================================================
  // R: سباقات القرار وحالات التسوية الدقيقة وتصحيحات الأسعار
  // ===========================================================================

  // R1: موافقة العميل تفوز قبل انتهاء المهلة → لا قضية NO_RESPONSE
  const raceApprove = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: raceApprove.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: raceApprove.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: raceApprove.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  await prisma.ride.update({ where: { id: raceApprove.id }, data: { droppedAt: new Date(Date.now() - 10000) } });
  const raceApproval = await applyMeterApproval(raceApprove.id); // الموافقة أولاً
  const raceSweep1 = await settlePendingSettlements(); // ثم العامل (المهلة منتهية)
  const raceApproveDb = await prisma.ride.findUnique({ where: { id: raceApprove.id } });
  const raceApproveCases = await prisma.priceDispute.findMany({ where: { rideId: raceApprove.id } });
  record(
    'R1 موافقة تفوز قبل المهلة → لا قضية NO_RESPONSE والقرار يبقى APPROVED',
    raceApproval.ok === true && raceApproveDb.meterPriceDecision === 'APPROVED' && raceApproveCases.length === 0 && raceApproveDb.finalPriceOre === 35000,
    JSON.stringify({ decision: raceApproveDb.meterPriceDecision, cases: raceApproveCases.length })
  );

  // R2: المهلة تقرر NO_RESPONSE أولاً → موافقة متأخرة لا تغيّر القرار النهائي
  const raceTimeout = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: raceTimeout.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: raceTimeout.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: raceTimeout.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  await prisma.ride.update({ where: { id: raceTimeout.id }, data: { droppedAt: new Date(Date.now() - 10000) } });
  await settlePendingSettlements(); // العامل يقرر NO_RESPONSE أولاً
  const lateApproval = await applyMeterApproval(raceTimeout.id); // موافقة متأخرة
  const raceTimeoutDb = await prisma.ride.findUnique({ where: { id: raceTimeout.id } });
  const raceTimeoutCases = await prisma.priceDispute.findMany({ where: { rideId: raceTimeout.id } });
  record(
    'R2 موافقة متأخرة بعد قرار نهائي → مرفوضة والقرار يبقى NO_RESPONSE',
    lateApproval.ok === false && raceTimeoutDb.meterPriceDecision === 'NO_RESPONSE' && raceTimeoutDb.finalPriceOre === 30000 && raceTimeoutCases.length === 1,
    JSON.stringify({ late: lateApproval.ok, decision: raceTimeoutDb.meterPriceDecision, cases: raceTimeoutCases.length })
  );

  // R3: حالة التسوية INVOICED — فاتورة صادرة غير مدفوعة ≠ PAID
  const rideInvoiced = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'invoice' });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideInvoiced.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: rideInvoiced.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const taskInvoiced = await prisma.rideSettlement.findUnique({ where: { rideId: rideInvoiced.id } });
  const invoiceInvoiced = await prisma.invoice.findFirst({ where: { rideId: rideInvoiced.id, status: 1 } });
  const rideInvoicedDb = await prisma.ride.findUnique({ where: { id: rideInvoiced.id }, select: { paymentStatus: true } });
  const singleInvoiced = await settleSingleRide(rideInvoiced.id);
  record(
    'R3 تسوية بلا تحصيل → INVOICED (الفاتورة UNPAID) وليس PAID',
    taskInvoiced?.status === 'INVOICED' && invoiceInvoiced?.paymentStatus === 'UNPAID' && rideInvoicedDb.paymentStatus !== 'PAID' && singleInvoiced.ok === true && singleInvoiced.settlementStatus === 'INVOICED',
    JSON.stringify({ task: taskInvoiced?.status, invoice: invoiceInvoiced?.paymentStatus, single: singleInvoiced.settlementStatus })
  );

  // R4: تصحيح سعر فاتورة مدفوعة (خفض) — دفع عبر المنصة → CREDIT/PENDING_REFUND
  const ridePaidCorr = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card' });
  await prisma.ride.update({ where: { id: ridePaidCorr.id }, data: { price: 300, paymentStatus: 'PAID', meterPriceDriver: 350, meterPriceStatus: 'DISPUTED', meterPriceDecision: 'DISPUTED', finalPriceOre: 30000, finalPrice: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: ridePaidCorr.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: ridePaidCorr.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const paidInvoice = await prisma.invoice.findFirst({ where: { rideId: ridePaidCorr.id, status: 1 } });
  await prisma.invoice.update({ where: { id: paidInvoice.id }, data: { paymentAmount: 300, paymentStatus: 'PAID' } });
  await prisma.priceDispute.create({
    data: { rideId: ridePaidCorr.id, userId: OWNER_ID, driverId: DRIVER_A, estimatedPriceOre: 30000, driverPriceOre: 35000, differenceOre: 5000, decision: 'DISPUTED', customerReply: 'DISPUTED' },
  });
  const corr1 = await resolvePriceDispute(999, ridePaidCorr.id, 250, 'Customer complaint upheld');
  const paidInvoiceAfter = await prisma.invoice.findFirst({ where: { rideId: ridePaidCorr.id, status: 1 } });
  record(
    'R4 تصحيح فاتورة مدفوعة (خفض) → الفاتورة لا تُعدل + CREDIT/PENDING_REFUND',
    corr1.ok === true && corr1.adjustment?.kind === 'CREDIT' && corr1.adjustment?.status === 'PENDING_REFUND' &&
    corr1.adjustment?.differenceOre === -5000 && paidInvoiceAfter?.paymentAmount === 300,
    JSON.stringify({ kind: corr1.adjustment?.kind, status: corr1.adjustment?.status, invoice: paidInvoiceAfter?.paymentAmount })
  );

  // R5: تصحيح فاتورة مدفوعة (رفع) — دفع عبر المنصة → ADDITIONAL/PENDING_CHARGE
  const ridePaidUp = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card' });
  await prisma.ride.update({ where: { id: ridePaidUp.id }, data: { price: 300, paymentStatus: 'PAID' } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: ridePaidUp.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: ridePaidUp.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const paidInvoiceUp = await prisma.invoice.findFirst({ where: { rideId: ridePaidUp.id, status: 1 } });
  await prisma.invoice.update({ where: { id: paidInvoiceUp.id }, data: { paymentAmount: 300, paymentStatus: 'PAID' } });
  await prisma.priceDispute.create({
    data: { rideId: ridePaidUp.id, userId: OWNER_ID, driverId: DRIVER_A, estimatedPriceOre: 30000, driverPriceOre: 30000, differenceOre: 0, decision: 'DISPUTED', customerReply: 'DISPUTED' },
  });
  const corr2 = await resolvePriceDispute(999, ridePaidUp.id, 350, 'Admin adjustment');
  const paidInvoiceUpAfter = await prisma.invoice.findFirst({ where: { rideId: ridePaidUp.id, status: 1 } });
  record(
    'R5 تصحيح فاتورة مدفوعة (رفع) → ADDITIONAL/PENDING_CHARGE بلا تحصيل تلقائي',
    corr2.ok === true && corr2.adjustment?.kind === 'ADDITIONAL' && corr2.adjustment?.status === 'PENDING_CHARGE' &&
    corr2.adjustment?.differenceOre === 5000 && paidInvoiceUpAfter?.paymentAmount === 300,
    JSON.stringify({ kind: corr2.adjustment?.kind, status: corr2.adjustment?.status, invoice: paidInvoiceUpAfter?.paymentAmount })
  );

  // R6: تصحيح فاتورة غير مدفوعة → تحديث مباشر للمبلغ
  const rideUnpaidCorr = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'invoice' });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideUnpaidCorr.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: rideUnpaidCorr.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  await prisma.priceDispute.create({
    data: { rideId: rideUnpaidCorr.id, userId: OWNER_ID, driverId: DRIVER_A, estimatedPriceOre: 12000, driverPriceOre: 12000, differenceOre: 0, decision: 'DISPUTED', customerReply: 'DISPUTED' },
  });
  const corr3 = await resolvePriceDispute(999, rideUnpaidCorr.id, 350, 'Correction');
  const unpaidInvoiceAfter = await prisma.invoice.findFirst({ where: { rideId: rideUnpaidCorr.id, status: 1 } });
  record(
    'R6 تصحيح فاتورة غير مدفوعة → تحديث المبلغ مباشرة (بلا سجل تصحيح)',
    corr3.ok === true && corr3.invoiceUpdated === true && corr3.adjustment === null && unpaidInvoiceAfter?.paymentAmount === 350,
    JSON.stringify({ invoice: unpaidInvoiceAfter?.paymentAmount })
  );

  // R7: سباق قرارين متزامنين → قرار واحد فقط + قضية واحدة (قيد التفرد)
  const raceDup = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: raceDup.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: raceDup.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: raceDup.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  const [dupA, dupB] = await Promise.all([applyMeterDispute(raceDup.id), applyMeterDispute(raceDup.id)]);
  const dupCases = await prisma.priceDispute.findMany({ where: { rideId: raceDup.id } });
  const dupDb = await prisma.ride.findUnique({ where: { id: raceDup.id }, select: { meterPriceDecision: true } });
  record(
    'R7 سباق قرارين متزامنين → قرار واحد + قضية واحدة (تفرد DB)',
    dupCases.length === 1 && dupDb.meterPriceDecision === 'DISPUTED' && (dupA.ok !== dupB.ok),
    JSON.stringify({ a: dupA.ok, b: dupB.ok, cases: dupCases.length })
  );

  // R8: تسجيل المبلغ النقدي المستلم فعلياً — لا يضيع عند الاعتراض
  const cashRec = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: cashRec.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: cashRec.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: cashRec.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  await applyMeterDispute(cashRec.id);
  const cashRecDb = await prisma.ride.findUnique({ where: { id: cashRec.id }, select: { cashReceivedOre: true, finalPriceOre: true, meterPriceDriver: true } });
  record(
    'R8 المبلغ المستلم محفوظ (35000øre) رغم اعتماد المقدر (30000øre)',
    cashRecDb.cashReceivedOre === 35000 && cashRecDb.finalPriceOre === 30000 && cashRecDb.meterPriceDriver === 350,
    JSON.stringify({ received: cashRecDb.cashReceivedOre, final: cashRecDb.finalPriceOre })
  );

  // R9: إغلاق إداري لمهمة INVOICED → CANCELED + إبطال الفاتورة غير المدفوعة
  const rideCloseInv = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'invoice' });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideCloseInv.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: rideCloseInv.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const closeInv = await completeRide({ rideId: rideCloseInv.id, driver: { id: DRIVER_A }, closeWithoutCharge: true, closeReason: 'Invoice error', adminUserId: 999 });
  const closeInvTask = await prisma.rideSettlement.findUnique({ where: { rideId: rideCloseInv.id } });
  const closeInvInvoice = await prisma.invoice.findFirst({ where: { rideId: rideCloseInv.id }, orderBy: { createdAt: 'desc' } });
  record(
    'R9 إغلاق إداري لمهمة INVOICED → CANCELED + إبطال الفاتورة غير المدفوعة (سجل محفوظ)',
    closeInv.ok === true && closeInvTask?.status === 'CANCELED' && closeInvInvoice?.status === 0 && closeInvInvoice?.paymentStatus === 'UNPAID',
    JSON.stringify({ task: closeInvTask?.status, invoiceStatus: closeInvInvoice?.status })
  );

  // ===========================================================================
  // N: إصلاحات الجولة النهائية
  // ===========================================================================

  // N1: رحلة نقدية بلا إثبات استلام موثق → لا تُسجل PAID (فاتورة UNPAID + INVOICED)
  const cashNoReceipt = await seedRide({ status: 'PICKED_UP', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: cashNoReceipt.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: cashNoReceipt.id, driver: { id: DRIVER_A } }); // بلا meterPrice — لا إثبات استلام
  await settlePendingSettlements();
  const cashNoReceiptTask = await prisma.rideSettlement.findUnique({ where: { rideId: cashNoReceipt.id } });
  const cashNoReceiptInvoice = await prisma.invoice.findFirst({ where: { rideId: cashNoReceipt.id, status: 1 } });
  const cashNoReceiptRide = await prisma.ride.findUnique({ where: { id: cashNoReceipt.id }, select: { paymentStatus: true } });
  record(
    'N1 نقد بلا استلام موثق → INVOICED + فاتورة UNPAID (لا افتراض دفع)',
    cashNoReceiptTask?.status === 'INVOICED' && cashNoReceiptInvoice?.paymentStatus === 'UNPAID' && cashNoReceiptRide.paymentStatus !== 'PAID',
    JSON.stringify({ task: cashNoReceiptTask?.status, invoice: cashNoReceiptInvoice?.paymentStatus, ride: cashNoReceiptRide.paymentStatus })
  );

  // N2: سباق موافقة × عامل التسوية — الفاتورة تستخدم السعر النهائي الفائز دائماً
  for (let i = 0; i < 2; i++) {
    const raceInv = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
    await prisma.ride.update({ where: { id: raceInv.id }, data: { price: 300 } });
    await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: raceInv.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
    await completeRide({ rideId: raceInv.id, driver: { id: DRIVER_A }, meterPrice: 350 });
    await prisma.ride.update({ where: { id: raceInv.id }, data: { droppedAt: new Date(Date.now() - 10000) } });
    await Promise.all([applyMeterApproval(raceInv.id), settlePendingSettlements()]);
    const raceInvDb = await prisma.ride.findUnique({ where: { id: raceInv.id }, select: { finalPriceOre: true } });
    const raceInvInvoice = await prisma.invoice.findFirst({ where: { rideId: raceInv.id, status: 1 } });
    const match = raceInvInvoice && Math.round(raceInvInvoice.paymentAmount * 100) === raceInvDb.finalPriceOre;
    record(
      `N2-${i + 1} سباق الموافقة × العامل → الفاتورة تطابق السعر النهائي الفائز`,
      match === true && (raceInvDb.finalPriceOre === 35000 || raceInvDb.finalPriceOre === 30000),
      JSON.stringify({ finalOre: raceInvDb.finalPriceOre, invoiceOre: raceInvInvoice ? Math.round(raceInvInvoice.paymentAmount * 100) : null })
    );
    // تنظيف فوري لهذه الرحلة
    await prisma.invoice.deleteMany({ where: { rideId: raceInv.id } });
    await prisma.priceDispute.deleteMany({ where: { rideId: raceInv.id } });
    await prisma.priceAdjustment.deleteMany({ where: { rideId: raceInv.id } });
    await prisma.rideSettlement.deleteMany({ where: { rideId: raceInv.id } });
    await prisma.ride.delete({ where: { id: raceInv.id } });
  }

  // N3: تسجيل تسوية يدوية مرة واحدة فقط (توثيق بلا تنفيذ مالي) — دفع منصة
  const rideAdj = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card', paymentStatus: 'PAID', savedPaymentMethodId: paypalMethod.id });
  await prisma.ride.update({ where: { id: rideAdj.id }, data: { price: 300, paymentRef: 'pi_n3_test' } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: rideAdj.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: rideAdj.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const adjInvoice = await prisma.invoice.findFirst({ where: { rideId: rideAdj.id, status: 1 } });
  await prisma.invoice.update({ where: { id: adjInvoice.id }, data: { paymentStatus: 'PAID', paymentAmount: 300 } });
  await prisma.priceDispute.create({
    data: { rideId: rideAdj.id, userId: OWNER_ID, driverId: DRIVER_A, estimatedPriceOre: 30000, driverPriceOre: 30000, differenceOre: 0, decision: 'DISPUTED', customerReply: 'DISPUTED' },
  });
  const adjRes = await resolvePriceDispute(999, rideAdj.id, 250, 'Complaint upheld');
  const settleA = await settlePriceAdjustment(999, adjRes.adjustment.id, 'cash', 'REF-MANUAL-1');
  const settleB = await settlePriceAdjustment(999, adjRes.adjustment.id, 'bank_transfer', 'REF-2');
  const adjAfter = await prisma.priceAdjustment.findUnique({ where: { id: adjRes.adjustment.id } });
  record(
    'N3 تسجيل تسوية يدوية → مرة واحدة فقط + توثيق كامل',
    settleA.ok === true && settleB.ok === false && settleB.status === 409 && adjAfter?.status === 'SETTLED' &&
    adjAfter.settlementMethod === 'cash' && adjAfter.settlementRef === 'REF-MANUAL-1' && adjAfter.settledById === 999 && adjAfter.settledAt !== null,
    JSON.stringify({ first: settleA.ok, second: settleB.reason, method: adjAfter?.settlementMethod })
  );

  // ===========================================================================
  // W: إصلاحات الجولة الحالية (ردود متأخرة/سباقات الحسم/مزامنة الفاتورة/
  //    فروقات النقد)
  // ===========================================================================

  // W1: رد عميل متأخر بعد حسم القضية إدارياً → لا يعيد فتحها ولا يعدل شيئاً
  const w1Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: w1Ride.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: w1Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: w1Ride.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  await applyMeterDispute(w1Ride.id);
  const w1Resolve = await resolvePriceDispute(999, w1Ride.id, 300, 'Resolved by admin');
  const w1Late = await recordCustomerPriceOnDispute(w1Ride.id, 290, OWNER_ID);
  const w1RideDb = await prisma.ride.findUnique({ where: { id: w1Ride.id }, select: { meterPriceRider: true, meterPriceStatus: true, meterPriceDecision: true, finalPriceOre: true } });
  const w1DisputeDb = await prisma.priceDispute.findUnique({ where: { rideId: w1Ride.id } });
  record(
    'W1 رد متأخر بعد حسم إداري → مرفوض ولا يعيد فتح القضية ولا يعدل المبالغ',
    w1Resolve.ok === true && w1Late.ok === false && w1Late.reason === 'dispute_closed' &&
    w1RideDb.meterPriceStatus === 'DISPUTED' && w1RideDb.meterPriceDecision === 'DISPUTED' && w1RideDb.meterPriceRider === null && w1DisputeDb?.customerPriceOre === null && w1DisputeDb?.decision === 'RESOLVED',
    JSON.stringify({ late: w1Late.reason, dispute: w1DisputeDb?.decision, rider: w1RideDb.meterPriceRider })
  );

  // W2: مسؤولان يحسمان القضية نفسها بالتزامن → حسم واحد + سجل تصحيح واحد
  const w2Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: w2Ride.id }, data: { price: 300, paymentStatus: 'PAID' } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: w2Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: w2Ride.id, driver: { id: DRIVER_A }, meterPrice: 300 });
  await settlePendingSettlements();
  const w2Invoice = await prisma.invoice.findFirst({ where: { rideId: w2Ride.id, status: 1 } });
  await prisma.invoice.update({ where: { id: w2Invoice.id }, data: { paymentStatus: 'PAID', paymentAmount: 300 } });
  await prisma.priceDispute.create({
    data: { rideId: w2Ride.id, userId: OWNER_ID, driverId: DRIVER_A, estimatedPriceOre: 30000, driverPriceOre: 30000, differenceOre: 0, decision: 'DISPUTED', customerReply: 'DISPUTED' },
  });
  const [w2a, w2b] = await Promise.all([
    resolvePriceDispute(999, w2Ride.id, 250, 'Admin A'),
    resolvePriceDispute(998, w2Ride.id, 260, 'Admin B'),
  ]);
  const w2Adjustments = await prisma.priceAdjustment.findMany({ where: { rideId: w2Ride.id } });
  const w2DisputeDb = await prisma.priceDispute.findUnique({ where: { rideId: w2Ride.id } });
  const oneWon = (w2a.ok === true && w2b.ok === false && w2b.status === 409) || (w2b.ok === true && w2a.ok === false && w2a.status === 409);
  record(
    'W2 حسمان متزامنان → فائز واحد + already_resolved للثاني + سجل تصحيح واحد',
    oneWon && w2Adjustments.length === 1 && w2DisputeDb?.decision === 'RESOLVED',
    JSON.stringify({ a: w2a.ok, b: w2b.ok, adjustments: w2Adjustments.length, dispute: w2DisputeDb?.decision })
  );

  // W3a: مزامنة فاتورة غير مدفوعة بعد قرار العميل (موافقة)
  const w3Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'invoice' });
  await prisma.ride.update({ where: { id: w3Ride.id }, data: { price: 300, meterPriceDriver: 350, meterPriceStatus: 'PENDING', meterPriceDecision: null } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: w3Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: w3Ride.id, driver: { id: DRIVER_A } });
  await prisma.invoice.create({
    data: { invoiceNumber: `INV-${w3Ride.id}`, userId: OWNER_ID, rideId: w3Ride.id, dueDate: new Date(), status: 1, paymentStatus: 'UNPAID', paymentMethod: 'invoice', paymentAmount: 300 },
  });
  const w3Approve = await applyMeterApproval(w3Ride.id);
  const w3Invoice = await prisma.invoice.findUnique({ where: { invoiceNumber: `INV-${w3Ride.id}` } });
  const w3InvoiceCount = await prisma.invoice.count({ where: { rideId: w3Ride.id, status: 1 } });
  record(
    'W3a مزامنة فاتورة غير مدفوعة بعد الموافقة → تحديثها بالمبلغ المعتمد (350) بلا فاتورة جديدة',
    w3Approve.ok === true && w3Approve.invoiceSync === 'synced' && w3Invoice?.paymentAmount === 350 && w3InvoiceCount === 1,
    JSON.stringify({ sync: w3Approve.invoiceSync, amount: w3Invoice?.paymentAmount, invoices: w3InvoiceCount })
  );

  // W3b: استعادة مزامنة فاشلة — تحديث الفاتورة الموجودة بلا فاتورة جديدة
  const w3bRide = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'invoice' });
  await prisma.ride.update({ where: { id: w3bRide.id }, data: { price: 300, meterPriceDriver: 350, meterPriceStatus: 'PENDING', meterPriceDecision: null } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: w3bRide.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: w3bRide.id, driver: { id: DRIVER_A } });
  await prisma.invoice.create({
    data: { invoiceNumber: `INV-${w3bRide.id}`, userId: OWNER_ID, rideId: w3bRide.id, dueDate: new Date(), status: 1, paymentStatus: 'UNPAID', paymentMethod: 'invoice', paymentAmount: 300 },
  });
  const w3bApprove = await applyMeterApproval(w3bRide.id);
  // محاكاة بقايا فشل مزامنة: الفاتورة عادت للقديم
  await prisma.invoice.update({ where: { invoiceNumber: `INV-${w3bRide.id}` }, data: { paymentAmount: 300 } });
  const w3bRecover = await reconcileMeterInvoice(w3bRide.id, 35000);
  const w3bInvoice = await prisma.invoice.findUnique({ where: { invoiceNumber: `INV-${w3bRide.id}` } });
  const w3bInvoiceCount = await prisma.invoice.count({ where: { rideId: w3bRide.id, status: 1 } });
  record(
    'W3b استعادة المزامنة → تحديث الفاتورة الموجودة بلا فاتورة جديدة',
    w3bApprove.ok === true && w3bRecover === 'synced' && w3bInvoice?.paymentAmount === 350 && w3bInvoiceCount === 1,
    JSON.stringify({ recover: w3bRecover, amount: w3bInvoice?.paymentAmount, invoices: w3bInvoiceCount })
  );

  // W3c: فاتورة مدفوعة → المزامنة لا تمسها ('none')
  const w3cRide = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: w3cRide.id }, data: { price: 300, meterPriceDriver: 350, meterPriceStatus: 'PENDING', meterPriceDecision: null } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: w3cRide.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: w3cRide.id, driver: { id: DRIVER_A } });
  await prisma.invoice.create({
    data: { invoiceNumber: `INV-${w3cRide.id}`, userId: OWNER_ID, rideId: w3cRide.id, dueDate: new Date(), status: 1, paymentStatus: 'PAID', paymentMethod: 'cash', paymentAmount: 300, paymentDate: new Date() },
  });
  const w3cSync = await reconcileMeterInvoice(w3cRide.id, 35000);
  const w3cInvoice = await prisma.invoice.findUnique({ where: { invoiceNumber: `INV-${w3cRide.id}` } });
  record(
    'W3c فاتورة مدفوعة → لا تُمس أبداً',
    w3cSync === 'none' && w3cInvoice?.paymentAmount === 300,
    JSON.stringify({ sync: w3cSync, amount: w3cInvoice?.paymentAmount })
  );

  // W4: اختلاف العداد عن التقدير + اعتراض → قضية مراجعة فقط بلا أي التزام
  // مالي على العميل (لا Refund ولا Charge تلقائي — الدفع تم داخل السيارة)
  const w4Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'meter' });
  await prisma.ride.update({ where: { id: w4Ride.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: w4Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: w4Ride.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  await applyMeterDispute(w4Ride.id);
  const w4Adjustments = await prisma.priceAdjustment.findMany({ where: { rideId: w4Ride.id } });
  const w4RideDb = await prisma.ride.findUnique({ where: { id: w4Ride.id }, select: { cashReceivedOre: true, finalPriceOre: true, meterPriceDriver: true, paymentStatus: true } });
  const w4Dispute = await prisma.priceDispute.findUnique({ where: { rideId: w4Ride.id } });
  record(
    'W4 اختلاف عداد + اعتراض → قضية مراجعة فقط، بلا التزام مالي على العميل',
    w4Adjustments.length === 0 && w4RideDb.cashReceivedOre === 35000 && w4RideDb.finalPriceOre === 30000 &&
    w4RideDb.meterPriceDriver === 350 && w4Dispute?.differenceOre === 5000 && w4Dispute?.driverPriceOre === 35000,
    JSON.stringify({ adjustments: w4Adjustments.length, received: w4RideDb.cashReceivedOre, final: w4RideDb.finalPriceOre, caseDiff: w4Dispute?.differenceOre })
  );

  // W4b: نفس القاعدة للنقد — لا التزام مالي من اختلاف المبلغ
  const w4bRide = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: w4bRide.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: w4bRide.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: w4bRide.id, driver: { id: DRIVER_A }, meterPrice: 250 });
  await applyMeterDispute(w4bRide.id);
  const w4bAdjustments = await prisma.priceAdjustment.findMany({ where: { rideId: w4bRide.id } });
  record(
    'W4b اختلاف نقدي + اعتراض → لا التزام مالي تلقائي',
    w4bAdjustments.length === 0,
    JSON.stringify({ adjustments: w4bAdjustments.length })
  );

  // W4c: رحلة عداد بموافقة العميل → الدفع داخل السيارة موثق وليس دفعة شركة
  const w4cRide = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'meter' });
  await prisma.ride.update({ where: { id: w4cRide.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: w4cRide.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: w4cRide.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  await applyMeterApproval(w4cRide.id);
  await settlePendingSettlements();
  const w4cTask = await prisma.rideSettlement.findUnique({ where: { rideId: w4cRide.id } });
  const w4cInvoice = await prisma.invoice.findFirst({ where: { rideId: w4cRide.id, status: 1 } });
  const w4cRideDb = await prisma.ride.findUnique({ where: { id: w4cRide.id }, select: { paymentStatus: true, explanation: true, finalPriceOre: true } });
  record(
    'W4c عداد + موافقة → دفع داخل السيارة موثق (وليس دفعة وصلت للشركة)',
    w4cTask?.status === 'PAID' && w4cInvoice?.paymentStatus === 'PAID' && w4cInvoice?.paymentAmount === 350 &&
    w4cRideDb.paymentStatus === 'PAID' && String(w4cRideDb.explanation).includes('paid in vehicle'),
    JSON.stringify({ task: w4cTask?.status, invoice: w4cInvoice?.paymentStatus, explanation: w4cRideDb.explanation })
  );

  // W5: التصحيح الإداري الموثق ما زال يُنشئ سجل تصحيح واحداً (مسموح شرعاً)
  const w5Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card', paymentStatus: 'PAID', savedPaymentMethodId: paypalMethod.id });
  await prisma.ride.update({ where: { id: w5Ride.id }, data: { price: 300, paymentRef: 'pi_w5_test' } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: w5Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: w5Ride.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const w5Invoice = await prisma.invoice.findFirst({ where: { rideId: w5Ride.id, status: 1 } });
  await prisma.invoice.update({ where: { id: w5Invoice.id }, data: { paymentStatus: 'PAID', paymentAmount: 300 } });
  await prisma.priceDispute.create({
    data: { rideId: w5Ride.id, userId: OWNER_ID, driverId: DRIVER_A, estimatedPriceOre: 30000, driverPriceOre: 30000, differenceOre: 0, decision: 'DISPUTED', customerReply: 'DISPUTED' },
  });
  const w5Resolve = await resolvePriceDispute(999, w5Ride.id, 250, 'Admin correction');
  const w5Adjustments = await prisma.priceAdjustment.findMany({ where: { rideId: w5Ride.id } });
  record(
    'W5 تصحيح إداري موثق → سجل تصحيح واحد (PriceAdjustment محفوظ للتصحيحات الشرعية)',
    w5Resolve.ok === true && w5Adjustments.length === 1 && w5Adjustments[0].kind === 'CREDIT',
    JSON.stringify({ adjustments: w5Adjustments.length, kind: w5Adjustments[0]?.kind })
  );

  // ===========================================================================
  // X: إصلاحات الجولة الحالية (المسار الفعلي لـ WhatsApp + تصحيحات العداد +
  //    حماية الفاتورة من سباق الدفع)
  // ===========================================================================

  // X1: المسار الفعلي — إدخال مبلغ العميل عبر معالج WhatsApp الحقيقي
  const { handleMeterDisputeInput } = require('../lib/wa-meter-handlers');
  const waPhone = '30000199';
  const seedWaSession = async (rideId, driverPrice) => {
    const token = 'x1_' + Math.random().toString(36).slice(2);
    const sess = {
      phone: waPhone, stage: 'booking', userId: OWNER_ID, userExists: true,
      firstName: 'Simple', collected: { _meterDisputeRideId: String(rideId), _meterDisputeDriverPrice: String(driverPrice), _language: 'en' }, chatHistory: [], ts: Date.now(),
    };
    await redisClient.setex(`wa:token:${token}`, 1800, waPhone);
    await redisClient.setex(`wa:sess:${waPhone}`, 1800, JSON.stringify(sess));
    return token;
  };

  const x1Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'meter' });
  await prisma.ride.update({ where: { id: x1Ride.id }, data: { price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: x1Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: x1Ride.id, driver: { id: DRIVER_A }, meterPrice: 350 });
  await applyMeterDispute(x1Ride.id);

  await seedWaSession(x1Ride.id, 350);
  const x1handled = await handleMeterDisputeInput(waPhone, '290');
  const x1RideDb = await prisma.ride.findUnique({ where: { id: x1Ride.id }, select: { meterPriceRider: true } });
  const x1DisputeDb = await prisma.priceDispute.findUnique({ where: { rideId: x1Ride.id } });
  record(
    'X1 مسار WhatsApp الفعلي — إدخال مبلغ على قضية مفتوحة → يسجل بنجاح',
    x1handled === true && x1RideDb.meterPriceRider === 290 && x1DisputeDb?.customerPriceOre === 29000,
    JSON.stringify({ handled: x1handled, rider: x1RideDb.meterPriceRider, case: x1DisputeDb?.customerPriceOre })
  );

  // X2: رد ثانٍ والقضية ما زالت مفتوحة → يُحدّث المبلغ (آخر ادعاء للعميل —
  // لا إعادة فتح ولا قضية ثانية)
  await seedWaSession(x1Ride.id, 350);
  const x2handled = await handleMeterDisputeInput(waPhone, '310');
  const x2RideDb = await prisma.ride.findUnique({ where: { id: x1Ride.id }, select: { meterPriceRider: true } });
  const x2DisputeDb = await prisma.priceDispute.findUnique({ where: { rideId: x1Ride.id } });
  const x2CaseCount = await prisma.priceDispute.count({ where: { rideId: x1Ride.id } });
  record(
    'X2 رد ثانٍ والقضية مفتوحة → تحديث المبلغ بلا قضية ثانية',
    x2handled === true && x2RideDb.meterPriceRider === 310 && x2DisputeDb?.customerPriceOre === 31000 && x2CaseCount === 1,
    JSON.stringify({ handled: x2handled, rider: x2RideDb.meterPriceRider, cases: x2CaseCount })
  );

  // X3: المسار الفعلي — رد بعد إغلاق إداري → لا يعدل ولا يرسل نجاحاً
  await resolvePriceDispute(999, x1Ride.id, 300, 'Closed by admin');
  await seedWaSession(x1Ride.id, 350);
  const x3handled = await handleMeterDisputeInput(waPhone, '320');
  const x3RideDb = await prisma.ride.findUnique({ where: { id: x1Ride.id }, select: { meterPriceRider: true, meterPriceStatus: true, meterPriceDecision: true } });
  const x3DisputeDb = await prisma.priceDispute.findUnique({ where: { rideId: x1Ride.id } });
  record(
    'X3 رد WhatsApp بعد إغلاق القضية → لا يعدل meterPriceRider ولا القضية',
    x3handled === true && x3RideDb.meterPriceRider === 310 && x3DisputeDb?.customerPriceOre === 31000 && x3DisputeDb?.decision === 'RESOLVED',
    JSON.stringify({ handled: x3handled, rider: x3RideDb.meterPriceRider, decision: x3DisputeDb?.decision })
  );

  // X4: تصحيح إداري لرحلة عداد مدفوعة داخل السيارة → REVENUE_CORRECTION بلا مطالبة عميل
  const x4Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'meter' });
  await prisma.ride.update({ where: { id: x4Ride.id }, data: { price: 300, meterPriceDriver: 350, meterPriceStatus: 'DISPUTED', meterPriceDecision: 'DISPUTED', finalPriceOre: 30000, finalPrice: 300, cashReceivedOre: 35000 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: x4Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: x4Ride.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const x4Invoice = await prisma.invoice.findFirst({ where: { rideId: x4Ride.id, status: 1 } });
  await prisma.invoice.update({ where: { id: x4Invoice.id }, data: { paymentStatus: 'PAID', paymentAmount: 300, paymentDate: new Date() } });
  await prisma.priceDispute.create({
    data: { rideId: x4Ride.id, userId: OWNER_ID, driverId: DRIVER_A, estimatedPriceOre: 30000, driverPriceOre: 35000, differenceOre: 5000, decision: 'DISPUTED', customerReply: 'DISPUTED' },
  });
  const x4Resolve = await resolvePriceDispute(999, x4Ride.id, 310, 'Corrected meter fare');
  const x4Adjustments = await prisma.priceAdjustment.findMany({ where: { rideId: x4Ride.id } });
  const x4InvoiceAfter = await prisma.invoice.findFirst({ where: { rideId: x4Ride.id, status: 1 } });
  record(
    'X4 تصحيح إداري لعداد مدفوع داخل السيارة → REVENUE_CORRECTION/RECORDED بلا مطالبة عميل',
    x4Resolve.ok === true && x4Adjustments.length === 1 && x4Adjustments[0].kind === 'REVENUE_CORRECTION' &&
    x4Adjustments[0].status === 'RECORDED' && x4Adjustments[0].differenceOre === 1000 &&
    x4InvoiceAfter?.paymentAmount === 300,
    JSON.stringify({ kind: x4Adjustments[0]?.kind, status: x4Adjustments[0]?.status, invoice: x4InvoiceAfter?.paymentAmount })
  );

  // X5: سباق حالة الفاتورة — تحولت إلى PAID قبل المزامنة → لا تُمس
  const x5Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'invoice' });
  await prisma.ride.update({ where: { id: x5Ride.id }, data: { price: 300, meterPriceDriver: 350, meterPriceStatus: 'PENDING', meterPriceDecision: null } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: x5Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: x5Ride.id, driver: { id: DRIVER_A } });
  await prisma.invoice.create({
    data: { invoiceNumber: `INV-${x5Ride.id}`, userId: OWNER_ID, rideId: x5Ride.id, dueDate: new Date(), status: 1, paymentStatus: 'UNPAID', paymentMethod: 'invoice', paymentAmount: 300 },
  });
  // الفاتورة تتحول إلى مدفوعة قبل محاولة المزامنة
  await prisma.invoice.update({ where: { invoiceNumber: `INV-${x5Ride.id}` }, data: { paymentStatus: 'PAID' } });
  const x5Sync = await reconcileMeterInvoice(x5Ride.id, 35000);
  const x5Invoice = await prisma.invoice.findUnique({ where: { invoiceNumber: `INV-${x5Ride.id}` } });
  record(
    'X5 فاتورة صارت مدفوعة أثناء المحاولة → لا تُعدَّل (none)',
    x5Sync === 'none' && x5Invoice?.paymentAmount === 300,
    JSON.stringify({ sync: x5Sync, amount: x5Invoice?.paymentAmount })
  );

  // ===========================================================================
  // Y: إصلاحات الجولة الحالية (تحليل المبالغ + حماية الفواتير المدفوعة)
  // ===========================================================================

  // Y1: تحليل المبالغ الدنماركية بصورة صارمة (øre دقيق)
  const { parseDanishAmountToOre } = require('../lib/wa-meter-handlers');
  const y1cases = {
    '350,50': 35050,
    '350.50': 35050,
    '350': 35000,
    '350,5': 35050,
    '0,50': 50,
    '350abc': null,
    '-5': null,
    '350,555': null,
    'abc': null,
    '': null,
  };
  const y1ok = Object.entries(y1cases).every(([input, expected]) => parseDanishAmountToOre(input) === expected);
  record(
    'Y1 تحليل المبالغ — فاصلة/نقطة مقبولان والرفض الصارم للنصوص',
    y1ok,
    JSON.stringify({ '350,50': parseDanishAmountToOre('350,50'), '350abc': parseDanishAmountToOre('350abc'), '350,555': parseDanishAmountToOre('350,555') })
  );

  // Y2: إعادة التسوية لا تغيّر مبلغ فاتورة مدفوعة
  const y2Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card', paymentStatus: 'PAID', savedPaymentMethodId: paypalMethod.id });
  await prisma.ride.update({ where: { id: y2Ride.id }, data: { price: 300, paymentRef: 'pi_y2_test', finalPriceOre: 35000, finalPrice: 350 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: y2Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: y2Ride.id, driver: { id: DRIVER_A } });
  // فاتورة مدفوعة بمبلغ 300 (سجل قديم) — إعادة التسوية يجب ألا تمسها
  await prisma.invoice.create({
    data: { invoiceNumber: `INV-${y2Ride.id}`, userId: OWNER_ID, rideId: y2Ride.id, dueDate: new Date(), status: 1, paymentStatus: 'PAID', paymentMethod: 'card', paymentAmount: 300, paymentDate: new Date() },
  });
  await settlePendingSettlements();
  const y2Task = await prisma.rideSettlement.findUnique({ where: { rideId: y2Ride.id } });
  const y2Invoice = await prisma.invoice.findUnique({ where: { invoiceNumber: `INV-${y2Ride.id}` } });
  const y2InvoiceCount = await prisma.invoice.count({ where: { rideId: y2Ride.id, status: 1 } });
  record(
    'Y2 إعادة التسوية → مبلغ الفاتورة المدفوعة لا يتغير ولا فاتورة ثانية',
    y2Task?.status === 'PAID' && y2Invoice?.paymentAmount === 300 && y2InvoiceCount === 1,
    JSON.stringify({ task: y2Task?.status, amount: y2Invoice?.paymentAmount, invoices: y2InvoiceCount })
  );

  // ===========================================================================
  // Z: توحيد تأكيد المدفوعات (الربط الموثوق + الخدمة المركزية)
  // ===========================================================================

  const { resolvePaymentIntentBinding, confirmAdminPayment } = require('../lib/payment-confirmation');
  // Z1: بلا ربط مخزن → no_binding (لا ثقة بمعرفات العميل وحدها)
  const z1 = await resolvePaymentIntentBinding('pi_z_no_binding', { userId: '1', claimedBookingId: 5 });
  record('Z1 بلا ربط مخزن → no_binding', z1.ok === false && z1.reason === 'no_binding', JSON.stringify({ reason: z1.reason }));

  // Z2: ربط موثوق بكيان مختلف عن ادعاء العميل → رفض
  const z2RideA = await seedRide({ status: 'PENDING', paymentMethod: 'card' });
  const z2RideB = await seedRide({ status: 'PENDING', paymentMethod: 'card' });
  await prisma.cardPayment.create({
    data: { paymentIntentId: 'pi_z2_binding', userId: String(OWNER_ID), amountDkk: 300, status: 'pending', rideId: z2RideA.id },
  });
  const z2 = await resolvePaymentIntentBinding('pi_z2_binding', { userId: String(OWNER_ID), claimedBookingId: z2RideB.id });
  record(
    'Z2 استخدام PaymentIntent لحجز مختلف → bound_to_different_target',
    z2.ok === false && z2.reason === 'bound_to_different_target',
    JSON.stringify({ reason: z2.reason })
  );

  // Z3: ربط موثوق لكن لمالك آخر → not_owner
  const z3 = await resolvePaymentIntentBinding('pi_z2_binding', { userId: '999999', claimedBookingId: z2RideA.id });
  record('Z3 عملية لمالك آخر → not_owner', z3.ok === false && z3.reason === 'not_owner', JSON.stringify({ reason: z3.reason }));

  // Z4: ربط موثوق مطابق → ok مع معرّفات الربط
  const z4 = await resolvePaymentIntentBinding('pi_z2_binding', { userId: String(OWNER_ID), claimedBookingId: z2RideA.id });
  record('Z4 ربط موثوق مطابق → ok', z4.ok === true && z4.rideId === z2RideA.id, JSON.stringify({ rideId: z4.rideId }));

  // Z5: قيد التفرد — سجل دفع واحد لكل عملية مالية
  let z5Duplicate = false;
  try {
    await prisma.cardPayment.create({
      data: { paymentIntentId: 'pi_z2_binding', userId: String(OWNER_ID), amountDkk: 300, status: 'paid' },
    });
  } catch (e) {
    z5Duplicate = e?.code === 'P2002';
  }
  const z5Count = await prisma.cardPayment.count({ where: { paymentIntentId: 'pi_z2_binding' } });
  record('Z5 قيد تفرد CardPayment.paymentIntentId', z5Duplicate === true && z5Count === 1, JSON.stringify({ p2002: z5Duplicate, count: z5Count }));

  // Z6: الخدمة المركزية — اتساق الفاتورة/الرحلة/التسوية + Idempotency
  const z6Ride = await seedRide({ status: 'COMPLETED', paymentMethod: 'invoice' });
  await prisma.ride.update({ where: { id: z6Ride.id }, data: { finalPriceOre: 25000, finalPrice: 250 } });
  const z6Invoice = await prisma.invoice.create({
    data: { invoiceNumber: `INV-${z6Ride.id}`, userId: OWNER_ID, rideId: z6Ride.id, dueDate: new Date(), status: 1, paymentStatus: 'UNPAID', paymentMethod: 'invoice', paymentAmount: 250 },
  });
  await prisma.rideSettlement.create({
    data: { rideId: z6Ride.id, status: 'INVOICED', settlementKey: `settle_${z6Ride.id}` },
  });
  const z6a = await confirmAdminPayment({ admin: { id: 999, firstName: 'Fix', lastName: 'Admin' }, invoiceId: z6Invoice.id });
  const z6RideDb = await prisma.ride.findUnique({ where: { id: z6Ride.id }, select: { paymentStatus: true, status: true, paymentMethod: true } });
  const z6InvoiceDb = await prisma.invoice.findUnique({ where: { id: z6Invoice.id } });
  const z6TaskDb = await prisma.rideSettlement.findUnique({ where: { rideId: z6Ride.id } });
  const z6Ok =
    z6a.ok === true && z6a.alreadyPaid === false &&
    z6RideDb.paymentStatus === 'PAID' && z6RideDb.status === 'COMPLETED' && z6RideDb.paymentMethod === 'invoice' &&
    z6InvoiceDb?.paymentStatus === 'PAID' && z6InvoiceDb?.paymentAmount === 250 && z6TaskDb?.status === 'PAID';
  record(
    'Z6 تأكيد إداري مركزي → اتساق Ride+Invoice+Settlement بلا تغيير تشغيلي',
    z6Ok,
    JSON.stringify({ ride: z6RideDb.status, invoice: z6InvoiceDb?.paymentStatus, task: z6TaskDb?.status })
  );

  // Z6b: تكرار التأكيد → alreadyPaid بلا آثار جانبية (نفس المرجع والمبلغ)
  const refBefore = z6InvoiceDb.paymentRef;
  const z6b = await confirmAdminPayment({ admin: { id: 998, firstName: 'Other', lastName: 'Admin' }, invoiceId: z6Invoice.id });
  const z6InvoiceDb2 = await prisma.invoice.findUnique({ where: { id: z6Invoice.id } });
  record(
    'Z6b تكرار التأكيد → alreadyPaid ونفس المرجع والمبلغ (بلا آثار مكررة)',
    z6b.ok === true && z6b.alreadyPaid === true && z6InvoiceDb2?.paymentRef === refBefore && z6InvoiceDb2?.paymentAmount === 250 && z6InvoiceDb2?.confirmedBy === 999,
    JSON.stringify({ already: z6b.alreadyPaid, ref: z6InvoiceDb2?.paymentRef, confirmedBy: z6InvoiceDb2?.confirmedBy })
  );

  // Z7: MARK_PAID بلا فاتورة → إنشاء إيصال موثق بالمبلغ المعتمد
  const z7Ride = await seedRide({ status: 'COMPLETED', paymentMethod: 'cash' });
  await prisma.ride.update({ where: { id: z7Ride.id }, data: { finalPriceOre: 30000, finalPrice: 300 } });
  await prisma.rideSettlement.create({
    data: { rideId: z7Ride.id, status: 'INVOICED', settlementKey: `settle_${z7Ride.id}` },
  });
  const z7 = await confirmAdminPayment({ admin: { id: 999 }, rideId: z7Ride.id, createInvoiceIfMissing: true, invoiceNumberPrefix: 'TUR-' });
  const z7Invoice = await prisma.invoice.findFirst({ where: { rideId: z7Ride.id, status: 1 } });
  const z7RideDb = await prisma.ride.findUnique({ where: { id: z7Ride.id }, select: { paymentStatus: true, status: true } });
  const z7Task = await prisma.rideSettlement.findUnique({ where: { rideId: z7Ride.id } });
  record(
    'Z7 MARK_PAID بلا فاتورة → إيصال بمبلغ نهائي معتمد + اتساق كامل',
    z7.ok === true && z7Invoice?.paymentAmount === 300 && z7Invoice?.paymentStatus === 'PAID' &&
    z7RideDb.paymentStatus === 'PAID' && z7RideDb.status === 'COMPLETED' && z7Task?.status === 'PAID',
    JSON.stringify({ invoice: z7Invoice?.paymentAmount, ride: z7RideDb.status, task: z7Task?.status })
  );

  // ===========================================================================
  // W: دورة Authorization → Capture (خطة الالتقاط + تسجيل التحصيل)
  // ===========================================================================

  // W1: خطة الالتقاط — كامل/جزئي/بفارق (بالـøre — بلا أخطاء فاصلة عشرية)
  const { planStripeCapture } = require('../lib/payment-processor');
  const w1Full = planStripeCapture(30000, 30000);
  const w1Partial = planStripeCapture(30000, 25000);
  const w1Shortfall = planStripeCapture(30000, 35000);
  const w1None = planStripeCapture(0, 25000);
  record(
    'W1 خطة Capture — كامل/جزئي(تحرير الباقي)/بفارق/لا شيء',
    w1Full.action === 'capture_full' && w1Full.captureOre === 30000 &&
    w1Partial.action === 'capture_partial' && w1Partial.captureOre === 25000 && w1Partial.releaseOre === 5000 &&
    w1Shortfall.action === 'capture_with_shortfall' && w1Shortfall.captureOre === 30000 && w1Shortfall.shortfallOre === 5000 &&
    w1None.action === 'no_op',
    JSON.stringify({ full: w1Full.action, partial: w1Partial.releaseOre, shortfall: w1Shortfall.shortfallOre })
  );

  // W2: تسجيل نجاح Capture (Webhook) — متسق وIdempotent بلا تحصيل ثانٍ
  const { recordPlatformPaymentCaptured } = require('../lib/payment-confirmation');
  const capRide = await seedRide({ status: 'COMPLETED', paymentMethod: 'card' });
  await prisma.ride.update({ where: { id: capRide.id }, data: { paymentStatus: 'AUTHORIZED', paymentRef: 'pi_w2_test' } });
  await prisma.rideSettlement.create({
    data: { rideId: capRide.id, status: 'PENDING', settlementKey: `settle_${capRide.id}` },
  });
  await prisma.invoice.create({
    data: { invoiceNumber: `INV-${capRide.id}`, userId: OWNER_ID, rideId: capRide.id, dueDate: new Date(), status: 1, paymentStatus: 'UNPAID', paymentMethod: 'card', paymentAmount: 300 },
  });
  const capResult = await recordPlatformPaymentCaptured('pi_w2_test');
  const w2RideDb = await prisma.ride.findUnique({ where: { id: capRide.id }, select: { paymentStatus: true, status: true, paymentRef: true } });
  const w2InvoiceDb = await prisma.invoice.findFirst({ where: { rideId: capRide.id, status: 1 } });
  const w2TaskDb = await prisma.rideSettlement.findUnique({ where: { rideId: capRide.id } });
  record(
    'W2 تسجيل نجاح Capture → PAID متسق (Ride+Invoice+Settlement) بلا تراجع تشغيلي',
    capResult.ok === true && w2RideDb.paymentStatus === 'PAID' && w2RideDb.status === 'COMPLETED' && w2RideDb.paymentRef === 'pi_w2_test' &&
    w2InvoiceDb?.paymentStatus === 'PAID' && w2TaskDb?.status === 'PAID',
    JSON.stringify({ ride: w2RideDb.paymentStatus, invoice: w2InvoiceDb?.paymentStatus, task: w2TaskDb?.status })
  );

  // W2b: تكرار Webhook → Idempotent بلا أثر (نفس المرجع وبلا فاتورة ثانية)
  const capRepeat = await recordPlatformPaymentCaptured('pi_w2_test');
  const w2InvoiceCount = await prisma.invoice.count({ where: { rideId: capRide.id, status: 1 } });
  const w2InvoiceDb2 = await prisma.invoice.findFirst({ where: { rideId: capRide.id, status: 1 } });
  record(
    'W2b تكرار Webhook → بلا أثر مكرر (نفس المرجع وفاتورة واحدة)',
    capRepeat.ok === true && w2InvoiceCount === 1 && w2InvoiceDb2?.paymentRef === 'pi_w2_test',
    JSON.stringify({ invoices: w2InvoiceCount, ref: w2InvoiceDb2?.paymentRef })
  );

  // W3: التفويض (AUTHORIZED) ليس دفعاً — رحلة ببطاقة مفوّضة لا تُعامل PAID
  // حتى يثبت التحصيل؛ وقبل ذلك تبقى مهمة التسوية قابلة للمعالجة.
  const authRide = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card', paymentStatus: 'AUTHORIZED', savedPaymentMethodId: paypalMethod.id });
  await prisma.ride.update({ where: { id: authRide.id }, data: { paymentRef: 'pi_w3_authorized' } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: authRide.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: authRide.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const w3RideDb = await prisma.ride.findUnique({ where: { id: authRide.id }, select: { status: true, paymentStatus: true } });
  const w3Task = await prisma.rideSettlement.findUnique({ where: { rideId: authRide.id } });
  record(
    'W3 تفويض غير محصَّل (paypal محاكاة فشل) → الرحلة COMPLETED والدفع ليس PAID والمهمة قابلة للإعادة',
    w3RideDb.status === 'COMPLETED' && w3RideDb.paymentStatus !== 'PAID' && (w3Task?.status === 'FAILED' || w3Task?.status === 'PENDING' || w3Task?.status === 'PROCESSING'),
    JSON.stringify({ status: w3RideDb.status, payment: w3RideDb.paymentStatus, task: w3Task?.status })
  );

  // ===========================================================================
  // S: تدقيق دورة Authorization & Capture (وحدات øre + تحصيل بلا بطاقة محفوظة)
  // ===========================================================================

  // S1: حقول فرق التحصيل — finalPriceOre مستخدمة مباشرة (بلا مضاعفة 100)
  const { computeCaptureShortfallFields } = require('../lib/ride-settlement');
  const s1caseA = computeCaptureShortfallFields(35000, 300, 5000);
  const s1caseB = computeCaptureShortfallFields(null, 350, 5000);
  const s1caseC = computeCaptureShortfallFields(undefined, 350, 5000);
  record(
    'S1 حقول الفرق بالـøre — 35000 نهائي وفرق 5000 → محصَّل 30000 بلا مضاعفة',
    s1caseA.finalOre === 35000 && s1caseA.collectedOre === 30000 && s1caseA.newAmountOre === 35000 && s1caseA.differenceOre === 5000 &&
    s1caseB.finalOre === 35000 && s1caseB.collectedOre === 30000 &&
    s1caseC.finalOre === 35000 && s1caseC.collectedOre === 30000,
    JSON.stringify({ a: s1caseA.collectedOre, b: s1caseB.finalOre, c: s1caseC.finalOre })
  );

  // S2: تحصيل تفويض قائم بلا بطاقة محفوظة — الفرع يعمل (Stripe معطّل في
  // الاختبار → AUTH_RETRIEVE_FAILED قابل للإعادة، ولا يقع في مسار INVOICED)
  const s2Ride = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'card', paymentStatus: 'AUTHORIZED' });
  await prisma.ride.update({ where: { id: s2Ride.id }, data: { paymentRef: 'pi_s2_unsaved_card', finalPriceOre: 30000, finalPrice: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: s2Ride.id, isBusy: true, rideAccepted: 1, queuedRideId: null } });
  await completeRide({ rideId: s2Ride.id, driver: { id: DRIVER_A } });
  await settlePendingSettlements();
  const s2Task = await prisma.rideSettlement.findUnique({ where: { rideId: s2Ride.id } });
  const s2RideDb = await prisma.ride.findUnique({ where: { id: s2Ride.id }, select: { status: true, paymentStatus: true } });
  const s2Invoices = await prisma.invoice.findMany({ where: { rideId: s2Ride.id, status: 1 } });
  record(
    'S2 تفويض بلا بطاقة محفوظة → فرع Capture يعمل (إعادة محاولة عند تعذر Stripe، لا INVOICED)',
    s2RideDb.status === 'COMPLETED' && s2RideDb.paymentStatus === 'AUTHORIZED' &&
    s2Task?.status === 'FAILED' && s2Task?.nextRetryAt !== null &&
    String(s2Task?.lastError || '').includes('verify authorization state') && s2Invoices.length === 0,
    JSON.stringify({ task: s2Task?.status, retry: s2Task?.nextRetryAt !== null, error: s2Task?.lastError, invoices: s2Invoices.length })
  );

  // تنظيف — رحلات الاختبار تُعرَّف باسم الراكب (التفسير قد يتغير بفعل التسوية)
  const allTestRides = await prisma.ride.findMany({
    where: { OR: [{ explanation: 'simple-fix-test' }, { riderName: 'Simple Fix Rider' }] },
    select: { id: true },
  });
  const cleanupIds = allTestRides.map((r) => r.id);
  if (cleanupIds.length) {
    await prisma.invoice.deleteMany({ where: { rideId: { in: cleanupIds } } });
    await prisma.priceAdjustment.deleteMany({ where: { rideId: { in: cleanupIds } } });
    await prisma.priceDispute.deleteMany({ where: { rideId: { in: cleanupIds } } });
    await prisma.rideSettlement.deleteMany({ where: { rideId: { in: cleanupIds } } });
    await prisma.cardPayment.deleteMany({ where: { rideId: { in: cleanupIds } } });
  }
  if (cleanupIds.length) {
    await prisma.ride.deleteMany({ where: { id: { in: cleanupIds } } });
  }
  await prisma.userPaymentMethod.deleteMany({ where: { userId: OWNER_ID } });
  await resetDrivers();
}

// =============================================================================
// وضع مباشر (خادم على BASE)
// =============================================================================
async function runLiveTests() {
  console.log('===== وضع مباشر (خادم حقيقي + Socket.IO) =====');
  await resetDrivers();
  const staleRides = await prisma.ride.findMany({ where: { explanation: 'simple-fix-test' }, select: { id: true } });
  if (staleRides.length) {
    const ids = staleRides.map((r) => r.id);
    await prisma.invoice.deleteMany({ where: { rideId: { in: ids } } });
    await prisma.priceAdjustment.deleteMany({ where: { rideId: { in: ids } } });
    await prisma.priceDispute.deleteMany({ where: { rideId: { in: ids } } });
    await prisma.rideSettlement.deleteMany({ where: { rideId: { in: ids } } });
  }
  await prisma.ride.deleteMany({ where: { explanation: 'simple-fix-test' } });
  await prisma.user.upsert({
    where: { id: OWNER_ID },
    update: {},
    create: {
      id: OWNER_ID, email: 'lt_simplefix@test.local', hashedPassword: 'x', firstName: 'Simple', lastName: 'Fix',
      phone: '30000199', address: 'Testvej 1', role: 'USER',
    },
  });

  // L1: سائق مشغول برحلة نشطة يعيد الاتصال — isBusy لا يُصفَّر
  const busyRide = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: busyRide.id, isBusy: true, rideAccepted: 1, queuedRideId: null, isOnline: false } });
  const s1 = await connectSocket(driverJwt(DRIVER_A));
  if (s1.connected) {
    s1.socket.emit('join', { driverId: DRIVER_A, location: { lat: 55.6761, lng: 12.5683 }, vehicleTypeId: 1 });
  }
  await sleep(1500);
  const driverBusyDb = await prisma.comDriver.findUnique({ where: { id: DRIVER_A }, select: { isBusy: true, currentRideId: true } });
  record(
    'L1 إعادة اتصال سائق مشغول → isBusy يبقى true مع رحلته',
    s1.connected && driverBusyDb.isBusy === true && driverBusyDb.currentRideId === busyRide.id,
    JSON.stringify({ connected: s1.connected, isBusy: driverBusyDb.isBusy, ride: driverBusyDb.currentRideId })
  );
  s1.socket.close();

  // L2: سائق خامل يعيد الاتصال → isBusy false (self-heal فقط بلا رحلة)
  const s2 = await connectSocket(driverJwt(DRIVER_B));
  if (s2.connected) {
    s2.socket.emit('join', { driverId: DRIVER_B, location: { lat: 55.6761, lng: 12.5683 }, vehicleTypeId: 1 });
  }
  await sleep(1500);
  const driverIdleDb = await prisma.comDriver.findUnique({ where: { id: DRIVER_B }, select: { isBusy: true } });
  record('L2 إعادة اتصال سائق خامل → isBusy false', s2.connected && driverIdleDb.isBusy === false, JSON.stringify({ isBusy: driverIdleDb.isBusy }));
  s2.socket.close();

  // L3: GPS — رفض طابع مستقبلي + تحديث أقدم مرفوض
  const gps = (body) => api('POST', '/api/driver/location-update', { headers: { Authorization: `Bearer ${driverJwt(DRIVER_B)}` }, body });
  const now = Date.now();
  const g1 = await gps({ latitude: 55.69, longitude: 12.59, timestamp: now });
  const g2 = await gps({ latitude: 55.67, longitude: 12.58, timestamp: now - 120000 });
  const g3 = await gps({ latitude: 55.70, longitude: 12.60, timestamp: now + 60 * 60 * 1000 });
  record(
    'L3 GPS: صالح 200 + أقدم stale + مستقبلي 400',
    g1.status === 200 && g2.status === 200 && g2.body?.stale === true && g3.status === 400,
    JSON.stringify({ ok: g1.status, stale: g2.status + (g2.body?.stale ? ':stale' : ''), future: g3.status })
  );

  // L4: pickup من ONGOING → PICKED_UP (لا رجوع إلى DISPATCHED)
  const ongoingRide = await seedRide({ status: 'ONGOING', driverId: DRIVER_A });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: ongoingRide.id, isBusy: true, rideAccepted: 1 } });
  const p1 = await api('POST', `/api/rides/${ongoingRide.id}/pickup`, { headers: { Authorization: `Bearer ${driverJwt(DRIVER_A)}` }, body: {} });
  const ongoingDb = await prisma.ride.findUnique({ where: { id: ongoingRide.id }, select: { status: true } });
  record(
    'L4 pickup من ONGOING → PICKED_UP (منع الرجوع)',
    p1.status === 200 && ongoingDb.status === 'PICKED_UP',
    JSON.stringify({ http: p1.status, status: ongoingDb.status })
  );

  // L5: deliver مرتين → Idempotent + تسوية غير متزامنة (عامل الخادم) + فاتورة واحدة
  // (إثبات استلام النقد موثق على الرحلة — محاكاة إدخال السائق للمبلغ)
  const deliverRide = await seedRide({ status: 'PICKED_UP', driverId: DRIVER_A, paymentMethod: 'cash' });
  await prisma.ride.update({
    where: { id: deliverRide.id },
    data: {
      meterPriceDriver: 120, meterPriceStatus: 'CONFIRMED', meterPriceDecision: 'APPROVED',
      finalPriceOre: 12000, finalPrice: 120, cashReceivedOre: 12000,
    },
  });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: deliverRide.id, isBusy: true, rideAccepted: 1 } });
  const d1 = await api('POST', `/api/rides/${deliverRide.id}/deliver`, { headers: { Authorization: `Bearer ${driverJwt(DRIVER_A)}` }, body: {} });
  const d2 = await api('POST', `/api/rides/${deliverRide.id}/deliver`, { headers: { Authorization: `Bearer ${driverJwt(DRIVER_A)}` }, body: {} });

  // التسوية غير متزامنة: ننتظر العامل (بحد 8 ثوانٍ)
  let taskDb = null;
  for (let i = 0; i < 20; i++) {
    taskDb = await prisma.rideSettlement.findUnique({ where: { rideId: deliverRide.id } });
    if (taskDb?.status === 'PAID') break;
    await sleep(400);
  }
  const invoices = await prisma.invoice.findMany({ where: { rideId: deliverRide.id, status: 1 } });
  const deliverDb = await prisma.ride.findUnique({ where: { id: deliverRide.id }, select: { status: true, paymentStatus: true } });
  record(
    'L5 deliver مرتين → Idempotent + تسوية PAID غير متزامنة + فاتورة واحدة',
    d1.status === 200 && d2.status === 200 && d2.body?.alreadyCompleted === true && taskDb?.status === 'PAID' && invoices.length === 1 && deliverDb.status === 'COMPLETED' && deliverDb.paymentStatus === 'PAID',
    JSON.stringify({ d1: d1.status, d2: d2.status, already: d2.body?.alreadyCompleted, task: taskDb?.status, invoices: invoices.length })
  );

  // ===========================================================================
  // L6-L8: مسارات الإدارة الفعلية (تأكيد الدفع + تعديل الحجز)
  // ===========================================================================

  const ensureAdmin = async (email, phone, role) => {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      await prisma.user.update({ where: { id: existing.id }, data: { role } });
      return existing;
    }
    return prisma.user.create({
      data: { email, hashedPassword: 'x', firstName: 'Fix', lastName: role, phone, address: 'Testvej 1', role },
    });
  };
  const financeAdmin = await ensureAdmin('lt_fix_finance@test.local', '30000197', 'FINANCE');
  const dispatchAdmin = await ensureAdmin('lt_fix_dispatch@test.local', '30000198', 'DISPATCHER');
  const adminJwtCookie = (u) => `session=${jwt.sign({ id: u.id, email: u.email, name: u.firstName, role: u.role, type: 'user' }, SECRET, { algorithm: 'HS256' })}`;

  // L6: تأكيد دفع إداري لرحلة COMPLETED — الحالة التشغيلية لا تتغير
  const l6Ride = await seedRide({ status: 'PICKED_UP', driverId: DRIVER_A, paymentMethod: 'invoice' });
  await prisma.ride.update({ where: { id: l6Ride.id }, data: { finalPriceOre: 25000, finalPrice: 250, price: 300 } });
  await prisma.comDriver.update({ where: { id: DRIVER_A }, data: { currentRideId: l6Ride.id, isBusy: true, rideAccepted: 1 } });
  await api('POST', `/api/rides/${l6Ride.id}/deliver`, { headers: { Authorization: `Bearer ${driverJwt(DRIVER_A)}` }, body: {} });
  for (let i = 0; i < 20; i++) {
    const inv = await prisma.invoice.findFirst({ where: { rideId: l6Ride.id, status: 1 } });
    if (inv) break;
    await sleep(400);
  }
  const l6Invoice = await prisma.invoice.findFirst({ where: { rideId: l6Ride.id, status: 1 } });
  const l6Confirm = await api('POST', `/api/admin/invoices/${l6Invoice.id}/confirm-payment`, { cookie: adminJwtCookie(financeAdmin), body: {} });
  const l6RideDb = await prisma.ride.findUnique({ where: { id: l6Ride.id }, select: { status: true, paymentMethod: true, paymentStatus: true } });
  const l6InvoiceDb = await prisma.invoice.findUnique({ where: { id: l6Invoice.id } });
  const l6Task = await prisma.rideSettlement.findUnique({ where: { rideId: l6Ride.id } });
  record(
    'L6 تأكيد دفع إداري → COMPLETED تبقى + المبلغ الصحيح (250 DKK) + مزامنة التسوية',
    l6Confirm.status === 200 && l6RideDb.status === 'COMPLETED' && l6RideDb.paymentMethod === 'invoice' &&
    l6RideDb.paymentStatus === 'PAID' && l6InvoiceDb?.paymentStatus === 'PAID' && l6InvoiceDb?.paymentAmount === 250 && l6Task?.status === 'PAID',
    JSON.stringify({ http: l6Confirm.status, status: l6RideDb.status, method: l6RideDb.paymentMethod, amount: l6InvoiceDb?.paymentAmount, task: l6Task?.status })
  );

  // L7: تأكيد مكرر → alreadyPaid واضح بلا أثر مالي مكرر
  const l7InvoiceBefore = await prisma.invoice.findUnique({ where: { id: l6Invoice.id } });
  const l7Confirm = await api('POST', `/api/admin/invoices/${l6Invoice.id}/confirm-payment`, { cookie: adminJwtCookie(financeAdmin), body: {} });
  const l7InvoiceDb = await prisma.invoice.findUnique({ where: { id: l6Invoice.id } });
  const l7InvoiceCount = await prisma.invoice.count({ where: { rideId: l6Ride.id, status: 1 } });
  record(
    'L7 تأكيد مكرر → alreadyPaid ونفس المرجع بلا فاتورة ثانية',
    l7Confirm.status === 200 && l7Confirm.body?.alreadyPaid === true && l7InvoiceDb?.paymentRef === l7InvoiceBefore.paymentRef && l7InvoiceCount === 1,
    JSON.stringify({ http: l7Confirm.status, already: l7Confirm.body?.alreadyPaid, ref: l7InvoiceDb?.paymentRef, invoices: l7InvoiceCount })
  );

  // L8a: تعديل سعر رحلة بفاتورة مدفوعة → الفاتورة لا تتغير
  const l8Ride = await seedRide({ status: 'COMPLETED', driverId: DRIVER_A, paymentMethod: 'card', paymentStatus: 'PAID' });
  await prisma.ride.update({ where: { id: l8Ride.id }, data: { paymentRef: 'pi_l8_test' } });
  const l8Invoice = await prisma.invoice.create({
    data: { invoiceNumber: `INV-${l8Ride.id}`, userId: OWNER_ID, rideId: l8Ride.id, dueDate: new Date(), status: 1, paymentStatus: 'PAID', paymentMethod: 'card', paymentAmount: 300, paymentDate: new Date() },
  });
  const l8Edit = await api('POST', '/api/admin/bookings/edit', { cookie: adminJwtCookie(dispatchAdmin), body: { id: l8Ride.id, price: 350 } });
  const l8InvoiceDb = await prisma.invoice.findUnique({ where: { id: l8Invoice.id } });
  record(
    'L8a تعديل سعر رحلة بفاتورة مدفوعة → مبلغ الفاتورة لا يتغير',
    l8Edit.status === 200 && l8InvoiceDb?.paymentAmount === 300,
    JSON.stringify({ http: l8Edit.status, amount: l8InvoiceDb?.paymentAmount, error: l8Edit.body?.error })
  );

  // L8b: تعديل حقول العداد بعد قرار عميل محفوظ → مرفوض
  const l8bRide = await seedRide({ status: 'DISPATCHED', driverId: DRIVER_A, paymentMethod: 'meter' });
  await prisma.ride.update({ where: { id: l8bRide.id }, data: { price: 300, meterPriceDriver: 350, meterPriceStatus: 'CONFIRMED', meterPriceDecision: 'APPROVED' } });
  const l8bEdit = await api('POST', '/api/admin/bookings/edit', { cookie: adminJwtCookie(dispatchAdmin), body: { id: l8bRide.id, meterPriceDriver: 400 } });
  record(
    'L8b تعديل meterPriceDriver بعد قرار عميل → رفض 409',
    l8bEdit.status === 409,
    JSON.stringify({ http: l8bEdit.status, error: l8bEdit.body?.error })
  );

  // تنظيف — رحلات الاختبار تُعرَّف باسم الراكب (التفسير قد يتغير بفعل التسوية)
  const liveAllRides = await prisma.ride.findMany({
    where: { OR: [{ explanation: 'simple-fix-test' }, { riderName: 'Simple Fix Rider' }] },
    select: { id: true },
  });
  const liveIds = liveAllRides.map((r) => r.id);
  if (liveIds.length) {
    await prisma.invoice.deleteMany({ where: { rideId: { in: liveIds } } });
    await prisma.priceAdjustment.deleteMany({ where: { rideId: { in: liveIds } } });
    await prisma.priceDispute.deleteMany({ where: { rideId: { in: liveIds } } });
    await prisma.rideSettlement.deleteMany({ where: { rideId: { in: liveIds } } });
    await prisma.cardPayment.deleteMany({ where: { rideId: { in: liveIds } } });
  }
  if (liveIds.length) {
    await prisma.ride.deleteMany({ where: { id: { in: liveIds } } });
  }
  await resetDrivers();
}

(async () => {
  const mode = process.argv[2] || 'unit';
  try {
    if (mode === 'live') {
      await runLiveTests();
    } else {
      await runUnitTests();
    }
  } catch (e) {
    console.error('خطأ غير متوقع:', e);
    failures++;
  } finally {
    const passed = results.filter((r) => r.pass).length;
    console.log(`\nالنتيجة: ${passed}/${results.length} ناجح — ${failures} فاشل`);
    await prisma.$disconnect();
    process.exit(failures > 0 ? 1 : 0);
  }
})();
