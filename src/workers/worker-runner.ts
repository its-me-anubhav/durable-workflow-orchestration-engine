import { ConflictError } from '../errors/app-error';
import { logger } from '../observability/logger';
import { WorkerMetrics, WorkerMetricsSnapshot } from '../observability/metrics';
import {
  ClaimedTask,
  RecoverExpiredLeasesResult,
  TaskRepository,
} from '../repositories/task.repository';
import { RetryPolicyService } from '../services/retry-policy.service';
import { TaskScheduler } from './scheduler';
import { TaskRegistry } from './task-registry';

export interface WorkerRunnerOptions {
  workerId: string;
  pollIntervalMs: number;
  leaseDurationMs: number;
  heartbeatIntervalMs?: number;
  recoveryIntervalMs?: number;
  taskRepository: TaskRepository;
  taskRegistry: TaskRegistry;
  retryPolicy?: RetryPolicyService;
  metrics?: WorkerMetrics;
}

export interface WorkerStats {
  processed: number;
  succeeded: number;
  retried: number;
  failed: number;
}

function isLeaseLostError(err: unknown): boolean {
  return err instanceof ConflictError && err.code === 'LEASE_LOST';
}

/**
 * Polls PostgreSQL for eligible tasks, executes allowlisted handlers with
 * periodic lease heartbeats, recovers expired leases, and persists retries/outcomes.
 */
export class WorkerRunner {
  private readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly leaseDurationMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly taskRepository: TaskRepository;
  private readonly taskRegistry: TaskRegistry;
  private readonly retryPolicy: RetryPolicyService;
  private readonly metrics: WorkerMetrics;
  private readonly scheduler: TaskScheduler;

  private running = false;
  private loopPromise: Promise<void> | null = null;
  private sleepAbortController: AbortController | null = null;
  private readonly stats: WorkerStats = { processed: 0, succeeded: 0, retried: 0, failed: 0 };

  constructor(options: WorkerRunnerOptions) {
    this.workerId = options.workerId;
    this.pollIntervalMs = options.pollIntervalMs;
    this.leaseDurationMs = options.leaseDurationMs;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? Math.max(50, Math.floor(options.leaseDurationMs / 3));
    const recoveryIntervalMs =
      options.recoveryIntervalMs ??
      Math.min(5000, Math.max(100, Math.floor(options.leaseDurationMs / 2)));

    this.taskRepository = options.taskRepository;
    this.taskRegistry = options.taskRegistry;
    this.retryPolicy = options.retryPolicy ?? new RetryPolicyService();
    this.metrics = options.metrics ?? new WorkerMetrics();
    this.scheduler = new TaskScheduler({
      workerId: this.workerId,
      leaseDurationMs: this.leaseDurationMs,
      recoveryIntervalMs,
      taskRepository: this.taskRepository,
      metrics: this.metrics,
    });
  }

  getStats(): WorkerStats {
    return { ...this.stats };
  }

  getMetrics(): WorkerMetricsSnapshot {
    return this.metrics.snapshot();
  }

  /**
   * Explicitly triggers an expired-lease recovery pass across stalled RUNNING tasks.
   */
  async recoverExpiredLeases(): Promise<RecoverExpiredLeasesResult> {
    return this.scheduler.recoverExpiredLeases();
  }

  /**
   * Claims and processes at most one eligible task (after running recovery when due).
   * Returns true if a task was claimed, false when the queue had no eligible work.
   */
  async runOnce(): Promise<boolean> {
    const claimed = await this.scheduler.claimNextEligibleTask();
    if (!claimed) {
      return false;
    }

    await this.executeClaimedTask(claimed);
    return true;
  }

  private async executeClaimedTask(claimed: ClaimedTask): Promise<void> {
    const startedAt = Date.now();
    this.stats.processed += 1;

    const taskAbortController = new AbortController();
    const heartbeatTimer = this.startLeaseHeartbeat(claimed, taskAbortController);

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
        signal: taskAbortController.signal,
      });

      clearInterval(heartbeatTimer);

      if (taskAbortController.signal.aborted) {
        this.metrics.recordLeaseLostConflict();
        logger.warn('Task lease was lost during execution; skipping completion write', {
          workerId: this.workerId,
          workflowId: claimed.workflowRunId,
          taskId: claimed.taskRunId,
          attemptId: claimed.attemptId,
        });
        return;
      }

      const completion = await this.taskRepository.completeTask({
        taskRunId: claimed.taskRunId,
        attemptId: claimed.attemptId,
        workerId: this.workerId,
        outputJson,
      });

      const durationMs = Date.now() - startedAt;
      this.stats.succeeded += 1;
      this.metrics.recordCompletion(durationMs);

      logger.info('Task attempt succeeded', {
        workerId: this.workerId,
        workflowId: claimed.workflowRunId,
        taskId: claimed.taskRunId,
        attemptId: claimed.attemptId,
        taskKey: claimed.taskKey,
        attemptNumber: claimed.attemptNumber,
        durationMs,
        unblockedTaskKeys: completion.unblockedTaskKeys,
        workflowCompleted: completion.workflowCompleted,
      });
    } catch (err) {
      clearInterval(heartbeatTimer);

      if (isLeaseLostError(err)) {
        this.metrics.recordLeaseLostConflict();
        logger.warn('Stale worker lease lost conflict; ignoring completion update', {
          workerId: this.workerId,
          workflowId: claimed.workflowRunId,
          taskId: claimed.taskRunId,
          attemptId: claimed.attemptId,
        });
        return;
      }

      await this.handleHandlerFailure(claimed, err, startedAt);
    }
  }

  private async handleHandlerFailure(
    claimed: ClaimedTask,
    err: unknown,
    startedAt: number,
  ): Promise<void> {
    const durationMs = Date.now() - startedAt;
    const decision = this.retryPolicy.evaluate({
      error: err,
      attemptNumber: claimed.attemptNumber,
      maxAttempts: claimed.maxAttempts,
    });

    try {
      if (decision.shouldRetry) {
        this.stats.retried += 1;
        this.metrics.recordRetry(durationMs);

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
          durationMs,
          errorCode: decision.errorCode,
          delayMs: decision.delayMs,
          retryAt: decision.retryAt.toISOString(),
        });
        return;
      }

      this.stats.failed += 1;
      this.metrics.recordTerminalFailure(durationMs);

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
        durationMs,
        reason: decision.reason,
        errorCode: decision.errorCode,
        errorMessage: decision.errorMessage,
      });
    } catch (persistErr) {
      if (isLeaseLostError(persistErr)) {
        this.metrics.recordLeaseLostConflict();
        logger.warn('Lease lost before recording task failure; skipping stale failure write', {
          workerId: this.workerId,
          workflowId: claimed.workflowRunId,
          taskId: claimed.taskRunId,
          attemptId: claimed.attemptId,
        });
        return;
      }
      throw persistErr;
    }
  }

  private startLeaseHeartbeat(
    claimed: ClaimedTask,
    taskAbortController: AbortController,
  ): NodeJS.Timeout {
    const timer = setInterval(() => {
      void this.taskRepository
        .renewTaskLease({
          taskRunId: claimed.taskRunId,
          workerId: this.workerId,
          leaseDurationMs: this.leaseDurationMs,
        })
        .then((renewed) => {
          if (renewed) {
            this.metrics.recordLeaseRenewed();
          } else {
            taskAbortController.abort();
          }
        })
        .catch((err) => {
          logger.warn('Lease heartbeat renewal error', {
            workerId: this.workerId,
            workflowId: claimed.workflowRunId,
            taskId: claimed.taskRunId,
            errorMessage: err instanceof Error ? err.message : 'Unknown error',
          });
        });
    }, this.heartbeatIntervalMs);

    timer.unref();
    return timer;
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
      heartbeatIntervalMs: this.heartbeatIntervalMs,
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
      metrics: this.getMetrics(),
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
