import { Request, Response } from 'express';
import { TaskService } from '../services/task.service';
import { uuidParamSchema } from '../validation/workflow.schema';

export class TaskController {
  constructor(private readonly service: TaskService) {}

  retry = async (req: Request, res: Response): Promise<void> => {
    const { id } = uuidParamSchema.parse(req.params);
    const result = await this.service.retryFailedTask(id, req.requestId);
    res.status(200).json({
      data: result.task,
      meta: { workflowReopened: result.workflowReopened },
    });
  };
}
