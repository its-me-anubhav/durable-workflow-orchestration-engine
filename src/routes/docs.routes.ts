import { Request, Response, Router } from 'express';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from '../docs/openapi';

/**
 * Exposes the OpenAPI 3.0 specification JSON and interactive Swagger UI at /docs.
 */
export function createDocsRouter(): Router {
  const router = Router();

  router.get('/api/openapi.json', (_req: Request, res: Response) => {
    res.status(200).json(openApiSpec);
  });

  router.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  return router;
}
