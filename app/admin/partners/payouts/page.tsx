import { Suspense } from 'react';
import { requirePermission } from '@/lib/auth';
import AdminPartnerPayoutsClient from '@/components/AdminPartnerPayoutsClient';

export default async function AdminPartnerPayoutsPage() {
  await requirePermission('partners.manage');

  return (
    <Suspense fallback={<div className="text-center py-8">Loading payouts...</div>}>
      <AdminPartnerPayoutsClient />
    </Suspense>
  );
}
