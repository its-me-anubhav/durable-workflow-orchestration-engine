export type WorkflowStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type TaskStatus = 'PENDING' | 'READY' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface WorkflowTaskDefinition {
  key: string;
  type: string;
  dependsOn: string[];
  maxAttempts?: number;
}

export interface WorkflowDefinition {
  id: string;
  name: string;
  version: number;
  definitionJson: {
    tasks: WorkflowTaskDefinition[];
  };
  createdAt: string;
}

export interface WorkflowTaskSummary {
  total: number;
  pending: number;
  ready: number;
  running: number;
  completed: number;
  failed: number;
  cancelled: number;
}

export interface WorkflowRun {
  id: string;
  definitionId: string;
  definitionVersion: number;
  status: WorkflowStatus;
  idempotencyKey: string | null;
  inputJson: Record<string, unknown>;
  outputJson: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  taskSummary: WorkflowTaskSummary;
}

export interface TaskAttempt {
  id: string;
  attemptNumber: number;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface TaskRun {
  id: string;
  workflowRunId: string;
  taskKey: string;
  taskType: string;
  status: TaskStatus;
  inputJson: Record<string, unknown>;
  outputJson: Record<string, unknown> | null;
  attemptCount: number;
  maxAttempts: number;
  retryAt: string | null;
  leaseUntil: string | null;
  workerId: string | null;
  dependsOnTaskKeys: string[];
  attempts: TaskAttempt[];
  latestError: {
    code: string | null;
    message: string | null;
  } | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface WorkflowEvent {
  id: string;
  workflowRunId: string;
  taskRunId: string | null;
  eventType: string;
  payloadJson: Record<string, unknown>;
  createdAt: string;
}

export interface ReadinessResponse {
  status: 'ready' | 'not_ready';
  checks: {
    database: string;
  };
  timestamp: string;
}
