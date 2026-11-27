import crypto from 'node:crypto';
import { PermanentTaskError } from '../../errors/task-error';
import { TaskExecutionContext } from '../task-registry';
import {
  maybeSimulateTaskDelay,
  maybeThrowSimulatedTransientFailure,
} from './transient-simulation';

/**
 * Simulates document transformation/extraction using validated upstream data.
 */
export async function processDocumentHandler(
  ctx: TaskExecutionContext,
): Promise<Record<string, unknown>> {
  await maybeSimulateTaskDelay(ctx);
  maybeThrowSimulatedTransientFailure(ctx);
  const validateOutput = ctx.dependencyOutputs['validate'];
  const documentId =
    (typeof validateOutput?.documentId === 'string' && validateOutput.documentId) ||
    (typeof ctx.inputJson.documentId === 'string' && ctx.inputJson.documentId);

  if (!documentId) {
    throw new PermanentTaskError(
      'MISSING_DOCUMENT_ID',
      'Cannot process document without documentId',
    );
  }

  const checksum = crypto.createHash('sha256').update(documentId).digest('hex').slice(0, 16);

  return {
    processed: true,
    documentId,
    checksum,
    processedAt: new Date().toISOString(),
  };
}
