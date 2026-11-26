// =============================================================================
// invoice-helpers.ts — دوال نقية لعرض الفواتير (قابلة للاختبار)
// -----------------------------------------------------------------------------
// - escapeHtml: هروب قيم المستخدم قبل حقنها في HTML الفاتورة (منع XSS مخزَّن
//   — العناوين والأسماء تأتي من مدخلات العميل وتُعرض لصفحة تحمل امتيازات أدمن).
// - resolveInvoiceDueDateLabel: تاريخ الاستحقاق المعروض يطابق قاعدة البيانات
//   (extendedDueDate عند تمديد الرسوم المتأخرة، ثم dueDate) بدل تاريخ محسوب
//   ثابت (+8 أيام) لا يطابق الحقيقة المحاسبية.
// =============================================================================

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface InvoiceDueDateLike {
  dueDate?: string | Date | null;
  extendedDueDate?: string | Date | null;
}

/**
 * تسمية تاريخ الاستحقاق المعروض: من قاعدة البيانات أولاً
 * (التمديد المتأخر يسبق الموعد الأصلي) مع fallback عند غياب الفاتورة.
 */
export function resolveInvoiceDueDate(
  invoice: InvoiceDueDateLike | null | undefined,
  fallbackDays = 8,
): Date {
  const pick = (value?: string | Date | null): Date | null => {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  };

  const extended = pick(invoice?.extendedDueDate);
  if (extended) return extended;

  const due = pick(invoice?.dueDate);
  if (due) return due;

  const fallback = new Date();
  fallback.setDate(fallback.getDate() + fallbackDays);
  return fallback;
}
