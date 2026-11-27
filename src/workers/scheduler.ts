import { logger } from '../observability/logger';
import { WorkerMetrics } from '../observability/metrics';
import {
  ClaimedTask,
  RecoverExpiredLeasesResult,
  TaskRepository,
} from '../repositories/task.repository';

export interface TaskSchedulerOptions {
  workerId: string;
  leaseDurationMs: number;
  recoveryIntervalMs: number;
  recoveryBatchSize?: number;
  taskRepository: TaskRepository;
  metrics?: WorkerMetrics;
}

/**
 * Coordinates atomic task claiming and periodic expired-lease recovery
 * across concurrent worker processes.
 */
export class TaskScheduler {
  private readonly workerId: string;
  private readonly leaseDurationMs: number;
  private readonly recoveryIntervalMs: number;
  private readonly recoveryBatchSize: number;
  private readonly taskRepository: TaskRepository;
  private readonly metrics?: WorkerMetrics;

  private lastRecoveryAtMs = 0;

  constructor(options: TaskSchedulerOptions) {
    this.workerId = options.workerId;
    this.leaseDurationMs = options.leaseDurationMs;
    this.recoveryIntervalMs = options.recoveryIntervalMs;
    this.recoveryBatchSize = options.recoveryBatchSize ?? 25;
    this.taskRepository = options.taskRepository;
    this.metrics = options.metrics;
  }

  /**
   * Reclaims tasks whose worker lease expired so crashed work becomes eligible again.
   */
  async recoverExpiredLeases(): Promise<RecoverExpiredLeasesResult> {
    this.lastRecoveryAtMs = Date.now();
    const result = await this.taskRepository.recoverExpiredLeases({
      batchSize: this.recoveryBatchSize,
      recoveredByWorkerId: this.workerId,
    });

    const totalRecovered =
      result.recoveredToReadyCount + result.failedMaxAttemptsCount + result.cancelledCount;

    if (totalRecovered > 0) {
      this.metrics?.recordLeasesRecovered(totalRecovered);
      logger.warn('Recovered tasks with expired worker leases', {
        workerId: this.workerId,
        ...result,
      });
    }

    return result;
  }

  /**
   * Runs expired-lease recovery when due, then atomically claims the next eligible task.
   */
  async claimNextEligibleTask(): Promise<ClaimedTask | null> {
    if (Date.now() - this.lastRecoveryAtMs >= this.recoveryIntervalMs) {
      await this.recoverExpiredLeases();
    }

    const claimed = await this.taskRepository.claimNextTask({
      workerId: this.workerId,
      leaseDurationMs: this.leaseDurationMs,
    });

    if (claimed) {
      this.metrics?.recordClaim();
    }

    return claimed;
  }
}
