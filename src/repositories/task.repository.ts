import { Prisma } from '@prisma/client';
import { ConflictError } from '../errors/app-error';
import { TerminalFailureReason } from '../services/retry-policy.service';
import { assertTaskTransition, assertWorkflowTransition } from '../services/state-machine.service';
import { TaskStatus, WorkflowStatus } from '../types/workflow.types';
import { prisma } from './prisma';

export interface ClaimNextTaskParams {
  workerId: string;
  leaseDurationMs: number;
}

export interface ClaimedTask {
  taskRunId: string;
  workflowRunId: string;
  taskKey: string;
  taskType: string;
  attemptId: string;
  attemptNumber: number;
  maxAttempts: number;
  inputJson: Record<string, unknown>;
  dependencyOutputs: Record<string, Record<string, unknown> | null>;
}

export interface CompleteTaskParams {
  taskRunId: string;
  attemptId: string;
  workerId: string;
  outputJson: Record<string, unknown>;
}

export interface CompleteTaskResult {
  unblockedTaskKeys: string[];
  workflowCompleted: boolean;
}

export interface ScheduleTaskRetryParams {
  taskRunId: string;
  attemptId: string;
  workerId: string;
  errorCode: string;
  errorMessage: string;
  delayMs: number;
  retryAt: Date;
}

export interface ScheduleTaskRetryResult {
  retryAt: Date;
}

export interface FailTaskTerminalParams {
  taskRunId: string;
  attemptId: string;
  workerId: string;
  errorCode: string;
  errorMessage: string;
  reason?: TerminalFailureReason;
}

export interface FailTaskTerminalResult {
  workflowFailed: boolean;
}

export interface TaskRepository {
  claimNextTask(params: ClaimNextTaskParams): Promise<ClaimedTask | null>;
  completeTask(params: CompleteTaskParams): Promise<CompleteTaskResult>;
  scheduleTaskRetry(params: ScheduleTaskRetryParams): Promise<ScheduleTaskRetryResult>;
  failTaskTerminal(params: FailTaskTerminalParams): Promise<FailTaskTerminalResult>;
}

/**
 * Prisma-backed task repository using PostgreSQL row locking (FOR UPDATE SKIP LOCKED)
 * and atomic transactions so task transitions and audit events never drift apart.
 */
export const prismaTaskRepository: TaskRepository = {
  async claimNextTask({ workerId, leaseDurationMs }) {
    return prisma.$transaction(async (tx) => {
      const candidates = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT tr.id
        FROM "TaskRun" tr
        INNER JOIN "WorkflowRun" wr ON wr.id = tr."workflowRunId"
        WHERE tr.status = 'READY'::"TaskStatus"
          AND (tr."retryAt" IS NULL OR tr."retryAt" <= NOW())
          AND wr.status IN ('PENDING'::"WorkflowStatus", 'RUNNING'::"WorkflowStatus")
        ORDER BY tr."createdAt" ASC
        FOR UPDATE OF tr SKIP LOCKED
        LIMIT 1
      `;

      const candidateId = candidates[0]?.id;
      if (!candidateId) {
        return null;
      }

      const task = await tx.taskRun.findUnique({
        where: { id: candidateId },
        include: {
          workflowRun: true,
          dependencies: {
            include: {
              dependsOnTaskRun: {
                select: { taskKey: true, outputJson: true },
              },
            },
          },
        },
      });

      if (!task) {
        return null;
      }

      assertTaskTransition(task.status as TaskStatus, 'RUNNING');

      const now = new Date();
      const leaseUntil = new Date(now.getTime() + leaseDurationMs);
      const nextAttemptNumber = task.attemptCount + 1;

      await tx.taskRun.update({
        where: { id: task.id },
        data: {
          status: 'RUNNING',
          attemptCount: nextAttemptNumber,
          workerId,
          leaseUntil,
          retryAt: null,
          startedAt: task.startedAt ?? now,
        },
      });

      const attempt = await tx.taskAttempt.create({
        data: {
          taskRunId: task.id,
          attemptNumber: nextAttemptNumber,
          status: 'RUNNING',
          startedAt: now,
        },
      });

      if (task.workflowRun.status === 'PENDING') {
        assertWorkflowTransition('PENDING', 'RUNNING');
        const transitioned = await tx.workflowRun.updateMany({
          where: { id: task.workflowRunId, status: 'PENDING' },
          data: {
            status: 'RUNNING',
            startedAt: task.workflowRun.startedAt ?? now,
          },
        });

        if (transitioned.count > 0) {
          await tx.workflowEvent.create({
            data: {
              workflowRunId: task.workflowRunId,
              eventType: 'WORKFLOW_STARTED',
              payloadJson: { triggeredByTaskId: task.id, workerId } as Prisma.InputJsonValue,
            },
          });
        }
      }

      await tx.workflowEvent.create({
        data: {
          workflowRunId: task.workflowRunId,
          taskRunId: task.id,
          eventType: 'TASK_CLAIMED',
          payloadJson: {
            taskKey: task.taskKey,
            taskType: task.taskType,
            attemptId: attempt.id,
            attemptNumber: nextAttemptNumber,
            workerId,
            leaseUntil: leaseUntil.toISOString(),
          } as Prisma.InputJsonValue,
        },
      });

      const dependencyOutputs: Record<string, Record<string, unknown> | null> = {};
      for (const dep of task.dependencies) {
        dependencyOutputs[dep.dependsOnTaskRun.taskKey] =
          (dep.dependsOnTaskRun.outputJson as Record<string, unknown> | null) ?? null;
      }

      return {
        taskRunId: task.id,
        workflowRunId: task.workflowRunId,
        taskKey: task.taskKey,
        taskType: task.taskType,
        attemptId: attempt.id,
        attemptNumber: nextAttemptNumber,
        maxAttempts: task.maxAttempts,
        inputJson: (task.inputJson as Record<string, unknown>) ?? {},
        dependencyOutputs,
      };
    });
  },

  async completeTask({ taskRunId, attemptId, workerId, outputJson }) {
    return prisma.$transaction(async (tx) => {
      const task = await tx.taskRun.findUnique({
        where: { id: taskRunId },
        include: { workflowRun: true },
      });

      if (!task) {
        throw new ConflictError(`TaskRun "${taskRunId}" not found`, 'TASK_NOT_FOUND');
      }
      if (task.status !== 'RUNNING' || task.workerId !== workerId) {
        throw new ConflictError(
          `TaskRun "${taskRunId}" is no longer owned by worker "${workerId}"`,
          'LEASE_LOST',
        );
      }

      assertTaskTransition(task.status as TaskStatus, 'COMPLETED');

      const now = new Date();
      await tx.taskRun.update({
        where: { id: taskRunId },
        data: {
          status: 'COMPLETED',
          outputJson: outputJson as Prisma.InputJsonValue,
          leaseUntil: null,
          workerId: null,
          finishedAt: now,
        },
      });

      await tx.taskAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'SUCCEEDED',
          finishedAt: now,
        },
      });

      await tx.workflowEvent.create({
        data: {
          workflowRunId: task.workflowRunId,
          taskRunId: task.id,
          eventType: 'TASK_COMPLETED',
          payloadJson: {
            taskKey: task.taskKey,
            attemptId,
            workerId,
          } as Prisma.InputJsonValue,
        },
      });

      const downstreamEdges = await tx.taskDependency.findMany({
        where: { dependsOnTaskRunId: task.id },
        include: {
          taskRun: {
            include: {
              dependencies: {
                include: {
                  dependsOnTaskRun: {
                    select: { status: true },
                  },
                },
              },
            },
          },
        },
      });

      const unblockedTaskKeys: string[] = [];
      for (const edge of downstreamEdges) {
        const dependent = edge.taskRun;
        if (dependent.status !== 'PENDING') continue;

        const allUpstreamCompleted = dependent.dependencies.every(
          (dep) => dep.dependsOnTaskRun.status === 'COMPLETED',
        );
        if (!allUpstreamCompleted) continue;

        assertTaskTransition(dependent.status as TaskStatus, 'READY');
        await tx.taskRun.update({
          where: { id: dependent.id },
          data: { status: 'READY' },
        });
        await tx.workflowEvent.create({
          data: {
            workflowRunId: task.workflowRunId,
            taskRunId: dependent.id,
            eventType: 'TASK_READY',
            payloadJson: {
              taskKey: dependent.taskKey,
              unblockedBy: task.taskKey,
            } as Prisma.InputJsonValue,
          },
        });
        unblockedTaskKeys.push(dependent.taskKey);
      }

      const workflowTasks = await tx.taskRun.findMany({
        where: { workflowRunId: task.workflowRunId },
        select: { taskKey: true, status: true, outputJson: true },
      });

      let workflowCompleted = false;
      const allCompleted =
        workflowTasks.length > 0 && workflowTasks.every((t) => t.status === 'COMPLETED');

      if (allCompleted && task.workflowRun.status === 'RUNNING') {
        assertWorkflowTransition(task.workflowRun.status as WorkflowStatus, 'COMPLETED');
        const aggregatedOutputs: Record<string, unknown> = {};
        for (const t of workflowTasks) {
          aggregatedOutputs[t.taskKey] = t.outputJson;
        }

        await tx.workflowRun.update({
          where: { id: task.workflowRunId },
          data: {
            status: 'COMPLETED',
            outputJson: aggregatedOutputs as Prisma.InputJsonValue,
            finishedAt: now,
          },
        });

        await tx.workflowEvent.create({
          data: {
            workflowRunId: task.workflowRunId,
            eventType: 'WORKFLOW_COMPLETED',
            payloadJson: {
              completedTaskCount: workflowTasks.length,
            } as Prisma.InputJsonValue,
          },
        });
        workflowCompleted = true;
      }

      return { unblockedTaskKeys, workflowCompleted };
    });
  },

  async scheduleTaskRetry({
    taskRunId,
    attemptId,
    workerId,
    errorCode,
    errorMessage,
    delayMs,
    retryAt,
  }) {
    return prisma.$transaction(async (tx) => {
      const task = await tx.taskRun.findUnique({
        where: { id: taskRunId },
      });

      if (!task) {
        throw new ConflictError(`TaskRun "${taskRunId}" not found`, 'TASK_NOT_FOUND');
      }
      if (task.status !== 'RUNNING' || task.workerId !== workerId) {
        throw new ConflictError(
          `TaskRun "${taskRunId}" is no longer owned by worker "${workerId}"`,
          'LEASE_LOST',
        );
      }

      assertTaskTransition(task.status as TaskStatus, 'READY');

      const now = new Date();
      await tx.taskRun.update({
        where: { id: taskRunId },
        data: {
          status: 'READY',
          retryAt,
          leaseUntil: null,
          workerId: null,
        },
      });

      await tx.taskAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'FAILED',
          finishedAt: now,
          errorCode,
          errorMessage,
        },
      });

      await tx.workflowEvent.create({
        data: {
          workflowRunId: task.workflowRunId,
          taskRunId: task.id,
          eventType: 'TASK_RETRY_SCHEDULED',
          payloadJson: {
            taskKey: task.taskKey,
            attemptId,
            attemptNumber: task.attemptCount,
            maxAttempts: task.maxAttempts,
            errorCode,
            errorMessage,
            delayMs,
            retryAt: retryAt.toISOString(),
          } as Prisma.InputJsonValue,
        },
      });

      return { retryAt };
    });
  },

  async failTaskTerminal({ taskRunId, attemptId, workerId, errorCode, errorMessage, reason }) {
    return prisma.$transaction(async (tx) => {
      const task = await tx.taskRun.findUnique({
        where: { id: taskRunId },
        include: { workflowRun: true },
      });

      if (!task) {
        throw new ConflictError(`TaskRun "${taskRunId}" not found`, 'TASK_NOT_FOUND');
      }
      if (task.status !== 'RUNNING' || task.workerId !== workerId) {
        throw new ConflictError(
          `TaskRun "${taskRunId}" is no longer owned by worker "${workerId}"`,
          'LEASE_LOST',
        );
      }

      assertTaskTransition(task.status as TaskStatus, 'FAILED');

      const now = new Date();
      await tx.taskRun.update({
        where: { id: taskRunId },
        data: {
          status: 'FAILED',
          retryAt: null,
          leaseUntil: null,
          workerId: null,
          finishedAt: now,
        },
      });

      await tx.taskAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'FAILED',
          finishedAt: now,
          errorCode,
          errorMessage,
        },
      });

      await tx.workflowEvent.create({
        data: {
          workflowRunId: task.workflowRunId,
          taskRunId: task.id,
          eventType: 'TASK_FAILED',
          payloadJson: {
            taskKey: task.taskKey,
            attemptId,
            attemptNumber: task.attemptCount,
            maxAttempts: task.maxAttempts,
            reason: reason ?? 'NON_RETRYABLE_ERROR',
            errorCode,
            errorMessage,
          } as Prisma.InputJsonValue,
        },
      });

      let workflowFailed = false;
      if (task.workflowRun.status === 'RUNNING') {
        assertWorkflowTransition(task.workflowRun.status as WorkflowStatus, 'FAILED');
        await tx.workflowRun.update({
          where: { id: task.workflowRunId },
          data: {
            status: 'FAILED',
            finishedAt: now,
          },
        });
        await tx.workflowEvent.create({
          data: {
            workflowRunId: task.workflowRunId,
            taskRunId: task.id,
            eventType: 'WORKFLOW_FAILED',
            payloadJson: {
              failedTaskKey: task.taskKey,
              reason: reason ?? 'NON_RETRYABLE_ERROR',
              errorCode,
              errorMessage,
            } as Prisma.InputJsonValue,
          },
        });
        workflowFailed = true;
      }

      return { workflowFailed };
    });
  },
};
