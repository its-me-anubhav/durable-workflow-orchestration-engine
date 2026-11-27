import { TransientTaskError } from '../../errors/task-error';
import { TaskExecutionContext } from '../task-registry';

/**
 * Allows callers to simulate transient downstream outages for a given taskKey
 * (e.g. `{ simulateTransientFailures: { notify: 2 } }`) to test retry backoff behavior.
 */
export function maybeThrowSimulatedTransientFailure(ctx: TaskExecutionContext): void {
  const map = ctx.inputJson.simulateTransientFailures;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return;
  }

  const configuredFailures = (map as Record<string, unknown>)[ctx.taskKey];
  if (typeof configuredFailures === 'number' && ctx.attemptNumber <= configuredFailures) {
    throw new TransientTaskError(
      'TRANSIENT_DOWNSTREAM_ERROR',
      `Simulated transient outage for task "${ctx.taskKey}" on attempt ${ctx.attemptNumber}`,
    );
  }
}

/**
 * Allows callers to simulate slow task execution (e.g. `{ simulateDelayMs: { process: 5000 } }`)
 * to test lease heartbeats, parallel worker execution, and crash recovery.
 */
export function maybeSimulateTaskDelay(ctx: TaskExecutionContext): Promise<void> {
  const map = ctx.inputJson.simulateDelayMs;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return Promise.resolve();
  }

  const delayMs = (map as Record<string, unknown>)[ctx.taskKey];
  if (typeof delayMs !== 'number' || delayMs <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    if (ctx.signal?.aborted) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delayMs);

    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };

    const cleanup = (): void => {
      ctx.signal?.removeEventListener('abort', onAbort);
    };

    ctx.signal?.addEventListener('abort', onAbort, { once: true });
  });
}
