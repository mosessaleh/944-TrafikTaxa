import { Suspense } from 'react';
import { requirePermission } from '@/lib/auth';
import AdminPartnerRequestsClient from '@/components/AdminPartnerRequestsClient';

export default async function AdminPartnerRequestsPage() {
  await requirePermission('partners.read');

  return (
    <Suspense fallback={<div className="text-center py-8">Loading requests...</div>}>
      <AdminPartnerRequestsClient />
    </Suspense>
  );
}
