import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getUserFromCookie } from '@/lib/auth';
import { resolveDriverSearchScope } from '@/lib/partner-guards';

export async function GET(request: Request) {
  try {
    const user = await getUserFromCookie();
    if (!user) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const drCard = searchParams.get('drCard');
    const companyId = searchParams.get('companyId');

    if (!drCard) {
      return NextResponse.json({ ok: false, error: 'Driver card number is required' }, { status: 400 });
    }

    // نطاق البحث: شريك → شركته فقط، أدمن/سوبر أدمن → الكل أو شركة محددة
    // (كان SUPER_ADMIN مرفوضاً هنا رغم امتلاكه الصلاحية، وكان معرف شركة
    // غير رقمي يمر إلى الاستعلام فيكسر الطلب بـ500)
    const scope = resolveDriverSearchScope(user, companyId);
    if (!scope.allowed) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    const whereCondition: any = {
      drCard: drCard.trim(),
    };
    if (scope.comId !== undefined) {
      whereCondition.comId = scope.comId;
    }

    // Search for driver
    const driver = await prisma.comDriver.findFirst({
      where: whereCondition,
      select: {
        id: true,
        drFname: true,
        drLname: true,
        drCard: true,
        company: {
          select: {
            comName: true,
          },
        },
      },
    });

    return NextResponse.json({
      ok: true,
      driver: driver || null,
    });
  } catch (error) {
    console.error('Search driver error:', error);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}