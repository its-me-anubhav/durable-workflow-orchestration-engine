/**
 * Allowlisted task types supported by the worker registry.
 * Workflow definitions must reference one of these registered types
 * rather than arbitrary client-supplied function names.
 */
export const ALLOWED_TASK_TYPES = [
  'validate-document',
  'process-document',
  'wait-for-approval',
  'send-notification',
] as const;

export type AllowedTaskType = (typeof ALLOWED_TASK_TYPES)[number];

export const WORKFLOW_STATUSES = [
  'PENDING',
  'RUNNING',
  'PAUSED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export const TASK_STATUSES = [
  'PENDING',
  'READY',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * Explicit legal transition map for WorkflowRun states.
 * FAILED may reopen to RUNNING only when an operator manually retries a failed task.
 * COMPLETED and CANCELLED are strictly terminal.
 */
export const WORKFLOW_TRANSITIONS: Record<WorkflowStatus, readonly WorkflowStatus[]> = {
  PENDING: ['RUNNING', 'PAUSED', 'CANCELLED'],
  RUNNING: ['PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED'],
  PAUSED: ['RUNNING', 'CANCELLED'],
  COMPLETED: [],
  FAILED: ['RUNNING'],
  CANCELLED: [],
};

/**
 * Explicit legal transition map for TaskRun states.
 * Manual operator retry can move a FAILED task back to READY.
 */
export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  PENDING: ['READY', 'CANCELLED'],
  READY: ['RUNNING', 'CANCELLED'],
  RUNNING: ['COMPLETED', 'READY', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: ['READY'],
  CANCELLED: [],
};
