import { execFileSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import autocannon from 'autocannon';

const testDbUrl =
  process.env.TEST_DATABASE_URL ??
  'postgresql://workflow_user:workflow_pass@localhost:5432/workflow_engine_test?schema=public';

// Ensure the benchmark runs only against the isolated test database.
process.env.DATABASE_URL = testDbUrl;
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';

function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.ceil((p / 100) * sortedValues.length) - 1);
  return Math.round((sortedValues[idx] ?? 0) * 100) / 100;
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return Math.round((values.reduce((sum, v) => sum + v, 0) / values.length) * 100) / 100;
}

function runAutocannon(opts: autocannon.Options): Promise<autocannon.Result> {
  return new Promise((resolve, reject) => {
    autocannon(opts, (err, result) => {
      if (err) reject(err);
      else resolve(result);
    });
  });
}

async function main(): Promise<void> {
  const prismaEntry = path.resolve(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
  execFileSync(process.execPath, [prismaEntry, 'migrate', 'deploy'], {
    stdio: 'pipe',
    env: { ...process.env, DATABASE_URL: testDbUrl },
  });

  const { createApp } = await import('../src/app');
  const { prisma } = await import('../src/repositories/prisma');
  const { prismaTaskRepository } = await import('../src/repositories/task.repository');
  const { createDefaultTaskRegistry } = await import('../src/workers/task-registry');
  const { WorkerRunner } = await import('../src/workers/worker-runner');

  await prisma.workflowRun.deleteMany({});
  await prisma.workflowDefinition.deleteMany({});

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind benchmark HTTP port');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const pgVersionRows = await prisma.$queryRaw<Array<{ version: string }>>`SELECT version()`;
    const pgVersion = pgVersionRows[0]?.version ?? 'PostgreSQL';

    // Seed the standard 4-task document-review definition
    const defRes = await fetch(`${baseUrl}/api/workflow-definitions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'benchmark-doc-review',
        version: 1,
        tasks: [
          { key: 'validate', type: 'validate-document', dependsOn: [] },
          { key: 'process', type: 'process-document', dependsOn: ['validate'] },
          { key: 'approval', type: 'wait-for-approval', dependsOn: ['process'] },
          { key: 'notify', type: 'send-notification', dependsOn: ['approval'] },
        ],
      }),
    });
    const defJson = (await defRes.json()) as { data: { id: string } };
    const definitionId = defJson.data.id;

    // 1. Measure API write load (POST /api/workflows) using autocannon (3s, 10 concurrent clients)
    const postResult = await runAutocannon({
      url: `${baseUrl}/api/workflows`,
      method: 'POST',
      connections: 10,
      duration: 3,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        definitionId,
        input: { documentId: 'bench-doc', submittedBy: 'bench-user' },
      }),
    });

    // 2. Measure API read load (GET /api/workflow-definitions) using autocannon (3s, 10 concurrent clients)
    const getResult = await runAutocannon({
      url: `${baseUrl}/api/workflow-definitions`,
      method: 'GET',
      connections: 10,
      duration: 3,
    });

    const totalQueuedWorkflows = await prisma.workflowRun.count();

    // 3. Drain all queued 4-task workflows using 4 concurrent WorkerRunners
    const workers = Array.from({ length: 4 }, (_, i) => {
      return new WorkerRunner({
        workerId: `bench-worker-${i + 1}`,
        pollIntervalMs: 10,
        leaseDurationMs: 30000,
        recoveryIntervalMs: 10000,
        taskRepository: prismaTaskRepository,
        taskRegistry: createDefaultTaskRegistry(),
      });
    });

    const drainStartedAt = Date.now();
    await Promise.all(
      workers.map(async (worker) => {
        while (await worker.runOnce()) {
          // drain all READY tasks concurrently
        }
      }),
    );
    const drainDurationMs = Date.now() - drainStartedAt;

    const completedWorkflows = await prisma.workflowRun.count({ where: { status: 'COMPLETED' } });
    const failedWorkflows = await prisma.workflowRun.count({ where: { status: 'FAILED' } });

    const completedTasks = await prisma.taskRun.findMany({
      where: { status: 'COMPLETED' },
      select: { createdAt: true, startedAt: true, finishedAt: true },
    });

    const queueWaitsMs = completedTasks
      .filter((t) => t.startedAt)
      .map((t) => t.startedAt!.getTime() - t.createdAt.getTime())
      .sort((a, b) => a - b);

    const taskDurationsMs = completedTasks
      .filter((t) => t.startedAt && t.finishedAt)
      .map((t) => t.finishedAt!.getTime() - t.startedAt!.getTime())
      .sort((a, b) => a - b);

    const totalClaims = workers.reduce((acc, w) => acc + w.getMetrics().tasksClaimed, 0);
    const totalConflicts = workers.reduce((acc, w) => acc + w.getMetrics().leaseLostConflicts, 0);
    const totalRecovered = workers.reduce(
      (acc, w) => acc + w.getMetrics().leasesExpiredRecovered,
      0,
    );

    const report = {
      measuredAt: new Date().toISOString(),
      environment: {
        os: `${os.type()} ${os.release()} (${os.arch()})`,
        cpuModel: os.cpus()[0]?.model ?? 'unknown',
        cpuCores: os.cpus().length,
        totalMemoryGb: Math.round((os.totalmem() / 1024 ** 3) * 100) / 100,
        nodeVersion: process.version,
        postgresVersion: pgVersion.split(',')[0],
      },
      apiLoadTest: {
        postWorkflows: {
          connections: 10,
          durationSec: postResult.duration,
          totalRequests: postResult.requests.total,
          non2xx: postResult.non2xx,
          reqPerSecAvg: postResult.requests.average,
          latencyMs: {
            avg: postResult.latency.average,
            p50: postResult.latency.p50,
            p90: postResult.latency.p90,
            p97_5: postResult.latency.p97_5,
            p99: postResult.latency.p99,
            max: postResult.latency.max,
          },
        },
        getDefinitions: {
          connections: 10,
          durationSec: getResult.duration,
          totalRequests: getResult.requests.total,
          non2xx: getResult.non2xx,
          reqPerSecAvg: getResult.requests.average,
          latencyMs: {
            avg: getResult.latency.average,
            p50: getResult.latency.p50,
            p90: getResult.latency.p90,
            p97_5: getResult.latency.p97_5,
            p99: getResult.latency.p99,
            max: getResult.latency.max,
          },
        },
      },
      workerDrainBenchmark: {
        workerCount: workers.length,
        workflowsSubmitted: totalQueuedWorkflows,
        workflowsCompleted: completedWorkflows,
        workflowsFailed: failedWorkflows,
        completionRatePercent:
          totalQueuedWorkflows > 0
            ? Math.round((completedWorkflows / totalQueuedWorkflows) * 10000) / 100
            : 0,
        tasksExecuted: totalClaims,
        drainDurationMs,
        workflowsPerSec:
          drainDurationMs > 0
            ? Math.round((completedWorkflows / (drainDurationMs / 1000)) * 100) / 100
            : 0,
        tasksPerSec:
          drainDurationMs > 0
            ? Math.round((totalClaims / (drainDurationMs / 1000)) * 100) / 100
            : 0,
        queueWaitTimeMs: {
          avg: average(queueWaitsMs),
          p95: percentile(queueWaitsMs, 95),
        },
        taskExecutionDurationMs: {
          avg: average(taskDurationsMs),
          p95: percentile(taskDurationsMs, 95),
        },
        leaseLostConflicts: totalConflicts,
        leasesExpiredRecovered: totalRecovered,
      },
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await prisma.workflowRun.deleteMany({});
    await prisma.workflowDefinition.deleteMany({});
    await prisma.$disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

void main();
