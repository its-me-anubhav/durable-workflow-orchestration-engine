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

export interface RenewTaskLeaseParams {
  taskRunId: string;
  workerId: string;
  leaseDurationMs: number;
}

export interface RecoverExpiredLeasesParams {
  batchSize?: number;
  recoveredByWorkerId?: string;
}

export interface RecoverExpiredLeasesResult {
  recoveredToReadyCount: number;
  failedMaxAttemptsCount: number;
  cancelledCount: number;
  recoveredTaskIds: string[];
}

export interface TaskRepository {
  claimNextTask(params: ClaimNextTaskParams): Promise<ClaimedTask | null>;
  completeTask(params: CompleteTaskParams): Promise<CompleteTaskResult>;
  scheduleTaskRetry(params: ScheduleTaskRetryParams): Promise<ScheduleTaskRetryResult>;
  failTaskTerminal(params: FailTaskTerminalParams): Promise<FailTaskTerminalResult>;
  renewTaskLease(params: RenewTaskLeaseParams): Promise<boolean>;
  recoverExpiredLeases(params?: RecoverExpiredLeasesParams): Promise<RecoverExpiredLeasesResult>;
}

/**
 * Locks and verifies that the caller still holds an active RUNNING lease for taskRunId.
 * Prevents stale workers from overwriting tasks reclaimed after lease expiry.
 */
async function lockOwnedRunningTask(
  tx: Prisma.TransactionClient,
  taskRunId: string,
  workerId: string,
) {
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "TaskRun" WHERE id = ${taskRunId}::uuid FOR UPDATE
  `;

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

  return task;
}

/**
 * Prisma-backed task repository using PostgreSQL row locking (FOR UPDATE SKIP LOCKED),
 * lease renewals, expired-lease recovery, and atomic state/event transactions.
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
      const task = await lockOwnedRunningTask(tx, taskRunId, workerId);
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
      const task = await lockOwnedRunningTask(tx, taskRunId, workerId);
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
      const task = await lockOwnedRunningTask(tx, taskRunId, workerId);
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

  async renewTaskLease({ taskRunId, workerId, leaseDurationMs }) {
    const updated = await prisma.$executeRaw`
      UPDATE "TaskRun"
      SET "leaseUntil" = NOW() + (${leaseDurationMs} * INTERVAL '1 millisecond'),
          "updatedAt" = NOW()
      WHERE id = ${taskRunId}::uuid
        AND status = 'RUNNING'::"TaskStatus"
        AND "workerId" = ${workerId}
        AND "leaseUntil" > NOW()
    `;

    return Number(updated) === 1;
  },

  async recoverExpiredLeases(params = {}) {
    const batchSize = params.batchSize ?? 25;
    const recoveredByWorkerId = params.recoveredByWorkerId ?? 'lease-recovery';

    return prisma.$transaction(async (tx) => {
      const expiredRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT tr.id
        FROM "TaskRun" tr
        WHERE tr.status = 'RUNNING'::"TaskStatus"
          AND tr."leaseUntil" IS NOT NULL
          AND tr."leaseUntil" <= NOW()
        ORDER BY tr."leaseUntil" ASC
        FOR UPDATE OF tr SKIP LOCKED
        LIMIT ${batchSize}
      `;

      const result: RecoverExpiredLeasesResult = {
        recoveredToReadyCount: 0,
        failedMaxAttemptsCount: 0,
        cancelledCount: 0,
        recoveredTaskIds: [],
      };

      if (expiredRows.length === 0) {
        return result;
      }

      const now = new Date();
      for (const { id: taskId } of expiredRows) {
        const task = await tx.taskRun.findUnique({
          where: { id: taskId },
          include: { workflowRun: true },
        });
        if (!task || task.status !== 'RUNNING') continue;

        const previousWorkerId = task.workerId;
        const expireMsg = `Worker "${previousWorkerId ?? 'unknown'}" lease expired before completion`;

        await tx.taskAttempt.updateMany({
          where: {
            taskRunId: task.id,
            attemptNumber: task.attemptCount,
            status: 'RUNNING',
          },
          data: {
            status: 'TIMED_OUT',
            finishedAt: now,
            errorCode: 'WORKER_LEASE_EXPIRED',
            errorMessage: expireMsg,
          },
        });

        if (task.workflowRun.status === 'CANCELLED') {
          assertTaskTransition(task.status as TaskStatus, 'CANCELLED');
          await tx.taskRun.update({
            where: { id: task.id },
            data: {
              status: 'CANCELLED',
              leaseUntil: null,
              workerId: null,
              finishedAt: now,
            },
          });
          await tx.workflowEvent.create({
            data: {
              workflowRunId: task.workflowRunId,
              taskRunId: task.id,
              eventType: 'TASK_CANCELLED',
              payloadJson: {
                taskKey: task.taskKey,
                reason: 'LEASE_EXPIRED_AFTER_WORKFLOW_CANCELLED',
                previousWorkerId,
              } as Prisma.InputJsonValue,
            },
          });
          result.cancelledCount += 1;
          result.recoveredTaskIds.push(task.id);
          continue;
        }

        if (task.attemptCount < task.maxAttempts) {
          assertTaskTransition(task.status as TaskStatus, 'READY');
          await tx.taskRun.update({
            where: { id: task.id },
            data: {
              status: 'READY',
              retryAt: now,
              leaseUntil: null,
              workerId: null,
            },
          });
          await tx.workflowEvent.create({
            data: {
              workflowRunId: task.workflowRunId,
              taskRunId: task.id,
              eventType: 'TASK_LEASE_EXPIRED',
              payloadJson: {
                taskKey: task.taskKey,
                attemptNumber: task.attemptCount,
                maxAttempts: task.maxAttempts,
                previousWorkerId,
                recoveredByWorkerId,
                recoveredToStatus: 'READY',
              } as Prisma.InputJsonValue,
            },
          });
          result.recoveredToReadyCount += 1;
          result.recoveredTaskIds.push(task.id);
          continue;
        }

        // Exhausted maxAttempts across worker crashes -> mark task and workflow FAILED.
        assertTaskTransition(task.status as TaskStatus, 'FAILED');
        await tx.taskRun.update({
          where: { id: task.id },
          data: {
            status: 'FAILED',
            retryAt: null,
            leaseUntil: null,
            workerId: null,
            finishedAt: now,
          },
        });
        await tx.workflowEvent.create({
          data: {
            workflowRunId: task.workflowRunId,
            taskRunId: task.id,
            eventType: 'TASK_LEASE_EXPIRED',
            payloadJson: {
              taskKey: task.taskKey,
              attemptNumber: task.attemptCount,
              maxAttempts: task.maxAttempts,
              previousWorkerId,
              recoveredByWorkerId,
              recoveredToStatus: 'FAILED',
            } as Prisma.InputJsonValue,
          },
        });
        await tx.workflowEvent.create({
          data: {
            workflowRunId: task.workflowRunId,
            taskRunId: task.id,
            eventType: 'TASK_FAILED',
            payloadJson: {
              taskKey: task.taskKey,
              attemptNumber: task.attemptCount,
              maxAttempts: task.maxAttempts,
              reason: 'MAX_ATTEMPTS_EXHAUSTED',
              errorCode: 'WORKER_LEASE_EXPIRED',
              errorMessage: expireMsg,
            } as Prisma.InputJsonValue,
          },
        });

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
                reason: 'MAX_ATTEMPTS_EXHAUSTED',
                errorCode: 'WORKER_LEASE_EXPIRED',
                errorMessage: expireMsg,
              } as Prisma.InputJsonValue,
            },
          });
        }

        result.failedMaxAttemptsCount += 1;
        result.recoveredTaskIds.push(task.id);
      }

      return result;
    });
  },
};
