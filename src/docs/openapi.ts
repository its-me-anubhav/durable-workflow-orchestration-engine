import { ALLOWED_TASK_TYPES, TASK_STATUSES, WORKFLOW_STATUSES } from '../types/workflow.types';

/**
 * OpenAPI 3.0 specification for the Durable Workflow Orchestration Engine REST API.
 */
export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Durable Workflow Orchestration Engine API',
    version: '0.1.0',
    description:
      'REST API for defining DAG workflows, starting durable workflow runs, inspecting tasks/events, and controlling execution (pause, resume, cancel, manual task retry).',
  },
  servers: [
    { url: '/', description: 'Current API host' },
    { url: 'http://localhost:3000', description: 'Local development server' },
  ],
  tags: [
    { name: 'Health', description: 'Liveness and readiness probes' },
    { name: 'Workflow Definitions', description: 'Versioned DAG workflow templates' },
    {
      name: 'Workflows',
      description: 'Workflow run execution, inspection, and lifecycle controls',
    },
    { name: 'Tasks', description: 'Task-level recovery operations' },
  ],
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Liveness probe',
        responses: { '200': { description: 'API process is alive' } },
      },
    },
    '/ready': {
      get: {
        tags: ['Health'],
        summary: 'Readiness probe (PostgreSQL connectivity)',
        responses: {
          '200': { description: 'Database connected' },
          '503': { description: 'Database unreachable' },
        },
      },
    },
    '/api/workflow-definitions': {
      post: {
        tags: ['Workflow Definitions'],
        summary: 'Create a versioned DAG workflow template',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/CreateWorkflowDefinitionRequest' },
            },
          },
        },
        responses: {
          '201': { description: 'Workflow definition created' },
          '400': { description: 'Invalid payload, cycle detected, or unregistered task type' },
          '409': { description: 'Definition name and version already exist' },
        },
      },
      get: {
        tags: ['Workflow Definitions'],
        summary: 'List workflow templates',
        parameters: [
          { name: 'name', in: 'query', schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
        ],
        responses: { '200': { description: 'Paginated workflow definitions' } },
      },
    },
    '/api/workflow-definitions/{id}': {
      get: {
        tags: ['Workflow Definitions'],
        summary: 'Get workflow template by ID',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Workflow definition details' },
          '400': { description: 'Invalid UUID' },
          '404': { description: 'Definition not found' },
        },
      },
    },
    '/api/workflows': {
      post: {
        tags: ['Workflows'],
        summary: 'Start a workflow run transactionally',
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            schema: { type: 'string' },
            description: 'Optional idempotency key to prevent duplicate workflow runs',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/StartWorkflowRequest' },
            },
          },
        },
        responses: {
          '201': { description: 'Workflow run created' },
          '200': { description: 'Idempotent replay of existing workflow run' },
          '400': { description: 'Validation error' },
          '404': { description: 'Workflow definition not found' },
          '409': { description: 'Idempotency key reused with a different definition' },
        },
      },
      get: {
        tags: ['Workflows'],
        summary: 'List workflow runs',
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string', enum: WORKFLOW_STATUSES } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
        ],
        responses: { '200': { description: 'Paginated workflow runs' } },
      },
    },
    '/api/workflows/{id}': {
      get: {
        tags: ['Workflows'],
        summary: 'Get workflow run status and task summary',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Workflow run details' },
          '404': { description: 'Workflow not found' },
        },
      },
    },
    '/api/workflows/{id}/tasks': {
      get: {
        tags: ['Workflows'],
        summary: 'List task runs, dependencies, and attempt history',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: { '200': { description: 'Task runs for the workflow' } },
      },
    },
    '/api/workflows/{id}/events': {
      get: {
        tags: ['Workflows'],
        summary: 'List paginated workflow execution audit events',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
        ],
        responses: { '200': { description: 'Paginated audit events' } },
      },
    },
    '/api/workflows/{id}/pause': {
      post: {
        tags: ['Workflows'],
        summary: 'Pause workflow (blocks new task claims)',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Workflow paused' },
          '409': { description: 'Invalid state transition' },
        },
      },
    },
    '/api/workflows/{id}/resume': {
      post: {
        tags: ['Workflows'],
        summary: 'Resume a paused workflow',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Workflow resumed' },
          '409': { description: 'Workflow is not in PAUSED state' },
        },
      },
    },
    '/api/workflows/{id}/cancel': {
      post: {
        tags: ['Workflows'],
        summary: 'Cancel workflow and pending/ready tasks (idempotent)',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Workflow cancelled (or already cancelled)' },
          '409': { description: 'Cannot cancel COMPLETED or FAILED workflow' },
        },
      },
    },
    '/api/tasks/{id}/retry': {
      post: {
        tags: ['Tasks'],
        summary: 'Manually retry a failed task while preserving prior attempt history',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Task transitioned to READY (and FAILED workflow reopened)' },
          '404': { description: 'Task not found' },
          '409': { description: 'Task or parent workflow is not eligible for retry' },
        },
      },
    },
  },
  components: {
    schemas: {
      CreateWorkflowDefinitionRequest: {
        type: 'object',
        required: ['name', 'version', 'tasks'],
        properties: {
          name: { type: 'string', example: 'document-review' },
          version: { type: 'integer', minimum: 1, example: 1 },
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              required: ['key', 'type'],
              properties: {
                key: { type: 'string', example: 'validate' },
                type: { type: 'string', enum: [...ALLOWED_TASK_TYPES] },
                dependsOn: { type: 'array', items: { type: 'string' }, default: [] },
                maxAttempts: { type: 'integer', minimum: 1, maximum: 20 },
              },
            },
          },
        },
      },
      StartWorkflowRequest: {
        type: 'object',
        required: ['definitionId'],
        properties: {
          definitionId: { type: 'string', format: 'uuid' },
          idempotencyKey: { type: 'string' },
          input: {
            type: 'object',
            additionalProperties: true,
            example: { documentId: 'doc-101', submittedBy: 'anubhavshakya543@gmail.com' },
          },
        },
      },
      WorkflowStatus: { type: 'string', enum: [...WORKFLOW_STATUSES] },
      TaskStatus: { type: 'string', enum: [...TASK_STATUSES] },
    },
  },
} as const;
