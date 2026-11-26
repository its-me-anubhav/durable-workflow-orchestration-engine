import { describe, expect, it } from 'vitest';
import { createWorkflowDefinitionSchema } from '../../src/validation/workflow.schema';

describe('createWorkflowDefinitionSchema', () => {
  it('accepts a valid document-review DAG workflow definition', () => {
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

    const result = createWorkflowDefinitionSchema.safeParse(payload);
    expect(result.success).toBe(true);
  });

  it('rejects non-allowlisted task types', () => {
    const result = createWorkflowDefinitionSchema.safeParse({
      name: 'unsafe-workflow',
      version: 1,
      tasks: [{ key: 'step-1', type: 'exec-arbitrary-shell', dependsOn: [] }],
    });

    expect(result.success).toBe(false);
  });

  it('rejects duplicate task keys', () => {
    const result = createWorkflowDefinitionSchema.safeParse({
      name: 'dup-keys',
      version: 1,
      tasks: [
        { key: 'validate', type: 'validate-document', dependsOn: [] },
        { key: 'validate', type: 'process-document', dependsOn: [] },
      ],
    });

    expect(result.success).toBe(false);
  });

  it('rejects references to unknown dependencies', () => {
    const result = createWorkflowDefinitionSchema.safeParse({
      name: 'missing-dep',
      version: 1,
      tasks: [{ key: 'process', type: 'process-document', dependsOn: ['non-existent'] }],
    });

    expect(result.success).toBe(false);
  });

  it('rejects self-dependencies', () => {
    const result = createWorkflowDefinitionSchema.safeParse({
      name: 'self-dep',
      version: 1,
      tasks: [{ key: 'validate', type: 'validate-document', dependsOn: ['validate'] }],
    });

    expect(result.success).toBe(false);
  });

  it('rejects cyclic task dependency graphs', () => {
    const result = createWorkflowDefinitionSchema.safeParse({
      name: 'cyclic-flow',
      version: 1,
      tasks: [
        { key: 'a', type: 'validate-document', dependsOn: ['c'] },
        { key: 'b', type: 'process-document', dependsOn: ['a'] },
        { key: 'c', type: 'send-notification', dependsOn: ['b'] },
      ],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => /cycle/i.test(i.message))).toBe(true);
    }
  });
});
