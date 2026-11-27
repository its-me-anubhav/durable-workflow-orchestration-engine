import { ZodError } from 'zod';
import { TaskExecutionError } from '../errors/task-error';

export interface RetryPolicyConfig {
  initialDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
}

export const DEFAULT_RETRY_POLICY_CONFIG: RetryPolicyConfig = {
  initialDelayMs: 1000,
  maxDelayMs: 30000,
  backoffMultiplier: 2,
};

export interface ClassifiedTaskError {
  code: string;
  message: string;
  retryable: boolean;
}

export type TerminalFailureReason = 'NON_RETRYABLE_ERROR' | 'MAX_ATTEMPTS_EXHAUSTED';

export type RetryDecision =
  | {
      shouldRetry: true;
      errorCode: string;
      errorMessage: string;
      delayMs: number;
      retryAt: Date;
    }
  | {
      shouldRetry: false;
      reason: TerminalFailureReason;
      errorCode: string;
      errorMessage: string;
    };

/**
 * Normalizes any thrown value and classifies whether it represents a transient
 * (retryable) failure or a permanent (non-retryable) failure.
 */
export function classifyTaskError(err: unknown): ClassifiedTaskError {
  if (err instanceof TaskExecutionError) {
    return {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
    };
  }

  if (err instanceof ZodError) {
    const details = err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    return {
      code: 'VALIDATION_ERROR',
      message: `Validation error: ${details}`,
      retryable: false,
    };
  }

  if (err instanceof Error) {
    return {
      code: 'UNHANDLED_TASK_ERROR',
      message: err.message,
      retryable: true,
    };
  }

  return {
    code: 'UNKNOWN_TASK_ERROR',
    message: 'Unknown non-Error exception thrown by task handler',
    retryable: true,
  };
}

/**
 * Computes exponential backoff with equal jitter so failed tasks spread out
 * instead of retrying simultaneously, while guaranteeing a non-zero floor.
 */
export function calculateBackoffDelayMs(
  attemptNumber: number,
  config: RetryPolicyConfig = DEFAULT_RETRY_POLICY_CONFIG,
  randomFn: () => number = Math.random,
): number {
  const safeAttempt = Math.max(1, attemptNumber);
  const exponentialDelay =
    config.initialDelayMs * Math.pow(config.backoffMultiplier, safeAttempt - 1);
  const cappedDelay = Math.min(config.maxDelayMs, Math.max(0, exponentialDelay));

  if (cappedDelay === 0) {
    return 0;
  }

  const clampedRandom = Math.min(1, Math.max(0, randomFn()));
  const half = cappedDelay / 2;
  return Math.round(half + clampedRandom * half);
}

/**
 * Decides whether a failed attempt should be scheduled for a future retry
 * or transitioned immediately to terminal FAILED state.
 */
export class RetryPolicyService {
  constructor(
    private readonly config: RetryPolicyConfig = DEFAULT_RETRY_POLICY_CONFIG,
    private readonly randomFn: () => number = Math.random,
  ) {}

  evaluate(params: {
    error: unknown;
    attemptNumber: number;
    maxAttempts: number;
    now?: Date;
  }): RetryDecision {
    const classified = classifyTaskError(params.error);

    if (!classified.retryable) {
      return {
        shouldRetry: false,
        reason: 'NON_RETRYABLE_ERROR',
        errorCode: classified.code,
        errorMessage: classified.message,
      };
    }

    if (params.attemptNumber >= params.maxAttempts) {
      return {
        shouldRetry: false,
        reason: 'MAX_ATTEMPTS_EXHAUSTED',
        errorCode: classified.code,
        errorMessage: classified.message,
      };
    }

    const now = params.now ?? new Date();
    const delayMs = calculateBackoffDelayMs(params.attemptNumber, this.config, this.randomFn);
    const retryAt = new Date(now.getTime() + delayMs);

    return {
      shouldRetry: true,
      errorCode: classified.code,
      errorMessage: classified.message,
      delayMs,
      retryAt,
    };
  }
}
