import {
  ReadinessResponse,
  TaskRun,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowRun,
  WorkflowStatus,
} from '../types';

export const API_BASE =
  (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '') ?? '';

export const SWAGGER_DOCS_URL = API_BASE
  ? `${API_BASE}/docs`
  : import.meta.env.DEV
    ? 'http://localhost:3000/docs'
    : '/docs';

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });

  const payload = (await res.json().catch(() => null)) as
    | { error?: { code?: string; message?: string; details?: unknown } }
    | T
    | null;

  if (!res.ok) {
    const errObj =
      payload && typeof payload === 'object' && 'error' in payload ? payload.error : undefined;
    throw new ApiClientError(
      res.status,
      errObj?.code ?? `HTTP_${res.status}`,
      errObj?.message ?? `Request failed with status ${res.status}`,
      errObj?.details,
    );
  }

  return payload as T;
}

export const apiClient = {
  checkReadiness(): Promise<ReadinessResponse> {
    return requestJson<ReadinessResponse>('/ready');
  },

  listDefinitions(): Promise<{ data: WorkflowDefinition[] }> {
    return requestJson<{ data: WorkflowDefinition[] }>('/api/workflow-definitions?limit=50');
  },

  createDefaultDocumentReviewDefinition(): Promise<{ data: WorkflowDefinition }> {
    return requestJson<{ data: WorkflowDefinition }>('/api/workflow-definitions', {
      method: 'POST',
      body: JSON.stringify({
        name: 'document-review',
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'], maxAttempts: 3 },
          { key: 'approval', type: 'wait-for-approval', dependsOn: ['process'] },
          { key: 'notify', type: 'send-notification', dependsOn: ['approval'], maxAttempts: 3 },
        ],
      }),
    });
  },

  listWorkflows(status?: WorkflowStatus): Promise<{
    data: WorkflowRun[];
    meta: { total: number; limit: number; offset: number };
  }> {
    const query = status ? `?status=${status}&limit=50` : '?limit=50';
    return requestJson(`/api/workflows${query}`);
  },

  startWorkflow(params: {
    definitionId: string;
    input: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<{ data: WorkflowRun; meta: { idempotentReplay: boolean } }> {
    return requestJson('/api/workflows', {
      method: 'POST',
      headers: params.idempotencyKey ? { 'Idempotency-Key': params.idempotencyKey } : undefined,
      body: JSON.stringify({
        definitionId: params.definitionId,
        input: params.input,
      }),
    });
  },

  getWorkflow(id: string): Promise<{ data: WorkflowRun }> {
    return requestJson(`/api/workflows/${id}`);
  },

  getWorkflowTasks(id: string): Promise<{ data: TaskRun[] }> {
    return requestJson(`/api/workflows/${id}/tasks`);
  },

  getWorkflowEvents(id: string): Promise<{
    data: WorkflowEvent[];
    meta: { total: number };
  }> {
    return requestJson(`/api/workflows/${id}/events?limit=100`);
  },

  pauseWorkflow(id: string): Promise<{ data: WorkflowRun }> {
    return requestJson(`/api/workflows/${id}/pause`, { method: 'POST' });
  },

  resumeWorkflow(id: string): Promise<{ data: WorkflowRun }> {
    return requestJson(`/api/workflows/${id}/resume`, { method: 'POST' });
  },

  cancelWorkflow(id: string): Promise<{
    data: WorkflowRun;
    meta: { alreadyCancelled: boolean };
  }> {
    return requestJson(`/api/workflows/${id}/cancel`, { method: 'POST' });
  },

  retryTask(taskId: string): Promise<{
    data: TaskRun;
    meta: { workflowReopened: boolean };
  }> {
    return requestJson(`/api/tasks/${taskId}/retry`, { method: 'POST' });
  },
};
