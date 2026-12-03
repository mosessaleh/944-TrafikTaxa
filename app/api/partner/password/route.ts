import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie, comparePassword, hashPassword } from '@/lib/auth';

export async function POST(req: NextRequest) {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const currentPassword = String(body?.currentPassword || '');
  const newPassword = String(body?.newPassword || '');

  if (newPassword.length < 6) {
    return NextResponse.json({ ok: false, error: 'Password must be at least 6 characters' }, { status: 400 });
  }

  const company = await prisma.partnerCompany.findUnique({
    where: { id: user.id },
    select: { comPass: true },
  });
  if (!company) {
    return NextResponse.json({ ok: false, error: 'Company not found' }, { status: 404 });
  }

  const valid = await comparePassword(currentPassword, company.comPass);
  if (!valid) {
    return NextResponse.json({ ok: false, error: 'incorrect' }, { status: 400 });
  }

  const hashed = await hashPassword(newPassword);
  await prisma.partnerCompany.update({
    where: { id: user.id },
    data: { comPass: hashed },
  });

  return NextResponse.json({ ok: true });
}
