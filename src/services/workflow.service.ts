import { ConflictError, NotFoundError } from '../errors/app-error';
import { logger } from '../observability/logger';
import { WorkflowDefinitionRepository } from '../repositories/workflow-definition.repository';
import {
  CancelWorkflowResult,
  CreateWorkflowRunResult,
  WorkflowRepository,
} from '../repositories/workflow.repository';
import {
  PaginatedResult,
  TaskRunRecord,
  WorkflowEventRecord,
  WorkflowRunWithSummary,
} from '../types/domain.types';
import {
  ListWorkflowsQuery,
  PaginationQuery,
  StartWorkflowInput,
} from '../validation/workflow.schema';

export class WorkflowService {
  constructor(
    private readonly definitionRepo: WorkflowDefinitionRepository,
    private readonly workflowRepo: WorkflowRepository,
  ) {}

  /**
   * Starts a new workflow run from a saved definition or returns an existing
   * run when the same idempotencyKey is replayed.
   */
  async startWorkflow(
    input: StartWorkflowInput,
    requestId?: string,
  ): Promise<CreateWorkflowRunResult> {
    if (input.idempotencyKey) {
      const existing = await this.workflowRepo.findRunByIdempotencyKey(input.idempotencyKey);
      if (existing) {
        if (existing.definitionId !== input.definitionId) {
          throw new ConflictError(
            'Idempotency key was already used with a different workflow definition',
            'IDEMPOTENCY_KEY_CONFLICT',
          );
        }
        return { run: existing, created: false };
      }
    }

    const definition = await this.definitionRepo.findById(input.definitionId);
    if (!definition) {
      throw new NotFoundError(
        `Workflow definition "${input.definitionId}" not found`,
        'DEFINITION_NOT_FOUND',
      );
    }

    const result = await this.workflowRepo.createRun({
      definitionId: definition.id,
      definitionVersion: definition.version,
      inputJson: input.input,
      idempotencyKey: input.idempotencyKey,
      tasks: definition.definitionJson.tasks,
      requestId,
    });

    if (!result.created && result.run.definitionId !== input.definitionId) {
      throw new ConflictError(
        'Idempotency key was already used with a different workflow definition',
        'IDEMPOTENCY_KEY_CONFLICT',
      );
    }

    logger.info(
      result.created ? 'Workflow run created' : 'Workflow run replayed via idempotencyKey',
      {
        requestId,
        workflowId: result.run.id,
        definitionId: definition.id,
        definitionVersion: definition.version,
      },
    );

    return result;
  }

  async listWorkflows(query: ListWorkflowsQuery): Promise<PaginatedResult<WorkflowRunWithSummary>> {
    return this.workflowRepo.listRuns(query);
  }

  async getWorkflowById(id: string): Promise<WorkflowRunWithSummary> {
    const run = await this.workflowRepo.findRunById(id);
    if (!run) {
      throw new NotFoundError(`Workflow run "${id}" not found`, 'WORKFLOW_NOT_FOUND');
    }
    return run;
  }

  async listWorkflowTasks(workflowRunId: string): Promise<TaskRunRecord[]> {
    await this.getWorkflowById(workflowRunId);
    return this.workflowRepo.listTasksByWorkflowId(workflowRunId);
  }

  async listWorkflowEvents(
    workflowRunId: string,
    query: PaginationQuery,
  ): Promise<PaginatedResult<WorkflowEventRecord>> {
    await this.getWorkflowById(workflowRunId);
    return this.workflowRepo.listEventsByWorkflowId(workflowRunId, query);
  }

  async pauseWorkflow(id: string, requestId?: string): Promise<WorkflowRunWithSummary> {
    const run = await this.workflowRepo.pauseRun(id, requestId);
    logger.info('Workflow run paused', { requestId, workflowId: id });
    return run;
  }

  async resumeWorkflow(id: string, requestId?: string): Promise<WorkflowRunWithSummary> {
    const run = await this.workflowRepo.resumeRun(id, requestId);
    logger.info('Workflow run resumed', { requestId, workflowId: id, status: run.status });
    return run;
  }

  async cancelWorkflow(id: string, requestId?: string): Promise<CancelWorkflowResult> {
    const result = await this.workflowRepo.cancelRun(id, requestId);
    logger.info(
      result.alreadyCancelled ? 'Workflow cancel idempotent replay' : 'Workflow run cancelled',
      { requestId, workflowId: id },
    );
    return result;
  }
}
