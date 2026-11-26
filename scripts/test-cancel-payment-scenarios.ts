// =============================================================================
// test-cancel-payment-scenarios.ts — اختبارات سيناريوهات الإلغاء/الدفع بمحاكاة
// Stripe دقيقة (Mocks) على قاعدة بيانات التطوير — بلا عمليات مالية حقيقية
// وبلا إشعارات حقيقية (بريد محلي معطَّل وواتسآب معطَّل).
// التشغيل: npx tsx scripts/test-cancel-payment-scenarios.ts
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
if (!process.env.NODE_ENV) (process.env as any).NODE_ENV = 'development';
process.env.ADMIN_EMAIL = '';
process.env.CONTACT_EMAIL = '';
process.env.SMTP_HOST = ''; // تعطيل أي بريد حقيقي أثناء الاختبارات
// مفتاح وهمي: مثيل Stripe يُنشأ محلياً ثم نستبدل دواله بمحاكيات — لا اتصال حقيقي
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_mock_944trafik';

const results: { name: string; ok: boolean; detail?: string }[] = [];
function assert(cond: boolean, name: string, detail?: string) {
  results.push({ name, ok: Boolean(cond), detail });
  console.log(`${cond ? 'PASS' : 'FAIL'} - ${name}${detail ? ` :: ${detail}` : ''}`);
}

async function main() {
  const { stripe } = await import(pathToFileURL(path.resolve('lib/stripe.ts')).href);
  const client: any = stripe();

  // سجل استدعاءات PaymentIntent: رفض أي معرّف cs_ يصل لـ PaymentIntent API
  const piApiCalls: { method: string; args: any[] }[] = [];
  const guardPiId = (id: unknown) => {
    if (typeof id === 'string' && id.startsWith('cs_')) {
      throw new Error(`TEST-GUARD: cs_ id passed to PaymentIntent API: ${id}`);
    }
    return id;
  };

  // مخزن الحالات
  const piStore = new Map<string, { status: string; amount?: number; amount_received?: number }>();
  const sessionStore = new Map<string, any>();
  const refundEntries = new Map<string, any>(); // idempotencyKey → refund
  const refundCallLog: { key?: string; amount?: number; intent?: string }[] = [];
  const cancelledPis: string[] = [];
  const expiredSessions: string[] = [];
  const feeCharges: { key?: string; amount?: number }[] = [];
  let failNextCancelWithUnexpectedState = false;
  let cancelAlwaysFails = false;
  let failNextExpire = false;

  client.paymentIntents = {
    retrieve: async (id: string) => {
      guardPiId(id);
      piApiCalls.push({ method: 'retrieve', args: [id] });
      const rec = piStore.get(id);
      if (!rec) throw Object.assign(new Error(`No such payment_intent: ${id}`), { code: 'resource_missing' });
      return { id, ...rec };
    },
    cancel: async (id: string) => {
      guardPiId(id);
      piApiCalls.push({ method: 'cancel', args: [id] });
      if (cancelAlwaysFails) {
        throw Object.assign(new Error('Stripe API error: could not cancel'), { code: 'api_error' });
      }
      if (failNextCancelWithUnexpectedState) {
        failNextCancelWithUnexpectedState = false;
        throw Object.assign(new Error('This PaymentIntent could not be canceled because it has a different status'), {
          code: 'payment_intent_unexpected_state',
        });
      }
      const rec = piStore.get(id);
      if (!rec) throw Object.assign(new Error(`No such payment_intent: ${id}`), { code: 'resource_missing' });
      if (rec.status === 'canceled') {
        throw Object.assign(new Error('You cannot cancel this PaymentIntent because it has a status of canceled.'), {
          code: 'payment_intent_unexpected_state',
        });
      }
      rec.status = 'canceled';
      cancelledPis.push(id);
      return { id, status: 'canceled' };
    },
    create: async (params: any, opts?: any) => {
      piApiCalls.push({ method: 'create', args: [params, opts] });
      feeCharges.push({ key: opts?.idempotencyKey, amount: params?.amount });
      return { id: `pi_fee_${feeCharges.length}`, status: 'succeeded', amount: params?.amount, amount_received: params?.amount };
    },
  };
  client.refunds = {
    create: async (params: any, opts?: any) => {
      refundCallLog.push({ key: opts?.idempotencyKey, amount: params?.amount, intent: params?.payment_intent });
      const key = opts?.idempotencyKey || `anon-${refundCallLog.length}`;
      if (refundEntries.has(key)) {
        return refundEntries.get(key); // سلوك Stripe: نفس المفتاح → نفس العملية
      }
      const refund = { id: `re_${refundEntries.size + 1}`, amount: params?.amount };
      refundEntries.set(key, refund);
      return refund;
    },
  };
  client.checkout = {
    sessions: {
      retrieve: async (id: string) => {
        const s = sessionStore.get(id);
        if (!s) throw Object.assign(new Error('No such checkout session'), { code: 'resource_missing' });
        return s;
      },
      expire: async (id: string) => {
        if (failNextExpire) {
          failNextExpire = false;
          throw Object.assign(new Error('Stripe API error: expire failed'), { code: 'api_error' });
        }
        expiredSessions.push(id);
        return { id };
      },
    },
  };

  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient();
  const prismaAny = prisma as any;
  const sev = await import(pathToFileURL(path.resolve('lib/stripe-webhook-events.ts')).href);
  const pp = await import(pathToFileURL(path.resolve('lib/payment-processor.ts')).href);
  const rc = await import(pathToFileURL(path.resolve('lib/ride-cancellation.ts')).href);

  const suffix = Date.now();
  const user = await prisma.user.create({
    data: {
      email: `scen-${suffix}@test.local`,
      hashedPassword: 'x'.repeat(60),
      firstName: 'S',
      lastName: 'S',
      phone: '00000000',
      address: 'test',
    },
  });
  const vehicleType = await prisma.vehicleType.findFirst();
  const rideIds: number[] = [];

  const mkRide = async (overrides: any = {}) => {
    const ride = await prisma.ride.create({
      data: {
        userId: user.id,
        riderName: 'S',
        pickupAddress: 'a',
        dropoffAddress: 'b',
        pickupTime: new Date(Date.now() + 3600 * 1000),
        price: 100,
        vehicleTypeId: vehicleType!.id,
        paymentMethod: 'cash',
        ...overrides,
      },
    });
    rideIds.push(ride.id);
    return ride;
  };
  const getRide = (id: number) =>
    prisma.ride.findUnique({ where: { id }, select: { status: true, paymentStatus: true, paymentRef: true } });

  try {
    // ---------------------------------------------------------------------
    // S1: إلغاء حجز PENDING أثناء فتح Checkout (جلسة open بلا PI)
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'PENDING', paymentMethod: 'card', paymentRef: 'cs_open_1' });
      sessionStore.set('cs_open_1', { id: 'cs_open_1', status: 'open', payment_intent: null, metadata: { bookingId: String(ride.id) } });
      const res = await (pp as any).applyCancellationPayment({ ...ride, savedPaymentMethod: null }, 0);
      assert(res.success === true && res.refunded === false && res.chargedFeeDkk === 0, 'S1: إلغاء PENDING بجلسة مفتوحة → نجاح بلا حركة مال');
      assert(expiredSessions.includes('cs_open_1'), 'S1: جلسة checkout أُنهيَت (expire) لمنع إتمام دفع غير مرغوب');
      assert(cancelledPis.length === 0 && refundCallLog.length === 0, 'S1: لا إلغاء تفويض ولا استرداد (لا مال محجوز)');
    }

    // ---------------------------------------------------------------------
    // S2: تأكيد دفع متأخر بعد الإلغاء (جلسة مدفوعة) — لا تفعيل + استرداد
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'CANCELED', canceledBy: 'user', paymentMethod: 'card', paymentStatus: 'UNPAID', paymentRef: 'cs_paid_1' });
      const session = {
        id: 'cs_paid_1',
        status: 'complete',
        payment_intent: 'pi_paid_1',
        payment_status: 'paid',
        currency: 'dkk',
        amount_total: 10000,
        metadata: { bookingId: String(ride.id), source: 'whatsapp', userPhone: '' },
      };
      piStore.set('pi_paid_1', { status: 'succeeded', amount: 10000, amount_received: 10000 });
      sessionStore.set('cs_paid_1', session);

      const before = refundCallLog.length;
      const res = await (sev as any).confirmWhatsAppCheckout(ride.id, session);
      const afterRide = (await getRide(ride.id))!;
      assert(res.ok === true, 'S2: تأكيد متأخر → استجابة ناجحة');
      assert(afterRide.status === 'CANCELED', 'S2: الحجز بقي ملغى (لا تفعيل)');
      assert(afterRide.paymentStatus === 'REFUNDED', 'S2: المال المحصَّل استُرد وسُجل REFUNDED');
      assert(refundCallLog.length === before + 1 && refundCallLog[before].amount === 10000, 'S2: استرداد كامل المحصَّل مرة واحدة');
      assert(refundCallLog[before].key === `ride-${ride.id}-cancel-refund`, 'S2: مفتاح Idempotency ثابت للاسترداد');
    }

    // ---------------------------------------------------------------------
    // S3: وصول Webhook مرتين (payment_intent.succeeded)
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'COMPLETED', paymentMethod: 'card', paymentStatus: 'UNPAID', paymentRef: 'pi_dup_1' });
      await prismaAny.cardPayment.create({
        data: { paymentIntentId: 'pi_dup_1', rideId: ride.id, userId: String(user.id), amountDkk: 100, status: 'paid' },
      });
      piStore.set('pi_dup_1', { status: 'succeeded', amount: 10000, amount_received: 10000 });

      const evt = { type: 'payment_intent.succeeded', data: { object: { id: 'pi_dup_1' } } };
      const before = refundCallLog.length;
      await (sev as any).handleStripePaymentEvent(evt);
      const first = (await getRide(ride.id))!;
      await (sev as any).handleStripePaymentEvent(evt);
      const second = (await getRide(ride.id))!;
      assert(first.paymentStatus === 'PAID' && second.paymentStatus === 'PAID', 'S3: وصول الحدث مرتين → PAID مرة واحدة بلا تغيير');
      assert(refundCallLog.length === before, 'S3: لا استرداد في المسار الطبيعي');
    }

    // ---------------------------------------------------------------------
    // S4: Webhook بالتزامن مع confirm-whatsapp (نفس الجلسة)
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'PENDING', paymentMethod: 'card', paymentStatus: 'UNPAID', paymentRef: 'cs_race_1' });
      const session = {
        id: 'cs_race_1',
        status: 'complete',
        payment_intent: 'pi_race_1',
        payment_status: 'paid',
        currency: 'dkk',
        amount_total: 10000,
        metadata: { bookingId: String(ride.id), source: 'whatsapp', userPhone: '' },
      };
      piStore.set('pi_race_1', { status: 'succeeded', amount: 10000, amount_received: 10000 });
      sessionStore.set('cs_race_1', session);

      const before = refundCallLog.length;
      const event = { type: 'checkout.session.completed', data: { object: session } };
      await Promise.all([
        (sev as any).handleStripePaymentEvent(event),
        (sev as any).confirmWhatsAppCheckout(ride.id, session),
      ]);
      const afterRide = (await getRide(ride.id))!;
      assert(afterRide.status === 'CONFIRMED', 'S4: الحجز انتقل إلى CONFIRMED مرة واحدة');
      assert(afterRide.paymentStatus === 'PAID', 'S4: حالة الدفع PAID (جلسة قديمة مدفوعة)');
      assert(refundCallLog.length === before, 'S4: لا استرداد ولا تضارب بين المسارين');
    }

    // ---------------------------------------------------------------------
    // S5: إلغاء متزامن من قناتين (الخدمة المشتركة) — فائز واحد
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'DISPATCHED', paymentMethod: 'cash', driverId: null });
      const [waRes, webRes] = await Promise.all([
        (rc as any).claimRideCancellation(prismaAny, ride.id, { canceledBy: 'user', cancellationReason: 'whatsapp' }),
        (rc as any).claimRideCancellation(prismaAny, ride.id, { canceledBy: 'user', cancellationReason: 'web' }),
      ]);
      const winners = [waRes, webRes].filter((r: any) => r.claimed).length;
      const losers = [waRes, webRes].filter((r: any) => r.alreadyCancelled).length;
      const afterRide = (await getRide(ride.id))!;
      assert(winners === 1 && losers === 1, `S5: فائز واحد وخاسر واحد في الإلغاء المتزامن (فائزون=${winners})`);
      assert(afterRide.status === 'CANCELED', 'S5: الرحلة ملغاة مرة واحدة');
    }

    // ---------------------------------------------------------------------
    // S6: انهيار بعد تحديث الحالة وقبل Stripe → إعادة الطلب تنفذ المال
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'CONFIRMED', paymentMethod: 'card', paymentStatus: 'PAID', paymentRef: 'pi_s6_1' });
      piStore.set('pi_s6_1', { status: 'succeeded', amount: 10000, amount_received: 10000 });
      const claim = await (rc as any).claimRideCancellation(prismaAny, ride.id, { canceledBy: 'user', cancellationReason: 'web' });
      assert(claim.claimed === true, 'S6: المطالبة تمت (انهيار افتراضي قبل تنفيذ Stripe)');
      const before = refundCallLog.length;
      // إعادة الطلب: المسار يمر عبر الشفاء (الرحلة CANCELED والدفع PAID)
      const current = await prisma.ride.findUnique({
        where: { id: ride.id },
        select: { id: true, paymentMethod: true, paymentStatus: true, paymentRef: true, price: true, canceledBy: true },
      });
      const heal = await (pp as any).applyCancellationPayment({ ...current, savedPaymentMethod: null }, 0);
      assert(heal.success === true && heal.refunded === true, 'S6: إعادة الطلب نفّذت الاسترداد الناقص');
      assert(refundCallLog.length === before + 1 && refundCallLog[before].key === `ride-${ride.id}-cancel-refund`, 'S6: استرداد واحد بالمفتاح الثابت');
      await prismaAny.ride.updateMany({
        where: { id: ride.id, status: 'CANCELED', canceledBy: 'user' },
        data: { paymentStatus: 'REFUNDED' },
      });
    }

    // ---------------------------------------------------------------------
    // S7: انهيار بعد تنفيذ Stripe وقبل تسجيل النتيجة → لا استرداد مكرر
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'CONFIRMED', paymentMethod: 'card', paymentStatus: 'PAID', paymentRef: 'pi_s7_1' });
      piStore.set('pi_s7_1', { status: 'succeeded', amount: 10000, amount_received: 10000 });
      await (rc as any).claimRideCancellation(prismaAny, ride.id, { canceledBy: 'user', cancellationReason: 'web' });

      const current = await prisma.ride.findUnique({
        where: { id: ride.id },
        select: { id: true, paymentMethod: true, paymentStatus: true, paymentRef: true, price: true, canceledBy: true },
      });
      const first = await (pp as any).applyCancellationPayment({ ...current, savedPaymentMethod: null }, 0);
      assert(first.success === true && first.refunded === true, 'S7: الاسترداد الأول نُفذ لدى Stripe');
      const entriesForRideBefore = Array.from(refundEntries.keys()).filter((k) => k === `ride-${ride.id}-cancel-refund`).length;
      // انهيار افتراضي: قاعدة البيانات لم تسجل النتيجة (paymentStatus ما زال PAID)
      const second = await (pp as any).applyCancellationPayment({ ...current, savedPaymentMethod: null }, 0);
      assert(second.success === true && second.refunded === true, 'S7: الإعادة تعود بنجاح (نفس النتيجة)');
      const entriesForRideAfter = Array.from(refundEntries.keys()).filter((k) => k === `ride-${ride.id}-cancel-refund`).length;
      assert(entriesForRideBefore === 1 && entriesForRideAfter === 1, `S7: استرداد واحد فعلي فقط لهذه الرحلة لدى Stripe (إدخالات=${entriesForRideAfter})`);
      assert(refundCallLog.filter((r) => r.key === `ride-${ride.id}-cancel-refund`).length === 2, 'S7: أُعيد الاستدعاء بنفس مفتاح Idempotency');
    }

    // ---------------------------------------------------------------------
    // S8: معالجة cs_ بدل pi_ — لا يُمرَّر cs_ لأي PaymentIntent API
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'CONFIRMED', paymentMethod: 'card', paymentStatus: 'AUTHORIZED', paymentRef: 'cs_auth_1', price: 200 });
      sessionStore.set('cs_auth_1', { id: 'cs_auth_1', status: 'complete', payment_intent: 'pi_auth_1', payment_status: 'unpaid', metadata: { bookingId: String(ride.id) } });
      piStore.set('pi_auth_1', { status: 'requires_capture', amount: 20000, amount_received: 0 });

      const res = await (pp as any).chargeCancellationFee({ ...ride, savedPaymentMethod: null }, 0);
      assert(res.success === true && res.canceledAuthorization === true, 'S8: إلغاء تفويض عبر مرجع cs_ → نجاح بعد الحل');
      assert(cancelledPis.includes('pi_auth_1') && !cancelledPis.includes('cs_auth_1'), 'S8: إلغاء الـPaymentIntent الفعلي (pi_) لا الجلسة (cs_)');
      assert(piApiCalls.every((c) => !String(c.args?.[0]).startsWith('cs_')), 'S8: لا cs_ في أي استدعاء PaymentIntent');
    }

    // ---------------------------------------------------------------------
    // S9: requires_capture ثم إلغاء مع رسوم (unexpected_state → تحقق فعلي)
    // ---------------------------------------------------------------------
    {
      await prisma.user.update({ where: { id: user.id }, data: { stripeCustomerId: `cus_test_mock_${suffix}` } });
      const ride = await mkRide({ status: 'CONFIRMED', paymentMethod: 'card', paymentStatus: 'AUTHORIZED', paymentRef: 'pi_s9_1', price: 200 });
      piStore.set('pi_s9_1', { status: 'requires_capture', amount: 20000, amount_received: 0 });
      failNextCancelWithUnexpectedState = true; // أول محاولة إلغاء تفشل بالتعارض

      const savedPaymentMethod = { provider: 'stripe', token: 'pm_test_1' };
      const res = await (pp as any).chargeCancellationFee({ ...ride, savedPaymentMethod }, 50);
      assert(res.success === true, 'S9: unexpected_state → تحقق فعلي ثم إلغاء ناجح (مع رسوم)');
      const rec = piStore.get('pi_s9_1')!;
      assert(rec.status === 'canceled', 'S9: التفويض أُلغي فعلياً');
      assert(feeCharges.length === 1 && feeCharges[0].key === `ride-${ride.id}-cancel-fee` && feeCharges[0].amount === 5000, 'S9: رسوم الإلغاء (50 DKK) بمفتاح Idempotency ثابت');
    }

    // ---------------------------------------------------------------------
    // S10: succeeded ثم إلغاء — استرداد (المحصَّل − الرسوم)
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'CONFIRMED', paymentMethod: 'card', paymentStatus: 'PAID', paymentRef: 'pi_s10_1', price: 200 });
      piStore.set('pi_s10_1', { status: 'succeeded', amount: 20000, amount_received: 20000 });
      const before = refundCallLog.length;
      const res = await (pp as any).applyCancellationPayment({ ...ride, savedPaymentMethod: null }, 50);
      assert(res.success === true && res.refunded === true && res.chargedFeeDkk === 50, 'S10: استرداد جزئي (السعر − الرسوم) بنجاح');
      assert(refundCallLog[before] && refundCallLog[before].amount === 15000, 'S10: مبلغ الاسترداد = 15000 øre (200−50 DKK)');
    }

    // ---------------------------------------------------------------------
    // S11: أحداث قديمة لا تغيّر حالات نهائية
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'CANCELED', canceledBy: 'user', paymentMethod: 'card', paymentStatus: 'REFUNDED', paymentRef: 'pi_s11_1' });
      piStore.set('pi_s11_1', { status: 'succeeded', amount: 10000, amount_received: 10000 });
      await prismaAny.cardPayment.create({
        data: { paymentIntentId: 'pi_s11_1', rideId: ride.id, userId: String(user.id), amountDkk: 100, status: 'paid' },
      });

      const before = refundCallLog.length;
      await (sev as any).handleStripePaymentEvent({ type: 'payment_intent.succeeded', data: { object: { id: 'pi_s11_1' } } });
      const after1 = (await getRide(ride.id))!;
      assert(after1.paymentStatus === 'REFUNDED', 'S11: succeeded قديم لا يفسد REFUNDED');

      await (sev as any).handleStripePaymentEvent({ type: 'payment_intent.payment_failed', data: { object: { id: 'pi_s11_1' } } });
      const after2 = (await getRide(ride.id))!;
      assert(after2.paymentStatus === 'REFUNDED', 'S11: payment_failed قديم لا يفسد REFUNDED');

      const session = {
        id: 'cs_s11_1',
        payment_intent: 'pi_s11_1',
        payment_status: 'paid',
        currency: 'dkk',
        amount_total: 10000,
        metadata: { bookingId: String(ride.id), source: 'whatsapp', userPhone: '' },
      };
      await (sev as any).handleStripePaymentEvent({ type: 'checkout.session.completed', data: { object: session } });
      const after3 = (await getRide(ride.id))!;
      assert(after3.paymentStatus === 'REFUNDED' && after3.status === 'CANCELED', 'S11: جلسة قديمة لا تفعّل ولا تكرر استرداد رحلة مستووية');
      assert(refundCallLog.length === before, 'S11: لا استردادات جديدة لأحداث قديمة');
    }

    // ---------------------------------------------------------------------
    // S12: إلغاء مع رسوم (مجدولة ضمن 30 دقيقة) + Webhook قبل التسوية
    //      → الاسترداد موحد: (30000 − 5000) = 25000 وليس 30000
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({
        status: 'CONFIRMED',
        scheduled: true,
        pickupTime: new Date(Date.now() + 10 * 60 * 1000),
        paymentMethod: 'card',
        paymentStatus: 'PAID',
        paymentRef: 'pi_s12_1',
        price: 300,
      });
      piStore.set('pi_s12_1', { status: 'succeeded', amount: 30000, amount_received: 30000 });

      // المطالبة تسجل رسوم الإلغاء (50 DKK) ذرياً — انهيار افتراضي قبل المعالجة المالية
      const claim = await (rc as any).claimRideCancellation(prismaAny, ride.id, {
        canceledBy: 'user',
        cancellationReason: 'web',
        cancellationFeeOre: 5000,
      });
      assert(claim.claimed === true, 'S12: المطالبة سجلت رسوم الإلغاء (5000 øre)');

      const before = refundCallLog.length;
      const session = {
        id: 'cs_s12_1',
        payment_intent: 'pi_s12_1',
        payment_status: 'paid',
        currency: 'dkk',
        amount_total: 30000,
        metadata: { bookingId: String(ride.id), source: 'whatsapp', userPhone: '' },
      };
      const evtResult = await (sev as any).handleStripePaymentEvent({ type: 'checkout.session.completed', data: { object: session } });
      const afterRide = (await getRide(ride.id))!;
      assert(evtResult.received === true, 'S12: الحدث عولج بنجاح');
      assert(refundCallLog.length === before + 1 && refundCallLog[before].amount === 25000, `S12: مبلغ الاسترداد الموحد = 25000 øre (المحصَّل − الرسوم) وليس 30000 (${refundCallLog[before]?.amount})`);
      assert(afterRide.paymentStatus === 'REFUNDED', 'S12: الحالة النهائية REFUNDED مع احتجاز الرسوم');
    }

    // ---------------------------------------------------------------------
    // S13: إلغاء مع رسوم + Webhook بعد اكتمال التسوية → لا استرداد إضافي
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({
        status: 'CONFIRMED',
        scheduled: true,
        pickupTime: new Date(Date.now() + 10 * 60 * 1000),
        paymentMethod: 'card',
        paymentStatus: 'PAID',
        paymentRef: 'pi_s13_1',
        price: 300,
      });
      piStore.set('pi_s13_1', { status: 'succeeded', amount: 30000, amount_received: 30000 });
      await (rc as any).claimRideCancellation(prismaAny, ride.id, {
        canceledBy: 'user',
        cancellationReason: 'web',
        cancellationFeeOre: 5000,
      });

      // مسار الإلغاء ينفذ التسوية أولاً (استرداد 25000) ويسجل REFUNDED
      const current = await prisma.ride.findUnique({
        where: { id: ride.id },
        select: { id: true, paymentMethod: true, paymentStatus: true, paymentRef: true, price: true, canceledBy: true },
      });
      const cancelResult = await (pp as any).applyCancellationPayment({ ...current, savedPaymentMethod: null }, 50);
      assert(cancelResult.success && cancelResult.refunded && cancelResult.chargedFeeDkk === 50, 'S13: مسار الإلغاء استرد 25000 واحتجز الرسوم');
      await prismaAny.ride.updateMany({
        where: { id: ride.id, status: 'CANCELED', canceledBy: 'user' },
        data: { paymentStatus: 'REFUNDED' },
      });

      const before = refundCallLog.length;
      const session = {
        id: 'cs_s13_1',
        payment_intent: 'pi_s13_1',
        payment_status: 'paid',
        currency: 'dkk',
        amount_total: 30000,
        metadata: { bookingId: String(ride.id), source: 'whatsapp', userPhone: '' },
      };
      const evtResult = await (sev as any).handleStripePaymentEvent({ type: 'checkout.session.completed', data: { object: session } });
      const afterRide = (await getRide(ride.id))!;
      assert(evtResult.received === true, 'S13: الحدث المتأخر عولج بلا خطأ');
      assert(refundCallLog.length === before, 'S13: لا استرداد إضافي بعد تسوية مكتملة (already_settled)');
      assert(afterRide.paymentStatus === 'REFUNDED', 'S13: الحالة النهائية لم تتغير');
    }

    // ---------------------------------------------------------------------
    // S14: تكرار Webhook بعد تنفيذ Refund → استرداد واحد فعلي فقط
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({
        status: 'CONFIRMED',
        scheduled: true,
        pickupTime: new Date(Date.now() + 10 * 60 * 1000),
        paymentMethod: 'card',
        paymentStatus: 'PAID',
        paymentRef: 'pi_s14_1',
        price: 300,
      });
      piStore.set('pi_s14_1', { status: 'succeeded', amount: 30000, amount_received: 30000 });
      await (rc as any).claimRideCancellation(prismaAny, ride.id, {
        canceledBy: 'user',
        cancellationReason: 'web',
        cancellationFeeOre: 5000,
      });

      const session = {
        id: 'cs_s14_1',
        payment_intent: 'pi_s14_1',
        payment_status: 'paid',
        currency: 'dkk',
        amount_total: 30000,
        metadata: { bookingId: String(ride.id), source: 'whatsapp', userPhone: '' },
      };
      const event = { type: 'checkout.session.completed', data: { object: session } };
      await (sev as any).handleStripePaymentEvent(event);
      const entriesAfterFirst = Array.from(refundEntries.keys()).filter((k) => k === `ride-${ride.id}-cancel-refund`).length;
      await (sev as any).handleStripePaymentEvent(event);
      const entriesAfterSecond = Array.from(refundEntries.keys()).filter((k) => k === `ride-${ride.id}-cancel-refund`).length;
      assert(entriesAfterFirst === 1 && entriesAfterSecond === 1, 'S14: تكرار الحدث لا يكرر الاسترداد');
      const afterRide = (await getRide(ride.id))!;
      assert(afterRide.paymentStatus === 'REFUNDED', 'S14: الحالة النهائية ثابتة');
    }

    // ---------------------------------------------------------------------
    // S15: فشل checkout.sessions.expire → فشل قابل لإعادة المحاولة لا نجاح
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'PENDING', paymentMethod: 'card', paymentRef: 'cs_exp_1' });
      sessionStore.set('cs_exp_1', { id: 'cs_exp_1', status: 'open', payment_intent: null, metadata: { bookingId: String(ride.id) } });
      failNextExpire = true;

      const res1 = await (pp as any).chargeCancellationFee({ ...ride, savedPaymentMethod: null }, 0);
      assert(res1.success === false && res1.code === 'SESSION_EXPIRE_FAILED', `S15: فشل expire مع بقاء الجلسة open → فشل قابل لإعادة المحاولة (${res1.code})`);

      const res2 = await (pp as any).chargeCancellationFee({ ...ride, savedPaymentMethod: null }, 0);
      assert(res2.success === true, 'S15: الإعادة بعد نجاح expire → نجاح حقيقي');
      assert(expiredSessions.includes('cs_exp_1'), 'S15: الجلسة أُنهيَت فعلياً');
    }

    // ---------------------------------------------------------------------
    // S16: وصول PaymentIntent إلى succeeded أثناء محاولة الإلغاء
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({ status: 'CONFIRMED', paymentMethod: 'card', paymentStatus: 'AUTHORIZED', paymentRef: 'pi_s16_1', price: 300 });
      piStore.set('pi_s16_1', { status: 'requires_capture', amount: 30000, amount_received: 0 });
      failNextCancelWithUnexpectedState = true;

      // نحاكي تحصيلاً فاز بالإلغاء: أثناء إعادة الفحص يكون الحال succeeded
      const originalCancel = client.paymentIntents.cancel;
      let firstCancelDone = false;
      client.paymentIntents.cancel = async (id: string) => {
        if (!firstCancelDone) {
          firstCancelDone = true;
          return originalCancel(id); // يرمي unexpected_state (الفلاج)
        }
        return originalCancel(id);
      };
      // بعد أول محاولة إلغاء (فاشلة) نحوّل الحالة إلى succeeded قبل إعادة الفحص
      const originalRetrieve = client.paymentIntents.retrieve;
      let switched = false;
      client.paymentIntents.retrieve = async (id: string) => {
        const result = await originalRetrieve(id);
        if (firstCancelDone && !switched && result.status === 'requires_capture') {
          switched = true;
          piStore.set(id, { status: 'succeeded', amount: 30000, amount_received: 30000 });
          return { id, status: 'succeeded', amount: 30000, amount_received: 30000 };
        }
        return result;
      };

      const before = refundCallLog.length;
      const res = await (pp as any).chargeCancellationFee({ ...ride, savedPaymentMethod: null }, 50);
      assert(res.success === true, 'S16: التصرف بعد التحقق الفعلي (succeeded أثناء السباق) → نجاح');
      assert(refundCallLog.length === before + 1 && refundCallLog[before].amount === 25000, 'S16: استرداد موحد (30000−5000) بعد فوز التحصيل');
    }

    // ---------------------------------------------------------------------
    // S17: استمرار التفويض بعد فشل محاولات الإلغاء → قابل لإعادة المحاولة
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({
        status: 'CANCELED',
        canceledBy: 'user',
        paymentMethod: 'card',
        paymentStatus: 'AUTHORIZED',
        paymentRef: 'pi_s17_1',
        cancellationFeeOre: 5000,
        price: 300,
      });
      piStore.set('pi_s17_1', { status: 'requires_capture', amount: 30000, amount_received: 0 });
      cancelAlwaysFails = true;

      const settled = await (sev as any).settleLatePaymentOnCancelledRide(ride.id, 'pi_s17_1', 0);
      assert(settled.ok === false && settled.retryable === true, `S17: تفويض ما زال قائماً → فشل قابل لإعادة المحاولة وليس نجاحاً (action=${settled.action})`);

      const session = {
        id: 'cs_s17_1',
        payment_intent: 'pi_s17_1',
        payment_status: 'unpaid',
        currency: 'dkk',
        amount_total: 30000,
        metadata: { bookingId: String(ride.id), source: 'whatsapp', userPhone: '' },
      };
      const evtResult = await (sev as any).handleStripePaymentEvent({ type: 'checkout.session.completed', data: { object: session } });
      assert(evtResult.received === false, 'S17: Webhook لا يؤكد استلام معالجة غير مكتملة (received=false → 5xx)');
      cancelAlwaysFails = false;
      const afterRide = (await getRide(ride.id))!;
      assert(afterRide.paymentStatus === 'AUTHORIZED', 'S17: حالة الدفع لم تُعتبر مسوّاة');
    }

    // ---------------------------------------------------------------------
    // S19: تأكيد جلسة Checkout غير مرتبطة بالحجز → رفض حتى لو PAID
    // ---------------------------------------------------------------------
    {
      const rideA = await mkRide({ status: 'CONFIRMED', paymentMethod: 'card', paymentStatus: 'PAID', paymentRef: 'pi_s19_a' });
      const foreignSession = {
        id: 'cs_s19_foreign',
        payment_intent: 'pi_s19_b',
        payment_status: 'paid',
        currency: 'dkk',
        amount_total: 10000,
        metadata: { bookingId: '999999', source: 'whatsapp', userPhone: '' },
      };
      const res = await (sev as any).confirmWhatsAppCheckout(rideA.id, foreignSession);
      assert(res.ok === false && res.status === 400 && res.error === 'Session does not match booking', 'S19: جلسة أجنبية مرفوضة (لا alreadyPaid بلا تحقق ملكية)');
    }

    // ---------------------------------------------------------------------
    // S20: إعادة إرسال نفس الطلبات → لا رسوم ولا استردادات مكررة
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({
        status: 'CANCELED',
        canceledBy: 'user',
        paymentMethod: 'card',
        paymentStatus: 'REFUNDED',
        paymentRef: 'pi_s20_1',
        cancellationFeeOre: 5000,
        price: 300,
      });
      piStore.set('pi_s20_1', { status: 'succeeded', amount: 30000, amount_received: 30000 });
      const beforeRefunds = refundCallLog.length;
      const beforeFees = feeCharges.length;

      const session = {
        id: 'cs_s20_1',
        payment_intent: 'pi_s20_1',
        payment_status: 'paid',
        currency: 'dkk',
        amount_total: 30000,
        metadata: { bookingId: String(ride.id), source: 'whatsapp', userPhone: '' },
      };
      await (sev as any).confirmWhatsAppCheckout(ride.id, session);
      await (sev as any).confirmWhatsAppCheckout(ride.id, session);
      await (sev as any).handleStripePaymentEvent({ type: 'checkout.session.completed', data: { object: session } });
      assert(refundCallLog.length === beforeRefunds && feeCharges.length === beforeFees, 'S20: إعادة الإرسال لا تكرر استرداداً ولا رسوماً');
    }

    // ---------------------------------------------------------------------
    // S21: نتيجة كل قناة وفق رسومها (واتسآب 0 → استرداد كامل، ويب 50 → جزئي)
    // ---------------------------------------------------------------------
    {
      // واتسآب: رسوم 0 مسجلة مع المطالبة → استرداد كامل
      const rideWa = await mkRide({
        status: 'CONFIRMED',
        paymentMethod: 'card',
        paymentStatus: 'PAID',
        paymentRef: 'pi_s21_wa',
        price: 300,
      });
      piStore.set('pi_s21_wa', { status: 'succeeded', amount: 30000, amount_received: 30000 });
      await (rc as any).claimRideCancellation(prismaAny, rideWa.id, { canceledBy: 'user', cancellationReason: 'whatsapp', cancellationFeeOre: 0 });
      const before = refundCallLog.length;
      const resWa = await (sev as any).settleLatePaymentOnCancelledRide(rideWa.id, 'pi_s21_wa', 30000);
      assert(resWa.ok === true && refundCallLog[before]?.amount === 30000, `S21: قناة واتسآب (رسوم 0) → استرداد كامل 30000 (${refundCallLog[before]?.amount})`);

      // ويب: رسوم 50 → استرداد 25000
      const rideWeb = await mkRide({
        status: 'CONFIRMED',
        scheduled: true,
        pickupTime: new Date(Date.now() + 10 * 60 * 1000),
        paymentMethod: 'card',
        paymentStatus: 'PAID',
        paymentRef: 'pi_s21_web',
        price: 300,
      });
      piStore.set('pi_s21_web', { status: 'succeeded', amount: 30000, amount_received: 30000 });
      await (rc as any).claimRideCancellation(prismaAny, rideWeb.id, { canceledBy: 'user', cancellationReason: 'web', cancellationFeeOre: 5000 });
      const before2 = refundCallLog.length;
      const resWeb = await (sev as any).settleLatePaymentOnCancelledRide(rideWeb.id, 'pi_s21_web', 30000);
      assert(resWeb.ok === true && refundCallLog[before2]?.amount === 25000, `S21: قناة الويب (رسوم 50) → استرداد جزئي 25000 (${refundCallLog[before2]?.amount})`);
    }

    // ---------------------------------------------------------------------
    // S22: التحصيل الارتجاعي (fallback بلا تفويض سابق) يسجل الربط الكامل
    // ---------------------------------------------------------------------
    {
      const pm = await prismaAny.userPaymentMethod.create({
        data: { userId: user.id, provider: 'stripe', token: 'pm_test_1', last4: '4242', type: 'card' },
      });
      const ride = await mkRide({
        status: 'COMPLETED',
        paymentMethod: 'card',
        paymentStatus: 'UNPAID',
        paymentRef: null,
        savedPaymentMethodId: pm.id,
        price: 200,
      });
      await prisma.user.update({ where: { id: user.id }, data: { stripeCustomerId: `cus_s22_${suffix}` } });

      const loaded = await prisma.ride.findUnique({
        where: { id: ride.id },
        include: { savedPaymentMethod: true, user: true },
      });
      const res = await (pp as any).chargeSavedPaymentMethod(loaded, { idempotencyKey: `settle_${ride.id}` });
      const afterRide = (await prisma.ride.findUnique({
        where: { id: ride.id },
        select: { paymentStatus: true, paymentRef: true },
      }))!;
      const newPiId = afterRide.paymentRef;
      const binding = newPiId ? await prismaAny.cardPayment.findUnique({ where: { paymentIntentId: newPiId } }) : null;
      assert(res.success === true, 'S22: التحصيل الارتجاعي نجح');
      assert(Boolean(afterRide.paymentStatus === 'PAID' && afterRide.paymentRef && afterRide.paymentRef.startsWith('pi_')), `S22: paymentRef سُجل (${afterRide.paymentRef}) — الربط كامل`);
      assert(Boolean(binding && binding.rideId === ride.id && binding.userId === String(user.id) && binding.status === 'paid'), 'S22: سجل CardPayment كامل (paymentIntentId/rideId/userId)');
    }

    // ---------------------------------------------------------------------
    // S23: نجاح تحصيل لا يكتب فوق رحلة ملغاة/مستردة
    // ---------------------------------------------------------------------
    {
      const ride = await mkRide({
        status: 'CANCELED',
        canceledBy: 'user',
        paymentMethod: 'card',
        paymentStatus: 'REFUNDED',
        paymentRef: 'pi_s23_1',
        price: 200,
      });
      piStore.set('pi_s23_1', { status: 'succeeded', amount: 20000, amount_received: 20000 });
      const res = await (pp as any).captureAuthorizedPaymentIntent({ ...ride }, { idempotencyKey: `settle_${ride.id}` });
      assert(res.success === true, 'S23: الاسترجاع من Stripe نجح (انهيار سابق)');
      const afterRide = (await getRide(ride.id))!;
      assert(afterRide.paymentStatus === 'REFUNDED' && afterRide.status === 'CANCELED', `S23: الحالة النهائية لم تُفسد (payment=${afterRide.paymentStatus})`);
    }

    // ---------------------------------------------------------------------
    // S24: retryFailedPayments يتخطى الرحلات الملغاة — لا تحصيل لملغاة
    // ---------------------------------------------------------------------
    {
      const pm = await prismaAny.userPaymentMethod.create({
        data: { userId: user.id, provider: 'stripe', token: 'pm_test_2', last4: '1111', type: 'card' },
      });
      const ride = await mkRide({
        status: 'CANCELED',
        canceledBy: 'user',
        paymentMethod: 'card',
        paymentStatus: 'UNPAID',
        paymentRef: null,
        paymentRetryCount: 0,
        paymentNextRetry: new Date(Date.now() - 60_000),
        savedPaymentMethodId: pm.id,
        price: 200,
      });
      const createsBefore = piApiCalls.filter((c) => c.method === 'create').length;
      const result = await (pp as any).retryFailedPayments();
      const createsAfter = piApiCalls.filter((c) => c.method === 'create').length;
      const afterRide = (await getRide(ride.id))!;
      assert(result.retried === 0 && result.successful === 0, `S24: لا رحلات مستهدفة (retried=${result.retried})`);
      assert(createsAfter === createsBefore, 'S24: لا إنشاء PaymentIntent لرحلة ملغاة');
      assert(afterRide.paymentStatus === 'UNPAID', 'S24: حالة الدفع لم تتغير');
    }

    // ---------------------------------------------------------------------
    const failed = results.filter((r) => !r.ok);
    console.log('');
    console.log(`النتيجة: ${results.length - failed.length}/${results.length} ناجح`);
    if (failed.length) {
      console.log('الفاشلة:', failed.map((f) => f.name).join(' | '));
      process.exitCode = 1;
    }
  } finally {
    try {
      await prismaAny.ride.deleteMany({ where: { id: { in: rideIds } } });
      await prismaAny.cardPayment.deleteMany({ where: { rideId: { in: rideIds } } });
      await prisma.notification.deleteMany({ where: { userId: user.id } });
      await prisma.whatsAppMessage.deleteMany({ where: { userId: user.id } });
      await prisma.favoriteaddress.deleteMany({ where: { userId: user.id } });
      await prisma.complaint.deleteMany({ where: { userId: user.id } });
      await prisma.invoice.deleteMany({ where: { userId: user.id } });
      await prisma.notificationSettings.deleteMany({ where: { userId: user.id } });
      await prisma.userPaymentMethod.deleteMany({ where: { userId: user.id } });
      await prisma.user.delete({ where: { id: user.id } });
    } catch (cleanupError: any) {
      console.error('تنظيف غير مكتمل:', cleanupError?.message);
    }
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error('Script failed:', e);
  process.exit(1);
});
