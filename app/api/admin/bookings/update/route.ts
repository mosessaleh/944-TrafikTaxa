import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { sendEmail } from '@/lib/email';
import { requirePermission, getUserFromCookie } from '@/lib/auth';
import { chargeSavedPaymentMethod, applyCancellationPayment } from '@/lib/payment-processor';
import { getSocketServer } from '@/lib/socket-server';

const Schema = z.object({ id: z.number().int(), action: z.enum(['CONFIRM','DISPATCH','START','COMPLETE','CANCEL','MARK_PAID','PROCESS','CONFIRM_BOOKING','REFUNDING','REFUNDED','DELIVERED','UNASSIGN']) });

function emailTpl(subject:string, body:string){
  return { subject, html: `<div style="font-family:Arial,Helvetica,sans-serif;line-height:1.6;color:#0f172a">\n  <h2 style="margin:0 0 12px">${subject}</h2>\n  <p>${body}</p>\n  <p style="margin-top:16px;color:#475569;font-size:13px">— 944 Trafik<br/>Frederikssund — Phone: 26444944 — Email: trafik@944.dk</p>\n</div>` };
}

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
  } catch (e) {
    console.warn('[admin] failed to clear driver assignment', e);
  }
}

export async function POST(req: NextRequest){
  try{ await requirePermission('bookings.manage'); }catch(e:any){ return NextResponse.json({ ok:false, error:'Forbidden' }, { status: e?.status||403 }); }
  
  try{
    const { id, action } = Schema.parse(await req.json());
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
        // Step 1: Get ride with payment method info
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

        // Step 2: Capture payment on Stripe (change from authorized to captured)
        console.log(`💳 Capturing payment for ride ${id}`);
        const paymentResult = await chargeSavedPaymentMethod(rideWithPayment);

        if (!paymentResult.success) {
          console.error(`❌ Payment capture failed for ride ${id}:`, paymentResult.error);
          return NextResponse.json({
            ok:false,
            error:`Payment capture failed: ${paymentResult.error}`
          }, { status:400 });
        }

        console.log(`✅ Payment captured successfully for ride ${id}, transaction: ${paymentResult.transactionId}`);

        // Step 3: Update ride status after successful payment
        const updatedRide = await prisma.ride.update({
          where: { id },
          data: {
            status: 'COMPLETED',
            paymentStatus: 'PAID',
            explanation: 'Trip completed, passenger has been delivered'
          }
        });

        await clearAssignedDriver(id, rideWithPayment.driverId);

        // Step 4: Create invoice
        const invoiceNumber = `TUR-${id.toString().padStart(6, '0')}`;
        console.log(`📄 Creating invoice ${invoiceNumber} for ride ${id}`);

        const invoiceDueDate = new Date();
        invoiceDueDate.setDate(invoiceDueDate.getDate() + 30);

        let invoice;
        try {
          invoice = await prisma.invoice.create({
            data: {
              invoiceNumber,
              userId: rideWithPayment.userId,
              rideId: id,
              dueDate: invoiceDueDate,
              paymentStatus: 'PAID',
              status: 1, // Active
              paymentMethod: 'card',
              paymentRef: paymentResult.transactionId,
              confirmedBy: me.id,
              confirmedAt: new Date()
            }
          });
          console.log(`✅ Invoice created: ${invoiceNumber}`);
        } catch (invoiceError: any) {
          if (invoiceError.code === 'P2002') {
            const altInvoiceNumber = `TUR-${id.toString().padStart(6, '0')}-${Date.now()}`;
            invoice = await prisma.invoice.create({
              data: {
                invoiceNumber: altInvoiceNumber,
                userId: rideWithPayment.userId,
                rideId: id,
                dueDate: invoiceDueDate,
                paymentStatus: 'PAID',
                status: 1, // Active
                paymentMethod: 'card',
                paymentRef: paymentResult.transactionId,
                confirmedBy: me.id,
                confirmedAt: new Date()
              }
            });
            console.log(`✅ Invoice created with alternative number: ${altInvoiceNumber}`);
          } else {
            throw invoiceError;
          }
        }

        finalRideData = updatedRide;
        explanation = 'Trip completed, passenger has been delivered';
        data = {
          status: 'COMPLETED',
          paymentStatus: 'PAID',
          explanation: 'Trip completed, passenger has been delivered'
        };

        console.log(`✅ DELIVERED action completed successfully for ride ${id}`);

      } catch (error) {
        console.error('Error processing DELIVERED action:', error);
        return NextResponse.json({ ok:false, error:'Failed to complete ride delivery' }, { status:500 });
      }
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
          activeOffers.delete(id);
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
    if (action==='MARK_PAID') {
      try {
        console.log(`🔄 Starting transaction for DELIVERED action`);
        const transactionResult = await prisma.$transaction(async (tx) => {
          // Update ride payment status and confirmation
          updatedRide = await tx.ride.update({
            where: { id },
            data: {
              paymentStatus: 'PAID',
              status: 'CONFIRMED',
              explanation: 'Payment confirmed by admin and booking confirmed',
              paymentMethod: 'admin_confirmed'
            }
          });

          // Check if invoice exists, if not create one
          let invoice = ride.invoices?.[0];
          
          if (!invoice) {
            // Create new invoice for this booking (simple receipt)
            // Format: TUR-000045 (6 digits with leading zeros)
            const invoiceNumber = `TUR-${id.toString().padStart(6, '0')}`;
            
            // Check if invoice number already exists
            const existingInvoice = await tx.invoice.findUnique({
              where: { invoiceNumber: invoiceNumber }
            });
            
            if (existingInvoice) {
              throw new Error(`Invoice number ${invoiceNumber} already exists`);
            }
            
            const createdAt = new Date();
            
            invoice = await tx.invoice.create({
              data: {
                invoiceNumber: invoiceNumber,
                userId: ride.userId,
                rideId: ride.id,
                createdAt: createdAt,
                dueDate: createdAt, // Same as createdAt since it's a receipt, not a bill
                status: 1, // Active
                paymentStatus: 'PAID',
                updatedAt: new Date()
              }
            });
            console.log(`Created new invoice ${invoice.id} with number: ${invoiceNumber}`);
          } else if (invoice.paymentStatus !== 'PAID') {
            // Update existing invoice to mark as paid
            invoice = await tx.invoice.update({
              where: { id: invoice.id },
              data: {
                paymentStatus: 'PAID',
                updatedAt: new Date()
              }
            });
            console.log(`Updated existing invoice ${invoice.id} to PAID`);
          }
          
          return { updatedRide, invoice };
        });
        
        explanation = 'Payment confirmed by admin and booking confirmed - Invoice created/updated';
        data = {
          paymentStatus: 'PAID',
          status: 'CONFIRMED',
          explanation: explanation,
          paymentMethod: 'admin_confirmed'
        };
      } catch (error) {
        console.error('Error processing MARK_PAID action:', error);
        return NextResponse.json({ ok:false, error:'Failed to process payment confirmation' }, { status:500 });
      }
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
      if (action==='COMPLETE') {
        data.status='COMPLETED';
        explanation = 'Ride completed successfully';
      }
      if (action==='CANCEL') {
        data.status='CANCELED';
        data.canceledBy='admin';
        data.cancellationReason='admin_canceled';
        explanation = 'Ride has been canceled';
      }
      if (action==='PROCESS') {
        data.status='PROGRESSING';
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
      updatedRide = await prisma.ride.update({ where:{ id }, data });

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
        if (activeOffers instanceof Map) activeOffers.delete(id);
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
    
    try{
      if (action==='CONFIRM'){
        const { subject, html } = emailTpl('Your booking is confirmed', `We have confirmed your ride <b>#${ride.id}</b> scheduled for <b>${when}</b>.<br/>You will be notified once a car is dispatched.`);
        await sendEmail(email, subject, html);
      }
      if (action==='DISPATCH'){
        const { subject, html } = emailTpl('Your car is on the way', `A car has been dispatched for your ride <b>#${ride.id}</b>. The driver will arrive as soon as possible.`);
        await sendEmail(email, subject, html);
      }
      if (action==='COMPLETE'){
        const { subject, html } = emailTpl('Your ride is completed', `Your ride <b>#${ride.id}</b> has been completed. Thank you for choosing 944 Trafik.`);
        await sendEmail(email, subject, html);
      }
      if (action==='CANCEL'){
        const { subject, html } = emailTpl('Your booking was canceled', `Your ride <b>#${ride.id}</b> has been canceled. If this was a mistake, you can book a new ride anytime.`);
        await sendEmail(email, subject, html);
      }
      if (action==='PROCESS'){
        const { subject, html } = emailTpl('Your booking is being processed', `We are now processing your ride <b>#${ride.id}</b> scheduled for <b>${when}</b>.<br/>You will be notified once it is confirmed.`);
        await sendEmail(email, subject, html);
      }
      if (action==='CONFIRM_BOOKING'){
        const { subject, html } = emailTpl('Your booking is confirmed', `We have confirmed your ride <b>#${ride.id}</b> scheduled for <b>${when}</b>.<br/>You will be notified once a car is dispatched.`);
        await sendEmail(email, subject, html);
      }
      if (action==='REFUNDING'){
        const { subject, html } = emailTpl('Refund in progress', `We are processing a refund for your ride <b>#${ride.id}</b>. The refund will be completed within 3-5 business days.`);
        await sendEmail(email, subject, html);
      }
      if (action==='REFUNDED'){
        const { subject, html } = emailTpl('Refund completed', `Your refund for ride <b>#${ride.id}</b> has been processed successfully. The amount has been credited back to your original payment method.`);
        await sendEmail(email, subject, html);
      }
      if (action==='DELIVERED'){
        const invoiceLink = `${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/account?tab=invoices`;
        const { subject, html } = emailTpl('Thank you for choosing 944 Trafik!', `Your ride <b>#${ride.id}</b> has been completed successfully. Thank you for choosing 944 Trafik for your transportation needs. We hope to serve you again soon!<br/><br/>Your invoice has been generated and is available in your account: <a href="${invoiceLink}">View Invoice</a>`);
        await sendEmail(email, subject, html);
      }
    }catch(e){ console.warn('[mail] admin update email failed', e); }

    return NextResponse.json({ ok:true, ride: finalRideData || updatedRide });
  }catch(e:any){
    return NextResponse.json({ ok:false, error: e?.message||'Invalid' },{ status:400 });
  }
}
