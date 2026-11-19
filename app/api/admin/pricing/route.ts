import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { requirePermission } from '@/lib/auth';
import { z } from 'zod';

const GeneralSchema = z.object({
  dayBase: z.number().positive(),
  dayPerKm: z.number().positive(),
  dayPerMin: z.number().positive(),
  nightBase: z.number().positive(),
  nightPerKm: z.number().positive(),
  nightPerMin: z.number().positive(),
  minImmediatePrice: z.number().int().min(0),
  minScheduledPrice: z.number().int().min(0)
});

const PRICING_FIELDS = [
  'dayBase', 'dayPerKm', 'dayPerMin',
  'nightBase', 'nightPerKm', 'nightPerMin',
  'minImmediatePrice', 'minScheduledPrice'
] as const;

function copenhagenToday(): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Copenhagen',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

async function ensureSpecialPricingTable() {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS \`SpecialPricing\` (
      \`id\` INT NOT NULL AUTO_INCREMENT,
      \`date\` DATE NOT NULL,
      \`fromTime\` VARCHAR(5) NOT NULL,
      \`endDate\` DATE NULL,
      \`toTime\` VARCHAR(5) NOT NULL,
      \`basePrice\` DOUBLE NOT NULL DEFAULT 0,
      \`perKm\` DOUBLE NOT NULL DEFAULT 0,
      \`perMin\` DOUBLE NOT NULL DEFAULT 0,
      \`note\` VARCHAR(255) NULL,
      \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      \`updatedAt\` DATETIME(3) NOT NULL,
      PRIMARY KEY (\`id\`),
      INDEX \`SpecialPricing_date_idx\` (\`date\`)
    ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
  `);
}

export async function GET() {
  try { await requirePermission('settings.read'); } catch { return NextResponse.json({ ok: false }, { status: 403 }); }

  try {
    await ensureSpecialPricingTable();

    const settings = await prisma.settings.findUnique({ where: { id: 1 } });
    const general = {
      dayBase: settings?.dayBase ?? 40,
      dayPerKm: settings?.dayPerKm ?? 12.75,
      dayPerMin: settings?.dayPerMin ?? 5.75,
      nightBase: settings?.nightBase ?? 60,
      nightPerKm: settings?.nightPerKm ?? 16,
      nightPerMin: settings?.nightPerMin ?? 7,
      minImmediatePrice: (settings as any)?.minImmediatePrice ?? 0,
      minScheduledPrice: (settings as any)?.minScheduledPrice ?? 0
    };

    const today = copenhagenToday();
    // Only non-expired periods (end date/time >= now) are shown/managed.
    // A period may span midnight: its endDate can be later than its start date.
    const nowStamp = (() => {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Copenhagen',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(new Date());
      const hh = parts.find((p) => p.type === 'hour')?.value || '00';
      const mm = parts.find((p) => p.type === 'minute')?.value || '00';
      return Number(`${today.replace(/-/g, '')}${hh}${mm}`);
    })();

    const fetched = await prisma.specialPricing.findMany({
      where: {
        OR: [
          { endDate: { gte: new Date(`${today}T00:00:00.000Z`) } },
          { endDate: null, date: { gte: new Date(`${today}T00:00:00.000Z`) } }
        ]
      },
      orderBy: [{ date: 'asc' }, { fromTime: 'asc' }]
    });

    const stampOf = (ymd: string, hhmm: string) => Number(`${ymd.replace(/-/g, '')}${hhmm.replace(':', '')}`);
    const specials = fetched.filter((r) => {
      const endYmd = r.endDate ? r.endDate.toISOString().slice(0, 10) : r.date.toISOString().slice(0, 10);
      const end = stampOf(endYmd, r.toTime);
      return Number.isFinite(end) && end > nowStamp;
    });

    return NextResponse.json({ ok: true, general, specials });
  } catch (error: any) {
    console.error('[admin/pricing][GET] failed:', error?.message || error);
    return NextResponse.json({ ok: false, error: 'Failed to load pricing' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try { await requirePermission('settings.manage'); } catch { return NextResponse.json({ ok: false }, { status: 403 }); }

  try {
    await ensureSpecialPricingTable();
    const data = GeneralSchema.parse(await req.json());

    // Apply the minimums via raw SQL (they live outside the Prisma model)
    const prismaData: Record<string, number> = {};
    for (const field of PRICING_FIELDS) {
      prismaData[field] = data[field];
    }
    const { minImmediatePrice, minScheduledPrice, ...core } = prismaData;

    await prisma.settings.upsert({
      where: { id: 1 },
      update: core,
      create: {
        ...core,
        brandName: process.env.BRAND_NAME || '944 Trafik',
        contactEmail: process.env.CONTACT_EMAIL || 'trafik@944.dk',
        contactPhone: process.env.CONTACT_PHONE || '26444944',
        addressCity: process.env.ADDRESS_CITY || 'Frederikssund',
        workStart: '06:00',
        workEnd: '18:00',
        discountPercentage: 0,
        maxDiscountAmount: 0,
        scheduledCancellationFee1: 0,
        scheduledCancellationFee2: 25,
        scheduledCancellationFee3: 50,
        immediateCancellationFee: 50,
        minScheduledLeadMinutes: 60
      }
    });

    await prisma.$executeRawUnsafe(
      'UPDATE `Settings` SET `minImmediatePrice` = ?, `minScheduledPrice` = ? WHERE `id` = 1',
      minImmediatePrice,
      minScheduledPrice
    );

    return NextResponse.json({ ok: true, general: { ...core, minImmediatePrice, minScheduledPrice } });
  } catch (error: any) {
    console.error('[admin/pricing][POST] failed:', error?.message || error);
    if (error?.name === 'ZodError') {
      return NextResponse.json({ ok: false, error: 'Validation failed', issues: error.issues }, { status: 400 });
    }
    return NextResponse.json({ ok: false, error: 'Failed to save pricing' }, { status: 500 });
  }
}
