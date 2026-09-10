import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission, getUserFromCookie } from '@/lib/auth';

/**
 * POST /api/admin/cancellations/[id] - Approve / reject a cancellation dispute
 */
export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    await requirePermission('cancellations.manage');

    const disputeId = Number(params.id);
    if (!disputeId || isNaN(disputeId)) {
      return NextResponse.json(
        { ok: false, error: 'Invalid dispute ID' },
        { status: 400 }
      );
    }

    const dispute = await (prisma as any).cancellationDispute.findUnique({
      where: { id: disputeId }
    });

    if (!dispute) {
      return NextResponse.json(
        { ok: false, error: 'Dispute not found' },
        { status: 404 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const { decision, notes } = body;

    if (!decision || !['APPROVED', 'REJECTED'].includes(decision)) {
      return NextResponse.json(
        { ok: false, error: 'decision must be APPROVED or REJECTED' },
        { status: 400 }
      );
    }

    const me = await getUserFromCookie().catch(() => null);

    const updated = await (prisma as any).cancellationDispute.update({
      where: { id: disputeId },
      data: {
        status: decision,
        adminDecision: decision,
        adminNotes: notes || null,
        resolvedById: me?.id || null,
        resolvedAt: new Date()
      }
    });

    return NextResponse.json({ ok: true, dispute: updated });
  } catch (error) {
    console.error('[API] Error updating cancellation dispute:', error);
    return NextResponse.json(
      { ok: false, error: 'Could not update cancellation dispute' },
      { status: 500 }
    );
  }
}
