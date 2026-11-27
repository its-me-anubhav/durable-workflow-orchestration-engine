import { Prisma } from '@prisma/client';
import { ConflictError, NotFoundError } from '../errors/app-error';
import { assertWorkflowTransition } from '../services/state-machine.service';
import {
  PaginatedResult,
  StoredTaskDefinition,
  TaskRunRecord,
  WorkflowEventRecord,
  WorkflowRunRecord,
  WorkflowRunWithSummary,
  WorkflowTaskSummary,
} from '../types/domain.types';
import { TaskStatus, WorkflowStatus } from '../types/workflow.types';
import { ListWorkflowsQuery, PaginationQuery } from '../validation/workflow.schema';
import { prisma } from './prisma';

export interface CreateWorkflowRunParams {
  definitionId: string;
  definitionVersion: number;
  inputJson: Record<string, unknown>;
  idempotencyKey?: string;
  tasks: StoredTaskDefinition[];
  requestId?: string;
}

export interface CreateWorkflowRunResult {
  run: WorkflowRunWithSummary;
  created: boolean;
}

export interface CancelWorkflowResult {
  run: WorkflowRunWithSummary;
  alreadyCancelled: boolean;
}

export interface WorkflowRepository {
  createRun(params: CreateWorkflowRunParams): Promise<CreateWorkflowRunResult>;
  listRuns(query: ListWorkflowsQuery): Promise<PaginatedResult<WorkflowRunWithSummary>>;
  findRunById(id: string): Promise<WorkflowRunWithSummary | null>;
  findRunByIdempotencyKey(idempotencyKey: string): Promise<WorkflowRunWithSummary | null>;
  listTasksByWorkflowId(workflowRunId: string): Promise<TaskRunRecord[]>;
  listEventsByWorkflowId(
    workflowRunId: string,
    query: PaginationQuery,
  ): Promise<PaginatedResult<WorkflowEventRecord>>;
  pauseRun(id: string, requestId?: string): Promise<WorkflowRunWithSummary>;
  resumeRun(id: string, requestId?: string): Promise<WorkflowRunWithSummary>;
  cancelRun(id: string, requestId?: string): Promise<CancelWorkflowResult>;
}

const DEFAULT_MAX_ATTEMPTS = 3;

export function buildTaskSummary(statuses: readonly TaskStatus[]): WorkflowTaskSummary {
  const summary: WorkflowTaskSummary = {
    total: statuses.length,
    pending: 0,
    ready: 0,
    running: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };

  for (const status of statuses) {
    switch (status) {
      case 'PENDING':
        summary.pending += 1;
        break;
      case 'READY':
        summary.ready += 1;
        break;
      case 'RUNNING':
        summary.running += 1;
        break;
      case 'COMPLETED':
        summary.completed += 1;
        break;
      case 'FAILED':
        summary.failed += 1;
        break;
      case 'CANCELLED':
        summary.cancelled += 1;
        break;
    }
  }
  return summary;
}

function mapRun(row: {
  id: string;
  definitionId: string;
  definitionVersion: number;
  status: string;
  idempotencyKey: string | null;
  inputJson: Prisma.JsonValue;
  outputJson: Prisma.JsonValue | null;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}): WorkflowRunRecord {
  return {
    id: row.id,
    definitionId: row.definitionId,
    definitionVersion: row.definitionVersion,
    status: row.status as WorkflowStatus,
    idempotencyKey: row.idempotencyKey,
    inputJson: (row.inputJson as Record<string, unknown>) ?? {},
    outputJson: (row.outputJson as Record<string, unknown> | null) ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

/**
 * Prisma-backed repository for workflow runs, task instances, dependencies, and audit events.
 * Uses database transactions so workflow/task creation, operator controls, and audit events stay atomic.
 */
export const prismaWorkflowRepository: WorkflowRepository = {
  async createRun(params) {
    try {
      const createdRun = await prisma.$transaction(async (tx) => {
        const run = await tx.workflowRun.create({
          data: {
            definitionId: params.definitionId,
            definitionVersion: params.definitionVersion,
            status: 'PENDING',
            idempotencyKey: params.idempotencyKey ?? null,
            inputJson: params.inputJson as Prisma.InputJsonValue,
          },
        });

        const taskIdByKey = new Map<string, string>();
        const initialStatuses: TaskStatus[] = [];

        for (const taskDef of params.tasks) {
          const initialStatus: TaskStatus = taskDef.dependsOn.length === 0 ? 'READY' : 'PENDING';
          initialStatuses.push(initialStatus);

          const task = await tx.taskRun.create({
            data: {
              workflowRunId: run.id,
              taskKey: taskDef.key,
              taskType: taskDef.type,
              status: initialStatus,
              inputJson: params.inputJson as Prisma.InputJsonValue,
              maxAttempts: taskDef.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
            },
          });
          taskIdByKey.set(taskDef.key, task.id);
        }

        const dependencyRows: Array<{ taskRunId: string; dependsOnTaskRunId: string }> = [];
        for (const taskDef of params.tasks) {
          const taskRunId = taskIdByKey.get(taskDef.key);
          if (!taskRunId) continue;

          for (const depKey of taskDef.dependsOn) {
            const dependsOnTaskRunId = taskIdByKey.get(depKey);
            if (!dependsOnTaskRunId) continue;
            dependencyRows.push({ taskRunId, dependsOnTaskRunId });
          }
        }

        if (dependencyRows.length > 0) {
          await tx.taskDependency.createMany({ data: dependencyRows });
        }

        await tx.workflowEvent.create({
          data: {
            workflowRunId: run.id,
            eventType: 'WORKFLOW_CREATED',
            payloadJson: {
              definitionId: params.definitionId,
              definitionVersion: params.definitionVersion,
              taskCount: params.tasks.length,
              ...(params.requestId ? { requestId: params.requestId } : {}),
            } as Prisma.InputJsonValue,
          },
        });

        return {
          ...mapRun(run),
          taskSummary: buildTaskSummary(initialStatuses),
        };
      });

      return { run: createdRun, created: true };
    } catch (error) {
      if (
        params.idempotencyKey &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await prismaWorkflowRepository.findRunByIdempotencyKey(
          params.idempotencyKey,
        );
        if (existing) {
          return { run: existing, created: false };
        }
      }
      throw error;
    }
  },

  async listRuns(query) {
    const where: Prisma.WorkflowRunWhereInput = query.status ? { status: query.status } : {};
    const [rows, total] = await prisma.$transaction([
      prisma.workflowRun.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: query.limit,
        skip: query.offset,
        include: {
          tasks: {
            select: { status: true },
          },
        },
      }),
      prisma.workflowRun.count({ where }),
    ]);

    return {
      items: rows.map((row) => ({
        ...mapRun(row),
        taskSummary: buildTaskSummary(row.tasks.map((t) => t.status as TaskStatus)),
      })),
      total,
      limit: query.limit,
      offset: query.offset,
    };
  },

  async findRunById(id) {
    const row = await prisma.workflowRun.findUnique({
      where: { id },
      include: {
        tasks: {
          select: { status: true },
        },
      },
    });
    if (!row) return null;

    return {
      ...mapRun(row),
      taskSummary: buildTaskSummary(row.tasks.map((t) => t.status as TaskStatus)),
    };
  },

  async findRunByIdempotencyKey(idempotencyKey) {
    const row = await prisma.workflowRun.findUnique({
      where: { idempotencyKey },
      include: {
        tasks: {
          select: { status: true },
        },
      },
    });
    if (!row) return null;

    return {
      ...mapRun(row),
      taskSummary: buildTaskSummary(row.tasks.map((t) => t.status as TaskStatus)),
    };
  },

  async listTasksByWorkflowId(workflowRunId) {
    const rows = await prisma.taskRun.findMany({
      where: { workflowRunId },
      orderBy: [{ createdAt: 'asc' }, { taskKey: 'asc' }],
      include: {
        dependencies: {
          include: {
            dependsOnTaskRun: {
              select: { taskKey: true },
            },
          },
        },
        attempts: {
          orderBy: { attemptNumber: 'asc' },
          select: {
            id: true,
            attemptNumber: true,
            status: true,
            startedAt: true,
            finishedAt: true,
            errorCode: true,
            errorMessage: true,
          },
        },
      },
    });

    return rows.map((row) => {
      const latestAttempt = row.attempts[row.attempts.length - 1];
      const latestError =
        latestAttempt && (latestAttempt.errorCode || latestAttempt.errorMessage)
          ? {
              code: latestAttempt.errorCode,
              message: latestAttempt.errorMessage,
            }
          : null;

      return {
        id: row.id,
        workflowRunId: row.workflowRunId,
        taskKey: row.taskKey,
        taskType: row.taskType,
        status: row.status as TaskStatus,
        inputJson: (row.inputJson as Record<string, unknown>) ?? {},
        outputJson: (row.outputJson as Record<string, unknown> | null) ?? null,
        attemptCount: row.attemptCount,
        maxAttempts: row.maxAttempts,
        retryAt: row.retryAt,
        leaseUntil: row.leaseUntil,
        workerId: row.workerId,
        dependsOnTaskKeys: row.dependencies.map((d) => d.dependsOnTaskRun.taskKey),
        attempts: row.attempts,
        latestError,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
      };
    });
  },

  async listEventsByWorkflowId(workflowRunId, query) {
    const where = { workflowRunId };
    const [rows, total] = await prisma.$transaction([
      prisma.workflowEvent.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        take: query.limit,
        skip: query.offset,
      }),
      prisma.workflowEvent.count({ where }),
    ]);

    return {
      items: rows.map((row) => ({
        id: row.id,
        workflowRunId: row.workflowRunId,
        taskRunId: row.taskRunId,
        eventType: row.eventType,
        payloadJson: (row.payloadJson as Record<string, unknown>) ?? {},
        createdAt: row.createdAt,
      })),
      total,
      limit: query.limit,
      offset: query.offset,
    };
  },

  async pauseRun(id, requestId) {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "WorkflowRun" WHERE id = ${id}::uuid FOR UPDATE
      `;

      const row = await tx.workflowRun.findUnique({
        where: { id },
        include: { tasks: { select: { status: true } } },
      });
      if (!row) {
        throw new NotFoundError(`Workflow run "${id}" not found`, 'WORKFLOW_NOT_FOUND');
      }

      const previousStatus = row.status as WorkflowStatus;
      assertWorkflowTransition(previousStatus, 'PAUSED');

      const updated = await tx.workflowRun.update({
        where: { id },
        data: { status: 'PAUSED' },
      });

      const inFlightCount = row.tasks.filter((t) => t.status === 'RUNNING').length;
      await tx.workflowEvent.create({
        data: {
          workflowRunId: id,
          eventType: 'WORKFLOW_PAUSED',
          payloadJson: {
            previousStatus,
            inFlightTaskCount: inFlightCount,
            ...(requestId ? { requestId } : {}),
          } as Prisma.InputJsonValue,
        },
      });

      return {
        ...mapRun(updated),
        taskSummary: buildTaskSummary(row.tasks.map((t) => t.status as TaskStatus)),
      };
    });
  },

  async resumeRun(id, requestId) {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "WorkflowRun" WHERE id = ${id}::uuid FOR UPDATE
      `;

      const row = await tx.workflowRun.findUnique({
        where: { id },
        include: { tasks: { select: { taskKey: true, status: true, outputJson: true } } },
      });
      if (!row) {
        throw new NotFoundError(`Workflow run "${id}" not found`, 'WORKFLOW_NOT_FOUND');
      }

      const previousStatus = row.status as WorkflowStatus;
      if (previousStatus !== 'PAUSED') {
        throw new ConflictError(
          `Cannot resume workflow from status ${previousStatus}; workflow must be PAUSED`,
        );
      }
      assertWorkflowTransition(previousStatus, 'RUNNING');

      const now = new Date();
      await tx.workflowEvent.create({
        data: {
          workflowRunId: id,
          eventType: 'WORKFLOW_RESUMED',
          payloadJson: {
            previousStatus,
            ...(requestId ? { requestId } : {}),
          } as Prisma.InputJsonValue,
        },
      });

      const statuses = row.tasks.map((t) => t.status as TaskStatus);
      const allCompleted = row.tasks.length > 0 && row.tasks.every((t) => t.status === 'COMPLETED');
      const hasFailed = row.tasks.some((t) => t.status === 'FAILED');
      const hasActiveOrQueued = row.tasks.some(
        (t) => t.status === 'PENDING' || t.status === 'READY' || t.status === 'RUNNING',
      );

      let nextStatus: WorkflowStatus = 'RUNNING';
      let outputJson: Prisma.InputJsonValue | undefined;
      let finishedAt: Date | null = null;

      if (allCompleted) {
        assertWorkflowTransition('RUNNING', 'COMPLETED');
        nextStatus = 'COMPLETED';
        finishedAt = now;
        const aggregatedOutputs: Record<string, unknown> = {};
        for (const t of row.tasks) {
          aggregatedOutputs[t.taskKey] = t.outputJson;
        }
        outputJson = aggregatedOutputs as Prisma.InputJsonValue;
        await tx.workflowEvent.create({
          data: {
            workflowRunId: id,
            eventType: 'WORKFLOW_COMPLETED',
            payloadJson: { completedTaskCount: row.tasks.length } as Prisma.InputJsonValue,
          },
        });
      } else if (hasFailed && !hasActiveOrQueued) {
        assertWorkflowTransition('RUNNING', 'FAILED');
        nextStatus = 'FAILED';
        finishedAt = now;
        await tx.workflowEvent.create({
          data: {
            workflowRunId: id,
            eventType: 'WORKFLOW_FAILED',
            payloadJson: { reason: 'RESUMED_WITH_TERMINAL_TASK_FAILURE' } as Prisma.InputJsonValue,
          },
        });
      }

      const updated = await tx.workflowRun.update({
        where: { id },
        data: {
          status: nextStatus,
          startedAt: row.startedAt ?? now,
          finishedAt,
          ...(outputJson !== undefined ? { outputJson } : {}),
        },
      });

      return {
        ...mapRun(updated),
        taskSummary: buildTaskSummary(statuses),
      };
    });
  },

  async cancelRun(id, requestId) {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "WorkflowRun" WHERE id = ${id}::uuid FOR UPDATE
      `;

      const row = await tx.workflowRun.findUnique({
        where: { id },
        include: { tasks: { select: { id: true, taskKey: true, status: true } } },
      });
      if (!row) {
        throw new NotFoundError(`Workflow run "${id}" not found`, 'WORKFLOW_NOT_FOUND');
      }

      const previousStatus = row.status as WorkflowStatus;
      if (previousStatus === 'CANCELLED') {
        return {
          run: {
            ...mapRun(row),
            taskSummary: buildTaskSummary(row.tasks.map((t) => t.status as TaskStatus)),
          },
          alreadyCancelled: true,
        };
      }

      assertWorkflowTransition(previousStatus, 'CANCELLED');

      const now = new Date();
      const tasksToCancel = row.tasks.filter((t) => t.status === 'PENDING' || t.status === 'READY');
      const inFlightCount = row.tasks.filter((t) => t.status === 'RUNNING').length;

      if (tasksToCancel.length > 0) {
        await tx.taskRun.updateMany({
          where: {
            id: { in: tasksToCancel.map((t) => t.id) },
            status: { in: ['PENDING', 'READY'] },
          },
          data: {
            status: 'CANCELLED',
            retryAt: null,
            finishedAt: now,
          },
        });

        await tx.workflowEvent.createMany({
          data: tasksToCancel.map((t) => ({
            workflowRunId: id,
            taskRunId: t.id,
            eventType: 'TASK_CANCELLED',
            payloadJson: {
              taskKey: t.taskKey,
              previousStatus: t.status,
              reason: 'WORKFLOW_CANCELLED',
            } as Prisma.InputJsonValue,
          })),
        });
      }

      const updated = await tx.workflowRun.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          finishedAt: now,
        },
      });

      await tx.workflowEvent.create({
        data: {
          workflowRunId: id,
          eventType: 'WORKFLOW_CANCELLED',
          payloadJson: {
            previousStatus,
            cancelledTaskCount: tasksToCancel.length,
            inFlightTaskCount: inFlightCount,
            ...(requestId ? { requestId } : {}),
          } as Prisma.InputJsonValue,
        },
      });

      const updatedStatuses = row.tasks.map((t) =>
        t.status === 'PENDING' || t.status === 'READY'
          ? ('CANCELLED' as TaskStatus)
          : (t.status as TaskStatus),
      );

      return {
        run: {
          ...mapRun(updated),
          taskSummary: buildTaskSummary(updatedStatuses),
        },
        alreadyCancelled: false,
      };
    });
  },
};
