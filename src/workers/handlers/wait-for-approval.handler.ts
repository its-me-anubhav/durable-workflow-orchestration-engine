import { PermanentTaskError } from '../../errors/task-error';
import { TaskExecutionContext } from '../task-registry';

/**
 * Evaluates approval status for the document workflow.
 * Rejects cleanly with a permanent error when input explicitly sets approved=false.
 */
export async function waitForApprovalHandler(
  ctx: TaskExecutionContext,
): Promise<Record<string, unknown>> {
  if (ctx.inputJson.approved === false) {
    throw new PermanentTaskError('APPROVAL_REJECTED', 'Document approval was explicitly rejected');
  }

  const approver =
    typeof ctx.inputJson.approver === 'string' && ctx.inputJson.approver.trim().length > 0
      ? ctx.inputJson.approver.trim()
      : 'auto-reviewer';

  return {
    approved: true,
    approver,
    approvedAt: new Date().toISOString(),
  };
}
