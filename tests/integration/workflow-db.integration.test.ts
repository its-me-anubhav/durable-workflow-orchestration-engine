import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { prisma } from '../../src/repositories/prisma';

/**
 * Real PostgreSQL integration tests for Milestone 2.
 * Run with `npm run test:integration` after PostgreSQL is running and migrated.
 */
describe('PostgreSQL Integration: Workflow Definitions and Runs', () => {
  const app = createApp();
  const createdDefinitionIds: string[] = [];

  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  afterAll(async () => {
    for (const defId of createdDefinitionIds) {
      await prisma.workflowRun.deleteMany({ where: { definitionId: defId } });
      await prisma.workflowDefinition.deleteMany({ where: { id: defId } });
    }
    await prisma.$disconnect();
  });

  it('persists workflow definitions, runs, tasks, dependencies, and events transactionally', async () => {
    const readyRes = await request(app).get('/ready');
    expect(readyRes.status).toBe(200);

    const uniqueName = `doc-review-it-${Date.now()}`;
    const defRes = await request(app)
      .post('/api/workflow-definitions')
      .send({
        name: uniqueName,
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'] },
        ],
      });
    expect(defRes.status).toBe(201);
    const definitionId = defRes.body.data.id as string;
    createdDefinitionIds.push(definitionId);

    const runRes = await request(app)
      .post('/api/workflows')
      .set('Idempotency-Key', `it-key-${Date.now()}`)
      .send({
        definitionId,
        input: { documentId: 'invoice-42' },
      });
    expect(runRes.status).toBe(201);
    const workflowId = runRes.body.data.id as string;

    const getRes = await request(app).get(`/api/workflows/${workflowId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.taskSummary).toMatchObject({ total: 2, ready: 1, pending: 1 });

    const tasksRes = await request(app).get(`/api/workflows/${workflowId}/tasks`);
    expect(tasksRes.status).toBe(200);
    expect(tasksRes.body.data).toHaveLength(2);

    const eventsRes = await request(app).get(`/api/workflows/${workflowId}/events`);
    expect(eventsRes.status).toBe(200);
    expect(eventsRes.body.data[0].eventType).toBe('WORKFLOW_CREATED');
  });
});
