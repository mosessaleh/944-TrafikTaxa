import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';
import { sendEmail } from '@/lib/email';
import { generateKreditnotaPdf } from '@/lib/partner-payout-pdf';
import {
  previousMonthPeriod,
  periodDueDate,
  computePartnerPeriodSettlement,
} from '@/lib/partner-payout';

export async function GET() {
  try {
    await requirePermission('partners.read');
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  const period = previousMonthPeriod();
  const companies = await prisma.partnerCompany.findMany({
    where: { comStatus: true },
    select: { id: true, comName: true, commissionRate: true },
    orderBy: { comName: 'asc' },
  });

  const pending = [];
  for (const c of companies) {
    const existing = await prisma.partnerPayout.findUnique({
      where: { partnerId_period: { partnerId: c.id, period } },
    });
    if (existing) continue;

    const rate = Number(c.commissionRate || 0);
    const s = await computePartnerPeriodSettlement(c.id, period, rate);
    if (s.net <= 0) continue; // تُعرض فقط الشركات التي لها مبلغ مستحق فعلي

    pending.push({
      partnerId: c.id,
      companyName: c.comName,
      period,
      dueDate: periodDueDate(period),
      grossEarnings: s.gross,
      cashEarnings: s.cash,
      commissionRate: rate,
      commissionAmount: s.commission,
      netAmount: s.net,
      rideCount: s.rideCount,
    });
  }

  const history = await prisma.partnerPayout.findMany({
    include: { partner: { select: { comName: true } } },
    orderBy: { paidAt: 'desc' },
    take: 100,
  });

  return NextResponse.json({ ok: true, pending, history });
}

export async function POST(req: NextRequest) {
  let admin: any;
  try {
    admin = await requirePermission('partners.manage');
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  const body = await req.json().catch(() => null);
  const partnerId = Number(body?.partnerId);
  const period = String(body?.period || previousMonthPeriod());
  const paymentRef = String(body?.paymentRef || '').trim() || null;

  if (!partnerId) {
    return NextResponse.json({ ok: false, error: 'Invalid partner' }, { status: 400 });
  }

  const company = await prisma.partnerCompany.findUnique({ where: { id: partnerId } });
  if (!company) {
    return NextResponse.json({ ok: false, error: 'Company not found' }, { status: 404 });
  }

  const rate = Number(company.commissionRate || 0);
  const s = await computePartnerPeriodSettlement(partnerId, period, rate);

  const payout = await prisma.partnerPayout.upsert({
    where: { partnerId_period: { partnerId, period } },
    update: {
      grossEarnings: s.gross,
      cashEarnings: s.cash,
      commissionRate: rate,
      commissionAmount: s.commission,
      netAmount: s.net,
      status: 'PAID',
      paidAt: new Date(),
      paymentRef: paymentRef || undefined,
    },
    create: {
      partnerId,
      period,
      grossEarnings: s.gross,
      cashEarnings: s.cash,
      commissionRate: rate,
      commissionAmount: s.commission,
      netAmount: s.net,
      status: 'PAID',
      paidAt: new Date(),
      paymentRef,
    },
  });

  // إشعار داخلي للشركة
  await prisma.companyNotification
    .create({
      data: {
        partnerId,
        title: `Payout for ${period} confirmed`,
        message: `Your payout of ${s.net.toFixed(2)} DKK for ${period} has been confirmed.`,
      },
    })
    .catch(() => {});

  // توليد Kreditnota PDF وإرسالها للشريك عبر الإيميل (في الخلفية حتى لا يتأخر الرد)
  if (company.comEmail) {
    (async () => {
      try {
        const settings = await prisma.settings.findFirst();
        const pdf = await generateKreditnotaPdf(payout, company, settings);
        await sendEmail(
          company.comEmail!,
          `Kreditnota ${period} - ${company.comName}`,
          `<p>Dear ${company.comName},</p><p>Please find the Kreditnota for period <strong>${period}</strong> attached.</p>`,
          [{ filename: `Kreditnota-${period}.pdf`, content: pdf, contentType: 'application/pdf' }]
        );
      } catch (e: any) {
        console.error('[admin partner payouts] failed to send Kreditnota PDF:', e?.message);
      }
    })();
  }

  return NextResponse.json({ ok: true, payout });
}
