import { sendWorkflowCompletionEmail } from '../../services/mailer.service';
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

  const validateOutput = ctx.dependencyOutputs['validate'];
  const processOutput = ctx.dependencyOutputs['process'];
  const approvalOutput = ctx.dependencyOutputs['approval'];

  const documentId =
    (typeof validateOutput?.documentId === 'string' && validateOutput.documentId) ||
    (typeof ctx.inputJson.documentId === 'string' && ctx.inputJson.documentId) ||
    'unknown-document';
  const documentType =
    (typeof validateOutput?.documentType === 'string' && validateOutput.documentType) ||
    (typeof ctx.inputJson.documentType === 'string' && ctx.inputJson.documentType) ||
    undefined;
  const sizeBytes =
    typeof validateOutput?.sizeBytes === 'number'
      ? validateOutput.sizeBytes
      : typeof ctx.inputJson.sizeBytes === 'number'
        ? ctx.inputJson.sizeBytes
        : undefined;
  const fileSha256 =
    typeof ctx.inputJson.fileSha256 === 'string' && ctx.inputJson.fileSha256.trim().length > 0
      ? ctx.inputJson.fileSha256.trim()
      : undefined;
  const checksum = typeof processOutput?.checksum === 'string' ? processOutput.checksum : undefined;
  const approver =
    typeof approvalOutput?.approver === 'string' ? approvalOutput.approver : undefined;

  const idempotencyKey = `${ctx.workflowRunId}:${ctx.taskRunId}`;

  const delivery = await sendWorkflowCompletionEmail({
    workflowRunId: ctx.workflowRunId,
    taskRunId: ctx.taskRunId,
    recipient,
    documentId,
    documentType,
    sizeBytes,
    fileSha256,
    approver,
    checksum,
    idempotencyKey,
  });

  return {
    notified: true,
    recipient: delivery.recipient,
    channel: 'email',
    deliveryMode: delivery.deliveryMode,
    subject: delivery.subject,
    messageId: delivery.messageId,
    accepted: delivery.accepted,
    ...(delivery.previewUrl ? { previewUrl: delivery.previewUrl } : {}),
    externalIdempotencyKey: idempotencyKey,
    sentAt: new Date().toISOString(),
  };
}
