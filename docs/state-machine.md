# State-Transition Specification

Before implementing state-mutating services and workers, all legal and illegal transitions are explicitly defined here and enforced in `src/types/workflow.types.ts` (and later `src/services/state-machine.service.ts`). Any attempted transition outside these tables must be rejected with a domain conflict (`409 Conflict` at the API boundary).

## 1. WorkflowRun States

| Current State | Allowed Next States | Trigger / Condition |
| :--- | :--- | :--- |
| `PENDING` | `RUNNING` | First task claimed by a worker |
| `PENDING` | `PAUSED` | Operator pauses before any task starts |
| `PENDING` | `CANCELLED` | Operator cancels before execution starts |
| `RUNNING` | `PAUSED` | Operator requests pause (new task claims blocked) |
| `RUNNING` | `COMPLETED` | All `TaskRun` records reach `COMPLETED` |
| `RUNNING` | `FAILED` | Any required task hits terminal `FAILED` |
| `RUNNING` | `CANCELLED` | Operator cancels (cooperative; future tasks cancelled) |
| `PAUSED` | `RUNNING` | Operator resumes paused workflow |
| `PAUSED` | `CANCELLED` | Operator cancels paused workflow |
| `COMPLETED` | *(none)* | Terminal state |
| `FAILED` | `RUNNING` | Reopened when operator manually retries an eligible failed task |
| `CANCELLED` | *(none)* | Terminal state |

## 3. Operator Control Semantics (Milestone 6)

- **Pause (`POST /api/workflows/:id/pause`):** Transitions `PENDING` or `RUNNING` -> `PAUSED`. Workers stop claiming `READY` tasks for paused workflows immediately; already in-flight `RUNNING` tasks are allowed to finish safely without mid-flight interruption.
- **Resume (`POST /api/workflows/:id/resume`):** Transitions `PAUSED` -> `RUNNING` (or directly completes/fails if all tasks finished while paused). Pending `READY` tasks become claimable again.
- **Cancel (`POST /api/workflows/:id/cancel`):** Idempotent when already `CANCELLED`. Rejects `COMPLETED`/`FAILED` with `409 Conflict`. Transitions `PENDING`/`READY` tasks to `CANCELLED`, blocks retries/unblocking for any in-flight tasks, and marks `WorkflowRun` `CANCELLED`.
- **Manual Task Retry (`POST /api/tasks/:id/retry`):** Only allowed for `FAILED` tasks whose parent workflow is not `COMPLETED` or `CANCELLED`. Preserves all prior `TaskAttempt` rows and `attemptCount`, ensures `maxAttempts >= attemptCount + 1`, transitions `TaskRun` `FAILED -> READY`, and reopens `FAILED` workflows to `RUNNING`.

## 2. TaskRun States

| Current State | Allowed Next States | Trigger / Condition |
| :--- | :--- | :--- |
| `PENDING` | `READY` | All upstream `TaskDependency` tasks are `COMPLETED` |
| `PENDING` | `CANCELLED` | Parent workflow is `CANCELLED` |
| `READY` | `RUNNING` | Worker atomically claims task and acquires lease |
| `READY` | `CANCELLED` | Parent workflow is `CANCELLED` |
| `RUNNING` | `COMPLETED` | Task handler succeeds within lease |
| `RUNNING` | `READY` | Transient failure with attempts remaining (`retryAt` set), or lease expired during recovery |
| `RUNNING` | `FAILED` | Permanent error or `attemptCount >= maxAttempts` |
| `RUNNING` | `CANCELLED` | Cooperative cancellation finalized |
| `COMPLETED` | *(none)* | Terminal state |
| `FAILED` | `READY` | Explicit operator manual retry (`POST /api/tasks/:id/retry`) |
| `CANCELLED` | *(none)* | Terminal state |
