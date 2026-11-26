import { PrismaClient } from '@prisma/client';

/**
 * Shared Prisma client instance for API and persistence modules.
 * Exported from one place so connection pools can be cleanly disconnected on shutdown.
 */
export const prisma = new PrismaClient();
