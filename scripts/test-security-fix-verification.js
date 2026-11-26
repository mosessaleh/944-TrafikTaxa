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
  results.push(Boolean(cond));
  console.log(`${cond ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`);
}

async function main() {
  loadEnv();
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  const BASE = 'http://localhost:3000';
  const SECRET = process.env.AUTH_SECRET || process.env.JWT_SECRET;
  const suffix = Date.now();

  const user = await prisma.user.create({
    data: {
      email: `secfix-${suffix}@test.local`,
      hashedPassword: 'x'.repeat(60),
      firstName: 'S',
      lastName: 'S',
      phone: '00000000',
      address: 'test',
      emailVerified: true,
    },
  });
  const vehicleType = await prisma.vehicleType.findFirst();

  const ride = await prisma.ride.create({
    data: {
      userId: user.id,
      riderName: 'S',
      pickupAddress: 'a',
      dropoffAddress: 'b',
      pickupTime: new Date(Date.now() + 3600000),
      price: 100,
      vehicleTypeId: vehicleType.id,
    },
  });

  try {
    // 1) توكن wa_payment: مرفوض خارج مسارات الدفع
    const waToken = jwt.sign({ id: user.id, type: 'user', scope: 'wa_payment' }, SECRET, { expiresIn: '1h' });
    const meResp = await fetch(`${BASE}/api/auth/me`, { headers: { authorization: `Bearer ${waToken}` } });
    assert(meResp.status === 401, 'wa_payment: /api/auth/me مرفوض (لا جلسة كاملة)', `HTTP=${meResp.status}`);
    const cancelResp = await fetch(`${BASE}/api/bookings/${ride.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${waToken}` },
      body: JSON.stringify({ reason: 'x' }),
    });
    assert(cancelResp.status === 401, 'wa_payment: إلغاء الرحلة مرفوض', `HTTP=${cancelResp.status}`);
    const payResp = await fetch(`${BASE}/api/bookings/${ride.id}`, { headers: { authorization: `Bearer ${waToken}` } });
    assert(payResp.status === 200 || payResp.status === 404, 'wa_payment: مسار الدفع (بيانات الحجز) مسموح', `HTTP=${payResp.status}`);

    // 2) logout يدرج jti في blacklist — التحقق عبر رفض التوكن نفسه بعدها
    const fullToken = jwt.sign({ id: user.id, type: 'user', jti: `jti-${suffix}` }, SECRET, { expiresIn: '1h' });
    await fetch(`${BASE}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: `session=${fullToken}` },
      redirect: 'manual',
    });
    const meAfter = await fetch(`${BASE}/api/bookings`, { headers: { authorization: `Bearer ${fullToken}` } });
    assert(meAfter.status === 401, 'logout: الجلسة أُبطلت فعلياً (revokeUserSessions)', `HTTP=${meAfter.status}`);

    // 3) تسجيل موحد: بريد موجود يعيد نفس شكل النجاح — وبلا إصدار جلسة قبل التحقق
    const regResp = await fetch(`${BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        password: 'Strong1234',
        firstName: 'S',
        lastName: 'S',
        phone: '11111111',
        address: 'x',
        acceptTerms: true,
      }),
    });
    const regBody = await regResp.json().catch(() => ({}));
    assert(regResp.status === 200 && regBody.ok === true, 'register: استجابة موحدة (ok:true) للبريد الموجود', JSON.stringify(regBody).slice(0, 80));
    const regSetCookie = regResp.headers.get('set-cookie') || '';
    assert(!/session=/.test(regSetCookie), 'register: لا كوكي جلسة قبل التحقق', `set-cookie=${regSetCookie.slice(0, 60) || '(none)'}`);

    // 4) مفتاح داخلي: القيمة الثابتة القديمة مرفوضة
    const oldKeyResp = await fetch(`${BASE}/api/bookings/whatsapp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-api-key': 'dev-internal-key' },
      body: JSON.stringify({ userId: user.id }),
    });
    assert(oldKeyResp.status === 401 || oldKeyResp.status === 403, 'internal-api: المفتاح الثابت القديم مرفوض', `HTTP=${oldKeyResp.status}`);

    // 6) قفل السعر: توقيع صالح يُعتمد، والعبث/الانتهاء/عدم التطابق → حساب خادمي
    {
      const crypto = require('crypto');
      const bcrypt = require('bcryptjs');

      // كلمة مرور حقيقية لتسجيل الدخول (جلسة كوكي + CSRF للحجز)
      await prisma.user.update({
        where: { id: user.id },
        data: { hashedPassword: bcrypt.hashSync('Test1234!', 10) },
      });
      const loginResp = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: user.email, password: 'Test1234!' }),
      });
      const sessionCookie = (loginResp.headers.get('set-cookie') || '').match(/session=[^;]+/)?.[0];
      assert(loginResp.status === 200 && Boolean(sessionCookie), 'price lock: تسجيل دخول ناجح (جلسة)');

      const csrfResp = await fetch(`${BASE}/api/csrf`, { headers: { cookie: sessionCookie } });
      const csrfBody = await csrfResp.json().catch(() => ({}));
      const csrfToken = csrfBody.csrfToken || csrfBody.token || 'c'.repeat(40);
      const bookingHeaders = (extra = {}, ip = '10.9.9.50') => ({
        'content-type': 'application/json',
        cookie: `${sessionCookie}; csrf_token=${csrfToken}`,
        'x-csrf-token': csrfToken,
        'x-forwarded-for': ip,
        ...extra,
      });

      let lockIpCounter = 100;
      const nextLockIp = () => `10.9.9.${++lockIpCounter}`;

      const quoteResp = await fetch(`${BASE}/api/quote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          pickupAddress: 'Frederiksberg Hospital',
          dropoffAddress: 'Københavns Lufthavn',
          vehicleTypeId: vehicleType.id,
          when: new Date().toISOString(),
        }),
      });
      const quoteBody = await quoteResp.json().catch(() => ({}));
      assert(quoteResp.status === 200 && Boolean(quoteBody.quoteToken), 'price lock: quote يعيد توكن موقع', JSON.stringify(quoteBody).slice(0, 90));

      const decodeToken = (token) => {
        const [payloadB64] = token.split('.');
        return JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      };
      const signPayload = (payloadObj) => {
        const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
        const sig = crypto.createHmac('sha256', SECRET).update(payloadB64).digest('base64url');
        return `${payloadB64}.${sig}`;
      };

      const mkBookingBody = (token) => ({
        riderName: 'Lock Test',
        pickupAddress: 'Frederiksberg Hospital',
        dropoffAddress: 'Københavns Lufthavn',
        vehicleTypeId: vehicleType.id,
        scheduled: false,
        // الموقع الحقيقي يرسل للفوري وقتاً مستقبلياً (+15 دقيقة)
        pickupTime: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        quoteToken: token,
      });

      const bookAndFetchRide = async (token) => {
        const res = await fetch(`${BASE}/api/bookings`, {
          method: 'POST',
          headers: bookingHeaders({}, nextLockIp()),
          body: JSON.stringify(mkBookingBody(token)),
        });
        const body = await res.json().catch(() => ({}));
        const rideId = body?.ride?.id || body?.booking?.id;
        if (!rideId) return { res, ride: null };
        const ride = await prisma.ride.findUnique({ where: { id: Number(rideId) } });
        return { res, ride };
      };

      const createdLockRideIds = [];

      // A) توقيع صالح بسعر معدل 777 → القفل هو السلطة (يثبت أن التزوير يحتاج السر)
      {
        const q = decodeToken(quoteBody.quoteToken);
        const forgedValid = signPayload({ ...q, price: 777 });
        const { res, ride } = await bookAndFetchRide(forgedValid);
        if (ride) createdLockRideIds.push(ride.id);
        assert(res.status === 201 && ride && ride.price === 777, `price lock: توقيع صالح يُعتمد (status=${res.status}, price=${ride?.price})`);
      }

      // B) تلاعب بتوقيع مكسور (سعر 1) → يُرفض ويُحسب خادمياً
      {
        const q = decodeToken(quoteBody.quoteToken);
        const tampered = signPayload({ ...q, price: 1 }).slice(0, -4) + 'AAAA';
        const { res, ride } = await bookAndFetchRide(tampered);
        if (ride) createdLockRideIds.push(ride.id);
        assert(res.status === 201 && ride && ride.price > 1 && ride.price !== 777, `price lock: توقيع مكسور → حساب خادمي (status=${res.status}, price=${ride?.price})`);
      }

      // C) توقيع صالح لكن منتهٍ → إعادة حساب
      {
        const q = decodeToken(quoteBody.quoteToken);
        const expired = signPayload({ ...q, price: 777, issuedAt: Date.now() - 1000000, expiresAt: Date.now() - 5000 });
        const { res, ride } = await bookAndFetchRide(expired);
        if (ride) createdLockRideIds.push(ride.id);
        assert(res.status === 201 && ride && ride.price !== 777, `price lock: منتهٍ → إعادة حساب (status=${res.status}, price=${ride?.price})`);
      }

      // D) توقيع صالح لكن المركبة في الحجز مختلفة عن التوكن → عدم تطابق → إعادة حساب
      {
        const q = decodeToken(quoteBody.quoteToken);
        const otherVt = await prisma.vehicleType.findFirst({ where: { id: { not: vehicleType.id }, active: true } });
        const mismatched = signPayload({ ...q, price: 777 }); // توكن بمركبة الأصل
        const res = await fetch(`${BASE}/api/bookings`, {
          method: 'POST',
          headers: bookingHeaders({}, nextLockIp()),
          body: JSON.stringify({ ...mkBookingBody(mismatched), vehicleTypeId: otherVt ? otherVt.id : vehicleType.id }),
        });
        const body = await res.json().catch(() => ({}));
        const rideId = body?.ride?.id || body?.booking?.id;
        const ride = rideId ? await prisma.ride.findUnique({ where: { id: Number(rideId) } }) : null;
        if (ride) createdLockRideIds.push(ride.id);
        assert(res.status === 201 && ride && ride.price !== 777, `price lock: عدم تطابق المركبة → إعادة حساب (status=${res.status}, price=${ride?.price})`);
      }

      // E) توكن عشوائي → إعادة حساب طبيعية
      {
        const { res, ride } = await bookAndFetchRide('garbage.token.value');
        if (ride) createdLockRideIds.push(ride.id);
        assert(res.status === 201 && ride && ride.price > 0, `price lock: توكن عشوائي → حساب طبيعي (status=${res.status}, price=${ride?.price})`);
      }

      await prisma.cardPayment.deleteMany({ where: { rideId: { in: createdLockRideIds } } });
      await prisma.rideSettlement.deleteMany({ where: { rideId: { in: createdLockRideIds } } });
      await prisma.cancellationDispute.deleteMany({ where: { rideId: { in: createdLockRideIds } } });
      await prisma.priceDispute.deleteMany({ where: { rideId: { in: createdLockRideIds } } });
      await prisma.ride.deleteMany({ where: { id: { in: createdLockRideIds } } });
    }

    // 5) confirm-whatsapp: المصادقة إلزامية ومربوطة بالحجز
    const waConfirmToken = jwt.sign({ id: user.id, type: 'user', bookingId: ride.id, scope: 'wa_payment' }, SECRET, { expiresIn: '1h' });
    const wrongBookingToken = jwt.sign({ id: user.id, type: 'user', bookingId: ride.id + 999, scope: 'wa_payment' }, SECRET, { expiresIn: '1h' });

    const noAuth = await fetch(`${BASE}/api/payments/stripe/confirm-whatsapp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookingId: ride.id, sessionId: 'cs_test_1' }),
    });
    assert(noAuth.status === 401, 'confirm-whatsapp: بلا مصادقة → 401', `HTTP=${noAuth.status}`);

    const wrongBooking = await fetch(`${BASE}/api/payments/stripe/confirm-whatsapp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${wrongBookingToken}` },
      body: JSON.stringify({ bookingId: ride.id, sessionId: 'cs_test_1' }),
    });
    assert(wrongBooking.status === 401, 'confirm-whatsapp: توكن مرتبط بحجز آخر → 401', `HTTP=${wrongBooking.status}`);

    const rightBooking = await fetch(`${BASE}/api/payments/stripe/confirm-whatsapp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${waConfirmToken}` },
      body: JSON.stringify({ bookingId: ride.id, sessionId: 'cs_test_1' }),
    });
    assert(rightBooking.status === 400, 'confirm-whatsapp: توكن صحيح يجتاز المصادقة (400 لسشن غير صالحة)', `HTTP=${rightBooking.status}`);
  } finally {
    await prisma.ride.deleteMany({ where: { userId: user.id } });
    await prisma.cardPayment.deleteMany({ where: { userId: String(user.id) } });
    await prisma.notification.deleteMany({ where: { userId: user.id } });
    await prisma.whatsAppMessage.deleteMany({ where: { userId: user.id } });
    await prisma.favoriteaddress.deleteMany({ where: { userId: user.id } });
    await prisma.complaint.deleteMany({ where: { userId: user.id } });
    await prisma.invoice.deleteMany({ where: { userId: user.id } });
    await prisma.notificationSettings.deleteMany({ where: { userId: user.id } });
    await prisma.userPaymentMethod.deleteMany({ where: { userId: user.id } });
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  }

  const failed = results.filter((r) => !r);
  console.log('');
  console.log(`النتيجة: ${results.length - failed.length}/${results.length} ناجح`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
