import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { verify } from 'jsonwebtoken';
import { chargeSavedPaymentMethod, PaymentResult } from '@/lib/payment-processor';
import { notifyUserInvoiceReady } from '@/lib/notify';
import { getSocketServer } from '@/lib/socket-server';
import { sendPushToUser } from '@/lib/notification-service';
import { getAuthSecret } from '@/lib/auth';
import { normalizeLang } from '@/lib/lang';
import { pushRideCompletedCard, pushRideCompletedCash, pushRideCompletedInvoice } from '@/lib/customer-i18n';
import { flushDriverLocationNow, invalidateRideContextCache } from '@/lib/location-flush';

const JWT_SECRET = getAuthSecret();

export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  try {
    const rideId = parseInt(params.id);
    if (isNaN(rideId)) {
      return NextResponse.json({ ok: false, error: 'Invalid ride ID' }, { status: 400 });
    }

    // Verify the driver token
    const authHeader = req.headers.get('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }
    const token = authHeader.substring(7);

    let driver;
    try {
      const decoded: any = verify(token, JWT_SECRET, { algorithms: ['HS256'] });

      if (!decoded.driverId || decoded.type !== 'driver') {
        return NextResponse.json({ ok: false, error: 'Invalid token' }, { status: 401 });
      }

      driver = await prisma.comDriver.findUnique({
        where: { id: decoded.driverId },
      });

      if (!driver) {
        return NextResponse.json({ ok: false, error: 'Driver not found' }, { status: 404 });
      }
    } catch (error) {
      return NextResponse.json({ ok: false, error: 'Invalid or expired token' }, { status: 401 });
    }

    // Check if ride exists and is assigned to this driver
    const ride = await prisma.ride.findUnique({
      where: { id: rideId },
      include: {
        savedPaymentMethod: true,
        user: true
      }
    });

    if (!ride) {
      return NextResponse.json({ ok: false, error: 'Ride not found' }, { status: 404 });
    }

    if (ride.driverId !== driver.id) {
      return NextResponse.json({ ok: false, error: 'Ride not assigned to this driver' }, { status: 403 });
    }

    if (ride.status !== 'IN_PROGRESS') {
      return NextResponse.json({ ok: false, error: 'Ride is not in progress' }, { status: 400 });
    }

    const lang = normalizeLang(ride.user?.language);

    let paymentResult: PaymentResult | null = null;

    // Update ride status to COMPLETED
    await prisma.ride.update({
      where: { id: rideId },
      data: {
        status: 'COMPLETED',
        droppedAt: new Date()
      }
    });

    // Update driver status
    await prisma.comDriver.update({
      where: { id: driver.id },
      data: {
        currentRideId: null,
        rideAccepted: 0,
        isBusy: false,
      },
    });

    // حدث مهم (انتهاء الرحلة): حفظ فوري لآخر موقع حي للسائق
    invalidateRideContextCache(rideId);
    await flushDriverLocationNow(driver.id);

    // Notify passenger of ride completion
    const io = getSocketServer();
    if (io) {
      io.to(`booking_${rideId}`).emit('bookingUpdate', {
        bookingId: rideId,
        status: 'COMPLETED',
        timestamp: new Date().toISOString()
      });
    }

    // Handle payment based on method
    if (ride.savedPaymentMethodId) {
      console.log(`Processing immediate payment for completed ride ${rideId} with saved payment method ${ride.savedPaymentMethodId}`);
      try {
        paymentResult = await chargeSavedPaymentMethod(ride);
        if (paymentResult.success) {
          console.log(`✅ Immediate payment successful for ride ${rideId}, transaction: ${paymentResult.transactionId}`);
        } else {
          console.log(`❌ Immediate payment failed for ride ${rideId}: ${paymentResult.error}`);
        }
      } catch (paymentError: any) {
        console.error(`💥 Exception during immediate payment for ride ${rideId}:`, paymentError);
        paymentResult = { success: false, error: paymentError.message };
      }
    } else if (ride.paymentMethod === 'cash') {
      // For cash payments, mark as paid since driver collects payment
      await prisma.ride.update({
        where: { id: rideId },
        data: {
          paymentStatus: 'PAID',
          explanation: 'Payment collected in cash by driver'
        }
      });
      console.log(`✅ Cash payment marked as collected for ride ${rideId}`);
    } else {
      console.log(`No payment method configured for ride ${rideId}, paymentMethod: ${ride.paymentMethod}, savedPaymentMethodId: ${ride.savedPaymentMethodId}`);
    }

    // Create or update invoice (avoids duplicate invoices for invoice-payment rides
    // that already have a pending TUR-xxxxxx invoice).
    try {
      const existingInvoice = await prisma.invoice.findFirst({
        where: { rideId: ride.id, status: 1 },
      });

      let invoice;
      if (existingInvoice) {
        invoice = await prisma.invoice.update({
          where: { id: existingInvoice.id },
          data: {
            paymentStatus: paymentResult?.success ? 'PAID' : existingInvoice.paymentStatus,
            paymentMethod: ride.paymentMethod || existingInvoice.paymentMethod,
            paymentRef: paymentResult?.transactionId || existingInvoice.paymentRef,
            paymentDate: paymentResult?.success ? new Date() : existingInvoice.paymentDate,
            paymentAmount: ride.price,
          },
        });
      } else {
        const invoiceNumber = `INV-${rideId}-${Date.now()}`;
        const dueDate = new Date();
        dueDate.setDate(dueDate.getDate() + 14); // 14 days payment term

        invoice = await prisma.invoice.create({
          data: {
            invoiceNumber,
            userId: ride.userId,
            rideId: ride.id,
            dueDate,
            paymentStatus: paymentResult?.success ? 'PAID' : 'UNPAID',
            paymentMethod: ride.paymentMethod || 'card',
            paymentRef: paymentResult?.transactionId,
            paymentDate: paymentResult?.success ? new Date() : null,
            paymentAmount: ride.price,
          },
        });
      }

      // Notify user that invoice is ready
      if (ride.user.email) {
        try {
            await notifyUserInvoiceReady(ride.user.email, ride.user.firstName, {
              bookingId: ride.id,
              price: Number(ride.price).toFixed(2)
            }, lang, invoice.id);
          } catch (notifyError) {
            console.error('Failed to notify user about invoice:', notifyError);
          }
        }

      // Send push notification based on payment method
      if (paymentResult?.success) {
        const push = pushRideCompletedCard(lang, rideId, Number(ride.price).toFixed(2));
        await sendPushToUser(ride.userId, push.title, push.body, {
          bookingId: rideId,
          invoiceId: invoice.id,
        });
      } else if (ride.paymentMethod === 'cash') {
        const push = pushRideCompletedCash(lang, rideId);
        await sendPushToUser(ride.userId, push.title, push.body, {
          bookingId: rideId,
        });
      } else {
        const push = pushRideCompletedInvoice(lang, rideId, invoice.invoiceNumber);
        await sendPushToUser(ride.userId, push.title, push.body, {
          bookingId: rideId,
          invoiceId: invoice.id,
        });
      }

      console.log(`✅ Invoice created/updated for ride ${rideId}: ${invoice.invoiceNumber}`);
    } catch (invoiceError: any) {
      console.error(`❌ Failed to create invoice for ride ${rideId}:`, invoiceError);
    }

    return NextResponse.json({
      ok: true,
      message: 'Ride completed successfully',
      paymentResult: paymentResult ? {
        success: paymentResult.success,
        transactionId: paymentResult.transactionId,
        error: paymentResult.error
      } : null,
    });

  } catch (e: any) {
    console.error('Error completing ride:', e);
    return NextResponse.json({ ok: false, error: e?.message || 'Invalid request' }, { status: 400 });
  }
}
