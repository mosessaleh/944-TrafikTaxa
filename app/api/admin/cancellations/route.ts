import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';

/**
 * GET /api/admin/cancellations - List driver cancellation disputes
 */
export async function GET(request: NextRequest) {
  try {
    await requirePermission('cancellations.read');

    const disputes = await (prisma as any).cancellationDispute.findMany({
      orderBy: { createdAt: 'desc' }
    });

    return NextResponse.json({ ok: true, disputes });
  } catch (error) {
    console.error('[API] Error fetching cancellation disputes:', error);
    return NextResponse.json(
      { ok: false, error: 'Could not fetch cancellation disputes' },
      { status: 500 }
    );
  }
}
