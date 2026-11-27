import { PermanentTaskError } from '../errors/task-error';
import { AllowedTaskType } from '../types/workflow.types';
import { processDocumentHandler } from './handlers/process-document.handler';
import { sendNotificationHandler } from './handlers/send-notification.handler';
import { validateDocumentHandler } from './handlers/validate-document.handler';
import { waitForApprovalHandler } from './handlers/wait-for-approval.handler';

export interface TaskExecutionContext {
  workflowRunId: string;
  taskRunId: string;
  taskKey: string;
  taskType: string;
  attemptNumber: number;
  inputJson: Record<string, unknown>;
  dependencyOutputs: Record<string, Record<string, unknown> | null>;
  signal?: AbortSignal;
}

export type TaskHandler = (ctx: TaskExecutionContext) => Promise<Record<string, unknown>>;

/**
 * Explicit allowlist mapping registered taskType names to typed handlers.
 */
export class TaskRegistry {
  private readonly handlers = new Map<string, TaskHandler>();

  register(taskType: string, handler: TaskHandler): this {
    this.handlers.set(taskType, handler);
    return this;
  }

  getHandler(taskType: string): TaskHandler {
    const handler = this.handlers.get(taskType);
    if (!handler) {
      throw new PermanentTaskError(
        'UNREGISTERED_TASK_TYPE',
        `No task handler registered for taskType "${taskType}"`,
      );
    }
    return handler;
  }

  has(taskType: string): boolean {
    return this.handlers.has(taskType);
  }
}

/**
 * Creates the default registry containing all blueprint allowlisted handlers.
 */
export function createDefaultTaskRegistry(): TaskRegistry {
  const registry = new TaskRegistry();
  const entries: Array<[AllowedTaskType, TaskHandler]> = [
    ['validate-document', validateDocumentHandler],
    ['process-document', processDocumentHandler],
    ['wait-for-approval', waitForApprovalHandler],
    ['send-notification', sendNotificationHandler],
  ];

  for (const [taskType, handler] of entries) {
    registry.register(taskType, handler);
  }

  return registry;
}
