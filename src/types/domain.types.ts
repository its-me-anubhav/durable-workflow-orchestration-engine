import { TaskStatus, WorkflowStatus } from './workflow.types';

export interface StoredTaskDefinition {
  key: string;
  type: string;
  dependsOn: string[];
  maxAttempts?: number;
}

export interface StoredDefinitionJson {
  tasks: StoredTaskDefinition[];
}

export interface WorkflowDefinitionRecord {
  id: string;
  name: string;
  version: number;
  definitionJson: StoredDefinitionJson;
  createdAt: Date;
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

export interface WorkflowRunRecord {
  id: string;
  definitionId: string;
  definitionVersion: number;
  status: WorkflowStatus;
  idempotencyKey: string | null;
  inputJson: Record<string, unknown>;
  outputJson: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface WorkflowRunWithSummary extends WorkflowRunRecord {
  taskSummary: WorkflowTaskSummary;
}

export interface TaskAttemptRecord {
  id: string;
  attemptNumber: number;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface TaskRunRecord {
  id: string;
  workflowRunId: string;
  taskKey: string;
  taskType: string;
  status: TaskStatus;
  inputJson: Record<string, unknown>;
  outputJson: Record<string, unknown> | null;
  attemptCount: number;
  maxAttempts: number;
  retryAt: Date | null;
  leaseUntil: Date | null;
  workerId: string | null;
  dependsOnTaskKeys: string[];
  attempts: TaskAttemptRecord[];
  latestError: {
    code: string | null;
    message: string | null;
  } | null;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface WorkflowEventRecord {
  id: string;
  workflowRunId: string;
  taskRunId: string | null;
  eventType: string;
  payloadJson: Record<string, unknown>;
  createdAt: Date;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}
