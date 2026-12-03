import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';
import { sendEmail } from '@/lib/email';

export async function GET(req: NextRequest) {
  try {
    await requirePermission('partners.read');
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  const sp = req.nextUrl.searchParams;
  const status = sp.get('status');
  const company = sp.get('company');
  const sort = sp.get('sort') || 'newest';

  const where: any = {};
  if (status && ['PENDING', 'COMPLETED', 'REJECTED'].includes(status)) where.status = status;
  if (company) where.companyName = { contains: company };

  let orderBy: any[] = [{ createdAt: 'desc' }];
  if (sort === 'companyName') orderBy = [{ companyName: 'asc' }, { createdAt: 'desc' }];
  if (sort === 'oldest') orderBy = [{ createdAt: 'asc' }];

  const [requests, pendingCount] = await Promise.all([
    prisma.partnerRequest.findMany({ where, orderBy }),
    prisma.partnerRequest.count({ where: { status: 'PENDING' } }),
  ]);

  return NextResponse.json({ ok: true, requests, pendingCount });
}

export async function PATCH(req: NextRequest) {
  let admin: any;
  try {
    admin = await requirePermission('partners.manage');
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  const body = await req.json().catch(() => null);
  const id = Number(body?.id);
  const status = body?.status;
  const adminNote = String(body?.adminNote || '').trim() || null;

  if (!id || !['COMPLETED', 'REJECTED'].includes(status)) {
    return NextResponse.json({ ok: false, error: 'Invalid input' }, { status: 400 });
  }

  const existing = await prisma.partnerRequest.findUnique({
    where: { id },
    include: { partner: { select: { comEmail: true, comName: true } } },
  });
  if (!existing) {
    return NextResponse.json({ ok: false, error: 'Request not found' }, { status: 404 });
  }

  const updated = await prisma.partnerRequest.update({
    where: { id },
    data: {
      status,
      adminNote,
      processedBy: admin.id,
      processedAt: new Date(),
    },
  });

  // إشعار داخلي للشركة داخل لوحتها (رقم الطلب فقط)
  await prisma.companyNotification
    .create({
      data: {
        partnerId: existing.partnerId,
        title: `Request #${updated.id} processed`,
        message: `Your request #${updated.id} has been ${status === 'COMPLETED' ? 'confirmed' : 'reviewed'}.`,
      },
    })
    .catch((e: any) => {
      console.error('[admin partner requests] failed to create company notification:', e?.message);
    });

  // إشعار الشركة بإتمام المعالجة — رقم الطلب فقط، دون أي تفاصيل عن المحتوى
  // (غير حاجب للاستجابة: يُرسل في الخلفية حتى لا يتأخر رد الواجهة)
  if (existing.partner?.comEmail) {
    sendEmail(
      existing.partner.comEmail,
      `Your request #${updated.id} has been processed`,
      `<p>Dear ${existing.partner.comName},</p>
      <p>Your request <strong>#${updated.id}</strong> has been ${status === 'COMPLETED' ? 'confirmed' : 'reviewed'}.</p>
      <p>Thank you for using 944 Taxi.</p>`
    ).catch((e: any) => {
      console.error('[admin partner requests] failed to email company:', e?.message);
    });
  }

  return NextResponse.json({ ok: true, request: updated });
}
