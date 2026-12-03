import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie, comparePassword, clearSessionCookie } from '@/lib/auth';

export async function POST(req: Request) {
  try {
    const session = await getUserFromCookie();
    if (!session || session.type !== 'user') {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const password = String(body?.password || '');

    const user = await prisma.user.findUnique({ where: { id: session.id } });
    if (!user) {
      return NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 });
    }

    const valid = await comparePassword(password, user.hashedPassword);
    if (!valid) {
      return NextResponse.json({ ok: false, error: 'incorrect' }, { status: 400 });
    }

    await prisma.$transaction(async (tx) => {
      const rideIds = await tx.ride.findMany({
        where: { userId: session.id },
        select: { id: true },
      });
      const ids = rideIds.map((r) => r.id);

      await tx.rideSettlement.deleteMany({ where: { rideId: { in: ids } } });
      await tx.priceDispute.deleteMany({ where: { rideId: { in: ids } } });
      await tx.priceAdjustment.deleteMany({ where: { rideId: { in: ids } } });
      await tx.cancellationDispute.deleteMany({ where: { rideId: { in: ids } } });
      await tx.complaint.deleteMany({ where: { userId: session.id } });
      await tx.invoice.deleteMany({ where: { userId: session.id } });
      await tx.whatsAppMessage.deleteMany({ where: { userId: session.id } });
      await tx.ride.deleteMany({ where: { userId: session.id } });
      await tx.favoriteaddress.deleteMany({ where: { userId: session.id } });
      await tx.notification.deleteMany({ where: { userId: session.id } });
      await tx.notificationSettings.deleteMany({ where: { userId: session.id } });
      await tx.userPaymentMethod.deleteMany({ where: { userId: session.id } });
      await tx.user.delete({ where: { id: session.id } });
    });

    await clearSessionCookie();

    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, error: e?.message || 'Failed to delete account' },
      { status: 400 }
    );
  }
}
