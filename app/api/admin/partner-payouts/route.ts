import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';
import { sendEmail } from '@/lib/email';
import { generateKreditnotaPdf } from '@/lib/partner-payout-pdf';
import {
  previousMonthPeriod,
  currentMonthPeriod,
  periodDueDate,
  computeUnsettledSettlement,
  EARLY_SETTLEMENT_FEE,
  EARLY_SETTLEMENT_MIN_INCOME,
} from '@/lib/partner-payout';

export async function GET() {
  try {
    await requirePermission('partners.read');
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: 'Forbidden' }, { status: e?.status || 403 });
  }

  const prevPeriod = previousMonthPeriod();
  const curPeriod = currentMonthPeriod();

  const companies = await prisma.partnerCompany.findMany({
    where: { comStatus: true },
    select: { id: true, comName: true, commissionRate: true },
    orderBy: { comName: 'asc' },
  });

  const pending = [];
  for (const c of companies) {
    const rate = Number(c.commissionRate || 0);

    // 1) الدفعة الاعتيادية للشهر السابق (إن وُجدت ورديات لم تُسوَّ)
    const regular = await computeUnsettledSettlement(c.id, prevPeriod, rate);
    if (regular.gross > 0) {
      pending.push({
        partnerId: c.id,
        companyName: c.comName,
        period: prevPeriod,
        settlementType: 'REGULAR',
        settlementFee: 0,
        dueDate: periodDueDate(prevPeriod),
        grossEarnings: regular.gross,
        cashEarnings: regular.cash,
        commissionRate: rate,
        commissionAmount: regular.commission,
        netAmount: regular.net,
        shiftCount: regular.shiftCount,
        shiftIds: regular.shiftIds,
      });
      continue;
    }

    // 2) تسوية مبكرة للشهر الحالي (تُعرض دائماً؛ شرط الـ 10000 يُفرض عند النقر)
    const early = await computeUnsettledSettlement(c.id, curPeriod, rate);
    if (early.gross > 0) {
      const fee = early.gross > EARLY_SETTLEMENT_MIN_INCOME ? EARLY_SETTLEMENT_FEE : 0;
      pending.push({
        partnerId: c.id,
        companyName: c.comName,
        period: curPeriod,
        settlementType: 'EARLY',
        settlementFee: fee,
        dueDate: periodDueDate(curPeriod),
        grossEarnings: early.gross,
        cashEarnings: early.cash,
        commissionRate: rate,
        commissionAmount: early.commission,
        netAmount: Math.round((early.net - fee) * 100) / 100,
        shiftCount: early.shiftCount,
        shiftIds: early.shiftIds,
      });
    }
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
  const period = String(body?.period || '');
  const settlementType = body?.settlementType === 'EARLY' ? 'EARLY' : 'REGULAR';
  const paymentRef = String(body?.paymentRef || '').trim() || null;

  if (!partnerId || !period) {
    return NextResponse.json({ ok: false, error: 'Invalid input' }, { status: 400 });
  }

  const company = await prisma.partnerCompany.findUnique({ where: { id: partnerId } });
  if (!company) {
    return NextResponse.json({ ok: false, error: 'Company not found' }, { status: 404 });
  }

  const rate = Number(company.commissionRate || 0);
  const s = await computeUnsettledSettlement(partnerId, period, rate);

  if (s.gross <= 0) {
    return NextResponse.json({ ok: false, error: 'No unsettled shifts for this period' }, { status: 400 });
  }

  let settlementFee = 0;
  if (settlementType === 'EARLY') {
    if (s.gross <= EARLY_SETTLEMENT_MIN_INCOME) {
      return NextResponse.json(
        { ok: false, error: `Early settlement requires income above ${EARLY_SETTLEMENT_MIN_INCOME} DKK` },
        { status: 400 }
      );
    }
    settlementFee = EARLY_SETTLEMENT_FEE;
  }

  const netAmount = s.net - settlementFee;

  const payout = await prisma.partnerPayout.create({
    data: {
      partnerId,
      period,
      grossEarnings: s.gross,
      cashEarnings: s.cash,
      commissionRate: rate,
      commissionAmount: s.commission,
      netAmount,
      settlementType,
      settlementFee,
      status: 'PAID',
      paidAt: new Date(),
      paymentRef,
    },
  });

  // تمييز الورديات المغطاة بهذه التسوية حتى لا تُحسب مرة أخرى
  await prisma.driversvagt.updateMany({
    where: { id: { in: s.shiftIds } },
    data: { payoutId: payout.id },
  });

  // إشعار داخلي للشركة
  await prisma.companyNotification
    .create({
      data: {
        partnerId,
        title: `Payout for ${period} confirmed`,
        message: `Your payout of ${netAmount.toFixed(2)} DKK for ${period} has been confirmed.`,
      },
    })
    .catch(() => {});

  // توليد Kreditnota PDF وإرسالها للشريك (في الخلفية)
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
