// =============================================================================
// test-whatsapp-scenarios.ts — سيناريوهات تدفق واتسآب على قاعدة بيانات التطوير
// -----------------------------------------------------------------------------
// بدون إرسال حقيقي لـMeta (WHATSAPP_SENDING_ENABLED=0) وبدون OpenAI
// (OPENAI_API_KEY='' → الكتابة تتراجع إلى نص العميل).
// التشغيل: npx tsx scripts/test-whatsapp-scenarios.ts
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

loadEnv();
process.env.WHATSAPP_SENDING_ENABLED = '0';
process.env.EMAIL_SENDING_ENABLED = '0';
process.env.EXPO_SENDING_ENABLED = '0';
process.env.OPENAI_API_KEY = '';

const results: { name: string; ok: boolean; detail?: string }[] = [];
let failures = 0;
function record(name: string, ok: boolean, detail?: string) {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`);
}

async function main() {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();

  const routeUrl = pathToFileURL(path.resolve('app/api/whatsapp/webhook/route.ts')).href;
  await import(routeUrl);
  const route = (globalThis as any).__waScenarioHandlers as {
    runCancelFlow: (phone: string, lang: string, existing?: any, specificRideId?: number | null) => Promise<void>;
    handleEditRideConfirm: (phone: string) => Promise<void>;
    finishBookingSubmission: (s: any, phone: string, lang: string, userId: number) => Promise<void>;
    handleMessage: (phone: string, text: string, contactName: string) => Promise<void>;
    handleRegistrationFlowSubmission: (phone: string, flowData: Record<string, string>, contactName: string) => Promise<void>;
    handleRideHistory: (phone: string, msg: string) => Promise<void>;
    handleRebook: (phone: string, rideId: number) => Promise<void>;
    parseRelativeDate: (rawText: string) => Date | null;
  };
  if (!route) throw new Error('WhatsApp scenario handlers not available');
  const ratingModule = await import(pathToFileURL(path.resolve('lib/wa-rating.ts')).href);
  const { createSession, touchSession, resetSession, getUserSession } = await import(
    pathToFileURL(path.resolve('lib/wa-sessions.ts')).href
  );

  const createdUsers: number[] = [];
  const createdRides: number[] = [];
  const testPhones: string[] = [];
  const runSuffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

  // تنظيف بقايا تشغيلات سابقة فاشلة (بريدي الاختبار فريد لكل تشغيل)
  try {
    const leftovers = await prisma.user.findMany({
      where: { email: { startsWith: 'wa_sctest_' } },
      select: { id: true },
    });
    for (const leftover of leftovers) {
      try {
        await prisma.complaint.deleteMany({ where: { userId: leftover.id } });
        await prisma.notification.deleteMany({ where: { userId: leftover.id } });
        await prisma.userPaymentMethod.deleteMany({ where: { userId: leftover.id } });
        await prisma.user.deleteMany({ where: { id: leftover.id } });
      } catch {}
    }
  } catch {}

  async function makeUser(suffix: string) {
    const email = `wa_sctest_${runSuffix}_${suffix}@test.local`;
    const user = await prisma.user.create({
      data: {
        email,
        hashedPassword: 'not-used',
        firstName: 'Wa',
        lastName: 'Test',
        phone: `+45900${runSuffix.slice(-6)}${createdUsers.length}`,
        address: 'Testvej 1',
        emailVerified: true,
      },
    });
    createdUsers.push(user.id);
    testPhones.push(user.phone);
    return user;
  }

  async function makeRide(userId: number, overrides: Record<string, unknown> = {}) {
    const anyVehicleType = await prisma.vehicleType.findFirst({ select: { id: true } });
    if (!anyVehicleType) throw new Error('No vehicleType in dev DB');
    const ride = await prisma.ride.create({
      data: {
        user: { connect: { id: userId } },
        vehicleType: { connect: { id: anyVehicleType.id } },
        riderName: 'WA Scenario',
        pickupAddress: 'Pickup St 1',
        dropoffAddress: 'Dropoff St 2',
        pickupTime: new Date(Date.now() + 24 * 3600000),
        durationMin: 20,
        distanceKm: 10,
        price: 150,
        status: 'CONFIRMED',
        paymentMethod: 'meter',
        ...overrides,
      } as any,
    });
    createdRides.push(ride.id);
    return ride;
  }

  // ===========================================================================
  // S1: زر الإلغاء المرتبط برحلة لا يلغي رحلات أخرى
  // ===========================================================================
  {
    const user = await makeUser('cancel');
    const targetRide = await makeRide(user.id, { scheduled: true, pickupTime: new Date(Date.now() + 24 * 3600000) });
    const orphanDraft = await makeRide(user.id, { status: 'PENDING', paymentMethod: null });
    const otherRide = await makeRide(user.id, { pickupTime: new Date(Date.now() + 2 * 3600000) });

    const sess = createSession(user.phone, { stage: 'booking', userId: user.id, userExists: true, firstName: 'Wa', collected: { _language: 'en' } });
    await route.runCancelFlow(user.phone, 'en', sess, targetRide.id);

    const afterTarget = await prisma.ride.findUnique({ where: { id: targetRide.id }, select: { status: true } });
    const afterOther = await prisma.ride.findUnique({ where: { id: otherRide.id }, select: { status: true } });
    const afterOrphan = await prisma.ride.findUnique({ where: { id: orphanDraft.id }, select: { status: true } });

    record(
      'S1a: زر إلغاء رحلة مجدولة يلغي هدفها فقط',
      afterTarget?.status === 'CANCELED',
      `target=${afterTarget?.status}`
    );
    record(
      'S1b: الرحلات الأخرى النشطة تبقى كما هي',
      afterOther?.status === 'CONFIRMED',
      `other=${afterOther?.status}`
    );
    record(
      'S1c: المسودات اليتيمة تُنظف مع الإلغاء',
      afterOrphan?.status === 'CANCELED',
      `orphan=${afterOrphan?.status}`
    );
    resetSession(user.phone);
  }

  // ===========================================================================
  // S2: إعادة التحقق عند تأكيد تعديل العنوان (سائق أُسند بين الاختيار والتأكيد)
  // ===========================================================================
  {
    const user = await makeUser('edit');
    const editable = await makeRide(user.id, { pickupTime: new Date(Date.now() + 3 * 3600000), status: 'CONFIRMED', driverId: null });

    const sess = createSession(user.phone, {
      stage: 'booking', userId: user.id, userExists: true, firstName: 'Wa',
      collected: {
        _language: 'en',
        _editRideId: String(editable.id),
        _editNewAddress: 'New Address 55',
        _editNewField: 'pickup',
        _estimatedPrice: '200',
      },
    });

    await prisma.ride.update({ where: { id: editable.id }, data: { driverId: 99999 } });

    await route.handleEditRideConfirm(user.phone);

    const afterEdit = await prisma.ride.findUnique({ where: { id: editable.id }, select: { pickupAddress: true } });
    record(
      'S2: تأكيد التعديل بعد إسناد سائق لا يغيّر العنوان',
      afterEdit?.pickupAddress === 'Pickup St 1',
      `pickupAddress=${afterEdit?.pickupAddress}`
    );

    const sessionAfter = await getUserSession(user.phone);
    record(
      'S2b: حالة التعديل تُنظف من الجلسة بعد الرفض',
      !sessionAfter?.collected?.['_editRideId'],
      `editRideId=${sessionAfter?.collected?.['_editRideId']}`
    );
    resetSession(user.phone);
  }

  // ===========================================================================
  // S3: تأكيد الشكوى يعمل حتى لو اختلف رقم الواتسآب عن رقم التطبيق
  // ===========================================================================
  {
    const user = await makeUser('complaint');
    const ride = await makeRide(user.id, { status: 'COMPLETED', driverId: null });

    const waPhone = `+45998${runSuffix.slice(-5)}`;
    testPhones.push(waPhone);
    const sess = createSession(waPhone, {
      stage: 'menu', userId: user.id, userExists: true, firstName: 'Wa',
      collected: {
        _language: 'en',
        _ratingRideId: String(ride.id),
        _ratingValue: '2',
        _ratingComplaintText: 'Driver was rude and overcharged.',
        _ratingAiSummary: '',
        _ratingAwaitingComplaintConfirm: 'true',
      },
    });

    await ratingModule.handleComplaintConfirm(waPhone, ride.id, true);

    const complaint = await prisma.complaint.findFirst({
      where: { rideId: ride.id, userId: user.id },
      select: { id: true, status: true, slaDeadline: true },
    });
    record(
      'S3: الشكوى تُسجَّل عبر جلسة العميل عند اختلاف الرقمين',
      !!complaint && complaint.status === 'OPEN',
      `complaint=${complaint?.id}`
    );

    const slaHours = complaint?.slaDeadline
      ? (new Date(complaint.slaDeadline).getTime() - Date.now()) / (1000 * 60 * 60)
      : null;
    record(
      'S3b: ساعة SLA تبدأ عند إنشاء الشكوى (≈72 ساعة)',
      slaHours !== null && slaHours > 71 && slaHours <= 72.2,
      `slaHours=${slaHours}`
    );

    if (complaint) {
      await prisma.complaint.deleteMany({ where: { id: complaint.id } });
    }
    resetSession(waPhone);
  }

  // ===========================================================================
  // S4: جدولة "لاحقاً" بدون وقت تسأل العميل بدل التحويل الصامت إلى "الآن"
  // ===========================================================================
  {
    const user = await makeUser('schedtime');

    const sess = createSession(user.phone, {
      stage: 'booking', userId: user.id, userExists: true, firstName: 'Wa',
      collected: {
        _language: 'en',
        pickupAddress: 'Pickup St 1',
        _pendingFlow: JSON.stringify({
          dropoff: 'Dropoff St 2',
          stop: '',
          when: 'schedule',
          scheduledTime: '',
          passengers: '2',
          luggage: 'none',
          passengerName: 'Wa Test',
        }),
      },
    });

    await route.finishBookingSubmission(sess, user.phone, 'en', user.id);

    const rideCount = await prisma.ride.count({ where: { userId: user.id } });
    const sessionAfter = await getUserSession(user.phone);
    record(
      'S4a: جدولة بدون وقت لا تنشئ رحلة فورية',
      rideCount === 0,
      `rides=${rideCount}`
    );
    record(
      'S4b: الجلسة تنتظر إدخال الموعد',
      sessionAfter?.collected?.['_awaitingScheduledTime'] === 'true',
      `flag=${sessionAfter?.collected?.['_awaitingScheduledTime']}`
    );

    // إجابة العميل: "tomorrow 09:00" → تُعالج وتنتقل لاختيار طريقة الدفع
    await route.handleMessage(user.phone, 'tomorrow 09:00', 'Wa Test');

    const sessionAfterReply = await getUserSession(user.phone);
    const pickupTime = sessionAfterReply?.collected?.pickupTime;
    const pickupTimeISO = sessionAfterReply?.collected?.pickupTimeISO;
    const isTomorrow9 = !!pickupTimeISO && new Date(pickupTimeISO).getHours() === 9
      && new Date(pickupTimeISO).getDate() !== new Date().getDate();
    record(
      'S4c: رد العميل بالموعد يُحفظ وينتقل التدفق لطريقة الدفع',
      pickupTime === 'tomorrow 09:00' && isTomorrow9 === true && sessionAfterReply?.stage === 'payment',
      `pickupTime=${pickupTime}, iso=${pickupTimeISO}, stage=${sessionAfterReply?.stage}`
    );
    resetSession(user.phone);
  }

  // ===========================================================================
  // S5: أمر الإلغاء النصي يبقي سلوكه التاريخي (كل النشطة)
  // ===========================================================================
  {
    const user = await makeUser('cancelall');
    const rideA = await makeRide(user.id, { pickupTime: new Date(Date.now() + 2 * 3600000) });
    const rideB = await makeRide(user.id, { pickupTime: new Date(Date.now() + 3 * 3600000) });

    const sess = createSession(user.phone, { stage: 'booking', userId: user.id, userExists: true, firstName: 'Wa', collected: { _language: 'en' } });
    await route.runCancelFlow(user.phone, 'en', sess, null);

    const statusA = (await prisma.ride.findUnique({ where: { id: rideA.id }, select: { status: true } }))?.status;
    const statusB = (await prisma.ride.findUnique({ where: { id: rideB.id }, select: { status: true } }))?.status;
    record(
      'S5: أمر "إلغاء" بدون رقم يلغي كل الرحلات النشطة',
      statusA === 'CANCELED' && statusB === 'CANCELED',
      `A=${statusA}, B=${statusB}`
    );
    resetSession(user.phone);
  }

  // ===========================================================================
  // S6: اعتماد طرق الدفع المتاحة والنشطة فقط (كتابة يدوية مرفوضة)
  // ===========================================================================
  {
    const user = await makeUser('payguard');

    const sess = createSession(user.phone, {
      stage: 'payment', userId: user.id, userExists: true, firstName: 'Wa',
      collected: {
        _language: 'en',
        _awaitingPaymentMethod: 'true',
        pickupAddress: 'Pickup St 1',
        dropoffAddress: 'Dropoff St 2',
        pickupTime: 'now',
        passengerCount: '2',
        vehicleTypePreference: 'SEDAN5',
      },
    });

    await route.handleMessage(user.phone, 'pay_invoice', 'Wa Test');
    const afterRejected = await getUserSession(user.phone);
    record(
      'S6a: طريقة غير متاحة (فاتورة) تُكتب يدوياً وتُرفض بلا اعتماد',
      !afterRejected?.collected?.paymentPreference && afterRejected?.collected?.['_awaitingPaymentMethod'] === 'true',
      `pref=${afterRejected?.collected?.paymentPreference}, awaiting=${afterRejected?.collected?.['_awaitingPaymentMethod']}`
    );

    await route.handleMessage(user.phone, 'pay_meter', 'Wa Test');
    const afterAccepted = await getUserSession(user.phone);
    record(
      'S6b: طريقة متاحة (عداد) تُعتمد',
      afterAccepted?.collected?.paymentPreference === 'meter',
      `pref=${afterAccepted?.collected?.paymentPreference}`
    );
    resetSession(user.phone);
  }

  // ===========================================================================
  // S7: تسجيل ببريد مسجل مسبقاً → رسالة عامة موحدة (بلا كشف تعداد)
  // ===========================================================================
  {
    const existingUser = await makeUser('dupemail');
    const newPhone = `+45997${runSuffix.slice(-5)}`;
    testPhones.push(newPhone);
    createSession(newPhone, { stage: 'greeting', collected: { _language: 'en' } });

    await route.handleRegistrationFlowSubmission(
      newPhone,
      { first_name: 'Reg', last_name: 'Dup', email: existingUser.email, address: 'Testvej 1' },
      'Reg Dup',
    );

    // رسائل الخروج تُسجَّل في جدول WhatsAppMessage (مع تعطيل الإرسال الفعلي)
      let outbound = '';
      for (let attempt = 0; attempt < 40 && !outbound; attempt += 1) {
        await new Promise((r) => setTimeout(r, 500));
      const rows = await prisma.whatsAppMessage.findMany({
        where: { phone: newPhone, direction: 'outbound' },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { content: true },
      });
      outbound = rows.map((r: any) => r.content).join(' | ');
    }

    record(
      'S7: البريد المكرر لا يُكشف برسالة مخصصة (رسالة عامة موحدة)',
      outbound.length > 0
        && /if this email is registered/i.test(outbound)
        && !/already registered/i.test(outbound),
      `outbound=${outbound.slice(0, 120)}`
    );
    resetSession(newPhone);
  }

  // ===========================================================================
  // S8: ميزات الحساب تعمل برقم واتسآب مختلف عن رقم التطبيق (جلسة العميل)
  // ===========================================================================
  {
    const user = await makeUser('multi');
    await makeRide(user.id, { status: 'COMPLETED', pickupTime: new Date(Date.now() - 3600000) });

    const waPhone = `+45996${runSuffix.slice(-5)}`;
    testPhones.push(waPhone);
    createSession(waPhone, { stage: 'menu', userId: user.id, userExists: true, firstName: 'Wa', collected: { _language: 'en' } });

    const pollOutbound = async (): Promise<string> => {
      let outbound = '';
      for (let attempt = 0; attempt < 40 && !outbound; attempt += 1) {
      await new Promise((r) => setTimeout(r, 500));
        const rows = await prisma.whatsAppMessage.findMany({
          where: { phone: waPhone, direction: 'outbound' },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: { content: true },
        });
        outbound = rows.map((r: any) => r.content).join(' | ');
      }
      return outbound;
    };

    await route.handleRideHistory(waPhone, '/history');
    const historyOutbound = await pollOutbound();
    record(
      'S8a: سجل الرحلات يعمل عبر جلسة العميل (رقم مختلف)',
      /pickup st 1/i.test(historyOutbound) && !/register first/i.test(historyOutbound),
      `outbound=${historyOutbound.slice(0, 100)}`
    );

    const rebookRide = await makeRide(user.id, { status: 'COMPLETED', pickupAddress: 'Pickup St 1', dropoffAddress: 'Dropoff St 2' });
    await route.handleRebook(waPhone, rebookRide.id);
    const rebookOutbound = await pollOutbound();
    record(
      'S8b: إعادة الحجز تتجاوز فحص الملكية عبر الجلسة',
      !/not your ride/i.test(rebookOutbound) && /calculate price|genbestil|أعد|rebook/i.test(rebookOutbound),
      `outbound=${rebookOutbound.slice(0, 100)}`
    );

    resetSession(waPhone);
  }

  // ===========================================================================
  // S9: parseRelativeDate — تاريخ باسم شهر ماضٍ يتدحرج للعام القادم
  // ===========================================================================
  {
    const monthNames = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    const now = new Date();
    const prevMonth = (now.getMonth() + 11) % 12;
    const nextMonth = (now.getMonth() + 1) % 12;

    const past = route.parseRelativeDate(`25 ${monthNames[prevMonth]} 10:30`);
    const pastOk = !!past && past.getMonth() === prevMonth && past.getFullYear() === now.getFullYear() + 1 && past.getTime() > Date.now();
    record(
      'S9a: تاريخ باسم شهر ماضٍ → العام القادم (وليس +1 يوم)',
      pastOk === true,
      `parsed=${past ? past.toISOString() : 'null'}`
    );

    const future = route.parseRelativeDate(`25 ${monthNames[nextMonth]} 10:30`);
    const futureOk = !!future && future.getMonth() === nextMonth && future.getTime() > Date.now();
    record(
      'S9b: تاريخ باسم شهر قادم → نفس العام',
      futureOk === true,
      `parsed=${future ? future.toISOString() : 'null'}`
    );
  }

  // تنظيف كامل
  for (const rideId of createdRides) {
    try { await prisma.ride.deleteMany({ where: { id: rideId } }); } catch {}
  }
  for (const userId of createdUsers) {
    try {
      await prisma.complaint.deleteMany({ where: { userId } });
      await prisma.notification.deleteMany({ where: { userId } });
      await prisma.userPaymentMethod.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    } catch {}
  }
  if (testPhones.length) {
    try { await prisma.whatsAppMessage.deleteMany({ where: { phone: { in: testPhones } } }); } catch {}
  }
  for (const phone of testPhones) {
    try { resetSession(phone); } catch {}
  }
  await prisma.$disconnect();

  console.log('');
  console.log(`=== النتيجة: ${results.filter((r) => r.ok).length}/${results.length} سيناريو نجح ===`);
  if (failures > 0) console.log(`فشل: ${failures} سيناريو`);
}

main()
  .catch((error) => {
    console.error('Scenario script error:', error);
    failures += 1;
  })
  .finally(() => {
    process.exit(failures > 0 ? 1 : 0);
  });

