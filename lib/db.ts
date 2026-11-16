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

export const prisma =
  globalForPrisma.prismaV2 ||
  new PrismaClient({
    log: [],
    datasources: {
      db: {
        url: buildDbUrl(),
      },
    },
  });

if (process.env.NODE_ENV !== 'production') globalForPrisma.prismaV2 = prisma;
