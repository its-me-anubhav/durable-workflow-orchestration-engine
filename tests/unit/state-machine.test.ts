import { describe, expect, it } from 'vitest';
import { ConflictError } from '../../src/errors/app-error';
import {
  assertTaskTransition,
  assertWorkflowTransition,
  canTransitionTask,
  canTransitionWorkflow,
} from '../../src/services/state-machine.service';

describe('State machine transitions', () => {
  it('allows valid workflow transitions', () => {
    expect(canTransitionWorkflow('PENDING', 'RUNNING')).toBe(true);
    expect(canTransitionWorkflow('RUNNING', 'PAUSED')).toBe(true);
    expect(canTransitionWorkflow('PAUSED', 'RUNNING')).toBe(true);
    expect(canTransitionWorkflow('RUNNING', 'COMPLETED')).toBe(true);
  });

  it('rejects transitions out of terminal workflow states and allows FAILED -> RUNNING reopen on retry', () => {
    expect(() => assertWorkflowTransition('COMPLETED', 'RUNNING')).toThrow(ConflictError);
    expect(() => assertWorkflowTransition('FAILED', 'PENDING')).toThrow(ConflictError);
    expect(canTransitionWorkflow('FAILED', 'RUNNING')).toBe(true);
    expect(() => assertWorkflowTransition('CANCELLED', 'RUNNING')).toThrow(ConflictError);
  });

  it('allows valid task transitions including manual retry from FAILED to READY', () => {
    expect(canTransitionTask('PENDING', 'READY')).toBe(true);
    expect(canTransitionTask('READY', 'RUNNING')).toBe(true);
    expect(canTransitionTask('RUNNING', 'COMPLETED')).toBe(true);
    expect(canTransitionTask('FAILED', 'READY')).toBe(true);
  });

  it('rejects illegal task transitions', () => {
    expect(() => assertTaskTransition('PENDING', 'COMPLETED')).toThrow(ConflictError);
    expect(() => assertTaskTransition('COMPLETED', 'READY')).toThrow(ConflictError);
    expect(() => assertTaskTransition('CANCELLED', 'READY')).toThrow(ConflictError);
  });
});
