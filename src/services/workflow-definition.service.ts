import { NotFoundError } from '../errors/app-error';
import { WorkflowDefinitionRepository } from '../repositories/workflow-definition.repository';
import { PaginatedResult, WorkflowDefinitionRecord } from '../types/domain.types';
import { CreateWorkflowDefinitionInput, ListDefinitionsQuery } from '../validation/workflow.schema';

export class WorkflowDefinitionService {
  constructor(private readonly definitionRepo: WorkflowDefinitionRepository) {}

  async createDefinition(input: CreateWorkflowDefinitionInput): Promise<WorkflowDefinitionRecord> {
    return this.definitionRepo.create(input);
  }

  async listDefinitions(
    query: ListDefinitionsQuery,
  ): Promise<PaginatedResult<WorkflowDefinitionRecord>> {
    return this.definitionRepo.list(query);
  }

  async getDefinitionById(id: string): Promise<WorkflowDefinitionRecord> {
    const definition = await this.definitionRepo.findById(id);
    if (!definition) {
      throw new NotFoundError(`Workflow definition "${id}" not found`, 'DEFINITION_NOT_FOUND');
    }
    return definition;
  }
}
