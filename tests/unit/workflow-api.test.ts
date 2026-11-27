import crypto from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { ConflictError, NotFoundError } from '../../src/errors/app-error';
import { TaskRepository } from '../../src/repositories/task.repository';
import { WorkflowDefinitionRepository } from '../../src/repositories/workflow-definition.repository';
import {
  buildTaskSummary,
  CreateWorkflowRunParams,
  WorkflowRepository,
} from '../../src/repositories/workflow.repository';
import {
  assertTaskTransition,
  assertWorkflowTransition,
} from '../../src/services/state-machine.service';
import {
  TaskRunRecord,
  WorkflowDefinitionRecord,
  WorkflowEventRecord,
  WorkflowRunWithSummary,
} from '../../src/types/domain.types';
import { TaskStatus, WorkflowStatus } from '../../src/types/workflow.types';

function createInMemoryRepos(): {
  definitionRepository: WorkflowDefinitionRepository;
  workflowRepository: WorkflowRepository;
  taskRepository: TaskRepository;
} {
  const definitions = new Map<string, WorkflowDefinitionRecord>();
  const runs = new Map<string, WorkflowRunWithSummary>();
  const tasksByRun = new Map<string, TaskRunRecord[]>();
  const eventsByRun = new Map<string, WorkflowEventRecord[]>();

  const refreshSummary = (runId: string): void => {
    const run = runs.get(runId);
    const tasks = tasksByRun.get(runId);
    if (run && tasks) {
      run.taskSummary = buildTaskSummary(tasks.map((t) => t.status));
    }
  };

  const definitionRepository: WorkflowDefinitionRepository = {
    async create(input) {
      for (const def of definitions.values()) {
        if (def.name === input.name && def.version === input.version) {
          throw new ConflictError(
            `Workflow definition "${input.name}" version ${input.version} already exists`,
            'DEFINITION_ALREADY_EXISTS',
          );
        }
      }
      const record: WorkflowDefinitionRecord = {
        id: crypto.randomUUID(),
        name: input.name,
        version: input.version,
        definitionJson: {
          tasks: input.tasks.map((t) => ({
            key: t.key,
            type: t.type,
            dependsOn: [...t.dependsOn],
            ...(t.maxAttempts !== undefined ? { maxAttempts: t.maxAttempts } : {}),
          })),
        },
        createdAt: new Date(),
      };
      definitions.set(record.id, record);
      return record;
    },

    async findById(id) {
      return definitions.get(id) ?? null;
    },

    async list(query) {
      const filtered = [...definitions.values()]
        .filter((d) => (!query.name ? true : d.name === query.name))
        .sort((a, b) => a.name.localeCompare(b.name) || b.version - a.version);
      return {
        items: filtered.slice(query.offset, query.offset + query.limit),
        total: filtered.length,
        limit: query.limit,
        offset: query.offset,
      };
    },
  };

  const workflowRepository: WorkflowRepository = {
    async createRun(params: CreateWorkflowRunParams) {
      if (params.idempotencyKey) {
        for (const existing of runs.values()) {
          if (existing.idempotencyKey === params.idempotencyKey) {
            return { run: existing, created: false };
          }
        }
      }

      const now = new Date();
      const runId = crypto.randomUUID();
      const taskRecords: TaskRunRecord[] = params.tasks.map((task) => ({
        id: crypto.randomUUID(),
        workflowRunId: runId,
        taskKey: task.key,
        taskType: task.type,
        status: task.dependsOn.length === 0 ? 'READY' : 'PENDING',
        inputJson: params.inputJson,
        outputJson: null,
        attemptCount: 0,
        maxAttempts: task.maxAttempts ?? 3,
        retryAt: null,
        leaseUntil: null,
        workerId: null,
        dependsOnTaskKeys: [...task.dependsOn],
        attempts: [],
        latestError: null,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
      }));

      const run: WorkflowRunWithSummary = {
        id: runId,
        definitionId: params.definitionId,
        definitionVersion: params.definitionVersion,
        status: 'PENDING',
        idempotencyKey: params.idempotencyKey ?? null,
        inputJson: params.inputJson,
        outputJson: null,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
        taskSummary: buildTaskSummary(taskRecords.map((t) => t.status)),
      };

      runs.set(runId, run);
      tasksByRun.set(runId, taskRecords);
      eventsByRun.set(runId, [
        {
          id: crypto.randomUUID(),
          workflowRunId: runId,
          taskRunId: null,
          eventType: 'WORKFLOW_CREATED',
          payloadJson: {
            definitionId: params.definitionId,
            definitionVersion: params.definitionVersion,
            taskCount: taskRecords.length,
          },
          createdAt: now,
        },
      ]);

      return { run, created: true };
    },

    async listRuns(query) {
      const filtered = [...runs.values()]
        .filter((r) => (!query.status ? true : r.status === query.status))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return {
        items: filtered.slice(query.offset, query.offset + query.limit),
        total: filtered.length,
        limit: query.limit,
        offset: query.offset,
      };
    },

    async findRunById(id) {
      return runs.get(id) ?? null;
    },

    async findRunByIdempotencyKey(idempotencyKey) {
      for (const run of runs.values()) {
        if (run.idempotencyKey === idempotencyKey) return run;
      }
      return null;
    },

    async listTasksByWorkflowId(workflowRunId) {
      return tasksByRun.get(workflowRunId) ?? [];
    },

    async listEventsByWorkflowId(workflowRunId, query) {
      const all = eventsByRun.get(workflowRunId) ?? [];
      return {
        items: all.slice(query.offset, query.offset + query.limit),
        total: all.length,
        limit: query.limit,
        offset: query.offset,
      };
    },

    async pauseRun(id) {
      const run = runs.get(id);
      if (!run) throw new NotFoundError(`Workflow run "${id}" not found`, 'WORKFLOW_NOT_FOUND');
      assertWorkflowTransition(run.status, 'PAUSED');
      run.status = 'PAUSED';
      eventsByRun.get(id)?.push({
        id: crypto.randomUUID(),
        workflowRunId: id,
        taskRunId: null,
        eventType: 'WORKFLOW_PAUSED',
        payloadJson: {},
        createdAt: new Date(),
      });
      return run;
    },

    async resumeRun(id) {
      const run = runs.get(id);
      if (!run) throw new NotFoundError(`Workflow run "${id}" not found`, 'WORKFLOW_NOT_FOUND');
      if (run.status !== 'PAUSED') {
        throw new ConflictError(
          `Cannot resume workflow from status ${run.status}; workflow must be PAUSED`,
        );
      }
      assertWorkflowTransition(run.status, 'RUNNING');
      run.status = 'RUNNING';
      eventsByRun.get(id)?.push({
        id: crypto.randomUUID(),
        workflowRunId: id,
        taskRunId: null,
        eventType: 'WORKFLOW_RESUMED',
        payloadJson: {},
        createdAt: new Date(),
      });
      return run;
    },

    async cancelRun(id) {
      const run = runs.get(id);
      if (!run) throw new NotFoundError(`Workflow run "${id}" not found`, 'WORKFLOW_NOT_FOUND');
      if (run.status === 'CANCELLED') return { run, alreadyCancelled: true };
      assertWorkflowTransition(run.status, 'CANCELLED');
      run.status = 'CANCELLED';
      for (const t of tasksByRun.get(id) ?? []) {
        if (t.status === 'PENDING' || t.status === 'READY') {
          t.status = 'CANCELLED';
        }
      }
      refreshSummary(id);
      eventsByRun.get(id)?.push({
        id: crypto.randomUUID(),
        workflowRunId: id,
        taskRunId: null,
        eventType: 'WORKFLOW_CANCELLED',
        payloadJson: {},
        createdAt: new Date(),
      });
      return { run, alreadyCancelled: false };
    },
  };

  const taskRepository: TaskRepository = {
    async claimNextTask() {
      return null;
    },
    async completeTask() {
      return { unblockedTaskKeys: [], workflowCompleted: false };
    },
    async scheduleTaskRetry() {
      return { retryAt: new Date() };
    },
    async failTaskTerminal() {
      return { workflowFailed: false };
    },
    async renewTaskLease() {
      return true;
    },
    async recoverExpiredLeases() {
      return {
        recoveredToReadyCount: 0,
        failedMaxAttemptsCount: 0,
        cancelledCount: 0,
        recoveredTaskIds: [],
      };
    },
    async retryFailedTask(taskRunId) {
      for (const [runId, tasks] of tasksByRun.entries()) {
        const task = tasks.find((t) => t.id === taskRunId);
        if (!task) continue;

        const run = runs.get(runId)!;
        if (run.status === 'COMPLETED' || run.status === 'CANCELLED') {
          throw new ConflictError(`Cannot retry when workflow is ${run.status}`);
        }
        assertTaskTransition(task.status as TaskStatus, 'READY');
        task.status = 'READY';
        task.maxAttempts = Math.max(task.maxAttempts, task.attemptCount + 1);

        let workflowReopened = false;
        if (run.status === ('FAILED' as WorkflowStatus)) {
          assertWorkflowTransition('FAILED', 'RUNNING');
          run.status = 'RUNNING';
          workflowReopened = true;
        }
        refreshSummary(runId);
        return { task, workflowReopened };
      }
      throw new NotFoundError(`Task run "${taskRunId}" not found`, 'TASK_NOT_FOUND');
    },
  };

  return { definitionRepository, workflowRepository, taskRepository };
}

describe('Milestone 2 & 6 Workflow Definitions, Runs, and Operations API', () => {
  it('GET /ready reports 200 when database is connected and 503 when disconnected', async () => {
    const readyApp = createApp({
      ...createInMemoryRepos(),
      checkDatabaseReadiness: async () => true,
    });
    const readyRes = await request(readyApp).get('/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.checks.database).toBe('connected');

    const downApp = createApp({
      ...createInMemoryRepos(),
      checkDatabaseReadiness: async () => false,
    });
    const downRes = await request(downApp).get('/ready');
    expect(downRes.status).toBe(503);
    expect(downRes.body.checks.database).toBe('disconnected');
  });

  it('creates, lists, and fetches workflow definitions while rejecting duplicates and invalid input', async () => {
    const app = createApp({ ...createInMemoryRepos(), checkDatabaseReadiness: async () => true });

    const payload = {
      name: 'document-review',
      version: 1,
      tasks: [
        { key: 'validate', type: 'validate-document', dependsOn: [] },
        { key: 'process', type: 'process-document', dependsOn: ['validate'] },
        { key: 'approval', type: 'wait-for-approval', dependsOn: ['process'] },
        { key: 'notify', type: 'send-notification', dependsOn: ['approval'] },
      ],
    };

    const createRes = await request(app).post('/api/workflow-definitions').send(payload);
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.name).toBe('document-review');
    const defId = createRes.body.data.id as string;

    const dupRes = await request(app).post('/api/workflow-definitions').send(payload);
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('DEFINITION_ALREADY_EXISTS');

    const invalidRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: 'bad-cycle',
        version: 1,
        tasks: [
          { key: 'a', type: 'validate-document', dependsOn: ['b'] },
          { key: 'b', type: 'process-document', dependsOn: ['a'] },
        ],
      });
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.error.code).toBe('VALIDATION_ERROR');

    const listRes = await request(app).get('/api/workflow-definitions?name=document-review');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.meta.total).toBe(1);

    const getRes = await request(app).get(`/api/workflow-definitions/${defId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.id).toBe(defId);

    const badUuidRes = await request(app).get('/api/workflow-definitions/not-a-uuid');
    expect(badUuidRes.status).toBe(400);

    const missingRes = await request(app).get(`/api/workflow-definitions/${crypto.randomUUID()}`);
    expect(missingRes.status).toBe(404);
  });

  it('starts a workflow run, marks root tasks READY, handles idempotency, and returns tasks and events', async () => {
    const app = createApp({ ...createInMemoryRepos(), checkDatabaseReadiness: async () => true });

    const def1Res = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: 'document-review',
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'] },
          { key: 'approval', type: 'wait-for-approval', dependsOn: ['process'] },
          { key: 'notify', type: 'send-notification', dependsOn: ['approval'] },
        ],
      });
    const def1Id = def1Res.body.data.id as string;

    const def2Res = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: 'other-flow',
        version: 1,
        tasks: [{ key: 'validate', type: 'validate-document', dependsOn: [] }],
      });
    const def2Id = def2Res.body.data.id as string;

    const startRes = await request(app)
      .post('/api/workflows')
      .set('Idempotency-Key', 'doc-123')
      .send({
        definitionId: def1Id,
        input: { documentId: 'doc-123', submittedBy: 'alice' },
      });
    expect(startRes.status).toBe(201);
    expect(startRes.body.meta.idempotentReplay).toBe(false);
    expect(startRes.body.data.status).toBe('PENDING');
    expect(startRes.body.data.taskSummary).toEqual({
      total: 4,
      pending: 3,
      ready: 1,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    });

    const workflowId = startRes.body.data.id as string;

    const replayRes = await request(app)
      .post('/api/workflows')
      .set('Idempotency-Key', 'doc-123')
      .send({
        definitionId: def1Id,
        input: { documentId: 'doc-123', submittedBy: 'alice' },
      });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.meta.idempotentReplay).toBe(true);
    expect(replayRes.body.data.id).toBe(workflowId);

    const conflictReplayRes = await request(app)
      .post('/api/workflows')
      .set('Idempotency-Key', 'doc-123')
      .send({ definitionId: def2Id, input: {} });
    expect(conflictReplayRes.status).toBe(409);
    expect(conflictReplayRes.body.error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    const getRes = await request(app).get(`/api/workflows/${workflowId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.id).toBe(workflowId);

    const listRunsRes = await request(app).get('/api/workflows?status=PENDING');
    expect(listRunsRes.status).toBe(200);
    expect(listRunsRes.body.data).toHaveLength(1);
    expect(listRunsRes.body.meta.total).toBe(1);

    const openApiRes = await request(app).get('/api/openapi.json');
    expect(openApiRes.status).toBe(200);
    expect(openApiRes.body.openapi).toBe('3.0.3');

    const tasksRes = await request(app).get(`/api/workflows/${workflowId}/tasks`);
    expect(tasksRes.status).toBe(200);
    expect(tasksRes.body.data).toHaveLength(4);
    const validateTask = tasksRes.body.data.find(
      (t: { taskKey: string }) => t.taskKey === 'validate',
    );
    const processTask = tasksRes.body.data.find(
      (t: { taskKey: string }) => t.taskKey === 'process',
    );
    expect(validateTask.status).toBe('READY');
    expect(processTask.status).toBe('PENDING');
    expect(processTask.dependsOnTaskKeys).toEqual(['validate']);

    const eventsRes = await request(app).get(`/api/workflows/${workflowId}/events`);
    expect(eventsRes.status).toBe(200);
    expect(eventsRes.body.data).toHaveLength(1);
    expect(eventsRes.body.data[0].eventType).toBe('WORKFLOW_CREATED');

    const missingTasksRes = await request(app).get(`/api/workflows/${crypto.randomUUID()}/tasks`);
    expect(missingTasksRes.status).toBe(404);
  });

  it('enforces pause, resume, idempotent cancel, and task retry state validation rules', async () => {
    const repos = createInMemoryRepos();
    const app = createApp({ ...repos, checkDatabaseReadiness: async () => true });

    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: 'ops-flow',
        version: 1,
        tasks: [{ key: 'validate', type: 'validate-document', dependsOn: [] }],
      });
    const runRes = await request(app)
      .post('/api/workflows')
      .send({ definitionId: defRes.body.data.id, input: { documentId: 'doc-ops' } });
    const workflowId = runRes.body.data.id as string;

    // Cannot resume a PENDING workflow
    const badResumeRes = await request(app).post(`/api/workflows/${workflowId}/resume`);
    expect(badResumeRes.status).toBe(409);

    // Pause -> OK; pause again -> 409; resume -> OK
    const pauseRes = await request(app).post(`/api/workflows/${workflowId}/pause`);
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.data.status).toBe('PAUSED');

    const doublePauseRes = await request(app).post(`/api/workflows/${workflowId}/pause`);
    expect(doublePauseRes.status).toBe(409);

    const resumeRes = await request(app).post(`/api/workflows/${workflowId}/resume`);
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.data.status).toBe('RUNNING');

    // Cancel twice -> first cancels, second is idempotent
    const cancel1 = await request(app).post(`/api/workflows/${workflowId}/cancel`);
    expect(cancel1.status).toBe(200);
    expect(cancel1.body.data.status).toBe('CANCELLED');
    expect(cancel1.body.meta.alreadyCancelled).toBe(false);

    const cancel2 = await request(app).post(`/api/workflows/${workflowId}/cancel`);
    expect(cancel2.status).toBe(200);
    expect(cancel2.body.meta.alreadyCancelled).toBe(true);

    // Cannot pause or resume a CANCELLED workflow
    expect((await request(app).post(`/api/workflows/${workflowId}/pause`)).status).toBe(409);
    expect((await request(app).post(`/api/workflows/${workflowId}/resume`)).status).toBe(409);

    // Unknown task retry -> 404; invalid UUID -> 400
    expect((await request(app).post(`/api/tasks/${crypto.randomUUID()}/retry`)).status).toBe(404);
    expect((await request(app).post('/api/tasks/bad-uuid/retry')).status).toBe(400);
  });
});
