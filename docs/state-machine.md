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
| `FAILED` | *(none)* | Terminal state |
| `CANCELLED` | *(none)* | Terminal state |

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
