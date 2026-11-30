import { z } from 'zod';
import { PermanentTaskError } from '../../errors/task-error';
import { TaskExecutionContext } from '../task-registry';

const validateDocumentInputSchema = z.object({
  documentId: z.string().trim().min(1, 'documentId is required'),
  documentType: z.string().trim().min(1).default('general'),
  sizeBytes: z.number().int().nonnegative().optional(),
});

/**
 * Validates incoming document metadata before downstream processing runs.
 */
export async function validateDocumentHandler(
  ctx: TaskExecutionContext,
): Promise<Record<string, unknown>> {
  const parsed = validateDocumentInputSchema.safeParse(ctx.inputJson);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new PermanentTaskError(
      'DOCUMENT_VALIDATION_FAILED',
      `Invalid document input: ${details}`,
    );
  }

  return {
    validated: true,
    documentId: parsed.data.documentId,
    documentType: parsed.data.documentType,
    ...(parsed.data.sizeBytes !== undefined ? { sizeBytes: parsed.data.sizeBytes } : {}),
    checkedAt: new Date().toISOString(),
  };
}
