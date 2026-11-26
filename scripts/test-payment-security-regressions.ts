// =============================================================================
// test-payment-security-regressions.ts — اختبارات انحدار على مستوى المكتبات
// التشغيل: npx tsx scripts/test-payment-security-regressions.ts
// يغطي: ظل المتغير في card/confirm (حراسة مصدرية)، اشتقاق نوع إلغاء السائق،
// خطة Capture، تسجيل التحصيل (Idempotency + عدم إفساد REFUNDED)،
// وحماية واجهة المسارات (تحقق/حد/كاش).
// =============================================================================
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

function loadEnv() {
  const envPath = path.resolve('.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

const results: { name: string; ok: boolean; detail?: string }[] = [];
function assert(cond: boolean, name: string, detail?: string) {
  results.push({ name, ok: Boolean(cond), detail });
  console.log(`${cond ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`);
}

async function main() {
  loadEnv();
  if (!process.env.NODE_ENV) (process.env as any).NODE_ENV = 'development';
  process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL || '';
  process.env.CONTACT_EMAIL = process.env.CONTACT_EMAIL || '';

  // ---------------------------------------------------------------------------
  // 1) حراسة ظل المتغير في card/confirm (P0)
  // ---------------------------------------------------------------------------
  const confirmPath = path.resolve('app/api/payments/card/confirm/route.ts');
  const confirmSrc = fs.readFileSync(confirmPath, 'utf8');
  assert(
    /isAuthorizedOnly\s*=\s*paymentIntent\.status\s*===\s*['"]requires_capture['"]/.test(confirmSrc),
    'card/confirm: إسناد للمتغير الخارجي (let) — بلا ظل'
  );
  assert(
    !/const\s+isAuthorizedOnly\s*=\s*paymentIntent\.status/.test(confirmSrc),
    'card/confirm: لا تعريف const داخلي يظلل الخارجي'
  );

  // ---------------------------------------------------------------------------
  // 2) اشتقاق نوع إلغاء السائق من بيانات الخادم (P2)
  // ---------------------------------------------------------------------------
  const driverCancelLib = await import(pathToFileURL(path.resolve('lib/ride-cancellation.ts')).href);
  const resolveDriverCancelType = (driverCancelLib as any).resolveDriverCancelType;
  const now = Date.now();
  assert(resolveDriverCancelType(null) === 'early', 'cancelType: لا سجل عدّاد → early (متساهل بلا رسوم)');
  assert(
    resolveDriverCancelType({ countdownStart: now - 400_000, countdownDuration: 300 }) === 'late',
    'cancelType: عدّاد منتهٍ زمنياً → late'
  );
  assert(
    resolveDriverCancelType({ countdownStart: now, countdownDuration: 300 }) === 'early',
    'cancelType: عدّاد حديث → early'
  );
  assert(
    resolveDriverCancelType({ countdownStart: now, countdownDuration: 300, expiredAt: now - 1_000 }) === 'late',
    'cancelType: علم expiredAt → late'
  );

  // ---------------------------------------------------------------------------
  // 3) خطة Capture (دالة نقية)
  // ---------------------------------------------------------------------------
  const pp = await import(pathToFileURL(path.resolve('lib/payment-processor.ts')).href);
  assert((pp.planStripeCapture(10000, 10000) as any).action === 'capture_full', 'capture plan: متساوٍ → كامل');
  assert((pp.planStripeCapture(10000, 8000) as any).action === 'capture_partial', 'capture plan: أقل → جزئي');
  assert((pp.planStripeCapture(10000, 12000) as any).action === 'capture_with_shortfall', 'capture plan: أعلى → فارق موثق');
  assert((pp.planStripeCapture(10000, 0) as any).action === 'no_op', 'capture plan: صفر → no_op');

  // ---------------------------------------------------------------------------
  // 4) تسجيل التحصيل: Idempotency + عدم إفساد REFUNDED (P1)
  // ---------------------------------------------------------------------------
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient();
  const pc = await import(pathToFileURL(path.resolve('lib/payment-confirmation.ts')).href);

  const suffix = Date.now();
  const user = await prisma.user.create({
    data: {
      email: `race-lib-${suffix}@test.local`,
      hashedPassword: 'x'.repeat(60),
      firstName: 'T',
      lastName: 'T',
      phone: '00000000',
      address: 'test',
    },
  });
  const vehicleType = await prisma.vehicleType.findFirst();
  const ride = await prisma.ride.create({
    data: {
      userId: user.id,
      riderName: 'T',
      pickupAddress: 'a',
      dropoffAddress: 'b',
      pickupTime: new Date(Date.now() - 60_000),
      price: 100,
      status: 'COMPLETED',
      paymentMethod: 'card',
      paymentStatus: 'UNPAID',
      paymentRef: `pi_test_cap_${suffix}`,
      vehicleTypeId: vehicleType!.id,
    },
  });
  await prisma.cardPayment.create({
    data: {
      paymentIntentId: `pi_test_cap_${suffix}`,
      rideId: ride.id,
      userId: String(user.id),
      amountDkk: 100,
      status: 'paid',
    },
  });

  try {
    const r1 = await (pc as any).recordPlatformPaymentCaptured(`pi_test_cap_${suffix}`);
    const after1 = await prisma.ride.findUnique({
      where: { id: ride.id },
      select: { paymentStatus: true },
    });
    assert(r1?.ok === true && after1?.paymentStatus === 'PAID', 'capture: أول إثبات → PAID');

    const r2 = await (pc as any).recordPlatformPaymentCaptured(`pi_test_cap_${suffix}`);
    assert(r2?.ok === true, 'capture: تكرار الإثبات → ok بلا آثار');

    await prisma.ride.update({ where: { id: ride.id }, data: { paymentStatus: 'REFUNDED' } });
    await (pc as any).recordPlatformPaymentCaptured(`pi_test_cap_${suffix}`);
    const afterRefund = await prisma.ride.findUnique({
      where: { id: ride.id },
      select: { paymentStatus: true },
    });
    assert(
      afterRefund?.paymentStatus === 'REFUNDED',
      'capture: حدث قديم/متأخر لا يفسد REFUNDED'
    );
  } finally {
    await prisma.cardPayment.deleteMany({ where: { paymentIntentId: `pi_test_cap_${suffix}` } });
    await prisma.ride.delete({ where: { id: ride.id } });
    await prisma.user.delete({ where: { id: user.id } });
  }

  // ---------------------------------------------------------------------------
  // 5) حماية واجهة /api/route (P2): تحقق + حد + كاش + سقف Google
  // ---------------------------------------------------------------------------
  const routeApi = await import(pathToFileURL(path.resolve('app/api/route/route.ts')).href);
  const realFetch = global.fetch;
  let osrmCalls = 0;
  let googleCalls = 0;

  const osrmOkBody = () =>
    JSON.stringify({
      code: 'Ok',
      routes: [
        { distance: 5000, duration: 600, geometry: { coordinates: [[12.56, 55.67], [12.57, 55.68]] } },
      ],
    });
  const googleOkBody = () =>
    JSON.stringify({
      status: 'OK',
      routes: [
        {
          legs: [{ distance: { value: 5000 }, duration: { value: 600 } }],
          overview_polyline: { points: '' },
        },
      ],
    });

  (global as any).fetch = async (input: any) => {
    const url = String(input);
    if (url.includes('maps.googleapis.com')) {
      googleCalls++;
      return new Response(googleOkBody(), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    osrmCalls++;
    return new Response(osrmOkBody(), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const makeReq = (q: string, ip = '10.9.9.9') =>
    new Request(`http://localhost/api/route?${q}`, { headers: { 'x-forwarded-for': ip } });

  try {
    const bad = await (routeApi.GET as any)(makeReq('startLat=999&startLon=12&endLat=55&endLon=12'));
    assert(bad.status === 400, 'route api: إحداثي خارج المدى → 400');
    const badStr = await (routeApi.GET as any)(makeReq('startLat=abc&startLon=12&endLat=55&endLon=12'));
    assert(badStr.status === 400, 'route api: إحداثي غير رقمي → 400');
    const zero = await (routeApi.GET as any)(makeReq('startLat=0&startLon=0&endLat=55&endLon=12'));
    assert(zero.status === 400, 'route api: إحداثي صفري → 400');
    assert(osrmCalls === 0 && googleCalls === 0, 'route api: مدخلات فاسدة لا تستهلك أي محرك');

    const good = await (routeApi.GET as any)(
      makeReq('startLat=55.6712&startLon=12.5611&endLat=55.6812&endLon=12.5711')
    );
    assert(good.status === 200 && osrmCalls === 1, 'route api: طلب صحيح → OSRM مرة واحدة');

    const good2 = await (routeApi.GET as any)(
      makeReq('startLat=55.6712&startLon=12.5611&endLat=55.6812&endLon=12.5711')
    );
    assert(
      good2.status === 200 && osrmCalls === 1,
      'route api: الطلب المكرر يُخدَّم من الكاش (بلا استدعاء جديد)'
    );

    // OSRM معطل → Google fallback (مع سقف عام)
    (global as any).fetch = async (input: any) => {
      const url = String(input);
      if (url.includes('maps.googleapis.com')) {
        googleCalls++;
        return new Response(googleOkBody(), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('unavailable', { status: 503 });
    };
    const viaGoogle = await (routeApi.GET as any)(
      makeReq('startLat=55.7712&startLon=12.6611&endLat=55.7812&endLon=12.6711', '10.9.9.8')
    );
    assert(
      viaGoogle.status === 200 && googleCalls === 1,
      'route api: تعطل OSRM → Google fallback مستخدم'
    );

    // حد المعدل لكل IP: 30 طلباً/دقيقة — الطلب الـ31 يرفض
    let rejected = 0;
    for (let i = 0; i < 35; i++) {
      const r = await (routeApi.GET as any)(
        makeReq(`startLat=55.${7000 + i}&startLon=12.61&endLat=55.79&endLon=12.67`, '10.9.9.7')
      );
      if (r.status === 429) rejected++;
    }
    assert(rejected > 0, 'route api: حد المعدل لكل IP يعمل (429 بعد تجاوز الحد)');
  } finally {
    (global as any).fetch = realFetch;
  }

  await prisma.$disconnect();

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`النتيجة: ${results.length - failed.length}/${results.length} ناجح`);
  if (failed.length) {
    console.log('الفاشلة:', failed.map((f) => f.name).join(' | '));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('Script failed:', e);
  process.exit(1);
});
