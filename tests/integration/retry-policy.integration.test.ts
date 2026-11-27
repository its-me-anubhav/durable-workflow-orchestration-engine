import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/repositories/prisma';
import { prismaTaskRepository } from '../../src/repositories/task.repository';
import { RetryPolicyService } from '../../src/services/retry-policy.service';
import { createDefaultTaskRegistry } from '../../src/workers/task-registry';
import { WorkerRunner } from '../../src/workers/worker-runner';

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('PostgreSQL Integration: Milestone 4 Retry Policy', () => {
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

  it('retries transient failures after backoff delay and completes workflow on subsequent attempt', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `retry-success-${Date.now()}`,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'notify', type: 'send-notification', dependsOn: ['validate'], maxAttempts: 3 },
        ],
      });
    expect(defRes.status).toBe(201);
    const definitionId = defRes.body.data.id as string;

    const runRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId,
        input: {
          documentId: 'retry-doc-1',
          submittedBy: 'anubhav',
          simulateTransientFailures: { notify: 2 },
        },
      });
    expect(runRes.status).toBe(201);
    const workflowId = runRes.body.data.id as string;

    const runner = new WorkerRunner({
      workerId: 'worker-m4-retry',
      pollIntervalMs: 30,
      leaseDurationMs: 10000,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
      retryPolicy: new RetryPolicyService(
        { initialDelayMs: 300, maxDelayMs: 1000, backoffMultiplier: 2 },
        () => 1,
      ),
    });

    // Step 1: validate completes and unlocks notify
    expect(await runner.runOnce()).toBe(true);
    // Step 2: notify attempt 1 fails transiently -> scheduled 300ms later
    expect(await runner.runOnce()).toBe(true);
    // Immediately polling again before retryAt must NOT claim notify early
    expect(await runner.runOnce()).toBe(false);

    // Wait for attempt 1 backoff -> attempt 2 fails transiently (600ms backoff)
    await waitMs(350);
    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(false);

    // Wait for attempt 2 backoff -> attempt 3 succeeds!
    await waitMs(650);
    expect(await runner.runOnce()).toBe(true);

    const wfRes = await request(app).get(`/api/workflows/${workflowId}`);
    expect(wfRes.status).toBe(200);
    expect(wfRes.body.data.status).toBe('COMPLETED');

    const tasksRes = await request(app).get(`/api/workflows/${workflowId}/tasks`);
    const notifyTask = tasksRes.body.data.find((t: { taskKey: string }) => t.taskKey === 'notify');
    expect(notifyTask.status).toBe('COMPLETED');
    expect(notifyTask.attemptCount).toBe(3);
    expect(notifyTask.attempts).toHaveLength(3);
    expect(notifyTask.attempts.map((a: { status: string }) => a.status)).toEqual([
      'FAILED',
      'FAILED',
      'SUCCEEDED',
    ]);

    const eventsRes = await request(app).get(`/api/workflows/${workflowId}/events?limit=50`);
    const retryEvents = eventsRes.body.data.filter(
      (e: { eventType: string }) => e.eventType === 'TASK_RETRY_SCHEDULED',
    );
    expect(retryEvents).toHaveLength(2);
  });

  it('transitions to terminal FAILED once maxAttempts are exhausted without infinite retries', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `retry-exhausted-${Date.now()}`,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'], maxAttempts: 2 },
        ],
      });
    const definitionId = defRes.body.data.id as string;

    const runRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId,
        input: {
          documentId: 'retry-exhaust-1',
          simulateTransientFailures: { process: 10 },
        },
      });
    const workflowId = runRes.body.data.id as string;

    const runner = new WorkerRunner({
      workerId: 'worker-m4-exhaust',
      pollIntervalMs: 20,
      leaseDurationMs: 10000,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
      retryPolicy: new RetryPolicyService(
        { initialDelayMs: 60, maxDelayMs: 200, backoffMultiplier: 2 },
        () => 1,
      ),
    });

    // validate -> process attempt 1 (retries) -> wait -> process attempt 2 (terminal fail)
    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(true);
    await waitMs(90);
    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(false);

    const wfRes = await request(app).get(`/api/workflows/${workflowId}`);
    expect(wfRes.body.data.status).toBe('FAILED');

    const tasksRes = await request(app).get(`/api/workflows/${workflowId}/tasks`);
    const processTask = tasksRes.body.data.find(
      (t: { taskKey: string }) => t.taskKey === 'process',
    );
    expect(processTask.status).toBe('FAILED');
    expect(processTask.attemptCount).toBe(2);
    expect(processTask.attempts).toHaveLength(2);
  });

  it('does not retry permanent validation errors even when maxAttempts > 1', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `perm-no-retry-${Date.now()}`,
        version: 1,
        tasks: [{ key: 'validate', type: 'validate-document', dependsOn: [], maxAttempts: 5 }],
      });
    const definitionId = defRes.body.data.id as string;

    const runRes = await request(app).post('/api/workflows').send({
      definitionId,
      input: {},
    });
    const workflowId = runRes.body.data.id as string;

    const runner = new WorkerRunner({
      workerId: 'worker-m4-perm',
      pollIntervalMs: 20,
      leaseDurationMs: 10000,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
    });

    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(false);

    const wfRes = await request(app).get(`/api/workflows/${workflowId}`);
    expect(wfRes.body.data.status).toBe('FAILED');

    const tasksRes = await request(app).get(`/api/workflows/${workflowId}/tasks`);
    expect(tasksRes.body.data[0].attemptCount).toBe(1);
    expect(tasksRes.body.data[0].attempts).toHaveLength(1);

    const eventsRes = await request(app).get(`/api/workflows/${workflowId}/events`);
    const retryEvents = eventsRes.body.data.filter(
      (e: { eventType: string }) => e.eventType === 'TASK_RETRY_SCHEDULED',
    );
    expect(retryEvents).toHaveLength(0);
  });
});
