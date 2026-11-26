import { ConflictError } from '../errors/app-error';
import {
  TASK_TRANSITIONS,
  TaskStatus,
  WORKFLOW_TRANSITIONS,
  WorkflowStatus,
} from '../types/workflow.types';

/**
 * Checks whether a workflow transition from `from` to `to` is allowed
 * by the explicit state-transition specification.
 */
export function canTransitionWorkflow(from: WorkflowStatus, to: WorkflowStatus): boolean {
  return WORKFLOW_TRANSITIONS[from].includes(to);
}

/**
 * Asserts a legal workflow state transition or throws a 409 ConflictError.
 */
export function assertWorkflowTransition(from: WorkflowStatus, to: WorkflowStatus): void {
  if (!canTransitionWorkflow(from, to)) {
    throw new ConflictError(`Illegal workflow state transition: ${from} -> ${to}`);
  }
}

/**
 * Checks whether a task transition from `from` to `to` is allowed.
 */
export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

/**
 * Asserts a legal task state transition or throws a 409 ConflictError.
 */
export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransitionTask(from, to)) {
    throw new ConflictError(`Illegal task state transition: ${from} -> ${to}`);
  }
}
