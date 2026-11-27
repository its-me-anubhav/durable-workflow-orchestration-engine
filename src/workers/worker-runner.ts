import { logger } from '../observability/logger';
import { ClaimedTask, TaskRepository } from '../repositories/task.repository';
import { RetryPolicyService } from '../services/retry-policy.service';
import { TaskRegistry } from './task-registry';

export interface WorkerRunnerOptions {
  workerId: string;
  pollIntervalMs: number;
  leaseDurationMs: number;
  taskRepository: TaskRepository;
  taskRegistry: TaskRegistry;
  retryPolicy?: RetryPolicyService;
}

export interface WorkerStats {
  processed: number;
  succeeded: number;
  retried: number;
  failed: number;
}

/**
 * Polls PostgreSQL for eligible tasks, executes allowlisted handlers,
 * and persists completion, retry backoff schedules, or terminal failures.
 */
export class WorkerRunner {
  private readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly leaseDurationMs: number;
  private readonly taskRepository: TaskRepository;
  private readonly taskRegistry: TaskRegistry;
  private readonly retryPolicy: RetryPolicyService;

  private running = false;
  private loopPromise: Promise<void> | null = null;
  private sleepAbortController: AbortController | null = null;
  private readonly stats: WorkerStats = { processed: 0, succeeded: 0, retried: 0, failed: 0 };

  constructor(options: WorkerRunnerOptions) {
    this.workerId = options.workerId;
    this.pollIntervalMs = options.pollIntervalMs;
    this.leaseDurationMs = options.leaseDurationMs;
    this.taskRepository = options.taskRepository;
    this.taskRegistry = options.taskRegistry;
    this.retryPolicy = options.retryPolicy ?? new RetryPolicyService();
  }

  getStats(): WorkerStats {
    return { ...this.stats };
  }

  /**
   * Claims and processes at most one eligible task.
   * Returns true if a task was claimed, false when the queue had no eligible work.
   */
  async runOnce(): Promise<boolean> {
    const claimed = await this.taskRepository.claimNextTask({
      workerId: this.workerId,
      leaseDurationMs: this.leaseDurationMs,
    });

    if (!claimed) {
      return false;
    }

    await this.executeClaimedTask(claimed);
    return true;
  }

  private async executeClaimedTask(claimed: ClaimedTask): Promise<void> {
    const startedAt = Date.now();
    this.stats.processed += 1;

    try {
      const handler = this.taskRegistry.getHandler(claimed.taskType);
      const outputJson = await handler({
        workflowRunId: claimed.workflowRunId,
        taskRunId: claimed.taskRunId,
        taskKey: claimed.taskKey,
        taskType: claimed.taskType,
        attemptNumber: claimed.attemptNumber,
        inputJson: claimed.inputJson,
        dependencyOutputs: claimed.dependencyOutputs,
      });

      const completion = await this.taskRepository.completeTask({
        taskRunId: claimed.taskRunId,
        attemptId: claimed.attemptId,
        workerId: this.workerId,
        outputJson,
      });

      this.stats.succeeded += 1;
      logger.info('Task attempt succeeded', {
        workerId: this.workerId,
        workflowId: claimed.workflowRunId,
        taskId: claimed.taskRunId,
        attemptId: claimed.attemptId,
        taskKey: claimed.taskKey,
        attemptNumber: claimed.attemptNumber,
        durationMs: Date.now() - startedAt,
        unblockedTaskKeys: completion.unblockedTaskKeys,
        workflowCompleted: completion.workflowCompleted,
      });
    } catch (err) {
      const decision = this.retryPolicy.evaluate({
        error: err,
        attemptNumber: claimed.attemptNumber,
        maxAttempts: claimed.maxAttempts,
      });

      if (decision.shouldRetry) {
        this.stats.retried += 1;
        await this.taskRepository.scheduleTaskRetry({
          taskRunId: claimed.taskRunId,
          attemptId: claimed.attemptId,
          workerId: this.workerId,
          errorCode: decision.errorCode,
          errorMessage: decision.errorMessage,
          delayMs: decision.delayMs,
          retryAt: decision.retryAt,
        });

        logger.warn('Task attempt failed transiently; retry scheduled', {
          workerId: this.workerId,
          workflowId: claimed.workflowRunId,
          taskId: claimed.taskRunId,
          attemptId: claimed.attemptId,
          taskKey: claimed.taskKey,
          attemptNumber: claimed.attemptNumber,
          maxAttempts: claimed.maxAttempts,
          durationMs: Date.now() - startedAt,
          errorCode: decision.errorCode,
          delayMs: decision.delayMs,
          retryAt: decision.retryAt.toISOString(),
        });
        return;
      }

      this.stats.failed += 1;
      await this.taskRepository.failTaskTerminal({
        taskRunId: claimed.taskRunId,
        attemptId: claimed.attemptId,
        workerId: this.workerId,
        errorCode: decision.errorCode,
        errorMessage: decision.errorMessage,
        reason: decision.reason,
      });

      logger.error('Task attempt failed terminally', {
        workerId: this.workerId,
        workflowId: claimed.workflowRunId,
        taskId: claimed.taskRunId,
        attemptId: claimed.attemptId,
        taskKey: claimed.taskKey,
        attemptNumber: claimed.attemptNumber,
        maxAttempts: claimed.maxAttempts,
        durationMs: Date.now() - startedAt,
        reason: decision.reason,
        errorCode: decision.errorCode,
        errorMessage: decision.errorMessage,
      });
    }
  }

  /**
   * Starts the background polling loop until stop() is invoked.
   */
  start(): void {
    if (this.running) return;
    this.running = true;

    logger.info('Worker polling loop started', {
      workerId: this.workerId,
      pollIntervalMs: this.pollIntervalMs,
      leaseDurationMs: this.leaseDurationMs,
    });

    this.loopPromise = this.runLoop();
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        const worked = await this.runOnce();
        if (!worked && this.running) {
          await this.sleep(this.pollIntervalMs);
        }
      } catch (err) {
        logger.error('Worker poll cycle error', {
          workerId: this.workerId,
          errorMessage: err instanceof Error ? err.message : 'Unknown error',
        });
        if (this.running) {
          await this.sleep(this.pollIntervalMs);
        }
      }
    }
  }

  /**
   * Signals the polling loop to exit after any currently running task finishes.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.sleepAbortController?.abort();
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
    logger.info('Worker polling loop stopped', {
      workerId: this.workerId,
      stats: this.getStats(),
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const controller = new AbortController();
      this.sleepAbortController = controller;

      const timer = setTimeout(() => {
        this.sleepAbortController = null;
        resolve();
      }, ms);

      controller.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          this.sleepAbortController = null;
          resolve();
        },
        { once: true },
      );
    });
  }
}
