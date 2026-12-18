import crypto from 'node:crypto';
import express, { Express, NextFunction, Request, Response } from 'express';
import { TaskController } from './controllers/task.controller';
import { WorkflowDefinitionController } from './controllers/workflow-definition.controller';
import { WorkflowController } from './controllers/workflow.controller';
import { errorMiddleware, NotFoundError } from './errors/app-error';
import { logger } from './observability/logger';
import { prismaTaskRepository, TaskRepository } from './repositories/task.repository';
import {
  prismaWorkflowDefinitionRepository,
  WorkflowDefinitionRepository,
} from './repositories/workflow-definition.repository';
import { prismaWorkflowRepository, WorkflowRepository } from './repositories/workflow.repository';
import { createDocsRouter } from './routes/docs.routes';
import { createHealthRouter, DatabaseReadinessCheck } from './routes/health.routes';
import { createTaskRouter } from './routes/task.routes';
import { createWorkflowDefinitionRouter } from './routes/workflow-definition.routes';
import { createWorkflowRouter } from './routes/workflow.routes';
import { TaskService } from './services/task.service';
import { WorkflowDefinitionService } from './services/workflow-definition.service';
import { WorkflowService } from './services/workflow.service';

export interface AppDependencies {
  definitionRepository?: WorkflowDefinitionRepository;
  workflowRepository?: WorkflowRepository;
  taskRepository?: TaskRepository;
  checkDatabaseReadiness?: DatabaseReadinessCheck;
}

/**
 * Attaches a correlation requestId to every incoming request and response header
 * so API logs can be traced through downstream workflow execution.
 */
function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incomingId = req.header('x-request-id')?.trim();
  const requestId = incomingId && incomingId.length > 0 ? incomingId : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);

  const startedAt = Date.now();
  res.on('finish', () => {
    const isQuietPoll =
      req.method === 'GET' &&
      res.statusCode < 400 &&
      (res.statusCode === 304 || req.originalUrl === '/health' || req.originalUrl === '/ready');
    const log = isQuietPoll ? logger.debug : logger.info;

    log('HTTP request completed', {
      requestId,
      method: req.method,
      path: req.originalUrl,
      statusCode: res.statusCode,
      durationMs: Date.now() - startedAt,
    });
  });

  next();
}

function parseAllowedOrigins(): Set<string> | null {
  const raw = process.env.CORS_ORIGINS?.trim();
  if (!raw) {
    return null;
  }

  const origins = raw
    .split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);

  return origins.length > 0 ? new Set(origins) : null;
}

/**
 * Enables CORS for decoupled local/browser dashboard clients without external dependencies.
 * When CORS_ORIGINS is set, restricts allowed origins to that comma-separated list.
 */
function corsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const origin = req.header('origin');
  const allowedOrigins = parseAllowedOrigins();
  const normalizedOrigin = origin?.replace(/\/$/, '');
  const isAllowed =
    !allowedOrigins || (normalizedOrigin ? allowedOrigins.has(normalizedOrigin) : false);

  if (origin && isAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key, X-Request-Id');
  }

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  next();
}

/**
 * Creates the Express application without binding a network port,
 * allowing integration tests and unit API tests to inject dependencies cleanly.
 */
export function createApp(deps: AppDependencies = {}): Express {
  const definitionRepo = deps.definitionRepository ?? prismaWorkflowDefinitionRepository;
  const workflowRepo = deps.workflowRepository ?? prismaWorkflowRepository;
  const taskRepo = deps.taskRepository ?? prismaTaskRepository;

  const definitionService = new WorkflowDefinitionService(definitionRepo);
  const workflowService = new WorkflowService(definitionRepo, workflowRepo);
  const taskService = new TaskService(taskRepo);

  const definitionController = new WorkflowDefinitionController(definitionService);
  const workflowController = new WorkflowController(workflowService);
  const taskController = new TaskController(taskService);

  const app = express();

  app.disable('x-powered-by');
  app.use(corsMiddleware);
  app.use(requestContextMiddleware);
  app.use(express.json({ limit: '256kb' }));

  app.use(createHealthRouter(deps.checkDatabaseReadiness));
  app.use(createDocsRouter());
  app.use('/api/workflow-definitions', createWorkflowDefinitionRouter(definitionController));
  app.use('/api/workflows', createWorkflowRouter(workflowController));
  app.use('/api/tasks', createTaskRouter(taskController));

  app.use((req: Request, _res: Response, next: NextFunction) => {
    next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`, 'ROUTE_NOT_FOUND'));
  });

  app.use(errorMiddleware);

  return app;
}
