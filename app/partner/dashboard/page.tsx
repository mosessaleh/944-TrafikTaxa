import { redirect } from 'next/navigation';
import { getUserFromCookie } from '@/lib/auth';
import { prisma } from '@/lib/db';
import PartnerDashboardClient from '@/components/partner-dashboard-client';

export default async function PartnerDashboard() {
  const user = await getUserFromCookie();

  if (!user || user.type !== 'partner') {
    redirect('/login');
  }

  const settings = await prisma.settings.findFirst().catch(() => null);

  return <PartnerDashboardClient partner={user as any} company={settings as any} />;
}
