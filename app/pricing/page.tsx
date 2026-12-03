import Link from 'next/link';
import { prisma } from '@/lib/db';
import { formatCurrency } from '@/lib/utils';
import { getSiteLocale } from '@/lib/site-locale';
import { makeT } from '@/lib/site-dictionary';
import type { Metadata } from 'next';
import Reveal from '@/components/Reveal';
import {
  ArrowRight,
  CalendarClock,
  Car,
  Moon,
  Phone,
  Sparkles,
  Sun,
  Users,
} from 'lucide-react';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Taxi Pricing | 944 Taxi',
  description:
    'Transparent 944 Taxi fares based on distance, time and vehicle type. See our day and night rates before you book.',
  openGraph: {
    title: 'Taxi Pricing | 944 Taxi',
    description:
      'Transparent 944 Taxi fares based on distance, time and vehicle type. See our day and night rates before you book.',
    images: [{ url: '/logo944Taxi.png' }],
  },
};

const EXAMPLE_KM = 10;
const EXAMPLE_MIN = 12;

async function getData() {
  const settings = await prisma.settings.findFirst();
  const vehicles = await prisma.vehicleType.findMany({
    where: { active: true },
    orderBy: { id: 'asc' },
  });

  const today = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Copenhagen',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const ymd = `${today.find((p) => p.type === 'year')?.value}-${today.find((p) => p.type === 'month')?.value}-${today.find((p) => p.type === 'day')?.value}`;
  const fetched = await prisma.specialPricing
    .findMany({
      where: {
        OR: [
          { endDate: { gte: new Date(`${ymd}T00:00:00.000Z`) } },
          { endDate: null, date: { gte: new Date(`${ymd}T00:00:00.000Z`) } },
        ],
      },
      orderBy: [{ date: 'asc' }, { fromTime: 'asc' }],
      take: 20,
    })
    .catch(() => []);

  const stampOf = (ymdStr: string, hhmm: string) =>
    Number(`${ymdStr.replace(/-/g, '')}${hhmm.replace(':', '')}`);
  const nowParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Copenhagen',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const nowStamp = stampOf(
    ymd,
    `${nowParts.find((p) => p.type === 'hour')?.value || '00'}:${nowParts.find((p) => p.type === 'minute')?.value || '00'}`
  );
  const specials = (fetched as any[]).filter((r) => {
    const endYmd = r.endDate ? new Date(r.endDate).toISOString().slice(0, 10) : ymd;
    const end = stampOf(endYmd, r.toTime);
    return Number.isFinite(end) && end > nowStamp;
  });

  return { settings, vehicles, specials };
}

export default async function PricingPage() {
  const { settings, vehicles, specials } = await getData();

  if (!settings) {
    return <div className="py-20 text-center text-slate-500">Settings not found</div>;
  }

  const brandName = settings.brandName || '944 Taxi';
  const city = settings.addressCity || 'Frederikssund';
  const phone = settings.contactPhone || '22264449';

  const lang = getSiteLocale();
  const t = makeT(lang);
  const dateLocale = lang === 'en' ? 'en-GB' : 'da-DK';

  const dayBase = Number(settings.dayBase);
  const dayPerKm = Number(settings.dayPerKm);
  const dayPerMin = Number(settings.dayPerMin);
  const nightBase = Number(settings.nightBase);
  const nightPerKm = Number(settings.nightPerKm);
  const nightPerMin = Number(settings.nightPerMin);

  const calculatePrice = (
    base: number,
    perKm: number,
    perMin: number,
    multiplier: number
  ) => Math.round((base + EXAMPLE_KM * perKm + EXAMPLE_MIN * perMin) * multiplier);

  const fmtSpecialDate = (iso: string | Date) =>
    new Intl.DateTimeFormat(dateLocale, {
      timeZone: 'Europe/Copenhagen',
      weekday: 'long',
      day: '2-digit',
      month: 'long',
    }).format(new Date(iso));

  const vehicleGradients = [
    'from-amber-400 to-orange-500',
    'from-sky-400 to-blue-600',
    'from-emerald-400 to-teal-600',
    'from-violet-500 to-indigo-600',
    'from-rose-400 to-pink-600',
    'from-cyan-400 to-sky-600',
  ];

  return (
    <div className="-mt-8">
      {/* ============ Hero ============ */}
      <section className="breakout relative overflow-hidden bg-slate-950 text-white">
        <div className="bg-grid-dark pointer-events-none absolute inset-0" aria-hidden="true" />
        <div
          className="pointer-events-none absolute -top-32 left-1/3 h-96 w-96 rounded-full bg-amber-400/15 blur-3xl animate-float-slow"
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute -right-24 bottom-0 h-80 w-80 rounded-full bg-sky-500/15 blur-3xl animate-float-slower"
          aria-hidden="true"
        />

        <div className="relative mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24 lg:px-8">
          <div className="max-w-2xl animate-fade-up">
            <div className="inline-flex items-center gap-2 self-start rounded-full border border-white/15 bg-white/5 px-4 py-1.5 text-sm font-medium text-amber-300 backdrop-blur">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-400" />
              </span>
              {brandName} · {city}
            </div>

            <h1 className="mt-6 text-4xl font-black leading-[1.05] tracking-tight sm:text-5xl lg:text-6xl">
              {t('pricing.heroTitleA')}
              <br />
              <span className="bg-gradient-to-r from-amber-300 via-yellow-300 to-orange-400 bg-clip-text text-transparent">
                {t('pricing.heroTitleB')}
              </span>
            </h1>

            <p className="mt-5 max-w-lg text-base leading-relaxed text-slate-300 md:text-lg">
              {t('pricing.heroSub')}
            </p>

            <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
              <Link
                href="/book"
                className="group inline-flex items-center justify-center gap-2 rounded-2xl bg-amber-400 px-8 py-4 text-base font-bold text-slate-950 shadow-xl shadow-amber-400/25 transition-all duration-300 hover:-translate-y-0.5 hover:bg-amber-300 hover:shadow-2xl"
              >
                {t('common.bookRide')}
                <ArrowRight className="h-5 w-5 transition-transform duration-300 group-hover:translate-x-1" />
              </Link>
              <a
                href={`tel:${phone}`}
                className="inline-flex items-center justify-center gap-2 rounded-2xl border border-white/15 bg-white/5 px-8 py-4 text-base font-semibold text-white backdrop-blur transition-all duration-300 hover:bg-white/10"
              >
                <Phone className="h-5 w-5" />
                {phone}
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* ============ Day & night rates ============ */}
      <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24 lg:px-8" aria-labelledby="rates-heading">
        <Reveal className="mb-12 max-w-2xl md:mb-16">
          <p className="mb-3 text-sm font-bold uppercase tracking-widest text-amber-500">
            {t('pricing.ratesEyebrow')}
          </p>
          <h2
            id="rates-heading"
            className="text-3xl font-black tracking-tight text-slate-900 md:text-5xl"
          >
            {t('pricing.ratesTitle')}
          </h2>
        </Reveal>

        <div className="grid gap-5 md:grid-cols-2">
          <Reveal>
            <article className="h-full overflow-hidden rounded-3xl border border-amber-200 bg-gradient-to-br from-amber-50 to-orange-50 shadow-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-xl">
              <div className="flex items-center justify-between border-b border-amber-200/70 px-8 py-6">
                <div className="flex items-center gap-3">
                  <div className="rounded-2xl bg-amber-500/15 p-3 text-amber-600">
                    <Sun className="h-6 w-6" />
                  </div>
                  <div>
                    <h3 className="text-xl font-bold text-slate-900">{t('pricing.dayRate')}</h3>
                    <p className="text-sm text-slate-500">{t('pricing.dayRange')}</p>
                  </div>
                </div>
                <p className="text-3xl font-black text-amber-600">
                  {formatCurrency(dayBase)}
                </p>
              </div>
              <div className="grid gap-3 px-8 py-6 text-sm">
                <RateRow label="{t('pricing.startingPrice')}" value={formatCurrency(dayBase)} />
                <RateRow label="{t('pricing.perKm')}" value={formatCurrency(dayPerKm)} />
                <RateRow label="{t('pricing.perMin')}" value={formatCurrency(dayPerMin)} />
              </div>
            </article>
          </Reveal>

          <Reveal delay={80}>
            <article className="h-full overflow-hidden rounded-3xl border border-indigo-200 bg-gradient-to-br from-indigo-50 to-violet-50 shadow-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-xl">
              <div className="flex items-center justify-between border-b border-indigo-200/70 px-8 py-6">
                <div className="flex items-center gap-3">
                  <div className="rounded-2xl bg-indigo-500/15 p-3 text-indigo-600">
                    <Moon className="h-6 w-6" />
                  </div>
                  <div>
                    <h3 className="text-xl font-bold text-slate-900">{t('pricing.nightRate')}</h3>
                    <p className="text-sm text-slate-500">{t('pricing.nightRange')}</p>
                  </div>
                </div>
                <p className="text-3xl font-black text-indigo-600">
                  {formatCurrency(nightBase)}
                </p>
              </div>
              <div className="grid gap-3 px-8 py-6 text-sm">
                <RateRow label="{t('pricing.startingPrice')}" value={formatCurrency(nightBase)} />
                <RateRow label="{t('pricing.perKm')}" value={formatCurrency(nightPerKm)} />
                <RateRow label="{t('pricing.perMin')}" value={formatCurrency(nightPerMin)} />
              </div>
            </article>
          </Reveal>
        </div>

        <Reveal className="mt-6">
          <p className="flex items-center gap-2 text-sm text-slate-500">
            <Sparkles className="h-4 w-4 text-amber-500" />
            {t('pricing.exampleNote', {
              km: EXAMPLE_KM,
              min: EXAMPLE_MIN,
              price: formatCurrency(calculatePrice(dayBase, dayPerKm, dayPerMin, 1)),
            })}
          </p>
        </Reveal>
      </section>

      {/* ============ Vehicle types ============ */}
      <section className="border-y border-slate-200 bg-slate-50" aria-labelledby="vehicles-heading">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24 lg:px-8">
          <Reveal className="mb-12 max-w-2xl md:mb-16">
            <p className="mb-3 text-sm font-bold uppercase tracking-widest text-amber-500">
              {t('pricing.vehiclesEyebrow')}
            </p>
            <h2
              id="vehicles-heading"
              className="text-3xl font-black tracking-tight text-slate-900 md:text-5xl"
            >
              {t('pricing.vehiclesTitle')}
            </h2>
            <p className="mt-3 text-slate-600">
              {t('pricing.vehiclesSub', { km: EXAMPLE_KM, min: EXAMPLE_MIN })}
            </p>
          </Reveal>

          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {vehicles.map((v: any, i: number) => {
              const capacity = Number(v.capacity) || 4;
              const multiplier = Number(v.multiplier) || 1;
              const Icon = capacity >= 6 ? Users : Car;
              const dayPrice = calculatePrice(dayBase, dayPerKm, dayPerMin, multiplier);
              const nightPrice = calculatePrice(nightBase, nightPerKm, nightPerMin, multiplier);
              return (
                <Reveal key={v.id} delay={i * 70}>
                  <article className="group h-full rounded-3xl border border-slate-200 bg-white p-7 shadow-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-xl">
                    <div className="mb-5 flex items-center justify-between">
                      <div
                        className={`inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br ${
                          vehicleGradients[i % vehicleGradients.length]
                        } text-white`}
                      >
                        <Icon className="h-6 w-6" />
                      </div>
                      <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-600">
                        {t('pricing.upToSeats', { n: capacity })}
                      </span>
                    </div>
                    <h3 className="text-lg font-bold text-slate-900">{v.title}</h3>
                    {v.note ? (
                      <p className="mt-1 text-xs text-slate-500">{v.note}</p>
                    ) : null}
                    <div className="mt-5 grid gap-2 text-sm">
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 text-slate-500">
                          <Sun className="h-4 w-4 text-amber-500" /> {t('pricing.day')}
                        </span>
                        <span className="font-bold text-slate-900">{formatCurrency(dayPrice)}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 text-slate-500">
                          <Moon className="h-4 w-4 text-indigo-500" /> {t('pricing.night')}
                        </span>
                        <span className="font-bold text-slate-900">
                          {formatCurrency(nightPrice)}
                        </span>
                      </div>
                    </div>
                  </article>
                </Reveal>
              );
            })}
          </div>
        </div>
      </section>

      {/* ============ Special periods ============ */}
      {specials.length > 0 && (
        <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24 lg:px-8" aria-labelledby="specials-heading">
          <Reveal className="mb-12 max-w-2xl md:mb-16">
            <p className="mb-3 text-sm font-bold uppercase tracking-widest text-amber-500">
              {t('pricing.specialsEyebrow')}
            </p>
            <h2
              id="specials-heading"
              className="text-3xl font-black tracking-tight text-slate-900 md:text-5xl"
            >
              {t('pricing.specialsTitle')}
            </h2>
            <p className="mt-3 text-slate-600">
              {t('pricing.specialsSub')}
            </p>
          </Reveal>

          <div className="mx-auto max-w-3xl space-y-4">
            {specials.map((sp: any, i: number) => {
              const endDiffers = sp.endDate && sp.endDate !== sp.date;
              return (
                <Reveal key={sp.id} delay={i * 60}>
                  <div className="rounded-3xl border border-rose-200 bg-gradient-to-r from-rose-500 to-orange-500 p-6 text-white shadow-lg">
                    <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <div className="flex items-center gap-2 text-lg font-bold">
                          <CalendarClock className="h-5 w-5" />
                          {fmtSpecialDate(sp.date)}
                          <span className="font-normal text-white/90"> · {sp.fromTime} – {sp.toTime}</span>
                        </div>
                        {endDiffers && (
                          <p className="mt-0.5 text-sm text-white/85">
                            {t('pricing.until')}{' '}
                            {new Intl.DateTimeFormat(dateLocale, {
                              timeZone: 'Europe/Copenhagen',
                              weekday: 'long',
                              day: '2-digit',
                              month: 'long',
                            }).format(new Date(sp.endDate))}
                          </p>
                        )}
                        {sp.note && <p className="mt-1 text-sm text-white/85">{sp.note}</p>}
                      </div>
                      <div className="flex gap-6 text-sm">
                        <div>
                          <div className="text-white/75">{t('pricing.start')}</div>
                          <div className="font-bold">{formatCurrency(sp.basePrice)}</div>
                        </div>
                        <div>
                          <div className="text-white/75">{t('pricing.perKmShort')}</div>
                          <div className="font-bold">{formatCurrency(sp.perKm)}</div>
                        </div>
                        <div>
                          <div className="text-white/75">{t('pricing.perMinShort')}</div>
                          <div className="font-bold">{formatCurrency(sp.perMin)}</div>
                        </div>
                      </div>
                    </div>
                  </div>
                </Reveal>
              );
            })}
          </div>
        </section>
      )}

      {/* ============ CTA ============ */}
      <section className="breakout relative overflow-hidden bg-slate-950 text-white">
        <div className="bg-grid-dark pointer-events-none absolute inset-0" aria-hidden="true" />
        <div
          className="pointer-events-none absolute -top-24 right-0 h-80 w-80 rounded-full bg-amber-400/15 blur-3xl animate-float-slow"
          aria-hidden="true"
        />
        <div className="relative mx-auto max-w-6xl px-4 py-16 text-center sm:px-6 md:py-24 lg:px-8">
          <h2 className="text-3xl font-black tracking-tight md:text-5xl">
            {t('pricing.ctaTitle')}
          </h2>
          <p className="mx-auto mt-4 max-w-xl text-slate-300">
            {t('pricing.ctaSub')}
          </p>
          <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
            <Link
              href="/book"
              className="group inline-flex items-center justify-center gap-2 rounded-2xl bg-amber-400 px-8 py-4 text-base font-bold text-slate-950 shadow-xl shadow-amber-400/25 transition-all duration-300 hover:-translate-y-0.5 hover:bg-amber-300"
            >
              {t('common.bookRide')}
              <ArrowRight className="h-5 w-5 transition-transform duration-300 group-hover:translate-x-1" />
            </Link>
            <a
              href={`tel:${phone}`}
              className="inline-flex items-center justify-center gap-2 rounded-2xl border border-white/15 bg-white/5 px-8 py-4 text-base font-semibold text-white backdrop-blur transition-all duration-300 hover:bg-white/10"
            >
              <Phone className="h-5 w-5" />
              {phone}
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}

function RateRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between rounded-xl border border-slate-200/70 bg-white/70 px-4 py-3">
      <span className="text-slate-600">{label}</span>
      <span className="font-bold text-slate-900">{value}</span>
    </div>
  );
}
