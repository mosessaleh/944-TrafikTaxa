import { PrismaClient } from '@prisma/client';

// Prevent multiple Prisma instances in dev (Next.js HMR)
const globalForPrisma = globalThis as unknown as { prismaV2?: PrismaClient };

// Cap the connection pool so multiple processes (Next dev + custom server)
// never exhaust MySQL's max_connections.
const buildDbUrl = (): string => {
  const url = process.env.DATABASE_URL || '';
  if (!url || /[?&]connection_limit=/.test(url)) return url;
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}connection_limit=8`;
};

const basePrisma =
  globalForPrisma.prismaV2 ||
  new PrismaClient({
    log: [],
    datasources: {
      db: {
        url: buildDbUrl(),
      },
    },
  });

// عدادات أداء اختيارية (PERF_COUNTERS=1) تُستخدم في اختبارات الحمل فقط
type PerfExtensionArgs = Parameters<typeof basePrisma.$extends>[0];

const buildPerfExtension = (): PerfExtensionArgs => {
  if (process.env.PERF_COUNTERS !== '1') return {};
  const WRITE_OPS = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
  return {
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }: any) {
          const g = globalThis as any;
          const stats = g.perfStats?.mysql;
          if (stats) {
            const isWrite = WRITE_OPS.has(operation);
            stats.byModel[model] = stats.byModel[model] || { reads: 0, writes: 0 };
            if (isWrite) {
              stats.writes += 1;
              stats.byModel[model].writes += 1;
            } else {
              stats.reads += 1;
              stats.byModel[model].reads += 1;
            }
          }
          return query(args);
        }
      }
    }
  };
};

// كاش العميل الموسّع أيضاً حتى لا ينشئ HMR نسخاً متعددة (تسريب اتصالات)
const gAny = globalThis as any;
const EXTENDED_KEY = '__prismaExtendedPerf__';
const cachedExtended = gAny[EXTENDED_KEY] as typeof basePrisma | undefined;
const extendedPrisma: typeof basePrisma =
  cachedExtended ?? (basePrisma.$extends(buildPerfExtension()) as unknown as typeof basePrisma);
if (!cachedExtended) gAny[EXTENDED_KEY] = extendedPrisma;

export const prisma = extendedPrisma;

if (process.env.NODE_ENV !== 'production') globalForPrisma.prismaV2 = basePrisma;
