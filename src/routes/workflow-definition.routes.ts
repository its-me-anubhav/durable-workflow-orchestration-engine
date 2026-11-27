import { Router } from 'express';
import { WorkflowDefinitionController } from '../controllers/workflow-definition.controller';
import { asyncHandler } from '../errors/async-handler';

export function createWorkflowDefinitionRouter(controller: WorkflowDefinitionController): Router {
  const router = Router();

  router.post('/', asyncHandler(controller.create));
  router.get('/', asyncHandler(controller.list));
  router.get('/:id', asyncHandler(controller.getById));

  return router;
}
