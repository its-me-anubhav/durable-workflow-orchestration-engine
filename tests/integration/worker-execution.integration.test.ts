import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/repositories/prisma';
import { prismaTaskRepository } from '../../src/repositories/task.repository';
import { createDefaultTaskRegistry } from '../../src/workers/task-registry';
import { WorkerRunner } from '../../src/workers/worker-runner';

describe('PostgreSQL Integration: Milestone 3 Single Worker Execution', () => {
  const app = createApp();
  const createdDefinitionIds: string[] = [];

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  beforeEach(async () => {
    // Isolate worker polling tests from any leftover rows from aborted runs.
    await prisma.workflowRun.deleteMany({});
    await prisma.workflowDefinition.deleteMany({});
  });

  afterAll(async () => {
    for (const defId of createdDefinitionIds) {
      await prisma.workflowRun.deleteMany({ where: { definitionId: defId } });
      await prisma.workflowDefinition.deleteMany({ where: { id: defId } });
    }
    await prisma.$disconnect();
  });

  async function drainWorker(runner: WorkerRunner, maxSteps = 20): Promise<number> {
    let steps = 0;
    while (steps < maxSteps && (await runner.runOnce())) {
      steps += 1;
    }
    return steps;
  }

  it('executes a full 4-step document-review workflow end-to-end and records all transitions', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `doc-review-e2e-${Date.now()}`,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'] },
          { key: 'approval', type: 'wait-for-approval', dependsOn: ['process'] },
          { key: 'notify', type: 'send-notification', dependsOn: ['approval'] },
        ],
      });
    expect(defRes.status).toBe(201);
    const definitionId = defRes.body.data.id as string;
    createdDefinitionIds.push(definitionId);

    const runRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId,
        input: { documentId: 'contract-777', submittedBy: 'anubhav@example.com' },
      });
    expect(runRes.status).toBe(201);
    const workflowId = runRes.body.data.id as string;

    const runner = new WorkerRunner({
      workerId: 'worker-m3-e2e',
      pollIntervalMs: 50,
      leaseDurationMs: 10000,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
    });

    const executedSteps = await drainWorker(runner);
    expect(executedSteps).toBe(4);

    const wfRes = await request(app).get(`/api/workflows/${workflowId}`);
    expect(wfRes.status).toBe(200);
    expect(wfRes.body.data.status).toBe('COMPLETED');
    expect(wfRes.body.data.startedAt).not.toBeNull();
    expect(wfRes.body.data.finishedAt).not.toBeNull();
    expect(wfRes.body.data.taskSummary).toEqual({
      total: 4,
      pending: 0,
      ready: 0,
      running: 0,
      completed: 4,
      failed: 0,
      cancelled: 0,
    });
    expect(wfRes.body.data.outputJson).toMatchObject({
      validate: { validated: true, documentId: 'contract-777' },
      process: { processed: true, documentId: 'contract-777' },
      approval: { approved: true },
      notify: { notified: true, recipient: 'anubhav@example.com' },
    });

    const tasksRes = await request(app).get(`/api/workflows/${workflowId}/tasks`);
    expect(tasksRes.status).toBe(200);
    for (const task of tasksRes.body.data) {
      expect(task.status).toBe('COMPLETED');
      expect(task.attemptCount).toBe(1);
      expect(task.workerId).toBeNull();
      expect(task.leaseUntil).toBeNull();
    }

    const eventsRes = await request(app).get(`/api/workflows/${workflowId}/events?limit=50`);
    expect(eventsRes.status).toBe(200);
    const eventTypes = eventsRes.body.data.map((e: { eventType: string }) => e.eventType);
    expect(eventTypes).toContain('WORKFLOW_CREATED');
    expect(eventTypes).toContain('WORKFLOW_STARTED');
    expect(eventTypes).toContain('TASK_CLAIMED');
    expect(eventTypes).toContain('TASK_COMPLETED');
    expect(eventTypes).toContain('TASK_READY');
    expect(eventTypes[eventTypes.length - 1]).toBe('WORKFLOW_COMPLETED');
  });

  it('only unblocks a fan-in task once ALL upstream dependencies complete (diamond DAG)', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `diamond-dag-${Date.now()}`,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'branch-a', type: 'process-document', dependsOn: ['validate'] },
          { key: 'branch-b', type: 'wait-for-approval', dependsOn: ['validate'] },
          { key: 'notify', type: 'send-notification', dependsOn: ['branch-a', 'branch-b'] },
        ],
      });
    expect(defRes.status).toBe(201);
    const definitionId = defRes.body.data.id as string;
    createdDefinitionIds.push(definitionId);

    const runRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId,
        input: { documentId: 'diamond-1' },
      });
    const workflowId = runRes.body.data.id as string;

    const runner = new WorkerRunner({
      workerId: 'worker-m3-diamond',
      pollIntervalMs: 50,
      leaseDurationMs: 10000,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
    });

    // Step 1: validate runs -> unlocks branch-a & branch-b; notify must still be PENDING
    expect(await runner.runOnce()).toBe(true);
    let tasks = (await request(app).get(`/api/workflows/${workflowId}/tasks`)).body.data;
    expect(tasks.find((t: { taskKey: string }) => t.taskKey === 'notify').status).toBe('PENDING');

    // Step 2: only one branch completes -> notify must STILL remain PENDING
    expect(await runner.runOnce()).toBe(true);
    tasks = (await request(app).get(`/api/workflows/${workflowId}/tasks`)).body.data;
    expect(tasks.find((t: { taskKey: string }) => t.taskKey === 'notify').status).toBe('PENDING');

    // Step 3: second branch completes -> notify must now unlock to READY
    expect(await runner.runOnce()).toBe(true);
    tasks = (await request(app).get(`/api/workflows/${workflowId}/tasks`)).body.data;
    expect(tasks.find((t: { taskKey: string }) => t.taskKey === 'notify').status).toBe('READY');

    // Step 4: notify runs -> workflow completes
    expect(await runner.runOnce()).toBe(true);
    const wf = (await request(app).get(`/api/workflows/${workflowId}`)).body.data;
    expect(wf.status).toBe('COMPLETED');
  });

  it('persists failure state and attempt error details when validation fails', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `doc-review-fail-${Date.now()}`,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'] },
        ],
      });
    expect(defRes.status).toBe(201);
    const definitionId = defRes.body.data.id as string;
    createdDefinitionIds.push(definitionId);

    const runRes = await request(app).post('/api/workflows').send({
      definitionId,
      input: {},
    });
    const workflowId = runRes.body.data.id as string;

    const runner = new WorkerRunner({
      workerId: 'worker-m3-fail',
      pollIntervalMs: 50,
      leaseDurationMs: 10000,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
    });

    const executed = await drainWorker(runner);
    expect(executed).toBe(1);

    const wfRes = await request(app).get(`/api/workflows/${workflowId}`);
    expect(wfRes.body.data.status).toBe('FAILED');

    const tasksRes = await request(app).get(`/api/workflows/${workflowId}/tasks`);
    const validateTask = tasksRes.body.data.find(
      (t: { taskKey: string }) => t.taskKey === 'validate',
    );
    const processTask = tasksRes.body.data.find(
      (t: { taskKey: string }) => t.taskKey === 'process',
    );

    expect(validateTask.status).toBe('FAILED');
    expect(validateTask.attemptCount).toBe(1);
    expect(validateTask.latestError.code).toBe('DOCUMENT_VALIDATION_FAILED');
    expect(processTask.status).toBe('PENDING');
  });
});
