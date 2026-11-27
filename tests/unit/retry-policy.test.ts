import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PermanentTaskError, TransientTaskError } from '../../src/errors/task-error';
import {
  calculateBackoffDelayMs,
  classifyTaskError,
  RetryPolicyService,
} from '../../src/services/retry-policy.service';

describe('RetryPolicyService and backoff calculations', () => {
  it('classifies permanent, validation, transient, and generic errors accurately', () => {
    expect(classifyTaskError(new PermanentTaskError('BAD_DOC', 'Bad doc'))).toEqual({
      code: 'BAD_DOC',
      message: 'Bad doc',
      retryable: false,
    });

    const zodParse = z.object({ id: z.string() }).safeParse({});
    if (zodParse.success) throw new Error('Expected failure');
    expect(classifyTaskError(zodParse.error)).toMatchObject({
      code: 'VALIDATION_ERROR',
      retryable: false,
    });

    expect(classifyTaskError(new TransientTaskError('TIMEOUT', 'Timed out'))).toEqual({
      code: 'TIMEOUT',
      message: 'Timed out',
      retryable: true,
    });

    expect(classifyTaskError(new Error('ECONNRESET'))).toEqual({
      code: 'UNHANDLED_TASK_ERROR',
      message: 'ECONNRESET',
      retryable: true,
    });
  });

  it('calculates deterministic exponential backoff with equal jitter and maxDelay cap', () => {
    const config = { initialDelayMs: 1000, maxDelayMs: 5000, backoffMultiplier: 2 };

    // Minimum jitter (randomFn -> 0) gives 50% of capped exponential delay
    expect(calculateBackoffDelayMs(1, config, () => 0)).toBe(500);
    expect(calculateBackoffDelayMs(2, config, () => 0)).toBe(1000);
    expect(calculateBackoffDelayMs(3, config, () => 0)).toBe(2000);
    expect(calculateBackoffDelayMs(4, config, () => 0)).toBe(2500); // capped at 5000 -> half is 2500

    // Maximum jitter (randomFn -> 1) gives 100% of capped exponential delay
    expect(calculateBackoffDelayMs(1, config, () => 1)).toBe(1000);
    expect(calculateBackoffDelayMs(2, config, () => 1)).toBe(2000);
    expect(calculateBackoffDelayMs(4, config, () => 1)).toBe(5000);

    // Midpoint jitter (randomFn -> 0.5)
    expect(calculateBackoffDelayMs(1, config, () => 0.5)).toBe(750);
  });

  it('schedules retries for transient errors until maxAttempts and stops immediately for permanent errors', () => {
    const fixedNow = new Date('2026-11-27T12:00:00.000Z');
    const policy = new RetryPolicyService(
      { initialDelayMs: 1000, maxDelayMs: 10000, backoffMultiplier: 2 },
      () => 1,
    );

    const retryDecision = policy.evaluate({
      error: new TransientTaskError('RATE_LIMITED', '429 Too Many Requests'),
      attemptNumber: 1,
      maxAttempts: 3,
      now: fixedNow,
    });
    expect(retryDecision).toEqual({
      shouldRetry: true,
      errorCode: 'RATE_LIMITED',
      errorMessage: '429 Too Many Requests',
      delayMs: 1000,
      retryAt: new Date('2026-11-27T12:00:01.000Z'),
    });

    const exhaustedDecision = policy.evaluate({
      error: new TransientTaskError('RATE_LIMITED', '429 Too Many Requests'),
      attemptNumber: 3,
      maxAttempts: 3,
      now: fixedNow,
    });
    expect(exhaustedDecision).toEqual({
      shouldRetry: false,
      reason: 'MAX_ATTEMPTS_EXHAUSTED',
      errorCode: 'RATE_LIMITED',
      errorMessage: '429 Too Many Requests',
    });

    const permanentDecision = policy.evaluate({
      error: new PermanentTaskError('INVALID_INPUT', 'Missing documentId'),
      attemptNumber: 1,
      maxAttempts: 5,
      now: fixedNow,
    });
    expect(permanentDecision).toEqual({
      shouldRetry: false,
      reason: 'NON_RETRYABLE_ERROR',
      errorCode: 'INVALID_INPUT',
      errorMessage: 'Missing documentId',
    });
  });
});
