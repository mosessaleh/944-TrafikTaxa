import { NextRequest, NextResponse } from 'next/server';
import { getUserFromCookie, getUserFromBearerToken } from '@/lib/auth';

// ملاحظة أمنية: لا تحقق محلياً من التوكن — استخدم الخدمة المشتركة
// (تفرض نطاق wa_payment وتتحقق من إبطال الجلسات).

export async function GET(request: NextRequest){
  const bearerUser = await getUserFromBearerToken(request);
  const u = bearerUser || await getUserFromCookie();
  if (!u) return NextResponse.json({ ok:false }, { status:401 });
  const { prisma } = await import('@/lib/db');
  const userWithPermission = await prisma.user.findUnique({
    where: { id: u.id },
    select: { id: true, email: true, firstName: true, lastName: true, phone: true, address: true, role: true, canPayByInvoice: true, language: true }
  });
  return NextResponse.json({ ok:true, user: userWithPermission });
}
