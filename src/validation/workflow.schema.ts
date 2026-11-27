import { z } from 'zod';
import { ALLOWED_TASK_TYPES, WORKFLOW_STATUSES } from '../types/workflow.types';

const slugRegex = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const taskDefinitionSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1, 'Task key is required')
    .max(100, 'Task key must be at most 100 characters')
    .regex(slugRegex, 'Task key must be lowercase alphanumeric with hyphens'),
  type: z.enum(ALLOWED_TASK_TYPES, {
    errorMap: () => ({
      message: `Task type must be one of: ${ALLOWED_TASK_TYPES.join(', ')}`,
    }),
  }),
  dependsOn: z.array(z.string().trim().min(1)).max(50).default([]),
  maxAttempts: z.number().int().min(1).max(20).optional(),
});

/**
 * Detects directed cycles in a workflow task graph using 3-color DFS
 * (0 = unvisited, 1 = visiting in current stack, 2 = completely visited).
 */
export function hasDependencyCycle(
  tasks: ReadonlyArray<{ key: string; dependsOn: readonly string[] }>,
): boolean {
  const depsByKey = new Map<string, readonly string[]>();
  for (const task of tasks) {
    depsByKey.set(task.key, task.dependsOn);
  }

  const state = new Map<string, 0 | 1 | 2>();

  const dfs = (key: string): boolean => {
    const current = state.get(key) ?? 0;
    if (current === 1) return true;
    if (current === 2) return false;

    state.set(key, 1);
    const deps = depsByKey.get(key) ?? [];
    for (const dep of deps) {
      if (depsByKey.has(dep) && dfs(dep)) {
        return true;
      }
    }
    state.set(key, 2);
    return false;
  };

  for (const task of tasks) {
    if (dfs(task.key)) {
      return true;
    }
  }
  return false;
}

export const createWorkflowDefinitionSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Workflow name is required')
      .max(100, 'Workflow name must be at most 100 characters')
      .regex(slugRegex, 'Workflow name must be lowercase alphanumeric with hyphens'),
    version: z.number().int().min(1, 'Version must be an integer >= 1'),
    tasks: z
      .array(taskDefinitionSchema)
      .min(1, 'Workflow must define at least one task')
      .max(50, 'Workflow cannot exceed 50 tasks'),
  })
  .superRefine((definition, ctx) => {
    const seenKeys = new Set<string>();

    for (const [index, task] of definition.tasks.entries()) {
      if (seenKeys.has(task.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tasks', index, 'key'],
          message: `Duplicate task key "${task.key}"`,
        });
      }
      seenKeys.add(task.key);
    }

    for (const [index, task] of definition.tasks.entries()) {
      for (const depKey of task.dependsOn) {
        if (depKey === task.key) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['tasks', index, 'dependsOn'],
            message: `Task "${task.key}" cannot depend on itself`,
          });
        } else if (!seenKeys.has(depKey)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['tasks', index, 'dependsOn'],
            message: `Task "${task.key}" references unknown dependency "${depKey}"`,
          });
        }
      }
    }

    if (hasDependencyCycle(definition.tasks)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tasks'],
        message: 'Workflow task dependencies contain a cycle',
      });
    }
  });

export const uuidParamSchema = z.object({
  id: z.string().uuid('Invalid UUID identifier'),
});

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const listDefinitionsQuerySchema = paginationQuerySchema.extend({
  name: z.string().trim().min(1).max(100).optional(),
});

export const listWorkflowsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(WORKFLOW_STATUSES).optional(),
});

export const startWorkflowSchema = z.object({
  definitionId: z.string().uuid('definitionId must be a valid UUID'),
  input: z.record(z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export type TaskDefinitionInput = z.infer<typeof taskDefinitionSchema>;
export type CreateWorkflowDefinitionInput = z.infer<typeof createWorkflowDefinitionSchema>;
export type StartWorkflowInput = z.infer<typeof startWorkflowSchema>;
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;
export type ListDefinitionsQuery = z.infer<typeof listDefinitionsQuerySchema>;
export type ListWorkflowsQuery = z.infer<typeof listWorkflowsQuerySchema>;
