import { prisma } from '@/lib/db';

// Payment method keys supported by the WhatsApp booking flow.
export const WA_PAYMENT_METHOD_KEYS = ['meter', 'card', 'invoice', 'paypal', 'revolut'];

export type AvailablePaymentMethod = {
  key: string;
  title: string;
  description: string | null;
};

// Single source of truth for the payment methods shown to a customer.
// Mirrors the main site exactly: active methods from the PaymentMethod table,
// and invoice only when the user is allowed to pay by invoice.
export async function getAvailablePaymentMethodsForUser(
  userId?: number | null,
): Promise<AvailablePaymentMethod[]> {
  const methods = await (prisma as any).paymentMethod.findMany({
    where: { isActive: true },
    orderBy: { createdAt: 'asc' },
    select: { key: true, title: true, description: true },
  });

  let list: AvailablePaymentMethod[] = methods.filter((m: AvailablePaymentMethod) =>
    WA_PAYMENT_METHOD_KEYS.includes(m.key),
  );

  let canPayByInvoice = false;
  if (userId) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { canPayByInvoice: true },
      });
      canPayByInvoice = !!user?.canPayByInvoice;
    } catch {}
  }

  if (!canPayByInvoice) {
    list = list.filter((m) => m.key !== 'invoice');
  }

  // Fallback: the meter is always offered when nothing else is enabled.
  if (list.length === 0) {
    list = [{ key: 'meter', title: 'Meter (cash)', description: null }];
  }

  return list;
}
