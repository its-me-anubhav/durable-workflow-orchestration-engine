import { Request, Response } from 'express';
import { WorkflowService } from '../services/workflow.service';
import {
  listWorkflowsQuerySchema,
  paginationQuerySchema,
  startWorkflowSchema,
  uuidParamSchema,
} from '../validation/workflow.schema';

export class WorkflowController {
  constructor(private readonly service: WorkflowService) {}

  start = async (req: Request, res: Response): Promise<void> => {
    const headerIdempotencyKey = req.header('idempotency-key')?.trim();
    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

    const input = startWorkflowSchema.parse({
      ...rawBody,
      ...(rawBody.idempotencyKey === undefined && headerIdempotencyKey
        ? { idempotencyKey: headerIdempotencyKey }
        : {}),
    });

    const result = await this.service.startWorkflow(input, req.requestId);
    res.status(result.created ? 201 : 200).json({
      data: result.run,
      meta: { idempotentReplay: !result.created },
    });
  };

  list = async (req: Request, res: Response): Promise<void> => {
    const query = listWorkflowsQuerySchema.parse(req.query);
    const result = await this.service.listWorkflows(query);
    res.status(200).json({
      data: result.items,
      meta: { total: result.total, limit: result.limit, offset: result.offset },
    });
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const { id } = uuidParamSchema.parse(req.params);
    const run = await this.service.getWorkflowById(id);
    res.status(200).json({ data: run });
  };

  listTasks = async (req: Request, res: Response): Promise<void> => {
    const { id } = uuidParamSchema.parse(req.params);
    const tasks = await this.service.listWorkflowTasks(id);
    res.status(200).json({ data: tasks });
  };

  listEvents = async (req: Request, res: Response): Promise<void> => {
    const { id } = uuidParamSchema.parse(req.params);
    const query = paginationQuerySchema.parse(req.query);
    const result = await this.service.listWorkflowEvents(id, query);
    res.status(200).json({
      data: result.items,
      meta: { total: result.total, limit: result.limit, offset: result.offset },
    });
  };

  pause = async (req: Request, res: Response): Promise<void> => {
    const { id } = uuidParamSchema.parse(req.params);
    const run = await this.service.pauseWorkflow(id, req.requestId);
    res.status(200).json({ data: run });
  };

  resume = async (req: Request, res: Response): Promise<void> => {
    const { id } = uuidParamSchema.parse(req.params);
    const run = await this.service.resumeWorkflow(id, req.requestId);
    res.status(200).json({ data: run });
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    const { id } = uuidParamSchema.parse(req.params);
    const result = await this.service.cancelWorkflow(id, req.requestId);
    res.status(200).json({
      data: result.run,
      meta: { alreadyCancelled: result.alreadyCancelled },
    });
  };
}
