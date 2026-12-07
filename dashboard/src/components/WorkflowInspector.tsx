import { useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Mail,
  Pause,
  Play,
  RotateCcw,
  XOctagon,
} from 'lucide-react';
import { ApiClientError, apiClient } from '../api/client';
import { TaskRun, WorkflowEvent, WorkflowRun } from '../types';
import { StatusBadge } from './StatusBadge';

interface WorkflowInspectorProps {
  workflow: WorkflowRun;
  tasks: TaskRun[];
  events: WorkflowEvent[];
  onUpdated: () => Promise<void>;
}

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString();
}

function durationLabel(startIso: string | null, endIso: string | null): string {
  if (!startIso || !endIso) return '—';
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

export function WorkflowInspector({
  workflow,
  tasks,
  events,
  onUpdated,
}: WorkflowInspectorProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null,
  );
  const [expandedTaskIds, setExpandedTaskIds] = useState<Record<string, boolean>>({});
  const [expandedEventIds, setExpandedEventIds] = useState<Record<string, boolean>>({});

  const canPause = workflow.status === 'PENDING' || workflow.status === 'RUNNING';
  const canResume = workflow.status === 'PAUSED';
  const canCancel =
    workflow.status === 'PENDING' ||
    workflow.status === 'RUNNING' ||
    workflow.status === 'PAUSED';

  async function runOperatorAction(
    label: string,
    action: () => Promise<{ message: string }>,
  ): Promise<void> {
    setBusyAction(label);
    setFeedback(null);
    try {
      const res = await action();
      await onUpdated();
      setFeedback({ kind: 'success', text: res.message });
    } catch (err) {
      const message =
        err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Operation failed';
      setFeedback({ kind: 'error', text: message });
    } finally {
      setBusyAction(null);
    }
  }

  function toggleTask(id: string) {
    setExpandedTaskIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  function toggleEvent(id: string) {
    setExpandedEventIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  return (
    <div className="inspector-root">
      <section className="panel">
        <div className="inspector-header">
          <div>
            <div className="title-line">
              <h2>Workflow Run</h2>
              <StatusBadge status={workflow.status} />
            </div>
            <code className="mono-id">{workflow.id}</code>
          </div>

          <div className="controls-bar">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={!canPause || busyAction !== null}
              onClick={() =>
                runOperatorAction('pause', async () => {
                  await apiClient.pauseWorkflow(workflow.id);
                  return { message: 'Workflow paused — new task claims blocked.' };
                })
              }
            >
              <Pause size={15} />
              Pause
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={!canResume || busyAction !== null}
              onClick={() =>
                runOperatorAction('resume', async () => {
                  await apiClient.resumeWorkflow(workflow.id);
                  return { message: 'Workflow resumed — eligible tasks unlocked for workers.' };
                })
              }
            >
              <Play size={15} />
              Resume
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={!canCancel || busyAction !== null}
              onClick={() =>
                runOperatorAction('cancel', async () => {
                  const res = await apiClient.cancelWorkflow(workflow.id);
                  return {
                    message: res.meta.alreadyCancelled
                      ? 'Workflow was already cancelled.'
                      : 'Workflow cancelled and pending tasks terminated.',
                  };
                })
              }
            >
              <XOctagon size={15} />
              Cancel
            </button>
          </div>
        </div>

        {feedback && (
          <div className={`alert ${feedback.kind === 'error' ? 'alert-error' : 'alert-success'}`}>
            {feedback.text}
          </div>
        )}

        <div className="meta-grid">
          <div className="meta-item">
            <span className="meta-label">Tasks Summary</span>
            <span className="meta-value">
              {workflow.taskSummary.completed}/{workflow.taskSummary.total} completed
              {workflow.taskSummary.failed > 0 ? ` · ${workflow.taskSummary.failed} failed` : ''}
              {workflow.taskSummary.running > 0 ? ` · ${workflow.taskSummary.running} running` : ''}
            </span>
          </div>
          <div className="meta-item">
            <span className="meta-label">Idempotency Key</span>
            <span className="meta-value">{workflow.idempotencyKey ?? '—'}</span>
          </div>
          <div className="meta-item">
            <span className="meta-label">Started / Duration</span>
            <span className="meta-value">
              {formatTime(workflow.startedAt)} ({durationLabel(workflow.startedAt, workflow.finishedAt)})
            </span>
          </div>
          <div className="meta-item">
            <span className="meta-label">Input Payload</span>
            <code className="meta-json">{JSON.stringify(workflow.inputJson)}</code>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="section-header">
          <h3>Task DAG Execution ({tasks.length})</h3>
          <span className="muted">Expand any task to inspect attempt history & outputs</span>
        </div>

        <div className="task-list">
          {tasks.map((task) => {
            const isExpanded = Boolean(expandedTaskIds[task.id] || task.status === 'FAILED');
            const canRetryTask =
              task.status === 'FAILED' &&
              workflow.status !== 'COMPLETED' &&
              workflow.status !== 'CANCELLED';

            return (
              <div key={task.id} className={`task-card task-border-${task.status.toLowerCase()}`}>
                <div className="task-row">
                  <button
                    type="button"
                    className="task-expand-btn"
                    onClick={() => toggleTask(task.id)}
                  >
                    {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                    <span className="task-key">{task.taskKey}</span>
                    <span className="task-type-pill">{task.taskType}</span>
                  </button>

                  <div className="task-right">
                    {task.dependsOnTaskKeys.length > 0 && (
                      <span className="dep-pill" title="Depends on upstream tasks">
                        after {task.dependsOnTaskKeys.join(', ')}
                        <ArrowRight size={12} />
                      </span>
                    )}
                    <span className="attempt-pill">
                      Attempts: {task.attemptCount}/{task.maxAttempts}
                    </span>
                    <StatusBadge status={task.status} size="sm" />
                    {canRetryTask && (
                      <button
                        type="button"
                        className="btn btn-primary btn-xs"
                        disabled={busyAction !== null}
                        onClick={() =>
                          runOperatorAction(`retry-${task.id}`, async () => {
                            await apiClient.retryTask(task.id);
                            return {
                              message: `Manual retry queued for "${task.taskKey}" — worker will pick it up shortly.`,
                            };
                          })
                        }
                      >
                        <RotateCcw size={13} />
                        Retry Task
                      </button>
                    )}
                  </div>
                </div>

                {(task.workerId || task.retryAt || task.latestError) && (
                  <div className="task-subline">
                    {task.workerId && (
                      <span>
                        Worker: <code>{task.workerId}</code>
                      </span>
                    )}
                    {task.leaseUntil && <span>Lease until: {formatTime(task.leaseUntil)}</span>}
                    {task.retryAt && <span>Next retry at: {formatTime(task.retryAt)}</span>}
                    {task.latestError && task.status === 'FAILED' && (
                      <span className="error-text">
                        {task.latestError.code}: {task.latestError.message}
                      </span>
                    )}
                  </div>
                )}

                {isExpanded && (
                  <div className="task-details">
                    <div className="attempts-block">
                      <h4>Attempts ({task.attempts.length})</h4>
                      {task.attempts.length === 0 ? (
                        <p className="muted">No execution attempts yet.</p>
                      ) : (
                        <table className="attempts-table">
                          <thead>
                            <tr>
                              <th>#</th>
                              <th>Status</th>
                              <th>Started</th>
                              <th>Finished</th>
                              <th>Error</th>
                            </tr>
                          </thead>
                          <tbody>
                            {task.attempts.map((attempt) => (
                              <tr key={attempt.id}>
                                <td>{attempt.attemptNumber}</td>
                                <td>
                                  <StatusBadge status={attempt.status} size="sm" />
                                </td>
                                <td>{formatTime(attempt.startedAt)}</td>
                                <td>{formatTime(attempt.finishedAt)}</td>
                                <td className="error-cell">
                                  {attempt.errorCode
                                    ? `${attempt.errorCode}: ${attempt.errorMessage ?? ''}`
                                    : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>

                    {task.outputJson && (
                      <div className="json-block">
                        {typeof task.outputJson.previewUrl === 'string' &&
                          /^https?:\/\//i.test(task.outputJson.previewUrl) && (
                            <div className="email-preview-banner">
                              <span>
                                <Mail size={14} /> Real SMTP test email delivered (
                                {typeof task.outputJson.deliveryMode === 'string'
                                  ? task.outputJson.deliveryMode
                                  : 'email'}
                                )
                              </span>
                              <a
                                href={task.outputJson.previewUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="btn btn-primary btn-xs"
                              >
                                Open Email Preview
                                <ExternalLink size={12} />
                              </a>
                            </div>
                          )}
                        <h4>Output JSON</h4>
                        <pre>{JSON.stringify(task.outputJson, null, 2)}</pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="panel">
        <div className="section-header">
          <h3>Durable Audit Event Log ({events.length})</h3>
          <span className="muted">Immutable PostgreSQL transition history</span>
        </div>

        <div className="event-list">
          {events.map((ev) => {
            const open = Boolean(expandedEventIds[ev.id]);
            return (
              <div key={ev.id} className="event-item">
                <button type="button" className="event-row" onClick={() => toggleEvent(ev.id)}>
                  <span className="event-time">{formatTime(ev.createdAt)}</span>
                  <span className="event-type">{ev.eventType}</span>
                  <span className="event-summary">{JSON.stringify(ev.payloadJson)}</span>
                </button>
                {open && <pre className="event-json">{JSON.stringify(ev.payloadJson, null, 2)}</pre>}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
