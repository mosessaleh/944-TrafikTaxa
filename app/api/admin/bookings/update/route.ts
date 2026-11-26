import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { sendEmail } from '@/lib/email';
import { requirePermission, getUserFromCookie } from '@/lib/auth';
import { applyCancellationPayment } from '@/lib/payment-processor';
import { getSocketServer } from '@/lib/socket-server';
import { normalizeLang } from '@/lib/lang';
import { emailRideStatus } from '@/lib/customer-i18n';
import { flushDriverLocationNow, invalidateRideContextCache, releaseOfferLock } from '@/lib/location-flush';
import { releaseDriverAndRequeueQueuedRide } from '@/lib/ride-cancellation';
import { completeRide } from '@/lib/ride-completion';
import { resolvePriceDispute, settlePriceAdjustment } from '@/lib/ride-settlement';
import { AuditLogger, AuditEvent } from '@/lib/audit-log';
import { confirmAdminPayment } from '@/lib/payment-confirmation';

const Schema = z.object({
  id: z.number().int(),
  action: z.enum(['CONFIRM','DISPATCH','START','COMPLETE','CANCEL','MARK_PAID','PROCESS','CONFIRM_BOOKING','REFUNDING','REFUNDED','DELIVERED','UNASSIGN','CLOSE_NO_CHARGE','RESOLVE_PRICE_DISPUTE','SETTLE_PRICE_ADJUSTMENT']),
  reason: z.string().max(255).optional(),
  finalPrice: z.number().positive().optional(),
  adjustmentId: z.number().int().optional(),
  method: z.string().max(50).optional(),
  reference: z.string().max(100).optional(),
});

async function clearAssignedDriver(rideId: number, driverId: number | null | undefined) {
  if (!driverId) return;
  try {
    const io = getSocketServer();
    if (io) {
      io.to(`driver_${driverId}`).emit('rideCancelled', { rideId, reason: 'Ride closed by dispatcher' });
    }
    await prisma.comDriver.updateMany({
      where: { id: driverId, currentRideId: rideId },
      data: { currentRideId: null, isBusy: false, rideAccepted: 0 }
    });
    // الرحلة المكدسة (سلسلة) تعود للتوزيع بدل البقاء يتيمة
    await releaseDriverAndRequeueQueuedRide(prisma as any, driverId);
    // حدث مهم: حفظ فوري لآخر موقع حي للسائق + إبطال كاش سياق الرحلة
    invalidateRideContextCache(rideId);
    await flushDriverLocationNow(driverId);
  } catch (e) {
    console.warn('[admin] failed to clear driver assignment', e);
  }
}

export async function POST(req: NextRequest){
  try{ await requirePermission('bookings.manage'); }catch(e:any){ return NextResponse.json({ ok:false, error:'Forbidden' }, { status: e?.status||403 }); }
  
  try{
    const { id, action, reason, finalPrice, adjustmentId, method, reference } = Schema.parse(await req.json());
    const me = await getUserFromCookie();
    
    if (!me) {
      return NextResponse.json({ ok:false, error:'Admin not found' }, { status: 401 });
    }

    // Enhanced ride fetch with related data
    const ride = await prisma.ride.findUnique({
      where:{ id },
      include:{
        user: true,
        invoices: {
          where: {
            status: 1 // Only active invoices
          },
          orderBy: {
            createdAt: 'desc'
          },
          take: 1
        }
      }
    });
    
    if (!ride) return NextResponse.json({ ok:false, error:'Ride not found' },{ status:404 });

    let data:any = {};
    let explanation = '';
    let updatedRide;
    let finalRideData;

    // Special handling for DELIVERED action (complete ride and capture payment)
    if (action==='DELIVERED') {
      console.log(`🚚 Starting DELIVERED action for ride ${id}`);
      try {
        // Get ride with payment method info
        const rideWithPayment = await prisma.ride.findUnique({
          where: { id },
          include: {
            savedPaymentMethod: true,
            user: true
          }
        });

        if (!rideWithPayment) {
          return NextResponse.json({ ok:false, error:'Ride not found' }, { status:404 });
        }

        if (!rideWithPayment.savedPaymentMethod || rideWithPayment.paymentMethod !== 'card') {
          return NextResponse.json({ ok:false, error:'No valid card payment method found for this ride' }, { status:400 });
        }

        // الخدمة المركزية الموحدة: إكمال تشغيلي فوري + مهمة تسوية Outbox —
        // التحصيل يتم لاحقاً في عامل التسوية بمفتاح Idempotency ثابت
        // (منطق مالي واحد لـ COMPLETE وDELIVERED). رحلة غير مسندة → driver:null
        // (إكمال إداري موثق — لا معرف سائق وهمي).
        const completion = await completeRide({
          rideId: id,
          driver: rideWithPayment.driverId ? { id: rideWithPayment.driverId } : null,
          allowUnassigned: true,
          adminUserId: (me as any).id,
          invoiceNumber: `TUR-${id.toString().padStart(6, '0')}`,
        });

        if (!completion.ok) {
          const statusMap: Record<string, number> = {
            invalid_ride: 400,
            invalid_driver: 401,
            not_found: 404,
            not_assigned: 403,
            concurrent_state_change: 409,
            internal_error: 500,
          };
          const httpStatus = completion.reason.startsWith('invalid_transition_from_')
            ? 409
            : statusMap[completion.reason] || 500;
          return NextResponse.json({ ok: false, error: completion.reason }, { status: httpStatus });
        }

        await clearAssignedDriver(id, rideWithPayment.driverId);

        // حدث مهم (انتهاء الرحلة): إبطال كاش سياق الرحلة
        invalidateRideContextCache(id);

        finalRideData = completion.ride;
        explanation = 'Trip completed, passenger has been delivered';
        data = {
          status: 'COMPLETED',
          explanation: 'Trip completed, passenger has been delivered'
        };

        console.log(`✅ DELIVERED action completed successfully for ride ${id}`);

      } catch (error) {
        console.error('Error processing DELIVERED action:', error);
        return NextResponse.json({ ok:false, error:'Failed to complete ride delivery' }, { status:500 });
      }
    }

    // =========================================================================
    // ADMIN_COMPLETE — إكمال إداري عبر الخدمة المركزية (نفس مسار السائق):
    // يحرر السائق ويسجل مهمة التسوية المالية بالطريقة نفسها. رحلة غير مسندة
    // تُكمل بلا سائق وهمي (driver: null) مع توثيق إداري.
    // =========================================================================
    if (action === 'COMPLETE') {
      const completion = await completeRide({
        rideId: id,
        driver: ride.driverId ? { id: ride.driverId } : null,
        allowUnassigned: true,
        adminUserId: (me as any).id,
        adminNote: reason || 'Completed by admin',
      });

      if (!completion.ok) {
        const statusMap: Record<string, number> = {
          invalid_ride: 400,
          invalid_driver: 401,
          not_found: 404,
          not_assigned: 403,
          admin_required_for_unassigned_completion: 403,
          concurrent_state_change: 409,
          internal_error: 500,
        };
        const httpStatus = completion.reason.startsWith('invalid_transition_from_')
          ? 409
          : statusMap[completion.reason] || 500;
        return NextResponse.json({ ok: false, error: completion.reason }, { status: httpStatus });
      }

      if (ride.driverId) await clearAssignedDriver(id, ride.driverId);
      invalidateRideContextCache(id);

      updatedRide = completion.ride;
      return NextResponse.json({
        ok: true,
        ride: updatedRide,
        message: `Ride #${id} completed by admin — settlement task ${completion.settlementStatus}.`,
      });
    }

    // =========================================================================
    // ADMIN_CLOSE_WITHOUT_CHARGE — إغلاق إداري موثق دون تحصيل (تصحيح أخطاء).
    // - يمر عبر الخدمة المركزية نفسها (الإكمال التشغيلي صحيح وموثق).
    // - مهمة التسوية تُسجل CANCELED مع سبب وهوية المدير — لا تحصيل لاحق.
    // - لا يلغي دفعة تمت فعلياً (PAID → رفض + مسار الاسترداد منفصل).
    // - يمنع الإغلاق مع تفويض Stripe قيد التنفيذ (غير محسوم).
    // - لا يحذف السجلات المالية ولا يعيد إرسال فواتير/مدفوعات.
    // =========================================================================
    if (action === 'CLOSE_NO_CHARGE') {
      if (!reason || reason.trim().length === 0) {
        return NextResponse.json({ ok: false, error: 'Reason is required for CLOSE_NO_CHARGE' }, { status: 400 });
      }

      const closeResult = await completeRide({
        rideId: id,
        driver: ride.driverId ? { id: ride.driverId } : null,
        allowUnassigned: true,
        adminUserId: (me as any).id,
        closeWithoutCharge: true,
        closeReason: reason.trim(),
      });

      if (!closeResult.ok) {
        const statusMap: Record<string, number> = {
          invalid_ride: 400,
          invalid_driver: 401,
          not_found: 404,
          not_assigned: 403,
          admin_required_for_unassigned_completion: 403,
          concurrent_state_change: 409,
          internal_error: 500,
          already_paid_use_refund_flow: 409,
          payment_in_progress: 409,
          payment_authorization_in_flight: 409,
          close_reason_required: 400,
        };
        return NextResponse.json(
          { ok: false, error: closeResult.reason },
          { status: statusMap[closeResult.reason] || 500 }
        );
      }

      if (ride.driverId) await clearAssignedDriver(id, ride.driverId);
      invalidateRideContextCache(id);

      return NextResponse.json({
        ok: true,
        ride: closeResult.ride,
        message: `Ride #${id} closed without charge by admin (settlement CANCELED).`,
      });
    }

    // =========================================================================
    // RESOLVE_PRICE_DISPUTE — حل قضية سعر العداد بتصحيح موثق:
    // - فاتورة غير مدفوعة → تُحدَّث بالمبلغ الجديد.
    // - فاتورة مدفوعة → لا تُعدَّل (حفظ السجل المحاسبي)؛ يُنشأ سجل
    //   PriceAdjustment (CREDIT/PENDING_REFUND عند الخفض أو
    //   ADDITIONAL/PENDING_CHARGE عند الرفع) — لا تحصيل ولا Refund تلقائي.
    // =========================================================================
    if (action === 'RESOLVE_PRICE_DISPUTE') {
      if (!finalPrice || finalPrice <= 0) {
        return NextResponse.json({ ok: false, error: 'finalPrice is required' }, { status: 400 });
      }

      const resolution = await resolvePriceDispute(
        (me as any).id,
        id,
        finalPrice,
        reason || undefined
      );

      if (!resolution.ok) {
        return NextResponse.json(
          { ok: false, error: resolution.reason },
          { status: resolution.status || 500 }
        );
      }

      invalidateRideContextCache(id);
      return NextResponse.json({
        ok: true,
        message: resolution.adjustment
          ? `Price dispute for ride #${id} resolved with final price ${finalPrice} DKK — adjustment recorded (${resolution.adjustment.kind} / ${resolution.adjustment.status}).`
          : `Price dispute for ride #${id} resolved with final price ${finalPrice} DKK.`,
        adjustment: resolution.adjustment,
      });
    }

    // =========================================================================
    // SETTLE_PRICE_ADJUSTMENT — تسجيل تسوية يدوية لفارق سعر (توثيق فقط):
    // لا ينفذ Stripe Charge أو Refund — يوثق أن الفرق سُوّي خارج النظام.
    // يمنع التسجيل مرتين (شرط ذري على الحالة المعلقة) ويحفظ الطريقة
    // والمرجع وهوية المدير والوقت، دون مس سجل التصحيح أو الفاتورة الأصلية.
    // =========================================================================
    if (action === 'SETTLE_PRICE_ADJUSTMENT') {
      if (!adjustmentId) {
        return NextResponse.json({ ok: false, error: 'adjustmentId is required' }, { status: 400 });
      }
      if (!method || method.trim().length === 0) {
        return NextResponse.json({ ok: false, error: 'method is required (e.g. cash, bank_transfer, waived)' }, { status: 400 });
      }

      const settlement = await settlePriceAdjustment(
        (me as any).id,
        adjustmentId,
        method,
        reference || null
      );

      if (!settlement.ok) {
        return NextResponse.json(
          { ok: false, error: settlement.reason },
          { status: settlement.status || 500 }
        );
      }

      return NextResponse.json({
        ok: true,
        message: `Price adjustment #${adjustmentId} marked as SETTLED (manual settlement recorded — no payment executed by the system).`,
        adjustment: settlement.adjustment,
      });
    }

    // Special handling for UNASSIGN action (remove driver assignment)
    if (action==='UNASSIGN') {
      if (!ride.driverId) {
        return NextResponse.json({ ok:false, error:'Ride has no assigned driver' }, { status:400 });
      }
      const previousDriverId = ride.driverId;

      // Notify the assigned driver and clear their busy state + current ride,
      // then clear any socket offers for this ride.
      try {
        const io = getSocketServer();
        if (io) {
          io.to(`driver_${previousDriverId}`).emit('rideCancelled', { rideId: id, reason: 'Ride unassigned by dispatcher' });
        }

        // Clear the driver's assignment (only if they are on this ride)
        await prisma.comDriver.updateMany({
          where: { id: previousDriverId, currentRideId: id },
          data: { currentRideId: null, isBusy: false, rideAccepted: 0 }
        });

        const activeOffers = (global as any).activeOffers;
        if (activeOffers instanceof Map) {
          const activeOfferDriverId = activeOffers.get(id);
          activeOffers.delete(id);
          releaseOfferLock(id, activeOfferDriverId);
        }

        const scheduledOffers = (global as any).scheduledOffers;
        if (scheduledOffers instanceof Map) {
          const offerState = scheduledOffers.get(id);
          if (offerState) {
            if (offerState.timerId) clearTimeout(offerState.timerId);
            scheduledOffers.delete(id);
          }
        }

        const rejectedRides = (global as any).rejectedRides;
        if (rejectedRides instanceof Map) {
          rejectedRides.delete(id);
        }
      } catch (e) {
        console.warn('[admin] failed to clear socket state on unassign', e);
      }

      updatedRide = await prisma.ride.update({
        where: { id },
        data: {
          driverId: null,
          car: null,
          driverQueue: [],
          status: 'CONFIRMED',
          explanation: 'Driver unassigned by dispatcher',
        }
      });

      return NextResponse.json({ ok:true, ride: updatedRide, message: `Driver #${previousDriverId} was unassigned from ride #${id}.` });
    }

    // Special handling for MARK_PAID action
    // تأكيد دفع إداري موحد عبر الخدمة المركزية: يحدّث الفاتورة والرحلة
    // ومهمة التسوية بصورة متسقة داخل معاملة واحدة — لا يغيّر الحالة
    // التشغيلية للرحلة ولا وسيلة الدفع الأصلية، ولا يعتبر فاتورة مدفوعة
    // مسبقاً تأكيداً جديداً.
    if (action==='MARK_PAID') {
      const confirmResult = await confirmAdminPayment({
        admin: { id: me.id, firstName: (me as any).firstName, lastName: (me as any).lastName },
        rideId: id,
        createInvoiceIfMissing: true,
        invoiceNumberPrefix: 'TUR-',
      });

      if (!confirmResult.ok) {
        const statusMap: Record<string, number> = {
          invoice_not_found: 404,
          ride_not_found: 404,
          invalid_admin: 401,
        };
        return NextResponse.json(
          { ok: false, error: confirmResult.reason },
          { status: statusMap[confirmResult.reason || ''] || 500 }
        );
      }

      updatedRide = await prisma.ride.findUnique({ where: { id } });

      if (confirmResult.alreadyPaid) {
        return NextResponse.json({
          ok: true,
          ride: updatedRide,
          alreadyPaid: true,
          message: `Payment for ride #${id} was already confirmed — no new effects applied.`,
        });
      }

      explanation = 'Payment confirmed by admin';
      data = {
        paymentStatus: 'PAID',
        explanation: explanation,
      };
    } else {
      // Standard actions
      if (action==='CONFIRM') {
        data.status='CONFIRMED';
        explanation = 'Waiting for car dispatch';
      }
      if (action==='DISPATCH') {
        data.status='DISPATCHED';
        explanation = 'Car is on the way';
      }
      if (action==='START') {
        data.status='ONGOING';
        explanation = 'Waiting for passenger pickup';
      }
      if (action==='CANCEL') {
        // حارس: لا إلغاء لرحلة مكتملة/مستردة — ولا استرداد تلقائي لرحلة
        // اكتملت عملياً (الإلغاء الإداري للرحلة النهائية يتطلب إجراء استرداد
        // منفصلاً ومتعمداً عبر REFUNDING/REFUNDED بعد تنفيذه خارجياً).
        if (['COMPLETED', 'DELIVERED', 'REFUNDING', 'REFUNDED'].includes(ride.status)) {
          return NextResponse.json(
            { ok: false, error: 'Cannot cancel a completed or settled ride' },
            { status: 400 }
          );
        }
        data.status='CANCELED';
        data.canceledBy='admin';
        data.cancellationReason='admin_canceled';
        explanation = 'Ride has been canceled';
      }
      if (action==='PROCESS') {
        // IN_PROGRESS هي الحالة المعالجة فعلياً (PROGRESSING كانت تعلّق الرحلة خارج خريطة الانتقالات)
        data.status='IN_PROGRESS';
        explanation = 'Booking is being processed';
      }
      if (action==='CONFIRM_BOOKING') {
        data.status='CONFIRMED';
        explanation = 'Waiting for car dispatch';
      }
      if (action==='REFUNDING') {
        data.status='REFUNDING';
        explanation = 'Refund in progress';
      }
      if (action==='REFUNDED') {
        data.status='REFUNDED';
        explanation = 'Refund completed';
      }

      if (explanation) data.explanation = explanation;

      // حارس حالة: الإجراءات غير النهائية لا تكتب فوق رحلة أنهت دورة حياتها
      // (اكتملت/أُلغيت/مستردة) — يمنع سباق الإدارة مع إكمال السائق/الإلغاء.
      if (
        !['REFUNDING', 'REFUNDED'].includes(action) &&
        ['COMPLETED', 'CANCELED', 'REFUNDING', 'REFUNDED'].includes(ride.status)
      ) {
        return NextResponse.json(
          { ok: false, error: 'Ride state changed - cannot apply this action' },
          { status: 400 }
        );
      }

      updatedRide = await prisma.ride.update({ where:{ id }, data });

      // سجل تدقيق لكل إجراء إداري مدمّر/مالي — من فعل ماذا ومتى
      if (['COMPLETE', 'CANCEL', 'REFUNDING', 'REFUNDED', 'UNASSIGN', 'CLOSE_NO_CHARGE'].includes(action)) {
        AuditLogger.log({
          event: AuditEvent.ADMIN_ACTION,
          userId: String((me as any).id),
          metadata: {
            action: `admin_booking_${action.toLowerCase()}`,
            rideId: id,
            previousStatus: ride.status,
            reason: reason || null
          }
        }).catch(() => {});
      }

      // Clear the assigned driver's busy state when the ride reaches a terminal
      // state, otherwise they stay stuck "busy" and cannot receive new rides.
      if (['COMPLETE','CANCEL','REFUNDING','REFUNDED'].includes(action)) {
        await clearAssignedDriver(id, ride.driverId);
      }

      // For cancellations, refund any card/invoice payment and clear in-memory dispatch/offer state.
      if (action === 'CANCEL') {
        if (ride.paymentMethod === 'card' || ride.paymentMethod === 'invoice') {
          try {
            const paymentResult = await applyCancellationPayment({ ...ride }, 0);
            if (paymentResult.success && (paymentResult.refunded || paymentResult.chargedFeeDkk > 0)) {
              await prisma.ride.update({
                where: { id },
                data: {
                  paymentStatus: paymentResult.refunded ? 'REFUNDED' : 'PAID',
                  explanation: paymentResult.refunded
                    ? 'Refunded by admin'
                    : 'Cancellation fee applied by admin'
                }
              });
            }
          } catch (e) {
            console.warn('[admin] failed to refund on cancel', e);
          }
        }

        const activeOffers = (global as any).activeOffers;
        if (activeOffers instanceof Map) {
          const activeOfferDriverId = activeOffers.get(id);
          activeOffers.delete(id);
          releaseOfferLock(id, activeOfferDriverId);
        }
        const scheduledOffers = (global as any).scheduledOffers;
        if (scheduledOffers instanceof Map) {
          const offerState = scheduledOffers.get(id);
          if (offerState) {
            if (offerState.timerId) clearTimeout(offerState.timerId);
            scheduledOffers.delete(id);
          }
        }
        const rejectedRides = (global as any).rejectedRides;
        if (rejectedRides instanceof Map) rejectedRides.delete(id);

        // Notify the customer's waiting page in real time.
        const io = getSocketServer();
        if (io) {
          io.to(`booking_${id}`).emit('bookingUpdate', {
            bookingId: id,
            status: 'CANCELED',
            explanation: 'Ride canceled by dispatcher',
            timestamp: new Date().toISOString()
          });
        }
      }
    }

    const email = ride.user.email;
    const when = new Date(ride.pickupTime).toLocaleString();
    const lang = normalizeLang(ride.user.language);

    try{
      const invoiceLink = `${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/account?tab=invoices`;
      const firstName = ride.user.firstName || ride.user.lastName || 'Customer';
      const kinds: Record<string, any> = {
        CONFIRM: { kind: 'CONFIRM' },
        DISPATCH: { kind: 'DISPATCH' },
        COMPLETE: { kind: 'COMPLETE' },
        CANCEL: { kind: 'CANCEL' },
        PROCESS: { kind: 'PROCESS' },
        CONFIRM_BOOKING: { kind: 'CONFIRM_BOOKING' },
        REFUNDING: { kind: 'REFUNDING' },
        REFUNDED: { kind: 'REFUNDED' },
        DELIVERED: { kind: 'DELIVERED' },
      };
      const entry = kinds[action];
      if (entry) {
        const { subject, html } = emailRideStatus(lang, entry.kind, firstName, ride.id, when, invoiceLink);
        await sendEmail(email, subject, html);
      }
    }catch(e){ console.warn('[mail] admin update email failed', e); }

    return NextResponse.json({ ok:true, ride: finalRideData || updatedRide });
  }catch(e:any){
    return NextResponse.json({ ok:false, error: e?.message||'Invalid' },{ status:400 });
  }
}
