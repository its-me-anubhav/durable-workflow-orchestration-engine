# Durable Workflow Orchestration Engine

A durable backend workflow orchestration service built with **Node.js, TypeScript, Express, PostgreSQL, Prisma, and Docker**.

Applications submit multi-step DAG workflows via a REST API, and separate background worker processes atomically claim tasks from PostgreSQL, execute allowlisted handlers, retry transient failures with exponential backoff and jitter, and recover unfinished work after process crashes or restarts.

---

## Why This Exists (Problems Solved)

- **Decoupled from HTTP lifecycles:** Long-running pipelines no longer fail when an HTTP request times out or a client disconnects.
- **Automatic transient recovery:** Temporary downstream outages retry automatically using bounded exponential backoff with jitter; permanent validation errors fail fast without wasting retries.
- **Durable PostgreSQL audit trail:** Every workflow template, run, task, dependency edge, individual retry attempt, and lifecycle event is persisted transactionally—never held only in memory.
- **Race-free multi-worker execution:** Multiple workers compete safely using PostgreSQL row locking (`FOR UPDATE OF tr SKIP LOCKED`) and recover stalled work when a worker lease expires.
- **Full operator control:** Operators can inspect tasks/events, pause, resume, idempotently cancel, and manually retry failed tasks.

---

## High-Level Architecture

The **HTTP API** (`src/server.ts`) and **Background Worker(s)** (`src/workers/worker.ts`) run as separate processes sharing one codebase and coordinating strictly through **PostgreSQL**:

```mermaid
flowchart TD
    Client["Client / Operator"] -->|"HTTP JSON + Idempotency-Key"| API["Express REST API (Zod Validation + Swagger /docs)"]
    API -->|"Application Services + State Machine"| DB[("PostgreSQL 16 (Durable Source of Truth)")]
    DB -->|"FOR UPDATE SKIP LOCKED + Lease Recovery"| W1["Worker Process 1"]
    DB -->|"FOR UPDATE SKIP LOCKED + Lease Recovery"| W2["Worker Process N"]
    W1 -->|"TaskRegistry (Allowlisted Handlers)"| Ext["External Services / Side Effects"]
    W2 -->|"TaskRegistry (Allowlisted Handlers)"| Ext
```

---

## Database Schema (Entity-Relationship Diagram)

All timestamps use `TIMESTAMPTZ(3)` so retry and lease expiry comparisons (`NOW()`) remain timezone-agnostic.

```mermaid
erDiagram
    WorkflowDefinition ||--o{ WorkflowRun : "defines"
    WorkflowRun ||--o{ TaskRun : "contains"
    WorkflowRun ||--o{ WorkflowEvent : "audits"
    TaskRun ||--o{ TaskAttempt : "records"
    TaskRun ||--o{ WorkflowEvent : "triggers"
    TaskRun ||--o{ TaskDependency : "depends on"
    TaskRun ||--o{ TaskDependency : "unblocks"

    WorkflowDefinition {
        uuid id PK
        string name
        int version
        jsonb definitionJson
        timestamptz createdAt
    }
    WorkflowRun {
        uuid id PK
        uuid definitionId FK
        int definitionVersion
        enum status
        string idempotencyKey UK
        jsonb inputJson
        jsonb outputJson
        timestamptz startedAt
        timestamptz finishedAt
    }
    TaskRun {
        uuid id PK
        uuid workflowRunId FK
        string taskKey
        string taskType
        enum status
        int attemptCount
        int maxAttempts
        timestamptz retryAt
        timestamptz leaseUntil
        string workerId
    }
    TaskDependency {
        uuid taskRunId PK
        uuid dependsOnTaskRunId PK
    }
    TaskAttempt {
        uuid id PK
        uuid taskRunId FK
        int attemptNumber
        enum status
        string errorCode
        text errorMessage
    }
    WorkflowEvent {
        uuid id PK
        uuid workflowRunId FK
        uuid taskRunId FK
        string eventType
        jsonb payloadJson
        timestamptz createdAt
    }
```

---

## Failure & Crash-Recovery Walkthrough

### 1. Transient Failure & Exponential Backoff Recovery
1. Client submits `document-review` with `{ "simulateTransientFailures": { "notify": 2 } }`.
2. Worker claims `notify` (`attemptNumber = 1`), creates `TaskAttempt #1`, and handler throws `TransientTaskError`.
3. `RetryPolicyService` evaluates `1 < maxAttempts (3)` and calculates exponential backoff with equal jitter.
4. `scheduleTaskRetry` atomically marks `TaskAttempt #1` `FAILED`, resets `TaskRun` to `READY` with a future `retryAt`, and appends `TASK_RETRY_SCHEDULED`.
5. Workers skip the task until `retryAt <= NOW()`, retry twice (`Attempt #2` fails, `Attempt #3` succeeds), preserve all 3 `TaskAttempt` records, and mark `WorkflowRun` `COMPLETED`.

### 2. Mid-Task Worker Crash & Lease Expiry Recovery
1. Worker A claims `process` with `leaseUntil = NOW() + 30s` and crashes (`SIGKILL`) before completing.
2. While `leaseUntil > NOW()`, Worker B skips the task so two workers never run it simultaneously.
3. Once `leaseUntil <= NOW()`, `TaskScheduler.recoverExpiredLeases()` locks the stalled row (`FOR UPDATE OF tr SKIP LOCKED`), marks Worker A's orphaned `TaskAttempt` as `TIMED_OUT` (`WORKER_LEASE_EXPIRED`), emits `TASK_LEASE_EXPIRED`, and resets `TaskRun` to `READY` (or terminal `FAILED` if `attemptCount >= maxAttempts`).
4. Worker B claims `process` (`attemptNumber = 2`), finishes the pipeline, and if stale Worker A ever wakes up later, `lockOwnedRunningTask` rejects its stale write with `LEASE_LOST` (`409`).

---

## Tech Stack & Project Structure

- **Runtime & Language:** Node.js 22+, TypeScript (strict mode)
- **HTTP API & Docs:** Express.js, Zod, Swagger UI (`/docs`, `/api/openapi.json`)
- **Database & ORM:** PostgreSQL 16 + Prisma ORM (versioned migrations, explicit transactions)
- **Testing & Benchmarking:** Vitest, Supertest, `autocannon`
- **Containers & CI:** Docker (multi-stage non-root build), Docker Compose, GitHub Actions

```text
src/
├── app.ts / server.ts              # Express app factory & graceful HTTP shutdown
├── config/env.ts                   # Zod-validated API & worker environment config
├── routes/ / controllers/          # HTTP layer (definitions, workflows, tasks, health, docs)
├── services/                       # Domain rules, state machine, retry policy
├── workers/                        # Separate worker entrypoint, scheduler, registry, handlers
├── repositories/                   # Prisma persistence, row locking, transactional transitions
├── validation/                     # Zod schemas & 3-color DFS DAG cycle detection
├── observability/                  # Correlated JSON logger & WorkerMetrics
└── docs/openapi.ts                 # OpenAPI 3.0 specification

dashboard/                          # Optional decoupled React + Vite Workflow Inspector UI
└── src/                            # Live run list, DAG task/attempt inspector, Pause/Resume/Cancel/Retry
```

---

## Quick Start

### Option A: Local Development (PostgreSQL via Docker + Node.js)

1. **Configure environment variables**
   ```bash
   cp .env.example .env
   ```
2. **Install dependencies and start PostgreSQL**
   ```bash
   npm install
   docker compose up -d postgres
   ```
3. **Generate Prisma client and apply migrations**
   ```bash
   npm run prisma:generate
   npm run prisma:migrate
   ```
4. **Run API Server and Background Worker (two separate terminals)**
   ```bash
   # Terminal 1: API Server (http://localhost:3000, Swagger UI at /docs)
   npm run dev

   # Terminal 2: Background Worker
   npm run worker

   # Optional Terminal 3: Workflow Inspector Dashboard (http://localhost:5173)
   npm run dashboard:install
   npm run dashboard:dev
   ```

### Option B: Full Stack via Docker Compose

```bash
docker compose --profile full up --build
```
*(Starts PostgreSQL 16, runs `prisma migrate deploy`, and launches both `api` and `worker` containers.)*

### Option C: Production Split (Backend on VPS via Docker Compose + Dashboard on Vercel)

1. **VPS (PostgreSQL + Migrate + API + Worker + Automatic HTTPS via Caddy):**
   Point your API domain (or `<VPS_IP>.sslip.io`) to your VPS IP and set `POSTGRES_PASSWORD`, `API_DOMAIN`, and `CORS_ORIGINS` in `.env`, then run:
   ```bash
   docker compose --profile full --profile tls up --build -d
   ```
   *(Expose ports `80`/`443`; keep port `5432` firewalled to localhost/internal Docker traffic.)*
2. **Vercel (Workflow Inspector Dashboard):**
   Import the repository in Vercel with **Root Directory** set to `dashboard`, build command `npm run build`, output directory `dist`, and environment variable `VITE_API_BASE_URL=https://<API_DOMAIN>`.

### Option D: Railway (PostgreSQL + API + Background Worker) + Vercel (Dashboard)

1. **Railway:** Provision **PostgreSQL**, then add two services from this repo:
   - **API Service:** Pre-Deploy Command `npx prisma migrate deploy`, Healthcheck `/health`, Generate Domain, env `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `MAIL_MODE=ethereal`, `CORS_ORIGINS=https://<your-vercel-app>.vercel.app`.
   - **Worker Service:** Start Command `node dist/workers/worker.js`, env `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `MAIL_MODE=ethereal`.
2. **Vercel:** Deploy `dashboard/` with `VITE_API_BASE_URL=https://<your-railway-api-domain>`.

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | `development` | Runtime environment (`development`, `test`, `production`) |
| `PORT` | `3000` | HTTP API listening port |
| `LOG_LEVEL` | `info` | JSON logger level (`debug`, `info`, `warn`, `error`, `silent`) |
| `CORS_ORIGINS` | *(allow all)* | Optional comma-separated allowed browser origins (e.g. Vercel URL) |
| `API_DOMAIN` | `:80` | Optional hostname for automatic HTTPS certificates in Caddy (`--profile tls`) |
| `DATABASE_URL` | *(required)* | PostgreSQL connection URI |
| `TEST_DATABASE_URL` | `...workflow_engine_test` | Isolated PostgreSQL DB used by `npm run test:integration` and `npm run benchmark` |
| `WORKER_ID` | `worker-<host>-<pid>` | Unique worker identifier stored on claimed leases |
| `WORKER_POLL_INTERVAL_MS` | `1000` | Poll sleep interval when queue is empty |
| `WORKER_LEASE_DURATION_MS` | `30000` | Claim lease duration before recovery eligibility |
| `WORKER_HEARTBEAT_INTERVAL_MS` | `lease / 3` | Lease-extension heartbeat interval for active tasks |
| `WORKER_RECOVERY_INTERVAL_MS` | `5000` | Interval between expired-lease recovery sweeps |
| `RETRY_INITIAL_DELAY_MS` | `1000` | Base retry backoff delay |
| `RETRY_MAX_DELAY_MS` | `30000` | Maximum capped backoff delay |
| `RETRY_BACKOFF_MULTIPLIER` | `2` | Exponential multiplier per failed attempt |
| `MAIL_MODE` | `simulated` | Nodemailer mode: `simulated`, `ethereal` (test inbox preview URL), or `smtp` |
| `SMTP_HOST` / `SMTP_PORT` | *(unset)* / `587` | Real SMTP host & port when sending emails via Nodemailer (`MAIL_MODE=smtp`) |
| `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | *(unset)* | SMTP credentials and sender header (e.g. Gmail App Password) |

---

## API Reference & Examples

Interactive API docs are available at **`http://localhost:3000/docs`** (OpenAPI JSON at `/api/openapi.json`).

| Method & Route | Purpose |
| :--- | :--- |
| `GET /health` / `GET /ready` | Liveness and PostgreSQL readiness probes |
| `POST /api/workflow-definitions` | Create a versioned DAG workflow template |
| `GET /api/workflow-definitions` | List templates (filterable by `name`, paginated) |
| `GET /api/workflow-definitions/:id` | Get a single template |
| `POST /api/workflows` | Start a workflow run transactionally (supports `Idempotency-Key`) |
| `GET /api/workflows` | List workflow runs (filterable by `status`, paginated) |
| `GET /api/workflows/:id` | Get run status + `taskSummary` counts |
| `GET /api/workflows/:id/tasks` | List task runs, dependencies, and full `TaskAttempt` history |
| `GET /api/workflows/:id/events` | List paginated `WorkflowEvent` audit log |
| `POST /api/workflows/:id/pause` | Pause workflow (blocks new claims; in-flight tasks finish safely) |
| `POST /api/workflows/:id/resume` | Resume a `PAUSED` workflow |
| `POST /api/workflows/:id/cancel` | Cancel workflow and `PENDING`/`READY` tasks (idempotent) |
| `POST /api/tasks/:id/retry` | Manually retry a `FAILED` task while preserving prior attempts |

Run the included sample workflows:
- Definition payload: [examples/document-review.json](examples/document-review.json)
- Bash `curl` script: [examples/curl-examples.sh](examples/curl-examples.sh)
- PowerShell script: [examples/demo.ps1](examples/demo.ps1)
- Explicit state-transition specification: [docs/state-machine.md](docs/state-machine.md)

---

## Automated Testing

```bash
npm run typecheck          # Strict TypeScript check across src, tests, scripts
npm run lint               # ESLint across src, tests, scripts
npm test                   # Unit & API validation tests (39 tests across 8 files)
npm run test:integration   # Sequential PostgreSQL integration tests (13 tests across 5 files)
```

---

## Measured Load & Throughput Benchmark

Run `npm run benchmark` (`scripts/benchmark.ts`) against an isolated local PostgreSQL database (`workflow_engine_test`) to reproduce these measurements on your hardware.

**Measured Environment (`2026-11-27T08:15:09Z`):**
- **Hardware:** `Intel(R) Core(TM) i5-10210U CPU @ 1.60GHz` (8 logical cores), `7.84 GB` RAM
- **OS / Runtime:** `Windows_NT 10.0.26300 (x64)`, Node.js `v22.14.0`, `PostgreSQL 16.16`

**1. HTTP API Load (`autocannon`, 10 concurrent connections, 3s per endpoint):**

| Endpoint | Total Requests | Non-2xx | Avg Req/sec | Avg Latency | p50 | p90 | p97.5 | p99 | Max |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `POST /api/workflows` | 691 | 0 | **230.34** | 42.65 ms | 40 ms | 50 ms | 58 ms | 161 ms | 194 ms |
| `GET /api/workflow-definitions` | 2,471 | 0 | **823.67** | 11.63 ms | 11 ms | 16 ms | 19 ms | 22 ms | 52 ms |

**2. Multi-Worker Backlog Drain (4 concurrent `WorkerRunner` instances draining 701 queued 4-task `document-review` workflows):**
- **Workflows Completed:** `701 / 701` (**100% completion rate**, `0` failures)
- **Tasks Executed:** `2,804` tasks in `21,444 ms` (**32.69 workflows/sec**, **130.76 tasks/sec**)
- **Task Execution Duration:** `11.11 ms` avg, `18 ms` p95
- **Queue Wait Time (backlog-first drain):** `15,615.17 ms` avg, `23,711 ms` p95 *(reflects all 701 workflows pre-queued before starting workers)*
- **Lease Conflicts / Expired Recoveries:** `0` / `0`

---

## Known Limitations & Design Trade-offs

1. **At-least-once task execution:** If a worker executes an external side effect (e.g., sends an email) and crashes before committing completion to PostgreSQL, another worker will re-run the task after lease expiry. Handlers must be idempotent and attach deterministic idempotency keys (`workflowRunId:taskRunId`).
2. **Cooperative cancellation:** Cancelling a workflow stops future `PENDING`/`READY` tasks and halts lease renewal, but cannot roll back external side effects already sent by an active handler.
3. **Polling vs. push notifications:** Workers poll PostgreSQL at `WORKER_POLL_INTERVAL_MS`. Under light loads, idle queue latency is bounded by the poll interval; higher scale could adopt PostgreSQL `LISTEN/NOTIFY` or partitioned queues without changing the public API.
4. **MVP replay semantics:** `POST /api/tasks/:id/retry` re-executes a failed task with a new `TaskAttempt` while preserving prior attempts; deterministic event-sourced history replay is intentionally out of scope for v1.
5. **Authentication:** The local prototype omits authentication and authorization middleware—add JWT/API-key auth and TLS termination before exposing the API publicly.
