import AdminPricingClient from '@/components/admin-pricing-client';
import { requirePermission } from '@/lib/auth';

export default async function AdminPricingPage() {
  await requirePermission('settings.read');
  return <AdminPricingClient />;
}
