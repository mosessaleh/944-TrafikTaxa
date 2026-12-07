import { Suspense } from 'react';
import { requirePermission } from '@/lib/auth';
import AdminDispatchClient from '@/components/AdminDispatchClient';

export default async function AdminDispatchPage() {
  await requirePermission('dispatch.manage');

  return (
    <Suspense fallback={<div className="text-center py-8">Loading dispatch monitor...</div>}>
      <AdminDispatchClient />
    </Suspense>
  );
}
