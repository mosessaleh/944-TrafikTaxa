import Link from 'next/link';
import { prisma } from '@/lib/db';
import { getSiteLocale } from '@/lib/site-locale';
import { makeT } from '@/lib/site-dictionary';
import { Mail, MapPin, Phone } from 'lucide-react';

export default async function SiteFooter() {
  const settings = await prisma.settings.findFirst().catch(() => null);

  const lang = getSiteLocale();
  const t = makeT(lang);

  const brandName = settings?.brandName || '944 Taxi';
  const city = settings?.addressCity || 'Frederikssund';
  const phone = settings?.contactPhone || '22264449';
  const email = settings?.contactEmail || 'trafik@944.dk';
  const start = settings?.workStart || '06:00';
  const end = settings?.workEnd || '18:00';

  const links = [
    { href: '/', label: t('footer.linkHome') },
    { href: '/book', label: t('footer.linkBook') },
    { href: '/pricing', label: t('footer.linkPricing') },
    { href: '/faq', label: t('footer.linkFaq') },
    { href: '/contact', label: t('footer.linkContact') },
    { href: '/terms', label: t('footer.linkTerms') },
    { href: '/privacy', label: t('footer.linkPrivacy') },
  ];

  return (
    <footer className="bg-slate-950 text-slate-300">
      <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6 lg:px-8">
        <div className="grid gap-10 md:grid-cols-3">
          <div className="grid content-start gap-3">
            <p className="text-lg font-extrabold text-white">{brandName}</p>
            <p className="max-w-xs text-sm text-slate-400">{t('footer.tagline', { city })}</p>
          </div>

          <nav aria-label={t('footer.explore')}>
            <p className="mb-4 text-sm font-bold uppercase tracking-widest text-slate-500">
              {t('footer.explore')}
            </p>
            <ul className="grid grid-cols-2 gap-2 text-sm">
              {links.map((l) => (
                <li key={l.href}>
                  <Link
                    href={l.href}
                    className="text-slate-400 transition-colors hover:text-amber-300"
                  >
                    {l.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>

          <div className="grid content-start gap-4">
            <p className="text-sm font-bold uppercase tracking-widest text-slate-500">
              {t('footer.contact')}
            </p>
            <a
              href={`tel:${phone}`}
              className="flex items-center gap-3 text-sm text-slate-400 transition-colors hover:text-amber-300"
            >
              <Phone className="h-4 w-4 text-amber-400" />
              {phone}
            </a>
            <a
              href={`mailto:${email}`}
              className="flex items-center gap-3 text-sm text-slate-400 transition-colors hover:text-amber-300"
            >
              <Mail className="h-4 w-4 text-amber-400" />
              {email}
            </a>
            <p className="flex items-center gap-3 text-sm text-slate-400">
              <MapPin className="h-4 w-4 text-amber-400" />
              {city}, {t('common.denmark')}
            </p>
            <p className="text-xs text-slate-500">{t('footer.officeHours', { start, end })}</p>
          </div>
        </div>

        <div className="mt-12 border-t border-white/10 pt-6 text-xs text-slate-500">
          © {new Date().getFullYear()} {brandName}. {t('footer.rights')}
        </div>
      </div>
    </footer>
  );
}
