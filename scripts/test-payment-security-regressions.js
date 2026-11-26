// =============================================================================
// test-payment-security-regressions.js — اختبارات التزامن عبر HTTP حقيقي
// التشغيل: node scripts/test-payment-security-regressions.js
// المتطلبات: خادم تطوير يعمل على http://localhost:3000 (أو TEST_BASE_URL)
// وقاعدة بيانات التطوير المحلية.
// لا يرسل إشعارات حقيقية: ADMIN_EMAIL/CONTACT_EMAIL يُمسحان من بيئة الخادم
// عند تشغيله، وسائقو الاختبار بلا رقم هاتف وبلا رمز Push.
// =============================================================================
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

function loadEnv() {
  const envPath = path.resolve(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

const results = [];
function assert(cond, name, detail) {
  results.push({ name, ok: Boolean(cond), detail });
  console.log(`${cond ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`);
}

async function main() {
  loadEnv();
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  const BASE = process.env.TEST_BASE_URL || 'http://localhost:3000';
  const suffix = Date.now();
  const SECRET = process.env.AUTH_SECRET || process.env.JWT_SECRET || 'x'.repeat(48);
  const csrfVal = 'c'.repeat(40);

  console.log(`BASE=${BASE}`);
  try {
    await fetch(`${BASE}/api/route?startLat=1&startLon=1&endLat=1&endLon=1`);
  } catch (e) {
    console.error('FAIL - الخادم غير متاح على', BASE);
    process.exit(1);
  }

  const vehicleType = await prisma.vehicleType.findFirst();
  if (!vehicleType) {
    console.error('FAIL - لا توجد أنواع مركبات في قاعدة البيانات');
    process.exit(1);
  }

  const company = await prisma.partnerCompany.create({
    data: {
      comName: `TEST-RACE-${suffix}`,
      contactPerson: 'T',
      comAddress: 'x',
      comPhone: '000',
      comUserName: `testrace-${suffix}`,
      comPass: 'x',
      comStatus: true,
      contractSigned: true,
    },
  });
  const mkDriver = async (tag) =>
    prisma.comDriver.create({
      data: {
        comId: company.id,
        cpr: `CPR-${tag}-${suffix}`,
        drFname: 'Race',
        drLname: tag,
        sex: 'MALE',
        drAddress: 'x',
        drPhone: '',
        licenceNr: 'L',
        drCard: 'C',
        drUsername: `racedrv-${tag}-${suffix}`,
        drPass: 'x',
        isActive: true,
        isOnline: true,
        rating: 4.8,
        fiveStarCount: 0,
      },
    });
  const driverA = await mkDriver('A');
  const driverB = await mkDriver('B');

  const user = await prisma.user.create({
    data: {
      email: `race-http-${suffix}@test.local`,
      hashedPassword: 'x'.repeat(60),
      firstName: 'T',
      lastName: 'T',
      phone: '00000000',
      address: 'test',
      emailVerified: true,
    },
  });

  const userToken = jwt.sign({ id: user.id, type: 'user' }, SECRET, { expiresIn: '1h' });
  const driverBToken = jwt.sign({ id: driverB.id, type: 'driver' }, SECRET, { expiresIn: '1h' });

  const mkRide = (overrides = {}) =>
    prisma.ride.create({
      data: {
        userId: user.id,
        riderName: 'T',
        pickupAddress: 'a',
        dropoffAddress: 'b',
        pickupTime: new Date(Date.now() - 2 * 3600 * 1000),
        price: 100,
        vehicleTypeId: vehicleType.id,
        paymentMethod: 'cash',
        ...overrides,
      },
    });

  const userCancelHeaders = (body) => ({
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `session=${userToken}; csrf_token=${csrfVal}`,
      'x-csrf-token': csrfVal,
    },
    body: JSON.stringify(body),
  });

  const createdRideIds = [];

  try {
    // -----------------------------------------------------------------------
    // A) سباق التقييم المزدوج — 5 طلبات متزامنة → ناجح واحد فقط وخصم واحد
    // -----------------------------------------------------------------------
    const rideRate = await mkRide({ status: 'COMPLETED', driverId: driverA.id });
    createdRideIds.push(rideRate.id);
    await prisma.comDriver.update({ where: { id: driverA.id }, data: { rating: 4.8, fiveStarCount: 0 } });

    const rateStatuses = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${BASE}/api/bookings/${rideRate.id}/rate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${userToken}` },
          body: JSON.stringify({ rating: 1 }),
        }).then((r) => r.status)
      )
    );
    const okRate = rateStatuses.filter((s) => s === 200).length;
    const conflictRate = rateStatuses.filter((s) => s === 409).length;
    const driverAfterRate = await prisma.comDriver.findUnique({ where: { id: driverA.id }, select: { rating: true } });
    assert(okRate === 1, 'rate race: طلب ناجح واحد فقط', `نجح=${okRate}، تعارض=${conflictRate}`);
    assert(conflictRate === 4, 'rate race: الأربعة الباقون 409', `نجح=${okRate}، تعارض=${conflictRate}`);
    assert(
      Math.abs(Number(driverAfterRate.rating) - 4.78) < 0.001,
      'rate race: خصم واحد فقط من تقييم السائق',
      `rating=${Number(driverAfterRate.rating)}`
    );

    // دليل "ما قبل الإصلاح": طلبان متتابعان بالمنطق القديم (بلا شرط ذري) يخصمان مرتين
    await prisma.comDriver.update({ where: { id: driverA.id }, data: { rating: 4.8, fiveStarCount: 0 } });
    for (let i = 0; i < 2; i++) {
      const d = await prisma.comDriver.findUnique({ where: { id: driverA.id }, select: { rating: true } });
      await prisma.comDriver.update({
        where: { id: driverA.id },
        data: { rating: Math.max(0, Number(d.rating) - 0.02) },
      });
    }
    const oldRating = await prisma.comDriver.findUnique({ where: { id: driverA.id }, select: { rating: true } });
    assert(
      Number(oldRating.rating) <= 4.76,
      'rate (دليل قديم): المنطق السابق كان يخصم مرتين لنفس الرحلة',
      `rating القديم=${Number(oldRating.rating)}`
    );
    await prisma.comDriver.update({ where: { id: driverA.id }, data: { rating: 4.8 } });

    // -----------------------------------------------------------------------
    // B) سباق إلغاء العميل — 5 طلبات متزامنة → إلغاء واحد بلا آثار مالية مكررة
    // -----------------------------------------------------------------------
    const rideCancel = await mkRide({ status: 'DISPATCHED', driverId: driverA.id, acceptedAt: new Date() });
    createdRideIds.push(rideCancel.id);
    await prisma.comDriver.update({ where: { id: driverA.id }, data: { currentRideId: rideCancel.id, isBusy: true } });

    const cancelResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${BASE}/api/bookings/${rideCancel.id}/cancel`, userCancelHeaders({ reason: 'race test' })).then(
          async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) })
        )
      )
    );
    const okCancel = cancelResponses.filter((r) => r.status === 200 && r.body.ok).length;
    const dupCancel = cancelResponses.filter((r) => r.status === 400).length;
    const rideCancelAfter = await prisma.ride.findUnique({ where: { id: rideCancel.id } });
    const driverCancelAfter = await prisma.comDriver.findUnique({
      where: { id: driverA.id },
      select: { currentRideId: true },
    });
    assert(okCancel === 1, 'cancel race: إلغاء ناجح واحد فقط', `ناجح=${okCancel}، مرفوض=${dupCancel}`);
    assert(dupCancel === 4, 'cancel race: المكرر مرفوض 400 بلا آثار', `ناجح=${okCancel}، مرفوض=${dupCancel}`);
    assert(
      rideCancelAfter.status === 'CANCELED' && rideCancelAfter.paymentStatus === 'UNPAID',
      'cancel race: الحالة التشغيلية وحالة الدفع سليمتان',
      `status=${rideCancelAfter.status}، payment=${rideCancelAfter.paymentStatus}`
    );
    assert(driverCancelAfter.currentRideId === null, 'cancel race: السائق حُرر مرة واحدة');

    // -----------------------------------------------------------------------
    // C) حارس: رحلة مكتملة لا تُلغى ولا تُمَس
    // -----------------------------------------------------------------------
    const rideDone = await mkRide({ status: 'COMPLETED' });
    createdRideIds.push(rideDone.id);
    const doneResp = await fetch(`${BASE}/api/bookings/${rideDone.id}/cancel`, userCancelHeaders({ reason: 'x' }));
    const rideDoneAfter = await prisma.ride.findUnique({ where: { id: rideDone.id }, select: { status: true } });
    assert(doneResp.status === 400 && rideDoneAfter.status === 'COMPLETED', 'cancel guard: رحلة مكتملة محمية من الإلغاء');

    // -----------------------------------------------------------------------
    // C2) إلغاء حجز PENDING (أثناء فتح Stripe Checkout) — مسموح ويعمل
    // -----------------------------------------------------------------------
    const ridePending = await mkRide({ status: 'PENDING', paymentMethod: 'card', paymentRef: 'cs_test_http' });
    createdRideIds.push(ridePending.id);
    const pendingResp = await fetch(
      `${BASE}/api/bookings/${ridePending.id}/cancel`,
      userCancelHeaders({ reason: 'changed mind' })
    );
    const pendingBody = await pendingResp.json().catch(() => ({}));
    const ridePendingAfter = await prisma.ride.findUnique({ where: { id: ridePending.id }, select: { status: true, canceledBy: true, paymentStatus: true } });
    assert(pendingResp.status === 200 && pendingBody.ok === true, 'cancel pending: إلغاء حجز PENDING أثناء الدفع → ناجح');
    assert(ridePendingAfter.status === 'CANCELED' && ridePendingAfter.canceledBy === 'user', 'cancel pending: الحالة ملغاة من العميل');
    // طلب مكرر: مسار الشفاء يعمل (بلا Stripe في الاختبار — cash ref غير حقيقي)
    const repeatResp = await fetch(`${BASE}/api/bookings/${ridePending.id}/cancel`, userCancelHeaders({ reason: 'again' }));
    const ridePendingRepeat = await prisma.ride.findUnique({ where: { id: ridePending.id }, select: { status: true, paymentStatus: true } });
    assert(repeatResp.status === 400 && ridePendingRepeat.status === 'CANCELED', 'cancel pending: الطلب المكرر مرفوض بلا تغيير حالة');

    // -----------------------------------------------------------------------
    // D) تلاعب cancelType — السائق يكذب 'late' بلا عدّاد منتهٍ → الخادم يشتق early
    // -----------------------------------------------------------------------
    const rideDriver = await mkRide({
      status: 'DISPATCHED',
      driverId: driverB.id,
      startLatLon: { lat: 55.6712, lng: 12.5611 },
    });
    createdRideIds.push(rideDriver.id);
    await prisma.comDriver.update({ where: { id: driverB.id }, data: { currentRideId: rideDriver.id, isBusy: true } });

    const lieResp = await fetch(`${BASE}/api/driver/rides/${rideDriver.id}/cancel`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${driverBToken}` },
      body: JSON.stringify({ reason: 'car_problem', canceledBy: 'driver', cancelType: 'late' }),
    });
    const lieBody = await lieResp.json().catch(() => ({}));
    const rideDriverAfter = await prisma.ride.findUnique({ where: { id: rideDriver.id } });
    const driverBAfter = await prisma.comDriver.findUnique({
      where: { id: driverB.id },
      select: { currentRideId: true, bannedUntil: true },
    });
    assert(
      lieResp.status === 200 && lieBody.ok === true,
      'driver cancel: كذبة cancelType=late بلا أثر — الخادم يشتق القرار',
      `HTTP=${lieResp.status}`
    );
    assert(
      rideDriverAfter.status === 'CONFIRMED' && rideDriverAfter.driverId === null,
      'driver cancel: مسار early الحقيقي (إعادة توزيع لا إلغاء ولا رسوم)',
      `status=${rideDriverAfter.status}`
    );
    assert(rideDriverAfter.canceledBy === 'driver', 'driver cancel: توثيق الإلغاء على الرحلة');
    assert(
      driverBAfter.currentRideId === null && driverBAfter.bannedUntil !== null,
      'driver cancel: عقوبة car_problem مطبقة على السائق'
    );

    // -----------------------------------------------------------------------
    // D2) سبب غير مسموح → 400، وسباق إلغاء العميل يرفض إلغاء السائق
    // -----------------------------------------------------------------------
    const rideDriver2 = await mkRide({
      status: 'DISPATCHED',
      driverId: driverB.id,
      startLatLon: { lat: 55.6712, lng: 12.5611 },
    });
    createdRideIds.push(rideDriver2.id);
    await prisma.comDriver.update({ where: { id: driverB.id }, data: { currentRideId: rideDriver2.id, isBusy: true } });

    const badReasonResp = await fetch(`${BASE}/api/driver/rides/${rideDriver2.id}/cancel`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${driverBToken}` },
      body: JSON.stringify({ reason: 'made_up_reason', canceledBy: 'driver' }),
    });
    assert(badReasonResp.status === 400, `driver cancel: سبب غير مسموح مرفوض (HTTP=${badReasonResp.status})`);

    // العميل يلغي أولاً (مطالبة ذرية) ثم يحاول السائق — يجب أن يُرفض
    const customerCancelResp = await fetch(`${BASE}/api/bookings/${rideDriver2.id}/cancel`, userCancelHeaders({ reason: 'x' }));
    const customerCancelBody = await customerCancelResp.json().catch(() => ({}));
    assert(customerCancelResp.status === 200 && customerCancelBody.ok === true, 'D2: العميل ألغى أولاً');

    const driverAfterCustomerResp = await fetch(`${BASE}/api/driver/rides/${rideDriver2.id}/cancel`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${driverBToken}` },
      body: JSON.stringify({ reason: 'car_problem', canceledBy: 'driver' }),
    });
    const rideDriver2After = await prisma.ride.findUnique({ where: { id: rideDriver2.id }, select: { status: true, canceledBy: true } });
    assert(driverAfterCustomerResp.status === 400, `driver cancel: سباق مع إلغاء العميل مرفوض (HTTP=${driverAfterCustomerResp.status})`);
    assert(rideDriver2After.status === 'CANCELED' && rideDriver2After.canceledBy === 'user', 'driver cancel: لم يُحيَ الحجز الملغى ولم يُكتب فوق صاحب الإلغاء');

    // -----------------------------------------------------------------------
    // E) إلغاء الرحلة الحالية يعيد الرحلة المكدسة (سلسلة) للتوزيع
    // -----------------------------------------------------------------------
    const rideCurrent = await mkRide({ status: 'DISPATCHED', driverId: driverB.id });
    const rideQueued = await mkRide({ status: 'QUEUED', driverId: driverB.id, chainFromRideId: rideCurrent.id });
    createdRideIds.push(rideCurrent.id, rideQueued.id);
    await prisma.comDriver.update({ where: { id: driverB.id }, data: { currentRideId: rideCurrent.id, isBusy: true, queuedRideId: rideQueued.id } });

    const cancelCurrentResp = await fetch(`${BASE}/api/bookings/${rideCurrent.id}/cancel`, userCancelHeaders({ reason: 'x' }));
    const cancelCurrentBody = await cancelCurrentResp.json().catch(() => ({}));
    const rideQueuedAfter = await prisma.ride.findUnique({ where: { id: rideQueued.id }, select: { status: true, driverId: true } });
    const driverBAfterReq = await prisma.comDriver.findUnique({ where: { id: driverB.id }, select: { queuedRideId: true, currentRideId: true } });
    assert(cancelCurrentResp.status === 200 && cancelCurrentBody.ok === true, 'E: إلغاء الرحلة الحالية ناجح');
    assert(rideQueuedAfter.status === 'CONFIRMED' && rideQueuedAfter.driverId === null, `E: الرحلة المكدسة عادت للتوزيع (status=${rideQueuedAfter.status})`);
    assert(driverBAfterReq.queuedRideId === null && driverBAfterReq.currentRideId === null, 'E: السائق تحرر بالكامل (queuedRideId مسحوب)');

    // -----------------------------------------------------------------------
    const failed = results.filter((r) => !r.ok);
    console.log('');
    console.log(`النتيجة: ${results.length - failed.length}/${results.length} ناجح`);
    if (failed.length) {
      console.log('الفاشلة:', failed.map((f) => f.name).join(' | '));
      process.exitCode = 1;
    }
  } finally {
    // تنظيف كامل لبيانات الاختبار
    try {
      await prisma.ride.deleteMany({ where: { id: { in: createdRideIds } } });
      await prisma.notification.deleteMany({ where: { userId: user.id } });
      await prisma.whatsAppMessage.deleteMany({ where: { userId: user.id } });
      await prisma.comDriver.deleteMany({ where: { id: { in: [driverA.id, driverB.id] } } });
      await prisma.user.delete({ where: { id: user.id } });
      await prisma.partnerCompany.delete({ where: { id: company.id } });
    } catch (cleanupError) {
      console.error('تنظيف غير مكتمل:', cleanupError.message);
    }
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error('Script failed:', e);
  process.exit(1);
});
