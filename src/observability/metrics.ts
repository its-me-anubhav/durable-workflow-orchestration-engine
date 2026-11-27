export interface WorkerMetricsSnapshot {
  tasksClaimed: number;
  tasksCompleted: number;
  tasksRetried: number;
  tasksFailedTerminal: number;
  leasesRenewed: number;
  leasesExpiredRecovered: number;
  leaseLostConflicts: number;
  avgTaskDurationMs: number;
}

/**
 * Lightweight in-memory metrics collector for worker throughput,
 * retry counts, lease expirations, and execution latency.
 */
export class WorkerMetrics {
  private tasksClaimed = 0;
  private tasksCompleted = 0;
  private tasksRetried = 0;
  private tasksFailedTerminal = 0;
  private leasesRenewed = 0;
  private leasesExpiredRecovered = 0;
  private leaseLostConflicts = 0;
  private totalDurationMs = 0;
  private durationSamples = 0;

  recordClaim(): void {
    this.tasksClaimed += 1;
  }

  recordCompletion(durationMs: number): void {
    this.tasksCompleted += 1;
    this.totalDurationMs += Math.max(0, durationMs);
    this.durationSamples += 1;
  }

  recordRetry(durationMs: number): void {
    this.tasksRetried += 1;
    this.totalDurationMs += Math.max(0, durationMs);
    this.durationSamples += 1;
  }

  recordTerminalFailure(durationMs: number): void {
    this.tasksFailedTerminal += 1;
    this.totalDurationMs += Math.max(0, durationMs);
    this.durationSamples += 1;
  }

  recordLeaseRenewed(): void {
    this.leasesRenewed += 1;
  }

  recordLeasesRecovered(count: number): void {
    this.leasesExpiredRecovered += Math.max(0, count);
  }

  recordLeaseLostConflict(): void {
    this.leaseLostConflicts += 1;
  }

  snapshot(): WorkerMetricsSnapshot {
    return {
      tasksClaimed: this.tasksClaimed,
      tasksCompleted: this.tasksCompleted,
      tasksRetried: this.tasksRetried,
      tasksFailedTerminal: this.tasksFailedTerminal,
      leasesRenewed: this.leasesRenewed,
      leasesExpiredRecovered: this.leasesExpiredRecovered,
      leaseLostConflicts: this.leaseLostConflicts,
      avgTaskDurationMs:
        this.durationSamples > 0
          ? Math.round((this.totalDurationMs / this.durationSamples) * 100) / 100
          : 0,
    };
  }
}
