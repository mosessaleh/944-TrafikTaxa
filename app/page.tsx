import Link from 'next/link';
import { prisma } from '@/lib/db';
import { formatCurrency } from '@/lib/utils';
import { getSiteLocale } from '@/lib/site-locale';
import { makeT } from '@/lib/site-dictionary';
import Reveal from '@/components/Reveal';
import WhatsAppQR from '@/components/whatsapp-qr';
import {
  ArrowRight,
  BadgeCheck,
  Car,
  Clock,
  CreditCard,
  Mail,
  MapPin,
  Navigation,
  Newspaper,
  Phone,
  ShieldCheck,
  Users,
} from 'lucide-react';

export const dynamic = 'force-dynamic';

async function getHomeData() {
  const [settings, vehicleTypes, news] = await Promise.all([
    prisma.settings.findFirst(),
    prisma.vehicleType.findMany({
      where: { active: true },
      orderBy: { id: 'asc' },
    }),
    prisma.companyNews.findMany({
      where: { status: 'ACTIVE' },
      orderBy: [{ sortOrder: 'asc' }, { publishedAt: 'desc' }],
      take: 3,
    }),
  ]);

  return { settings, vehicleTypes, news };
}

export default async function Home() {
  const { settings, vehicleTypes, news } = await getHomeData();

  if (!settings) return null;

  const lang = getSiteLocale();
  const t = makeT(lang);
  const dateLocale = lang === 'en' ? 'en-GB' : 'da-DK';

  const dayBase = Number(settings.dayBase);

  const brandName = settings.brandName || '944 Taxi';
  const city = settings.addressCity || 'Frederikssund';
  const phone = settings.contactPhone || '22264449';
  const email = settings.contactEmail || 'trafik@944.dk';

  const marqueeItems = [
    `${city}`,
    t('home.m247'),
    t('home.mFrom', { price: formatCurrency(dayBase) }),
    t('home.mLicensed'),
    t('home.mSecure'),
    t('home.mCall', { phone }),
  ];

  const steps = [
    {
      icon: MapPin,
      title: t('home.step1Title'),
      desc: t('home.step1Desc'),
    },
    {
      icon: Navigation,
      title: t('home.step2Title'),
      desc: t('home.step2Desc'),
    },
    {
      icon: CreditCard,
      title: t('home.step3Title'),
      desc: t('home.step3Desc'),
    },
  ];

  const features = [
    {
      icon: BadgeCheck,
      title: t('home.feat1Title'),
      desc: t('home.feat1Desc'),
      color: 'text-emerald-400',
    },
    {
      icon: ShieldCheck,
      title: t('home.feat2Title'),
      desc: t('home.feat2Desc'),
      color: 'text-sky-400',
    },
    {
      icon: Clock,
      title: t('home.feat3Title'),
      desc: t('home.feat3Desc', { start: settings.workStart, end: settings.workEnd }),
      color: 'text-amber-400',
    },
  ];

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
          className="pointer-events-none absolute -top-32 left-1/4 h-96 w-96 rounded-full bg-amber-400/15 blur-3xl animate-float-slow"
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute -right-24 bottom-0 h-96 w-96 rounded-full bg-sky-500/15 blur-3xl animate-float-slower"
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute -bottom-16 -left-16 h-80 w-80 rounded-full bg-violet-600/15 blur-3xl"
          aria-hidden="true"
        />

        <div className="relative mx-auto grid max-w-6xl gap-12 px-4 py-16 sm:px-6 md:grid-cols-2 md:items-center md:py-24 lg:px-8 lg:py-32">
          <div className="grid gap-7 animate-fade-up">
            <div className="inline-flex items-center gap-2 self-start rounded-full border border-white/15 bg-white/5 px-4 py-1.5 text-sm font-medium text-amber-300 backdrop-blur">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-400" />
              </span>
              {brandName} · {city}
            </div>

            <h1 className="text-5xl font-black leading-[0.98] tracking-tight sm:text-6xl lg:text-7xl">
              {t('home.heroTitleA')}
              <br />
              <span className="bg-gradient-to-r from-amber-300 via-yellow-300 to-orange-400 bg-clip-text text-transparent">
                {t('home.heroTitleB')}
              </span>
            </h1>

            <p className="max-w-md text-base leading-relaxed text-slate-300 md:text-lg">
              {t('home.heroSub', { city })}
            </p>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <Link
                href="/book"
                className="group inline-flex items-center justify-center gap-2 rounded-2xl bg-amber-400 px-8 py-4 text-base font-bold text-slate-950 shadow-xl shadow-amber-400/25 transition-all duration-300 hover:-translate-y-0.5 hover:bg-amber-300 hover:shadow-2xl hover:shadow-amber-400/40"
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

            <p className="text-sm text-slate-400">
              <span className="font-semibold text-amber-300">{formatCurrency(dayBase)}</span>{' '}
              {t('home.startingFare')}
            </p>
          </div>

          <div className="animate-fade-up" style={{ animationDelay: '0.15s' }}>
            <div className="relative mx-auto max-w-sm">
              <div
                className="pointer-events-none absolute -inset-4 rounded-[2rem] bg-gradient-to-br from-emerald-400/25 to-teal-500/20 blur-2xl"
                aria-hidden="true"
              />
              <div className="relative rounded-3xl border border-white/10 bg-white/5 p-6 text-center shadow-2xl backdrop-blur-xl md:p-8">
                <div className="mb-6 flex items-center justify-center gap-3">
                  <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#25D366]/15 text-[#25D366]">
                    <WhatsAppIcon className="h-6 w-6" />
                  </span>
                  <div className="text-left">
                    <p className="text-base font-bold text-white">{t('home.waTitle')}</p>
                    <p className="text-xs text-slate-400">{t('home.waSub')}</p>
                  </div>
                </div>

                <div className="mx-auto w-fit rounded-2xl bg-white p-3 shadow-lg">
                  <WhatsAppQR value="https://wa.me/4522264449" size={168} />
                </div>

                <p className="mt-4 text-sm text-slate-300">{t('home.waDesc')}</p>

                <a
                  href="https://wa.me/4522264449"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-5 flex items-center justify-center gap-2 rounded-2xl bg-[#25D366] px-6 py-3.5 text-sm font-bold text-white shadow-lg shadow-[#25D366]/25 transition-all duration-300 hover:-translate-y-0.5 hover:bg-[#1ebe5d]"
                >
                  <WhatsAppIcon className="h-5 w-5" />
                  {t('home.waOpen')}
                </a>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ============ Marquee ============ */}
      <div className="breakout overflow-hidden border-y border-white/10 bg-amber-400 py-3 text-slate-950">
        <div className="marquee-track">
          {[0, 1].map((copy) => (
            <div key={copy} className="flex shrink-0 items-center">
              {marqueeItems.map((item, i) => (
                <span
                  key={`${copy}-${i}`}
                  className="flex items-center gap-6 px-6 text-sm font-bold uppercase tracking-wide"
                >
                  {item}
                  <span className="text-slate-950/40">•</span>
                </span>
              ))}
            </div>
          ))}
        </div>
      </div>

      {/* ============ How it works ============ */}
      <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24 lg:px-8" aria-labelledby="how-heading">
        <Reveal className="mb-12 max-w-2xl md:mb-16">
          <p className="mb-3 text-sm font-bold uppercase tracking-widest text-amber-500">
            {t('home.howEyebrow')}
          </p>
          <h2
            id="how-heading"
            className="text-3xl font-black tracking-tight text-slate-900 md:text-5xl"
          >
            {t('home.howTitle')}
          </h2>
        </Reveal>

        <div className="grid gap-6 md:grid-cols-3">
          {steps.map((s, i) => {
            const Icon = s.icon;
            return (
              <Reveal key={s.title} delay={i * 90}>
                <article className="relative h-full overflow-hidden rounded-3xl border border-slate-200 bg-white p-8 shadow-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-xl">
                  <span className="pointer-events-none absolute -right-3 -top-6 text-8xl font-black text-slate-100">
                    0{i + 1}
                  </span>
                  <div className="relative">
                    <div className="mb-6 inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-950 text-amber-400">
                      <Icon className="h-7 w-7" />
                    </div>
                    <h3 className="text-xl font-bold text-slate-900">{s.title}</h3>
                    <p className="mt-3 text-sm leading-relaxed text-slate-600">{s.desc}</p>
                  </div>
                </article>
              </Reveal>
            );
          })}
        </div>
      </section>

      {/* ============ Features ============ */}
      <section className="border-y border-slate-200 bg-slate-50" aria-labelledby="features-heading">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24 lg:px-8">
          <Reveal className="mb-12 max-w-2xl md:mb-16">
            <p className="mb-3 text-sm font-bold uppercase tracking-widest text-amber-500">
              {t('home.whyEyebrow', { brand: brandName })}
            </p>
            <h2
              id="features-heading"
              className="text-3xl font-black tracking-tight text-slate-900 md:text-5xl"
            >
              {t('home.whyTitle')}
            </h2>
          </Reveal>

          <div className="grid gap-6 md:grid-cols-3">
            {features.map((f, i) => {
              const Icon = f.icon;
              return (
                <Reveal key={f.title} delay={i * 90}>
                  <article className="group h-full rounded-3xl border border-slate-200 bg-white p-8 shadow-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-xl">
                    <div className="mb-6 inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 transition-transform duration-300 group-hover:scale-110">
                      <Icon className={`h-7 w-7 ${f.color}`} />
                    </div>
                    <h3 className="text-xl font-bold text-slate-900">{f.title}</h3>
                    <p className="mt-3 text-sm leading-relaxed text-slate-600">{f.desc}</p>
                  </article>
                </Reveal>
              );
            })}
          </div>
        </div>
      </section>

      {/* ============ Vehicle types ============ */}
      {vehicleTypes.length > 0 && (
        <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24 lg:px-8" aria-labelledby="vehicles-heading">
          <Reveal className="mb-12 flex flex-col items-start justify-between gap-4 md:mb-16 md:flex-row md:items-end">
            <div className="max-w-2xl">
              <p className="mb-3 text-sm font-bold uppercase tracking-widest text-amber-500">
                {t('home.fleetEyebrow')}
              </p>
              <h2
                id="vehicles-heading"
                className="text-3xl font-black tracking-tight text-slate-900 md:text-5xl"
              >
                {t('home.fleetTitle')}
              </h2>
            </div>
            <Link
              href="/book"
              className="inline-flex items-center gap-2 text-sm font-bold text-slate-900 underline-offset-4 hover:underline"
            >
              {t('home.fleetCta')}
              <ArrowRight className="h-4 w-4" />
            </Link>
          </Reveal>

          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {vehicleTypes.map((v: any, i: number) => {
              const capacity = Number(v.capacity) || 4;
              const Icon = capacity >= 6 ? Users : Car;
              return (
                <Reveal key={v.id} delay={i * 70}>
                  <article
                    className={`group relative overflow-hidden rounded-3xl bg-gradient-to-br ${
                      vehicleGradients[i % vehicleGradients.length]
                    } p-7 text-white shadow-lg transition-all duration-300 hover:-translate-y-1 hover:shadow-2xl`}
                  >
                    <div className="absolute -right-8 -top-8 h-32 w-32 rounded-full bg-white/10 blur-2xl" />
                    <div className="mb-5 inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-white/20 backdrop-blur">
                      <Icon className="h-6 w-6" />
                    </div>
                    <h3 className="text-xl font-bold">{v.title}</h3>
                    <p className="mt-1 text-sm text-white/80">
                      {t('common.upToPassengers', { n: capacity })}
                    </p>
                    {v.note ? <p className="mt-2 text-xs text-white/70">{v.note}</p> : null}
                  </article>
                </Reveal>
              );
            })}
          </div>
        </section>
      )}

      {/* ============ News ============ */}
      {news.length > 0 && (
        <section className="border-t border-slate-200 bg-slate-50" aria-labelledby="news-heading">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 md:py-24 lg:px-8">
            <Reveal className="mb-12 max-w-2xl md:mb-16">
              <p className="mb-3 text-sm font-bold uppercase tracking-widest text-amber-500">
                {t('home.newsEyebrow')}
              </p>
              <h2
                id="news-heading"
                className="text-3xl font-black tracking-tight text-slate-900 md:text-5xl"
              >
                {t('home.newsTitle')}
              </h2>
            </Reveal>

            <div className="grid gap-5 md:grid-cols-3">
              {news.map((n: any, i: number) => (
                <Reveal key={n.id} delay={i * 70}>
                  <article className="flex h-full flex-col rounded-3xl border border-slate-200 bg-white p-7 shadow-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-xl">
                    <div className="mb-4 flex items-center gap-2 text-xs font-medium text-amber-600">
                      <Newspaper className="h-4 w-4" />
                      {new Intl.DateTimeFormat(dateLocale, {
                        day: '2-digit',
                        month: 'short',
                        year: 'numeric',
                      }).format(new Date(n.publishedAt))}
                    </div>
                    <h3 className="text-lg font-bold text-slate-900">{n.title}</h3>
                    <p className="mt-2 line-clamp-4 text-sm leading-relaxed text-slate-600">
                      {n.body}
                    </p>
                  </article>
                </Reveal>
              ))}
            </div>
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

        <div className="relative mx-auto grid max-w-6xl gap-10 px-4 py-16 sm:px-6 md:grid-cols-2 md:items-center md:py-24 lg:px-8">
          <div className="grid gap-6">
            <p className="text-sm font-bold uppercase tracking-widest text-amber-300">
              {t('home.ctaEyebrow')}
            </p>
            <h2 className="text-4xl font-black leading-tight tracking-tight md:text-5xl">
              {t('home.ctaTitle')}
            </h2>
            <div className="flex flex-col gap-3 sm:flex-row">
              <Link
                href="/book"
                className="group inline-flex items-center justify-center gap-2 rounded-2xl bg-amber-400 px-8 py-4 text-base font-bold text-slate-950 shadow-xl shadow-amber-400/25 transition-all duration-300 hover:-translate-y-0.5 hover:bg-amber-300"
              >
                {t('common.bookNow')}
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

          <ul className="grid gap-3">
            <ContactRow icon={Phone} href={`tel:${phone}`} label={t('home.callUs')} value={phone} />
            <ContactRow icon={Mail} href={`mailto:${email}`} label={t('home.email')} value={email} />
            <ContactRow icon={MapPin} label={t('home.location')} value={`${city}, ${t('common.denmark')}`} />
            <ContactRow
              icon={Clock}
              label={t('home.hours')}
              value={t('home.hoursValue', { start: settings.workStart, end: settings.workEnd })}
            />
          </ul>
        </div>
      </section>
    </div>
  );
}

function ContactRow({
  icon: Icon,
  href,
  label,
  value,
}: {
  icon: any;
  href?: string;
  label: string;
  value: string;
}) {
  const content = (
    <>
      <span className="rounded-xl bg-white/10 p-2.5 text-amber-300">
        <Icon className="h-5 w-5" />
      </span>
      <span className="flex flex-col">
        <span className="text-xs text-slate-400">{label}</span>
        <span className="font-semibold">{value}</span>
      </span>
    </>
  );
  const className =
    'flex items-center gap-3 rounded-2xl border border-white/10 bg-white/5 px-4 py-3 backdrop-blur transition-colors hover:bg-white/10';
  return href ? (
    <li>
      <a href={href} className={className}>
        {content}
      </a>
    </li>
  ) : (
    <li className={className}>{content}</li>
  );
}

function WhatsAppIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" />
    </svg>
  );
}
