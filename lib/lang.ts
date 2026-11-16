import { prisma } from './db';

export type Lang = 'ar' | 'dk' | 'en';

/**
 * تحويل قيمة لغة خام إلى لغة مدعومة.
 * الافتراضي عند الفشل هو الإنجليزية كما هو مطلوب.
 */
export function normalizeLang(raw: unknown): Lang {
  if (raw === 'ar' || raw === 'dk' || raw === 'en') return raw;
  return 'en';
}

/**
 * جلب لغة العميل الأساسية من قاعدة البيانات.
 * عند فشل الجلب أو غياب القيمة تكون الإنجليزية هي الافتراضية.
 */
export async function resolveUserLanguage(userId: number): Promise<Lang> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { language: true },
    });
    return normalizeLang(user?.language);
  } catch {
    return 'en';
  }
}
