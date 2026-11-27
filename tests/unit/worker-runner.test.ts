import { describe, expect, it, vi } from 'vitest';
import { PermanentTaskError } from '../../src/errors/task-error';
import { ClaimedTask, TaskRepository } from '../../src/repositories/task.repository';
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
  it('returns false when queue is empty', async () => {
    const repo: TaskRepository = {
      claimNextTask: vi.fn().mockResolvedValue(null),
      completeTask: vi.fn(),
      failTaskTerminal: vi.fn(),
    };
    const runner = new WorkerRunner({
      workerId: 'worker-test',
      pollIntervalMs: 50,
      leaseDurationMs: 5000,
      taskRepository: repo,
      taskRegistry: createDefaultTaskRegistry(),
    });

    const didWork = await runner.runOnce();
    expect(didWork).toBe(false);
    expect(repo.completeTask).not.toHaveBeenCalled();
    expect(runner.getStats()).toEqual({ processed: 0, succeeded: 0, failed: 0 });
  });

  it('claims and completes a task on handler success', async () => {
    const claimed = makeClaimedTask();
    const repo: TaskRepository = {
      claimNextTask: vi.fn().mockResolvedValue(claimed),
      completeTask: vi
        .fn()
        .mockResolvedValue({ unblockedTaskKeys: ['process'], workflowCompleted: false }),
      failTaskTerminal: vi.fn(),
    };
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
    expect(runner.getStats()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
  });

  it('records terminal failure when handler throws an unexpected error', async () => {
    const claimed = makeClaimedTask({ taskType: 'custom-boom' });
    const registry = new TaskRegistry().register('custom-boom', async () => {
      throw new Error('Unexpected downstream crash');
    });
    const repo: TaskRepository = {
      claimNextTask: vi.fn().mockResolvedValue(claimed),
      completeTask: vi.fn(),
      failTaskTerminal: vi.fn().mockResolvedValue({ workflowFailed: true }),
    };
    const runner = new WorkerRunner({
      workerId: 'worker-test',
      pollIntervalMs: 50,
      leaseDurationMs: 5000,
      taskRepository: repo,
      taskRegistry: registry,
    });

    const didWork = await runner.runOnce();
    expect(didWork).toBe(true);
    expect(repo.failTaskTerminal).toHaveBeenCalledWith({
      taskRunId: 'task-1',
      attemptId: 'attempt-1',
      workerId: 'worker-test',
      errorCode: 'UNHANDLED_TASK_ERROR',
      errorMessage: 'Unexpected downstream crash',
    });
    expect(runner.getStats()).toEqual({ processed: 1, succeeded: 0, failed: 1 });
  });
});
