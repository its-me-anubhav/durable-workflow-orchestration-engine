import { Prisma } from '@prisma/client';
import { ConflictError } from '../errors/app-error';
import {
  PaginatedResult,
  StoredDefinitionJson,
  WorkflowDefinitionRecord,
} from '../types/domain.types';
import { CreateWorkflowDefinitionInput, ListDefinitionsQuery } from '../validation/workflow.schema';
import { prisma } from './prisma';

export interface WorkflowDefinitionRepository {
  create(input: CreateWorkflowDefinitionInput): Promise<WorkflowDefinitionRecord>;
  findById(id: string): Promise<WorkflowDefinitionRecord | null>;
  list(query: ListDefinitionsQuery): Promise<PaginatedResult<WorkflowDefinitionRecord>>;
}

function mapDefinition(row: {
  id: string;
  name: string;
  version: number;
  definitionJson: Prisma.JsonValue;
  createdAt: Date;
}): WorkflowDefinitionRecord {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    definitionJson: row.definitionJson as unknown as StoredDefinitionJson,
    createdAt: row.createdAt,
  };
}

/**
 * Prisma-backed repository for versioned workflow definitions.
 */
export const prismaWorkflowDefinitionRepository: WorkflowDefinitionRepository = {
  async create(input) {
    const definitionJson: StoredDefinitionJson = {
      tasks: input.tasks.map((task) => ({
        key: task.key,
        type: task.type,
        dependsOn: [...task.dependsOn],
        ...(task.maxAttempts !== undefined ? { maxAttempts: task.maxAttempts } : {}),
      })),
    };

    try {
      const created = await prisma.workflowDefinition.create({
        data: {
          name: input.name,
          version: input.version,
          definitionJson: definitionJson as unknown as Prisma.InputJsonValue,
        },
      });
      return mapDefinition(created);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError(
          `Workflow definition "${input.name}" version ${input.version} already exists`,
          'DEFINITION_ALREADY_EXISTS',
        );
      }
      throw error;
    }
  },

  async findById(id) {
    const row = await prisma.workflowDefinition.findUnique({ where: { id } });
    return row ? mapDefinition(row) : null;
  },

  async list(query) {
    const where: Prisma.WorkflowDefinitionWhereInput = query.name ? { name: query.name } : {};

    const [rows, total] = await prisma.$transaction([
      prisma.workflowDefinition.findMany({
        where,
        orderBy: [{ name: 'asc' }, { version: 'desc' }],
        take: query.limit,
        skip: query.offset,
      }),
      prisma.workflowDefinition.count({ where }),
    ]);

    return {
      items: rows.map(mapDefinition),
      total,
      limit: query.limit,
      offset: query.offset,
    };
  },
};
