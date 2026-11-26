// =============================================================================
// complaint-helpers.ts — دوال نقية لنظام الشكاوى (قابلة للاختبار)
// -----------------------------------------------------------------------------
// - parseComplaintConversation: قراءة نص الشكوى بصيغتيه (JSON جديد / نص قديم)
// - computeSlaDeadlineHours: ساعات المهلة حسب الأولوية (قاعدة SLA)
// - normalizeComplaintIds: تعقيم مصفوفة المعرفات القادمة من العميل
// - isValidComplaintStatus / isValidComplaintAction: تحقق من القيم المسموحة
// =============================================================================

export const COMPLAINT_STATUSES = ['OPEN', 'CLOSED', 'ACCEPTED'] as const;

/**
 * قراءة محادثة الشكوى: القديمة نص عادي، الجديدة مصفوفة JSON.
 * أي صيغة غير متوقعة تعاد كمصفوفة أحادية العنصر بدل إلقاء استثناء.
 */
export function parseComplaintConversation(raw: unknown): string[] {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item));
      }
      return [raw];
    } catch {
      return [raw];
    }
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item));
  }
  if (raw === null || raw === undefined) {
    return [];
  }
  return [String(raw)];
}

/**
 * ساعات المهلة حسب الأولوية (قاعدة العمل الحالية):
 * high → 4 ساعات، medium → 24 ساعة، غير ذلك → 72 ساعة.
 */
export function computeSlaDeadlineHours(priority: string | null | undefined): number {
  if (priority === 'high') return 4;
  if (priority === 'medium') return 24;
  return 72;
}

/**
 * تعقيم مصفوفة معرفات قادمة من طلب: أرقام صحيحة موجبة فقط، بلا تكرار،
 * وبسقف أقصى (يمنع مرور قوائم ضخمة).
 */
export function normalizeComplaintIds(ids: unknown, maxIds = 500): number[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const raw of ids.slice(0, maxIds)) {
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

export function isValidComplaintStatus(status: unknown): status is (typeof COMPLAINT_STATUSES)[number] {
  return COMPLAINT_STATUSES.includes(status as any);
}

export function isValidComplaintAction(action: unknown): action is 'escalate' | 'extend_sla' {
  return action === 'escalate' || action === 'extend_sla';
}
