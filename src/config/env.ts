import os from 'node:os';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  DATABASE_URL: z
    .string()
    .trim()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (url) => url.startsWith('postgresql://') || url.startsWith('postgres://'),
      'DATABASE_URL must be a valid PostgreSQL connection URI',
    ),
});

const workerEnvSchema = z.object({
  WORKER_ID: z.string().trim().min(1).max(128).default(`worker-${os.hostname()}-${process.pid}`),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60000).default(1000),
  WORKER_LEASE_DURATION_MS: z.coerce.number().int().min(1000).max(3600000).default(30000),
  WORKER_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(100).max(300000).optional(),
  WORKER_RECOVERY_INTERVAL_MS: z.coerce.number().int().min(100).max(300000).default(5000),
  RETRY_INITIAL_DELAY_MS: z.coerce.number().int().min(0).max(300000).default(1000),
  RETRY_MAX_DELAY_MS: z.coerce.number().int().min(0).max(3600000).default(30000),
  RETRY_BACKOFF_MULTIPLIER: z.coerce.number().min(1).max(10).default(2),
});

export type EnvConfig = z.infer<typeof envSchema>;
export type WorkerEnvConfig = EnvConfig & z.infer<typeof workerEnvSchema>;

/**
 * Validates raw environment variables against the runtime schema.
 * Fails fast on startup if required configuration is missing or malformed.
 */
export function parseEnv(rawEnv: NodeJS.ProcessEnv): EnvConfig {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }
  return result.data;
}

/**
 * Validates API + Worker environment variables for the background worker process.
 */
export function parseWorkerEnv(rawEnv: NodeJS.ProcessEnv): WorkerEnvConfig {
  const base = parseEnv(rawEnv);
  const workerResult = workerEnvSchema.safeParse(rawEnv);
  if (!workerResult.success) {
    const formatted = workerResult.error.issues
      .map((issue) => `${issue.path.join('.') || 'workerEnv'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid worker environment configuration: ${formatted}`);
  }
  return { ...base, ...workerResult.data };
}

export const env: EnvConfig = parseEnv(process.env);
