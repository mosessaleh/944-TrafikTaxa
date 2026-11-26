import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';

export async function GET() {
  try {
    // معلومات داخلية (عدد الشركات) — لطاقم الإدارة فقط
    try {
      await requirePermission('partners.read');
    } catch (authError: any) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: authError?.status || 401 });
    }

    const maxId = await prisma.partnerCompany.findFirst({
      select: { id: true },
      orderBy: { id: 'desc' }
    });
    const nextId = (maxId?.id || 0) + 1;
    return NextResponse.json({ ok: true, nextId });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || 'Failed to get next ID' }, { status: 500 });
  }
}