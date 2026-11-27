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
