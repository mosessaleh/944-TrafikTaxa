import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie, hashPassword } from '@/lib/auth';

export async function POST(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const driverId = parseInt(params.id);
  if (isNaN(driverId)) {
    return NextResponse.json({ ok: false, error: 'Invalid driver ID' }, { status: 400 });
  }

  const body = await req.json().catch(() => null);
  const newPassword = String(body?.newPassword || '');

  if (newPassword.length < 6) {
    return NextResponse.json({ ok: false, error: 'Password must be at least 6 characters' }, { status: 400 });
  }

  const driver = await prisma.comDriver.findUnique({
    where: { id: driverId },
    select: { comId: true },
  });
  if (!driver || driver.comId !== user.id) {
    return NextResponse.json({ ok: false, error: 'Driver not found' }, { status: 404 });
  }

  const hashed = await hashPassword(newPassword);
  await prisma.comDriver.update({
    where: { id: driverId },
    data: { drPass: hashed },
  });

  return NextResponse.json({ ok: true });
}
