import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';
import { z } from 'zod';

const SpecialSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  fromTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  toTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  basePrice: z.number().min(0),
  perKm: z.number().min(0),
  perMin: z.number().min(0),
  note: z.string().max(255).optional().nullable()
});

function stampOf(ymd: string, hhmm: string): number {
  return Number(`${ymd.replace(/-/g, '')}${hhmm.replace(':', '')}`);
}

function isValidWindow(data: { date: string; fromTime: string; endDate: string; toTime: string }): boolean {
  const start = stampOf(data.date, data.fromTime);
  const end = stampOf(data.endDate, data.toTime);
  return Number.isFinite(start) && Number.isFinite(end) && end > start;
}

export async function POST(req: Request) {
  try { await requirePermission('settings.manage'); } catch { return NextResponse.json({ ok: false }, { status: 403 }); }

  try {
    const data = SpecialSchema.parse(await req.json());
    if (!isValidWindow(data)) {
      return NextResponse.json({ ok: false, error: 'End date/time must be after start date/time' }, { status: 400 });
    }

    const created = await prisma.specialPricing.create({
      data: {
        date: new Date(`${data.date}T00:00:00.000Z`),
        fromTime: data.fromTime,
        endDate: new Date(`${data.endDate}T00:00:00.000Z`),
        toTime: data.toTime,
        basePrice: data.basePrice,
        perKm: data.perKm,
        perMin: data.perMin,
        note: data.note || null
      }
    });

    return NextResponse.json({ ok: true, special: created });
  } catch (error: any) {
    console.error('[admin/pricing/special][POST] failed:', error?.message || error);
    if (error?.name === 'ZodError') {
      return NextResponse.json({ ok: false, error: 'Validation failed', issues: error.issues }, { status: 400 });
    }
    return NextResponse.json({ ok: false, error: 'Failed to create pricing period' }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  try { await requirePermission('settings.manage'); } catch { return NextResponse.json({ ok: false }, { status: 403 }); }

  try {
    const body = await req.json();
    const id = Number(body?.id);
    if (!Number.isFinite(id) || id <= 0) {
      return NextResponse.json({ ok: false, error: 'Missing id' }, { status: 400 });
    }
    const data = SpecialSchema.parse(body);
    if (!isValidWindow(data)) {
      return NextResponse.json({ ok: false, error: 'End date/time must be after start date/time' }, { status: 400 });
    }

    const updated = await prisma.specialPricing.update({
      where: { id },
      data: {
        date: new Date(`${data.date}T00:00:00.000Z`),
        fromTime: data.fromTime,
        endDate: new Date(`${data.endDate}T00:00:00.000Z`),
        toTime: data.toTime,
        basePrice: data.basePrice,
        perKm: data.perKm,
        perMin: data.perMin,
        note: data.note || null
      }
    });

    return NextResponse.json({ ok: true, special: updated });
  } catch (error: any) {
    console.error('[admin/pricing/special][PUT] failed:', error?.message || error);
    if (error?.name === 'ZodError') {
      return NextResponse.json({ ok: false, error: 'Validation failed', issues: error.issues }, { status: 400 });
    }
    return NextResponse.json({ ok: false, error: 'Failed to update pricing period' }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try { await requirePermission('settings.manage'); } catch { return NextResponse.json({ ok: false }, { status: 403 }); }

  try {
    const { searchParams } = new URL(req.url);
    const id = Number(searchParams.get('id'));
    if (!Number.isFinite(id) || id <= 0) {
      return NextResponse.json({ ok: false, error: 'Missing id' }, { status: 400 });
    }

    await prisma.specialPricing.delete({ where: { id } }).catch(() => null);
    return NextResponse.json({ ok: true });
  } catch (error: any) {
    console.error('[admin/pricing/special][DELETE] failed:', error?.message || error);
    return NextResponse.json({ ok: false, error: 'Failed to delete pricing period' }, { status: 500 });
  }
}
