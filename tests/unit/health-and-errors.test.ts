import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { BadRequestError } from '../../src/errors/app-error';
import { logger } from '../../src/observability/logger';

describe('Foundation API: health, request IDs, and error middleware', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('GET /health returns 200 and preserves incoming x-request-id', async () => {
    const app = createApp();
    const res = await request(app).get('/health').set('x-request-id', 'req-test-123');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-test-123');
    expect(res.body).toMatchObject({
      status: 'ok',
      service: 'durable-workflow-engine-api',
      requestId: 'req-test-123',
    });
  });

  it('responds with CORS headers for browser dashboard preflight requests', async () => {
    const app = createApp();
    const res = await request(app).options('/api/workflows').set('Origin', 'http://localhost:5173');

    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.headers['access-control-allow-headers']).toContain('Idempotency-Key');
  });

  it('enforces CORS_ORIGINS allowlist when configured', async () => {
    const previous = process.env.CORS_ORIGINS;
    process.env.CORS_ORIGINS = 'https://workflow-inspector.vercel.app/';

    try {
      const app = createApp();
      const allowedRes = await request(app)
        .options('/api/workflows')
        .set('Origin', 'https://workflow-inspector.vercel.app');
      expect(allowedRes.status).toBe(204);
      expect(allowedRes.headers['access-control-allow-origin']).toBe(
        'https://workflow-inspector.vercel.app',
      );

      const blockedRes = await request(app)
        .options('/api/workflows')
        .set('Origin', 'https://evil.example.com');
      expect(blockedRes.status).toBe(204);
      expect(blockedRes.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      if (previous === undefined) {
        delete process.env.CORS_ORIGINS;
      } else {
        process.env.CORS_ORIGINS = previous;
      }
    }
  });

  it('unknown routes return structured 404 JSON error', async () => {
    const app = createApp();
    const res = await request(app).get('/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({
      error: {
        code: 'ROUTE_NOT_FOUND',
      },
    });
    expect(res.body.error.requestId).toBeTypeOf('string');
  });

  it('malformed JSON body returns structured 400 INVALID_JSON error', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: {
        code: 'INVALID_JSON',
      },
    });
  });

  it('unhandled errors return 500 without leaking internal stack traces', async () => {
    const express = (await import('express')).default;
    const { errorMiddleware } = await import('../../src/errors/app-error');
    const testApp = express();
    testApp.get('/boom', () => {
      throw new Error('SELECT * FROM secret_table WHERE password = 123');
    });
    testApp.get('/bad', () => {
      throw new BadRequestError('Invalid field');
    });
    testApp.use(errorMiddleware);

    const boomRes = await request(testApp).get('/boom');
    expect(boomRes.status).toBe(500);
    expect(boomRes.body.error.message).toBe('An unexpected error occurred');
    expect(JSON.stringify(boomRes.body)).not.toContain('secret_table');

    const badRes = await request(testApp).get('/bad');
    expect(badRes.status).toBe(400);
    expect(badRes.body.error.code).toBe('BAD_REQUEST');

    const { z } = await import('zod');
    const zodApp = express();
    zodApp.get('/zod', () => {
      z.object({ name: z.string().min(1) }).parse({ name: '' });
    });
    zodApp.use(errorMiddleware);

    const zodRes = await request(zodApp).get('/zod');
    expect(zodRes.status).toBe(400);
    expect(zodRes.body.error.code).toBe('VALIDATION_ERROR');
    expect(zodRes.body.error.details).toHaveLength(1);
  });

  it('logs routine health/ready and 304 polling at debug while logging errors and 200 data routes at info', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => undefined);

    const healthyApp = createApp({
      checkDatabaseReadiness: async () => true,
    });

    await request(healthyApp).get('/health');
    await request(healthyApp).get('/ready');
    expect(debugSpy).toHaveBeenCalledTimes(2);
    expect(infoSpy).not.toHaveBeenCalled();

    const firstDoc = await request(healthyApp).get('/api/openapi.json');
    expect(firstDoc.status).toBe(200);
    expect(infoSpy).toHaveBeenCalledTimes(1);

    const etag = firstDoc.headers.etag;
    if (etag) {
      await request(healthyApp).get('/api/openapi.json').set('If-None-Match', etag);
      expect(debugSpy).toHaveBeenCalledTimes(3);
      expect(infoSpy).toHaveBeenCalledTimes(1);
    }

    const downApp = createApp({
      checkDatabaseReadiness: async () => false,
    });
    const downRes = await request(downApp).get('/ready');
    expect(downRes.status).toBe(503);
    expect(infoSpy).toHaveBeenCalledTimes(2);
  });
});
