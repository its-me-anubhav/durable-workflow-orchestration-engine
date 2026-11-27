# Durable Workflow Orchestration Engine

A durable backend workflow orchestration service built with **Node.js, TypeScript, Express, PostgreSQL, Prisma, and Docker**.

Applications submit multi-step DAG workflows, and separate background worker processes claim tasks transactionally from PostgreSQL, execute allowlisted handlers, retry transient failures with exponential backoff + jitter, and recover unfinished work after process crashes or restarts.

## Current Milestone Status

- **M1 — Foundation:** Project setup, strict TypeScript, Express API shell, structured JSON logging, centralized error middleware, Zod workflow schema validation (including cycle detection), explicit state-transition specification, Prisma schema, initial PostgreSQL migration, and Docker Compose setup.
- **M2 — Workflow Model & Core APIs:** Versioned workflow definitions, transactional workflow run creation (`WorkflowRun`, `TaskRun`, `TaskDependency`, `WorkflowEvent`), idempotency key handling, task/event inspection endpoints, `/ready` database check, and PostgreSQL integration tests.
- **M3 — Single Worker:** Explicit allowlisted `TaskRegistry`, document-review task handlers, separate worker CLI process (`npm run worker`), transactional claiming (`FOR UPDATE SKIP LOCKED`), attempt tracking, DAG dependency unblocking, and end-to-end PostgreSQL tests.
- **M4 — Retry Policy:** Transient vs. permanent error classification, bounded retries (`maxAttempts`), exponential backoff with equal jitter, scheduled `retryAt` execution, attempt history via API, and deterministic + PostgreSQL retry tests.
- **M5 — Concurrency & Recovery:** Parallel multi-worker claiming via `FOR UPDATE OF tr SKIP LOCKED`, periodic lease-renewal heartbeats, expired-lease crash recovery (`TaskScheduler`), stale-worker `LEASE_LOST` protection, `WorkerMetrics`, and PostgreSQL concurrency/crash-recovery tests.
- **M6 — Operations:** Operator endpoints (`pause`, `resume`, `cancel`, manual task `retry`) enforcing documented state-transition rules, cooperative cancellation semantics, preserved attempt history, and PostgreSQL integration tests.
- **M7:** Dockerfiles, CI pipeline, OpenAPI docs, load test benchmarks, and final polish.

## Tech Stack

- **Runtime:** Node.js (v22+)
- **Language:** TypeScript (strict mode)
- **API:** Express.js + Zod runtime validation
- **Database & ORM:** PostgreSQL 16 + Prisma ORM
- **Testing:** Vitest + Supertest
- **Local Infrastructure:** Docker Compose

## Implemented API Endpoints (M1 – M6)

| Method & Route | Purpose |
| :--- | :--- |
| `GET /health` | Liveness check |
| `GET /ready` | Readiness check (PostgreSQL connectivity) |
| `POST /api/workflow-definitions` | Create a versioned DAG workflow template |
| `GET /api/workflow-definitions` | List templates (filterable by `name`, paginated) |
| `GET /api/workflow-definitions/:id` | Get a single workflow template |
| `POST /api/workflows` | Start a workflow run transactionally (supports `Idempotency-Key`) |
| `GET /api/workflows/:id` | Get run status + task summary counts |
| `GET /api/workflows/:id/tasks` | List task runs, dependencies, and attempt history |
| `GET /api/workflows/:id/events` | List paginated workflow audit events |
| `POST /api/workflows/:id/pause` | Pause workflow (blocks new task claims; allows in-flight tasks to finish) |
| `POST /api/workflows/:id/resume` | Resume a paused workflow |
| `POST /api/workflows/:id/cancel` | Cancel workflow and non-running tasks (idempotent) |
| `POST /api/tasks/:id/retry` | Manually retry a failed task while preserving prior attempts |

## Quick Start (Local Development)

1. **Copy environment variables**
   ```bash
   cp .env.example .env
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Start PostgreSQL (Docker Compose or local PostgreSQL 16)**
   ```bash
   docker compose up -d
   ```

4. **Run Prisma migrations & generate client**
   ```bash
   npm run prisma:generate
   npm run prisma:migrate -- --name init
   ```

5. **Start the API server and Worker (two separate terminals)**
   ```bash
   # Terminal 1: API Server
   npm run dev

   # Terminal 2: Background Worker
   npm run worker
   ```

6. **Run checks & tests**
   ```bash
   npm run typecheck
   npm run lint
   npm test
   npm run test:integration   # uses isolated TEST_DATABASE_URL (defaults to workflow_engine_test)
   ```

## Documentation

- [State-Transition Specification](docs/state-machine.md)
