import { logger } from '../observability/logger';
import { ManualRetryTaskResult, TaskRepository } from '../repositories/task.repository';

export class TaskService {
  constructor(private readonly taskRepo: TaskRepository) {}

  async retryFailedTask(taskId: string, requestId?: string): Promise<ManualRetryTaskResult> {
    const result = await this.taskRepo.retryFailedTask(taskId, requestId);
    logger.info('Task manual retry requested', {
      requestId,
      workflowId: result.task.workflowRunId,
      taskId: result.task.id,
      taskKey: result.task.taskKey,
      maxAttempts: result.task.maxAttempts,
      workflowReopened: result.workflowReopened,
    });
    return result;
  }
}
