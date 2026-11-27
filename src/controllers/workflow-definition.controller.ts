import { Request, Response } from 'express';
import { WorkflowDefinitionService } from '../services/workflow-definition.service';
import {
  createWorkflowDefinitionSchema,
  listDefinitionsQuerySchema,
  uuidParamSchema,
} from '../validation/workflow.schema';

export class WorkflowDefinitionController {
  constructor(private readonly service: WorkflowDefinitionService) {}

  create = async (req: Request, res: Response): Promise<void> => {
    const input = createWorkflowDefinitionSchema.parse(req.body);
    const definition = await this.service.createDefinition(input);
    res.status(201).json({ data: definition });
  };

  list = async (req: Request, res: Response): Promise<void> => {
    const query = listDefinitionsQuerySchema.parse(req.query);
    const result = await this.service.listDefinitions(query);
    res
      .status(200)
      .json({
        data: result.items,
        meta: { total: result.total, limit: result.limit, offset: result.offset },
      });
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const { id } = uuidParamSchema.parse(req.params);
    const definition = await this.service.getDefinitionById(id);
    res.status(200).json({ data: definition });
  };
}
