import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';
import { sendEmail } from '@/lib/email';

const REQUEST_TYPES = [
  'add_driver',
  'update_driver',
  'add_vehicle',
  'update_vehicle',
  'company_update',
  'other',
];

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function GET(req: NextRequest) {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const status = req.nextUrl.searchParams.get('status');
  const where: any = { partnerId: user.id };
  if (status && ['PENDING', 'COMPLETED', 'REJECTED'].includes(status)) {
    where.status = status;
  }

  const [requests, pendingCount] = await Promise.all([
    prisma.partnerRequest.findMany({ where, orderBy: { createdAt: 'desc' } }),
    prisma.partnerRequest.count({ where: { partnerId: user.id, status: 'PENDING' } }),
  ]);

  return NextResponse.json({ ok: true, requests, pendingCount });
}

export async function POST(req: NextRequest) {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const type = String(body?.type || 'other');
  const subject = String(body?.subject || '').trim();
  const message = String(body?.message || '').trim();

  if (!subject || !message) {
    return NextResponse.json({ ok: false, error: 'Subject and message are required' }, { status: 400 });
  }
  if (!REQUEST_TYPES.includes(type)) {
    return NextResponse.json({ ok: false, error: 'Invalid request type' }, { status: 400 });
  }

  const request = await prisma.partnerRequest.create({
    data: {
      partnerId: user.id,
      companyName: (user as any).comName,
      type,
      subject,
      message,
    },
  });

  // إشعار الإدارة بالطلب الجديد (غير حاجب للاستجابة)
  const adminEmail = process.env.ADMIN_EMAIL || process.env.CONTACT_EMAIL;
  if (adminEmail) {
    sendEmail(
      adminEmail,
      `New partner request #${request.id} - ${(user as any).comName}`,
      `<p>A partner company submitted a new request:</p>
      <ul>
        <li><strong>Request #:</strong> ${request.id}</li>
        <li><strong>Company:</strong> ${escapeHtml((user as any).comName)}</li>
        <li><strong>Type:</strong> ${escapeHtml(type)}</li>
        <li><strong>Subject:</strong> ${escapeHtml(subject)}</li>
      </ul>
      <p><strong>Message:</strong></p>
      <p>${escapeHtml(message)}</p>`
    ).catch((e: any) => {
      console.error('[partner requests] failed to email admin:', e?.message);
    });
  }

  return NextResponse.json({ ok: true, request });
}
