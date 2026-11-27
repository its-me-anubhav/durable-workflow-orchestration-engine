import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ConflictError } from '../../src/errors/app-error';
import { prisma } from '../../src/repositories/prisma';
import { prismaTaskRepository } from '../../src/repositories/task.repository';
import { createDefaultTaskRegistry, TaskRegistry } from '../../src/workers/task-registry';
import { WorkerRunner } from '../../src/workers/worker-runner';

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('PostgreSQL Integration: Milestone 5 Concurrency & Crash Recovery', () => {
  const app = createApp();

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  beforeEach(async () => {
    await prisma.workflowRun.deleteMany({});
    await prisma.workflowDefinition.deleteMany({});
  });

  afterAll(async () => {
    await prisma.workflowRun.deleteMany({});
    await prisma.workflowDefinition.deleteMany({});
    await prisma.$disconnect();
  });

  it('allows multiple workers to race safely without double-claiming any task', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `concurrent-flow-${Date.now()}`,
        version: 1,
        tasks: [{ key: 'process', type: 'process-document', dependsOn: [] }],
      });
    expect(defRes.status).toBe(201);
    const definitionId = defRes.body.data.id as string;

    const workflowIds: string[] = [];
    for (let i = 0; i < 9; i++) {
      const runRes = await request(app)
        .post('/api/workflows')
        .send({
          definitionId,
          input: { documentId: `doc-${i}`, simulateDelayMs: { process: 60 } },
        });
      expect(runRes.status).toBe(201);
      workflowIds.push(runRes.body.data.id as string);
    }

    const executedByWorker = new Map<string, string[]>();
    const createTrackedRegistry = (workerName: string): TaskRegistry => {
      const reg = new TaskRegistry();
      reg.register('process-document', async (ctx) => {
        const list = executedByWorker.get(workerName) ?? [];
        list.push(ctx.taskRunId);
        executedByWorker.set(workerName, list);
        await waitMs(60);
        return { processed: true, workerName };
      });
      return reg;
    };

    const workers = ['worker-c1', 'worker-c2', 'worker-c3'].map(
      (id) =>
        new WorkerRunner({
          workerId: id,
          pollIntervalMs: 15,
          leaseDurationMs: 5000,
          recoveryIntervalMs: 5000,
          taskRepository: prismaTaskRepository,
          taskRegistry: createTrackedRegistry(id),
        }),
    );

    await Promise.all(
      workers.map(async (w) => {
        while (await w.runOnce()) {
          // drain available work concurrently
        }
      }),
    );

    const allExecutedTaskIds = [...executedByWorker.values()].flat();
    expect(allExecutedTaskIds).toHaveLength(9);
    expect(new Set(allExecutedTaskIds).size).toBe(9);

    const attempts = await prisma.taskAttempt.findMany();
    expect(attempts).toHaveLength(9);
    expect(attempts.every((a) => a.status === 'SUCCEEDED' && a.attemptNumber === 1)).toBe(true);

    const completedRuns = await prisma.workflowRun.count({
      where: { id: { in: workflowIds }, status: 'COMPLETED' },
    });
    expect(completedRuns).toBe(9);
  });

  it('recovers stalled tasks after worker crash and prevents stale worker overwrites', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `crash-recovery-${Date.now()}`,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'], maxAttempts: 3 },
          { key: 'notify', type: 'send-notification', dependsOn: ['process'] },
        ],
      });
    const definitionId = defRes.body.data.id as string;

    const runRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId,
        input: { documentId: 'crash-doc-1', submittedBy: 'anubhav' },
      });
    const workflowId = runRes.body.data.id as string;

    // 1. Healthy worker completes validate -> unlocks process
    const recoveryWorker = new WorkerRunner({
      workerId: 'worker-healthy',
      pollIntervalMs: 25,
      leaseDurationMs: 5000,
      recoveryIntervalMs: 0,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
    });
    expect(await recoveryWorker.runOnce()).toBe(true);

    // 2. Simulate crashed worker claiming `process` with a 200ms lease and never finishing it
    const crashedClaim = await prismaTaskRepository.claimNextTask({
      workerId: 'worker-crashed',
      leaseDurationMs: 200,
    });
    expect(crashedClaim?.taskKey).toBe('process');

    // 3. Before lease expires, recovery worker must NOT reclaim or steal `process`
    expect(await recoveryWorker.runOnce()).toBe(false);

    // 4. Wait for crashed worker's lease to expire
    await waitMs(250);

    // 5. Healthy worker recovers expired lease, executes process (attempt 2) and notify
    expect(await recoveryWorker.runOnce()).toBe(true);
    expect(await recoveryWorker.runOnce()).toBe(true);
    expect(await recoveryWorker.runOnce()).toBe(false);

    // 6. If crashed worker later wakes up and tries to write its stale completion, it gets LEASE_LOST
    await expect(
      prismaTaskRepository.completeTask({
        taskRunId: crashedClaim!.taskRunId,
        attemptId: crashedClaim!.attemptId,
        workerId: 'worker-crashed',
        outputJson: { stale: true },
      }),
    ).rejects.toThrow(ConflictError);

    const wfRes = await request(app).get(`/api/workflows/${workflowId}`);
    expect(wfRes.body.data.status).toBe('COMPLETED');

    const tasksRes = await request(app).get(`/api/workflows/${workflowId}/tasks`);
    const processTask = tasksRes.body.data.find(
      (t: { taskKey: string }) => t.taskKey === 'process',
    );
    expect(processTask.status).toBe('COMPLETED');
    expect(processTask.attemptCount).toBe(2);
    expect(processTask.attempts.map((a: { status: string }) => a.status)).toEqual([
      'TIMED_OUT',
      'SUCCEEDED',
    ]);
    expect(processTask.attempts[0].errorCode).toBe('WORKER_LEASE_EXPIRED');

    const eventsRes = await request(app).get(`/api/workflows/${workflowId}/events?limit=50`);
    const eventTypes = eventsRes.body.data.map((e: { eventType: string }) => e.eventType);
    expect(eventTypes).toContain('TASK_LEASE_EXPIRED');
    expect(recoveryWorker.getMetrics().leasesExpiredRecovered).toBe(1);
  });

  it('renews lease via heartbeats on slow tasks and terminates crash-looping tasks at maxAttempts', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `heartbeat-and-poison-${Date.now()}`,
        version: 1,
        tasks: [{ key: 'process', type: 'process-document', dependsOn: [], maxAttempts: 1 }],
      });
    const definitionId = defRes.body.data.id as string;

    // Part A: Slow task outlives leaseDurationMs (250ms) safely because heartbeat renews every 60ms
    const slowRunRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId,
        input: { documentId: 'slow-doc', simulateDelayMs: { process: 450 } },
      });
    const slowWorkflowId = slowRunRes.body.data.id as string;

    const slowWorker = new WorkerRunner({
      workerId: 'worker-heartbeat',
      pollIntervalMs: 25,
      leaseDurationMs: 250,
      heartbeatIntervalMs: 60,
      recoveryIntervalMs: 1000,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
    });

    const slowExecution = slowWorker.runOnce();
    await waitMs(300);
    // Mid-execution past initial 250ms lease: recovery must see 0 expired leases due to heartbeats!
    const midRecovery = await prismaTaskRepository.recoverExpiredLeases({
      recoveredByWorkerId: 'observer',
    });
    expect(midRecovery.recoveredToReadyCount + midRecovery.failedMaxAttemptsCount).toBe(0);

    await slowExecution;
    expect(slowWorker.getMetrics().leasesRenewed).toBeGreaterThanOrEqual(2);
    const slowWfRes = await request(app).get(`/api/workflows/${slowWorkflowId}`);
    expect(slowWfRes.body.data.status).toBe('COMPLETED');

    // Part B: Task with maxAttempts=1 whose worker crashes -> recovery marks it terminal FAILED
    const poisonRunRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId,
        input: { documentId: 'poison-doc' },
      });
    const poisonWorkflowId = poisonRunRes.body.data.id as string;

    const crashed = await prismaTaskRepository.claimNextTask({
      workerId: 'worker-oom',
      leaseDurationMs: 120,
    });
    expect(crashed).not.toBeNull();

    await waitMs(170);
    const recovery = await prismaTaskRepository.recoverExpiredLeases({
      recoveredByWorkerId: 'worker-sweeper',
    });
    expect(recovery.failedMaxAttemptsCount).toBe(1);

    const poisonWfRes = await request(app).get(`/api/workflows/${poisonWorkflowId}`);
    expect(poisonWfRes.body.data.status).toBe('FAILED');
  });
});
