import { describe, expect, it } from 'vitest';
import { parseEnv, parseWorkerEnv } from '../../src/config/env';

describe('parseEnv', () => {
  it('parses valid environment configuration with defaults', () => {
    const config = parseEnv({
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/workflow_engine',
    });

    expect(config).toEqual({
      NODE_ENV: 'development',
      PORT: 3000,
      LOG_LEVEL: 'info',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/workflow_engine',
    });
  });

  it('rejects missing DATABASE_URL', () => {
    expect(() => parseEnv({})).toThrow(/DATABASE_URL/i);
  });

  it('rejects non-PostgreSQL DATABASE_URL', () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: 'mysql://user:pass@localhost:3306/db',
      }),
    ).toThrow(/PostgreSQL/i);
  });

  it('rejects invalid PORT values', () => {
    expect(() =>
      parseEnv({
        PORT: '99999',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/workflow_engine',
      }),
    ).toThrow(/PORT/i);
  });

  it('parses worker configuration with defaults and overrides', () => {
    const workerConfig = parseWorkerEnv({
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/workflow_engine',
      WORKER_ID: 'worker-custom-1',
      WORKER_POLL_INTERVAL_MS: '250',
      WORKER_LEASE_DURATION_MS: '15000',
    });

    expect(workerConfig.WORKER_ID).toBe('worker-custom-1');
    expect(workerConfig.WORKER_POLL_INTERVAL_MS).toBe(250);
    expect(workerConfig.WORKER_LEASE_DURATION_MS).toBe(15000);
  });
});
