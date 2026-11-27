import { Router } from 'express';
import { WorkflowController } from '../controllers/workflow.controller';
import { asyncHandler } from '../errors/async-handler';

export function createWorkflowRouter(controller: WorkflowController): Router {
  const router = Router();

  router.post('/', asyncHandler(controller.start));
  router.get('/:id', asyncHandler(controller.getById));
  router.get('/:id/tasks', asyncHandler(controller.listTasks));
  router.get('/:id/events', asyncHandler(controller.listEvents));

  return router;
}
