import { TaskExecutionContext } from '../task-registry';
import {
  maybeSimulateTaskDelay,
  maybeThrowSimulatedTransientFailure,
} from './transient-simulation';

/**
 * Dispatches a completion notification using a deterministic idempotency key
 * derived from workflowRunId and taskRunId so retries stay safe.
 */
export async function sendNotificationHandler(
  ctx: TaskExecutionContext,
): Promise<Record<string, unknown>> {
  await maybeSimulateTaskDelay(ctx);
  maybeThrowSimulatedTransientFailure(ctx);
  const recipient =
    typeof ctx.inputJson.submittedBy === 'string' && ctx.inputJson.submittedBy.trim().length > 0
      ? ctx.inputJson.submittedBy.trim()
      : 'requester';

  const idempotencyKey = `${ctx.workflowRunId}:${ctx.taskRunId}`;

  return {
    notified: true,
    recipient,
    channel: 'email',
    externalIdempotencyKey: idempotencyKey,
    sentAt: new Date().toISOString(),
  };
}
