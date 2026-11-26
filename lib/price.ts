import { prisma } from '@/lib/db';
import { CacheManager } from '@/lib/cache';
import Holidays from 'date-holidays';

type PriceOptions = {
  isScheduled?: boolean;
  enforceMinimum?: boolean;
};

function normalizeMinimumDkk(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

// Time/date in Europe/Copenhagen (independent of the server timezone)
function copenhagenParts(at: Date) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Copenhagen',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short'
  }).formatToParts(at);
}

function partValue(parts: Intl.DateTimeFormatPart[], type: string): string {
  return parts.find((p) => p.type === type)?.value || '';
}

// ---------------------------------------------------------------------------
// Special surge pricing (SpecialPricing table)
// ---------------------------------------------------------------------------
type SpecialPricingRow = {
  id: number;
  date: string | Date;
  fromTime: string;
  endDate?: string | Date | null;
  toTime: string;
  basePrice: number;
  perKm: number;
  perMin: number;
  note?: string | null;
};

function ymdOf(value: string | Date): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function stampOf(ymd: string, hhmm: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd) || !/^\d{2}:\d{2}$/.test(hhmm)) return NaN;
  return Number(`${ymd.replace(/-/g, '')}${hhmm.replace(':', '')}`);
}

// In-memory minute-bucket cache so bookings in the same minute hit one DB query
const specialPricingCache = new Map<string, { expires: number; row: SpecialPricingRow | null }>();

function specialPricingCacheKey(at: Date): string {
  const parts = copenhagenParts(at);
  return `${partValue(parts, 'year')}-${partValue(parts, 'month')}-${partValue(parts, 'day')}T${partValue(parts, 'hour')}:${partValue(parts, 'minute')}`;
}

export async function getSpecialPricing(at: Date): Promise<SpecialPricingRow | null> {
  const key = specialPricingCacheKey(at);
  const cached = specialPricingCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.row;

  const parts = copenhagenParts(at);
  const ymd = `${partValue(parts, 'year')}-${partValue(parts, 'month')}-${partValue(parts, 'day')}`;
  const hhmm = `${partValue(parts, 'hour')}:${partValue(parts, 'minute')}`;
  const nowStamp = stampOf(ymd, hhmm);

  let rows: SpecialPricingRow[] = [];
  try {
    // A period can span midnight: its end date may be later than its start date
    rows = await prisma.specialPricing.findMany({
      where: {
        OR: [
          { date: new Date(`${ymd}T00:00:00.000Z`) },
          { endDate: { gte: new Date(`${ymd}T00:00:00.000Z`) } }
        ]
      }
    });
  } catch {
    rows = [];
  }

  const row =
    rows.find((r) => {
      const startYmd = ymdOf(r.date);
      const endYmd = r.endDate ? ymdOf(r.endDate) : startYmd;
      const start = stampOf(startYmd, r.fromTime);
      const end = stampOf(endYmd, r.toTime);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
      return start <= nowStamp && nowStamp < end;
    }) || null;

  if (specialPricingCache.size > 1000) specialPricingCache.clear();
  specialPricingCache.set(key, { expires: Date.now() + 60 * 1000, row });
  return row;
}

function isNightOrHoliday(at: Date): boolean {
  const parts = copenhagenParts(at);
  const hour = Number(partValue(parts, 'hour')) || 0;
  const weekday = partValue(parts, 'weekday');

  // Night window: 18:00 - 05:59
  if (hour < 6 || hour >= 18) {
    return true;
  }

  // Weekend (Saturday/Sunday in Copenhagen local time)
  if (weekday === 'Sun' || weekday === 'Sat') {
    return true;
  }

  // Danish public holidays (compared on the Copenhagen-local date)
  const year = Number(partValue(parts, 'year'));
  const ymd = `${partValue(parts, 'year')}-${partValue(parts, 'month')}-${partValue(parts, 'day')}`;
  if (Number.isFinite(year)) {
    const hd = new Holidays('DK');
    const holidays = hd.getHolidays(year);
    if (holidays.some((h: any) => h.date.slice(0, 10) === ymd)) {
      return true;
    }
  }

  // Fallback to environment variable for custom holidays
  const list = (process.env.HOLIDAYS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.includes(ymd);
}

export async function computeBase(distanceKm:number, durationMin:number, at: Date){
  // اقرأ من Settings إن وُجد، وإلا استخدم القيم الافتراضية
  const settings = await prisma.settings.findUnique({ where: { id: 1 } }).catch(()=>null);

  // أسعار ذروة خاصة (SpecialPricing) — لها الأولوية على التعرفة الليلية/النهارية
  const special = await getSpecialPricing(at);
  if (special) {
    if (!Number.isFinite(distanceKm) || distanceKm < 0) distanceKm = 0;
    if (!Number.isFinite(durationMin) || durationMin < 0) durationMin = 0;
    const start = Number(special.basePrice) || 0;
    const perKm = Number(special.perKm) || 0;
    const perMin = Number(special.perMin) || 0;
    const price = Math.max(0, start + perKm * distanceKm + perMin * durationMin);
    console.log('[PRICE] special pricing applied:', { start, perKm, perMin, price: Math.round(price) });
    return Math.round(price);
  }

  const nightOrHoliday = isNightOrHoliday(at);

  const dayBase = settings?.dayBase ?? 40;
  const dayKm   = settings?.dayPerKm ?? 12.75;
  const dayMin  = settings?.dayPerMin ?? 5.75;
  const ngBase  = settings?.nightBase ?? 60;
  const ngKm    = settings?.nightPerKm ?? 16;
  const ngMin   = settings?.nightPerMin ?? 7;

  const start  = nightOrHoliday ? ngBase : dayBase;
  const perKm  = nightOrHoliday ? ngKm   : dayKm;
  const perMin = nightOrHoliday ? ngMin  : dayMin;

  if (!Number.isFinite(distanceKm) || distanceKm < 0) distanceKm = 0;
  if (!Number.isFinite(durationMin) || durationMin < 0) durationMin = 0;
  const price = Math.max(0, start + perKm * distanceKm + perMin * durationMin);
  return Math.round(price);
}

export async function computePrice(
  distanceKm:number,
  durationMin:number,
  at: Date,
  vehicleTypeId?: number,
  options?: PriceOptions
){
  const isScheduled = Boolean(options?.isScheduled);
  const enforceMinimum = options?.enforceMinimum !== false;

  // Rate bucket — the price cache must NOT mix different rate periods.
  // لصفوف surge: يضم المفتاح معاملات الصف الفعلية (basePrice/perKm/perMin)
  // حتى لا يعيد كاش صف قديم سعره لصف surge مختلف خلال نفس فترة الصلاحية.
  const special = await getSpecialPricing(at);
  const rateBucket = special
    ? `surge:${Number(special.basePrice) || 0}:${Number(special.perKm) || 0}:${Number(special.perMin) || 0}`
    : isNightOrHoliday(at) ? 'night' : 'day';

  // Check cache first
  if (vehicleTypeId) {
    const cachedPrice = CacheManager.getPriceCache(distanceKm, durationMin, vehicleTypeId, isScheduled, rateBucket);
    if (cachedPrice !== null) {
      return cachedPrice;
    }
  }

  const base = await computeBase(distanceKm, durationMin, at);
  if (!vehicleTypeId) {
    if (!enforceMinimum || isScheduled) return base;
    const settings = await prisma.settings.findUnique({ where: { id: 1 } });
    const minImmediatePrice = normalizeMinimumDkk((settings as any)?.minImmediatePrice);
    return Math.max(base, minImmediatePrice);
  }

  const vt = await prisma.vehicleType.findUnique({ where: { id: vehicleTypeId }, select: { active: true, multiplier: true } });
  if (!vt || !vt.active) throw new Error('Vehicle type not available');

  const mul = Number(vt.multiplier || 1);
  let finalPrice = Math.round(base * (mul > 0 ? mul : 1));

  // Apply global discount
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  let discountAmount = 0;
  if (settings && settings.discountPercentage > 0) {
    discountAmount = Math.min(
      finalPrice * (settings.discountPercentage / 100),
      settings.maxDiscountAmount || 0
    );
    finalPrice = Math.round(finalPrice - discountAmount);
  }

  if (enforceMinimum && !isScheduled) {
    const minImmediatePrice = normalizeMinimumDkk((settings as any)?.minImmediatePrice);
    finalPrice = Math.max(finalPrice, minImmediatePrice);
  }

  // Cache the result
  CacheManager.setPriceCache(distanceKm, durationMin, vehicleTypeId, finalPrice, isScheduled, rateBucket);

  return finalPrice;
}

export async function computePriceWithDetails(
  distanceKm:number,
  durationMin:number,
  at: Date,
  vehicleTypeId?: number,
  options?: PriceOptions
){
  const isScheduled = Boolean(options?.isScheduled);
  const enforceMinimum = options?.enforceMinimum !== false;

  const base = await computeBase(distanceKm, durationMin, at);
  if (!vehicleTypeId) {
    const settings = await prisma.settings.findUnique({ where: { id: 1 } });
    const minImmediatePrice = enforceMinimum && !isScheduled
      ? normalizeMinimumDkk((settings as any)?.minImmediatePrice)
      : 0;
    const finalPrice = enforceMinimum && !isScheduled ? Math.max(base, minImmediatePrice) : base;
    return { originalPrice: base, finalPrice, discountAmount: 0 };
  }

  const vt = await prisma.vehicleType.findUnique({ where: { id: vehicleTypeId }, select: { active: true, multiplier: true } });
  if (!vt || !vt.active) throw new Error('Vehicle type not available');

  const mul = Number(vt.multiplier || 1);
  const priceAfterMultiplier = Math.round(base * (mul > 0 ? mul : 1));

  // Apply global discount
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  let discountAmount = 0;
  if (settings && settings.discountPercentage > 0) {
    discountAmount = Math.min(
      priceAfterMultiplier * (settings.discountPercentage / 100),
      settings.maxDiscountAmount || 0
    );
  }

  let finalPrice = Math.round(priceAfterMultiplier - discountAmount);
  if (enforceMinimum && !isScheduled) {
    const minImmediatePrice = normalizeMinimumDkk((settings as any)?.minImmediatePrice);
    finalPrice = Math.max(finalPrice, minImmediatePrice);
  }

  return {
    originalPrice: priceAfterMultiplier,
    finalPrice,
    discountAmount
  };
}

export async function getSettingsForAdmin(){
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  return settings;
}
