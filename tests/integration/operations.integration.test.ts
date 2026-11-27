import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/repositories/prisma';
import { prismaTaskRepository } from '../../src/repositories/task.repository';
import { RetryPolicyService } from '../../src/services/retry-policy.service';
import { createDefaultTaskRegistry } from '../../src/workers/task-registry';
import { WorkerRunner } from '../../src/workers/worker-runner';

describe('PostgreSQL Integration: Milestone 6 Operational Controls', () => {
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

  it('pauses claiming new tasks, allows in-flight task to finish, and completes upon resume', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `ops-pause-resume-${Date.now()}`,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'] },
          { key: 'notify', type: 'send-notification', dependsOn: ['process'] },
        ],
      });
    const runRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId: defRes.body.data.id,
        input: { documentId: 'pause-doc-1', submittedBy: 'anubhav' },
      });
    const workflowId = runRes.body.data.id as string;

    // Resuming a PENDING workflow that is not PAUSED must fail with 409
    expect((await request(app).post(`/api/workflows/${workflowId}/resume`)).status).toBe(409);

    const runner = new WorkerRunner({
      workerId: 'worker-m6-pause',
      pollIntervalMs: 25,
      leaseDurationMs: 5000,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
    });

    // Step 1: validate runs -> workflow is RUNNING, process is READY
    expect(await runner.runOnce()).toBe(true);

    // Pause blocks new claims
    const pauseRes = await request(app).post(`/api/workflows/${workflowId}/pause`);
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.data.status).toBe('PAUSED');

    expect(await runner.runOnce()).toBe(false);

    // Resume makes READY task eligible again and workflow finishes
    const resumeRes = await request(app).post(`/api/workflows/${workflowId}/resume`);
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.data.status).toBe('RUNNING');

    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(false);

    const finalWf = await request(app).get(`/api/workflows/${workflowId}`);
    expect(finalWf.body.data.status).toBe('COMPLETED');
    expect((await request(app).post(`/api/workflows/${workflowId}/pause`)).status).toBe(409);

    // Edge case: pause while the final task is in-flight, complete task while PAUSED, then resume
    const oneStepDef = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `ops-inflight-pause-${Date.now()}`,
        version: 1,
        tasks: [{ key: 'validate', type: 'validate-document', dependsOn: [] }],
      });
    const oneStepRun = await request(app)
      .post('/api/workflows')
      .send({ definitionId: oneStepDef.body.data.id, input: { documentId: 'inflight-1' } });
    const wf2Id = oneStepRun.body.data.id as string;

    const claim = await prismaTaskRepository.claimNextTask({
      workerId: 'worker-inflight',
      leaseDurationMs: 5000,
    });
    expect(claim).not.toBeNull();

    const p2 = await request(app).post(`/api/workflows/${wf2Id}/pause`);
    expect(p2.status).toBe(200);

    await prismaTaskRepository.completeTask({
      taskRunId: claim!.taskRunId,
      attemptId: claim!.attemptId,
      workerId: 'worker-inflight',
      outputJson: { validated: true },
    });
    expect((await request(app).get(`/api/workflows/${wf2Id}`)).body.data.status).toBe('PAUSED');

    const r2 = await request(app).post(`/api/workflows/${wf2Id}/resume`);
    expect(r2.status).toBe(200);
    expect(r2.body.data.status).toBe('COMPLETED');
  });

  it('cancels pending/ready tasks idempotently and prevents cancelled workflows from progressing', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `ops-cancel-${Date.now()}`,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'] },
          { key: 'notify', type: 'send-notification', dependsOn: ['process'] },
        ],
      });
    const runRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId: defRes.body.data.id,
        input: { documentId: 'cancel-doc-1' },
      });
    const workflowId = runRes.body.data.id as string;

    // Claim `validate` in-flight, then cancel workflow while `process` & `notify` are PENDING
    const claim = await prismaTaskRepository.claimNextTask({
      workerId: 'worker-before-cancel',
      leaseDurationMs: 5000,
    });
    expect(claim?.taskKey).toBe('validate');

    const cancel1 = await request(app).post(`/api/workflows/${workflowId}/cancel`);
    expect(cancel1.status).toBe(200);
    expect(cancel1.body.data.status).toBe('CANCELLED');
    expect(cancel1.body.meta.alreadyCancelled).toBe(false);

    // Idempotent second cancel returns 200 without errors
    const cancel2 = await request(app).post(`/api/workflows/${workflowId}/cancel`);
    expect(cancel2.status).toBe(200);
    expect(cancel2.body.meta.alreadyCancelled).toBe(true);

    // Heartbeat detects workflow cancellation and rejects renewal
    const renewed = await prismaTaskRepository.renewTaskLease({
      taskRunId: claim!.taskRunId,
      workerId: 'worker-before-cancel',
      leaseDurationMs: 5000,
    });
    expect(renewed).toBe(false);

    // Even if in-flight task finishes, downstream tasks remain CANCELLED and workflow stays CANCELLED
    await prismaTaskRepository.completeTask({
      taskRunId: claim!.taskRunId,
      attemptId: claim!.attemptId,
      workerId: 'worker-before-cancel',
      outputJson: { validated: true },
    });

    const wfAfter = await request(app).get(`/api/workflows/${workflowId}`);
    expect(wfAfter.body.data.status).toBe('CANCELLED');

    const tasksAfter = await request(app).get(`/api/workflows/${workflowId}/tasks`);
    expect(
      tasksAfter.body.data.find((t: { taskKey: string }) => t.taskKey === 'process').status,
    ).toBe('CANCELLED');
    expect(
      tasksAfter.body.data.find((t: { taskKey: string }) => t.taskKey === 'notify').status,
    ).toBe('CANCELLED');
  });

  it('manually retries a failed task while preserving prior attempts and reopening the workflow', async () => {
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: `ops-manual-retry-${Date.now()}`,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'], maxAttempts: 2 },
          { key: 'notify', type: 'send-notification', dependsOn: ['process'] },
        ],
      });
    const runRes = await request(app)
      .post('/api/workflows')
      .send({
        definitionId: defRes.body.data.id,
        input: {
          documentId: 'manual-retry-1',
          submittedBy: 'anubhav',
          simulateTransientFailures: { process: 2 },
        },
      });
    const workflowId = runRes.body.data.id as string;

    // Resuming a PENDING workflow that is not PAUSED must fail with 409
    expect((await request(app).post(`/api/workflows/${workflowId}/resume`)).status).toBe(409);

    const runner = new WorkerRunner({
      workerId: 'worker-m6-retry',
      pollIntervalMs: 20,
      leaseDurationMs: 5000,
      taskRepository: prismaTaskRepository,
      taskRegistry: createDefaultTaskRegistry(),
      retryPolicy: new RetryPolicyService(
        { initialDelayMs: 20, maxDelayMs: 40, backoffMultiplier: 1 },
        () => 1,
      ),
    });

    // validate succeeds; process attempt 1 schedules retry; wait 40ms -> attempt 2 hits maxAttempts=2 -> FAILED
    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(true);
    await new Promise((r) => setTimeout(r, 45));
    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(false);

    expect((await request(app).get(`/api/workflows/${workflowId}`)).body.data.status).toBe(
      'FAILED',
    );
    const tasksBefore = (await request(app).get(`/api/workflows/${workflowId}/tasks`)).body.data;
    const failedProcessTask = tasksBefore.find((t: { taskKey: string }) => t.taskKey === 'process');
    expect(failedProcessTask.status).toBe('FAILED');
    expect(failedProcessTask.attemptCount).toBe(2);

    // Operator triggers manual retry -> task becomes READY, maxAttempts bumped to 3, workflow reopens to RUNNING
    const retryRes = await request(app).post(`/api/tasks/${failedProcessTask.id}/retry`);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.meta.workflowReopened).toBe(true);
    expect(retryRes.body.data.status).toBe('READY');
    expect(retryRes.body.data.maxAttempts).toBe(3);
    expect(retryRes.body.data.attemptCount).toBe(2);

    // Worker executes process (attempt 3 -> succeeds) and notify -> workflow COMPLETED!
    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(true);
    expect(await runner.runOnce()).toBe(false);

    const finalWf = await request(app).get(`/api/workflows/${workflowId}`);
    expect(finalWf.body.data.status).toBe('COMPLETED');

    const tasksAfter = (await request(app).get(`/api/workflows/${workflowId}/tasks`)).body.data;
    const processAfter = tasksAfter.find((t: { taskKey: string }) => t.taskKey === 'process');
    expect(processAfter.attemptCount).toBe(3);
    expect(processAfter.attempts).toHaveLength(3);
    expect(processAfter.attempts.map((a: { status: string }) => a.status)).toEqual([
      'FAILED',
      'FAILED',
      'SUCCEEDED',
    ]);

    // Retrying an already COMPLETED task must return 409 Conflict
    const invalidRetry = await request(app).post(`/api/tasks/${processAfter.id}/retry`);
    expect(invalidRetry.status).toBe(409);

    const events = (await request(app).get(`/api/workflows/${workflowId}/events?limit=50`)).body
      .data;
    const eventTypes = events.map((e: { eventType: string }) => e.eventType);
    expect(eventTypes).toContain('TASK_MANUAL_RETRY_REQUESTED');
    expect(eventTypes).toContain('WORKFLOW_REOPENED');
    expect(eventTypes[eventTypes.length - 1]).toBe('WORKFLOW_COMPLETED');
  });
});
