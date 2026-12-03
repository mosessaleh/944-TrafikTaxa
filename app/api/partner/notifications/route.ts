import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';

export async function GET() {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const [notifications, unreadCount] = await Promise.all([
    prisma.companyNotification.findMany({
      where: { partnerId: user.id },
      orderBy: { createdAt: 'desc' },
      take: 100,
    }),
    prisma.companyNotification.count({ where: { partnerId: user.id, isRead: false } }),
  ]);

  return NextResponse.json({ ok: true, notifications, unreadCount });
}

export async function POST(req: NextRequest) {
  const user = await getUserFromCookie();
  if (!user || user.type !== 'partner') {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const id = Number(body?.id);

  if (id) {
    await prisma.companyNotification.updateMany({
      where: { id, partnerId: user.id },
      data: { isRead: true },
    });
  } else {
    await prisma.companyNotification.updateMany({
      where: { partnerId: user.id, isRead: false },
      data: { isRead: true },
    });
  }

  return NextResponse.json({ ok: true });
}
