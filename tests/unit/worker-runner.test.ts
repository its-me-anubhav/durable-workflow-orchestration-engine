import { describe, expect, it, vi } from 'vitest';
import { ConflictError } from '../../src/errors/app-error';
import { PermanentTaskError, TransientTaskError } from '../../src/errors/task-error';
import {
  ClaimedTask,
  RecoverExpiredLeasesResult,
  TaskRepository,
} from '../../src/repositories/task.repository';
import { RetryPolicyService } from '../../src/services/retry-policy.service';
import { createDefaultTaskRegistry, TaskRegistry } from '../../src/workers/task-registry';
import { WorkerRunner } from '../../src/workers/worker-runner';

function makeClaimedTask(overrides: Partial<ClaimedTask> = {}): ClaimedTask {
  return {
    taskRunId: 'task-1',
    workflowRunId: 'wf-1',
    taskKey: 'validate',
    taskType: 'validate-document',
    attemptId: 'attempt-1',
    attemptNumber: 1,
    maxAttempts: 3,
    inputJson: { documentId: 'doc-101', submittedBy: 'anubhav' },
    dependencyOutputs: {},
    ...overrides,
  };
}

const emptyRecoveryResult: RecoverExpiredLeasesResult = {
  recoveredToReadyCount: 0,
  failedMaxAttemptsCount: 0,
  cancelledCount: 0,
  recoveredTaskIds: [],
};

function makeMockTaskRepo(overrides: Partial<TaskRepository> = {}): TaskRepository {
  return {
    claimNextTask: vi.fn().mockResolvedValue(null),
    completeTask: vi.fn().mockResolvedValue({ unblockedTaskKeys: [], workflowCompleted: false }),
    scheduleTaskRetry: vi.fn().mockResolvedValue({ retryAt: new Date() }),
    failTaskTerminal: vi.fn().mockResolvedValue({ workflowFailed: true }),
    renewTaskLease: vi.fn().mockResolvedValue(true),
    recoverExpiredLeases: vi.fn().mockResolvedValue(emptyRecoveryResult),
    retryFailedTask: vi.fn(),
    ...overrides,
  };
}

describe('TaskRegistry and default handlers', () => {
  it('resolves all allowlisted blueprint handlers and rejects unregistered types', async () => {
    const registry = createDefaultTaskRegistry();
    expect(registry.has('validate-document')).toBe(true);
    expect(registry.has('process-document')).toBe(true);
    expect(registry.has('wait-for-approval')).toBe(true);
    expect(registry.has('send-notification')).toBe(true);

    expect(() => registry.getHandler('shell-exec')).toThrow(PermanentTaskError);
  });

  it('validates document input and produces deterministic notification idempotency keys', async () => {
    const registry = createDefaultTaskRegistry();
    const validate = registry.getHandler('validate-document');
    const notify = registry.getHandler('send-notification');

    await expect(
      validate({
        workflowRunId: 'wf-1',
        taskRunId: 'task-1',
        taskKey: 'validate',
        taskType: 'validate-document',
        attemptNumber: 1,
        inputJson: {},
        dependencyOutputs: {},
      }),
    ).rejects.toThrow(PermanentTaskError);

    const notifyOutput = await notify({
      workflowRunId: 'wf-99',
      taskRunId: 'task-42',
      taskKey: 'notify',
      taskType: 'send-notification',
      attemptNumber: 1,
      inputJson: { submittedBy: 'anubhav' },
      dependencyOutputs: {},
    });

    expect(notifyOutput).toMatchObject({
      notified: true,
      recipient: 'anubhav',
      externalIdempotencyKey: 'wf-99:task-42',
    });
  });
});

describe('WorkerRunner', () => {
  it('returns false when queue is empty after checking expired leases', async () => {
    const repo = makeMockTaskRepo();
    const runner = new WorkerRunner({
      workerId: 'worker-test',
      pollIntervalMs: 50,
      leaseDurationMs: 5000,
      recoveryIntervalMs: 0,
      taskRepository: repo,
      taskRegistry: createDefaultTaskRegistry(),
    });

    const didWork = await runner.runOnce();
    expect(didWork).toBe(false);
    expect(repo.recoverExpiredLeases).toHaveBeenCalledTimes(1);
    expect(repo.completeTask).not.toHaveBeenCalled();
    expect(runner.getStats()).toEqual({ processed: 0, succeeded: 0, retried: 0, failed: 0 });
  });

  it('claims and completes a task on handler success', async () => {
    const claimed = makeClaimedTask();
    const repo = makeMockTaskRepo({
      claimNextTask: vi.fn().mockResolvedValue(claimed),
      completeTask: vi
        .fn()
        .mockResolvedValue({ unblockedTaskKeys: ['process'], workflowCompleted: false }),
    });
    const runner = new WorkerRunner({
      workerId: 'worker-test',
      pollIntervalMs: 50,
      leaseDurationMs: 5000,
      taskRepository: repo,
      taskRegistry: createDefaultTaskRegistry(),
    });

    const didWork = await runner.runOnce();
    expect(didWork).toBe(true);
    expect(repo.completeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        taskRunId: 'task-1',
        attemptId: 'attempt-1',
        workerId: 'worker-test',
        outputJson: expect.objectContaining({ validated: true, documentId: 'doc-101' }),
      }),
    );
    expect(runner.getStats()).toEqual({ processed: 1, succeeded: 1, retried: 0, failed: 0 });
  });

  it('schedules a retry when a transient error occurs within maxAttempts', async () => {
    const claimed = makeClaimedTask({ taskType: 'flaky-op', attemptNumber: 1, maxAttempts: 3 });
    const registry = new TaskRegistry().register('flaky-op', async () => {
      throw new TransientTaskError('DOWNSTREAM_503', 'Service temporarily unavailable');
    });
    const repo = makeMockTaskRepo({
      claimNextTask: vi.fn().mockResolvedValue(claimed),
    });
    const runner = new WorkerRunner({
      workerId: 'worker-test',
      pollIntervalMs: 50,
      leaseDurationMs: 5000,
      taskRepository: repo,
      taskRegistry: registry,
      retryPolicy: new RetryPolicyService(
        { initialDelayMs: 500, maxDelayMs: 5000, backoffMultiplier: 2 },
        () => 1,
      ),
    });

    const didWork = await runner.runOnce();
    expect(didWork).toBe(true);
    expect(repo.scheduleTaskRetry).toHaveBeenCalledWith(
      expect.objectContaining({
        taskRunId: 'task-1',
        attemptId: 'attempt-1',
        workerId: 'worker-test',
        errorCode: 'DOWNSTREAM_503',
        delayMs: 500,
      }),
    );
    expect(repo.failTaskTerminal).not.toHaveBeenCalled();
    expect(runner.getStats()).toEqual({ processed: 1, succeeded: 0, retried: 1, failed: 0 });
  });

  it('records terminal failure when maxAttempts are exhausted or error is permanent', async () => {
    const exhaustedClaim = makeClaimedTask({
      taskType: 'flaky-op',
      attemptNumber: 3,
      maxAttempts: 3,
    });
    const registry = new TaskRegistry()
      .register('flaky-op', async () => {
        throw new TransientTaskError('DOWNSTREAM_503', 'Still down');
      })
      .register('perm-op', async () => {
        throw new PermanentTaskError('BAD_INPUT', 'Never retry this');
      });

    const repo = makeMockTaskRepo({
      claimNextTask: vi
        .fn()
        .mockResolvedValueOnce(exhaustedClaim)
        .mockResolvedValueOnce(
          makeClaimedTask({ taskType: 'perm-op', attemptNumber: 1, maxAttempts: 5 }),
        ),
    });

    const runner = new WorkerRunner({
      workerId: 'worker-test',
      pollIntervalMs: 50,
      leaseDurationMs: 5000,
      taskRepository: repo,
      taskRegistry: registry,
    });

    await runner.runOnce();
    expect(repo.failTaskTerminal).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        errorCode: 'DOWNSTREAM_503',
        reason: 'MAX_ATTEMPTS_EXHAUSTED',
      }),
    );

    await runner.runOnce();
    expect(repo.failTaskTerminal).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        errorCode: 'BAD_INPUT',
        reason: 'NON_RETRYABLE_ERROR',
      }),
    );
    expect(repo.scheduleTaskRetry).not.toHaveBeenCalled();
    expect(runner.getStats()).toEqual({ processed: 2, succeeded: 0, retried: 0, failed: 2 });
  });

  it('renews lease via heartbeat and safely ignores LEASE_LOST conflicts', async () => {
    const claimed = makeClaimedTask({ taskType: 'slow-op' });
    const registry = new TaskRegistry().register('slow-op', async () => {
      await new Promise((r) => setTimeout(r, 90));
      return { done: true };
    });

    const repo = makeMockTaskRepo({
      claimNextTask: vi.fn().mockResolvedValue(claimed),
      completeTask: vi.fn().mockRejectedValue(new ConflictError('Stale lease', 'LEASE_LOST')),
    });

    const runner = new WorkerRunner({
      workerId: 'worker-stale',
      pollIntervalMs: 50,
      leaseDurationMs: 200,
      heartbeatIntervalMs: 25,
      taskRepository: repo,
      taskRegistry: registry,
    });

    await expect(runner.runOnce()).resolves.toBe(true);
    expect(repo.renewTaskLease).toHaveBeenCalled();
    expect(repo.failTaskTerminal).not.toHaveBeenCalled();
    expect(runner.getMetrics().leaseLostConflicts).toBe(1);
    expect(runner.getMetrics().leasesRenewed).toBeGreaterThanOrEqual(1);
  });
});
