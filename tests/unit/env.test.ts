import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env';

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
});
