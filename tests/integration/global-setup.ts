import { execFileSync } from 'node:child_process';
import path from 'node:path';

/**
 * Ensures the isolated integration test database has all Prisma migrations applied
 * before any integration test suite starts.
 */
export default function setup(): void {
  const testDbUrl =
    process.env.TEST_DATABASE_URL ||
    process.env.DATABASE_URL ||
    'postgresql://workflow_user:workflow_pass@localhost:5432/workflow_engine_test?schema=public';

  const prismaEntry = path.resolve(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');

  execFileSync(process.execPath, [prismaEntry, 'migrate', 'deploy'], {
    stdio: 'pipe',
    env: {
      ...process.env,
      DATABASE_URL: testDbUrl,
    },
  });
}
