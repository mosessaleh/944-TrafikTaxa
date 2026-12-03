import { cookies } from 'next/headers';
import type { SiteLang } from './site-dictionary';

export function getSiteLocale(): SiteLang {
  const c = cookies().get('lang')?.value;
  return c === 'en' ? 'en' : 'dk';
}
