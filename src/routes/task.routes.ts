import { Router } from 'express';
import { TaskController } from '../controllers/task.controller';
import { asyncHandler } from '../errors/async-handler';

export function createTaskRouter(controller: TaskController): Router {
  const router = Router();

  router.post('/:id/retry', asyncHandler(controller.retry));

  return router;
}
