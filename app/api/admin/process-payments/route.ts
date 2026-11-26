import { NextRequest, NextResponse } from 'next/server';
import { requirePermission } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { settlePendingSettlements, settleSingleRide, retryFailedSettlements } from '@/lib/ride-settlement';

/**
 * POST /api/admin/process-payments — معالجة إدارية فوق نظام التسوية المركزي
 * ----------------------------------------------------------------------------
 * لا يوجد هنا أي تحصيل مباشر: كل العمليات تمر عبر RideSettlement بنفس
 * مفتاح Idempotency الثابت — إعادة المعالجة لا تكرر التحصيل ولا الفاتورة.
 *   action = 'process'         → معالجة كل المهام المستحقة (نفس العامل)
 *   action = 'retry'           → إعادة محاولة المهام الفاشلة القابلة للإعادة
 *   action = 'process_single'  → تسوية رحلة واحدة (مع ضمان وجود المهمة)
 */
export async function POST(request: NextRequest) {
  try {
    await requirePermission('payments.manage');

    const body = await request.json().catch(() => ({}));
    const { action = 'process', rideId } = body;

    let results;

    if (action === 'process_single' && rideId) {
      const single = await settleSingleRide(parseInt(String(rideId)));
      results = {
        processed: single.ok ? 1 : 1,
        successful: single.ok ? 1 : 0,
        failed: single.ok ? 0 : 1,
        errors: single.ok ? [] : [single.error || 'Settlement failed'],
        settlementStatus: single.settlementStatus,
      };
    } else if (action === 'retry') {
      const retried = await retryFailedSettlements();
      const sweep = await settlePendingSettlements();
      results = {
        processed: sweep.processed,
        successful: sweep.succeeded,
        failed: sweep.failed,
        retried: retried.retried,
        errors: [],
      };
    } else {
      // 'process' — معالجة المهام المستحقة (متضمنة الرحلات القديمة عبر ensure)
      const sweep = await settlePendingSettlements();
      results = {
        processed: sweep.processed,
        successful: sweep.succeeded,
        failed: sweep.failed,
        errors: [],
      };
    }

    return NextResponse.json({
      success: true,
      action,
      results,
      timestamp: new Date().toISOString()
    });

  } catch (error: any) {
    console.error('Payment processing error:', error);
    return NextResponse.json(
      {
        error: 'Payment processing failed',
        details: error.message
      },
      { status: 500 }
    );
  }
}

/**
 * GET /api/admin/process-payments — حالة التسويات المركزية
 */
export async function GET(request: NextRequest) {
  try {
    await requirePermission('payments.read');

    // إحصائيات من نظام التسوية المركزي (مصدر الحقيقة للتحصيل)
    const pendingSettlements = await (prisma as any).rideSettlement.count({
      where: { status: { in: ['PENDING', 'PROCESSING'] } }
    });
    const failedSettlements = await (prisma as any).rideSettlement.count({
      where: { status: 'FAILED' }
    });

    return NextResponse.json({
      success: true,
      stats: {
        pendingPayments: pendingSettlements,
        failedPayments: failedSettlements,
        totalUnpaid: pendingSettlements + failedSettlements
      },
      timestamp: new Date().toISOString()
    });

  } catch (error: any) {
    console.error('Error getting payment stats:', error);
    return NextResponse.json(
      { error: 'Failed to get payment statistics' },
      { status: 500 }
    );
  }
}
