import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';

export async function PATCH(req: NextRequest) {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const contactPerson = String(body?.contactPerson || '').trim();
  const comAddress = String(body?.comAddress || '').trim();
  const comPhone = String(body?.comPhone || '').trim();
  const comEmail = String(body?.comEmail || '').trim();

  if (!contactPerson || !comAddress || !comPhone) {
    return NextResponse.json({ ok: false, error: 'Contact person, address and phone are required' }, { status: 400 });
  }
  if (comEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(comEmail)) {
    return NextResponse.json({ ok: false, error: 'Invalid email address' }, { status: 400 });
  }

  await prisma.partnerCompany.update({
    where: { id: user.id },
    data: {
      contactPerson,
      comAddress,
      comPhone,
      comEmail: comEmail || null,
    },
  });

  return NextResponse.json({ ok: true });
}
