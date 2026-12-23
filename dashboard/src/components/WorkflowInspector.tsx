import { useEffect, useState } from 'react';
import {
  Activity,
  Braces,
  ExternalLink,
  FileText,
  History,
  Mail,
  Minus,
  PanelLeft,
  PanelRight,
  Pause,
  Play,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  X,
  XOctagon,
} from 'lucide-react';
import { ApiClientError, apiClient } from '../api/client';
import { TaskRun, WorkflowEvent, WorkflowRun } from '../types';
import { StatusBadge } from './StatusBadge';
import { WorkflowDagCanvas } from './WorkflowDagCanvas';

interface WorkflowInspectorProps {
  workflow: WorkflowRun;
  tasks: TaskRun[];
  events: WorkflowEvent[];
  onUpdated: () => Promise<void>;
  onOpenLaunch: () => void;
}

type InspectorTab = 'task' | 'history' | 'payload';

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString();
}

function durationLabel(startIso: string | null, endIso: string | null): string {
  if (!startIso || !endIso) return '—';
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function formatBytes(bytes: unknown): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function WorkflowInspector({
  workflow,
  tasks,
  events,
  onUpdated,
  onOpenLaunch,
}: WorkflowInspectorProps) {
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<InspectorTab>('task');
  const [showLeftPreview, setShowLeftPreview] = useState(true);
  const [showRightInspector, setShowRightInspector] = useState(true);
  const [expandedEventIds, setExpandedEventIds] = useState<Record<string, boolean>>({});
  const [zoom, setZoom] = useState(100);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null,
  );

  // Pick a sensible task automatically when changing runs or when tasks load
  useEffect(() => {
    if (tasks.length === 0) {
      setSelectedTaskId(null);
      return;
    }
    if (selectedTaskId && tasks.some((t) => t.id === selectedTaskId)) {
      return;
    }
    const prioritized =
      tasks.find((t) => t.status === 'FAILED') ??
      tasks.find((t) => t.status === 'RUNNING') ??
      tasks[0];
    setSelectedTaskId(prioritized?.id ?? null);
  }, [workflow.id, tasks, selectedTaskId]);

  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? tasks[0] ?? null;

  const canPause = workflow.status === 'PENDING' || workflow.status === 'RUNNING';
  const canResume = workflow.status === 'PAUSED';
  const canCancel =
    workflow.status === 'PENDING' || workflow.status === 'RUNNING' || workflow.status === 'PAUSED';

  const notifyTask = tasks.find((t) => t.taskKey === 'notify' || t.taskType === 'send-notification');
  const notifyOut = notifyTask?.outputJson;
  const emailPreviewUrl =
    notifyOut &&
    typeof notifyOut.previewUrl === 'string' &&
    /^https?:\/\//i.test(notifyOut.previewUrl)
      ? notifyOut.previewUrl
      : null;

  const docId =
    typeof workflow.inputJson.documentId === 'string' ? workflow.inputJson.documentId : 'Untitled';
  const docType =
    typeof workflow.inputJson.documentType === 'string'
      ? workflow.inputJson.documentType.toUpperCase()
      : null;
  const docSize = formatBytes(workflow.inputJson.sizeBytes);
  const submittedBy =
    typeof workflow.inputJson.submittedBy === 'string' ? workflow.inputJson.submittedBy : null;

  async function runOperatorAction(
    actionKey: string,
    fn: () => Promise<{ message: string }>,
  ): Promise<void> {
    setBusyAction(actionKey);
    setFeedback(null);
    try {
      const result = await fn();
      setFeedback({ kind: 'success', text: result.message });
      await onUpdated();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Action failed',
      });
    } finally {
      setBusyAction(null);
    }
  }

  function handleSelectTask(taskId: string) {
    setSelectedTaskId(taskId);
    setRightTab('task');
    setShowRightInspector(true);
  }

  function handleRetryTask(task: TaskRun) {
    void runOperatorAction(`retry-${task.id}`, async () => {
      await apiClient.retryTask(task.id);
      return {
        message: `Manual retry queued for "${task.taskKey}" — worker will pick it up shortly.`,
      };
    });
  }

  function toggleEvent(eventId: string) {
    setExpandedEventIds((prev) => ({ ...prev, [eventId]: !prev[eventId] }));
  }

  const canRetrySelected =
    Boolean(selectedTask) &&
    selectedTask?.status === 'FAILED' &&
    workflow.status !== 'COMPLETED' &&
    workflow.status !== 'CANCELLED';

  return (
    <div className="studio-canvas-shell">
      {feedback && (
        <div
          className={`floating-toast ${feedback.kind === 'error' ? 'alert-error' : 'alert-success'}`}
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss notification"
          >
            <X size={14} />
          </button>
        </div>
      )}

      <div className="studio-workspace">
        {/* Left Floating Card: Run Overview & Email Notification Preview */}
        {showLeftPreview && (
          <aside className="floating-card floating-left">
            <div className="floating-card-header">
              <div className="floating-card-title">
                <FileText size={15} />
                <span>Run Preview</span>
              </div>
              <button
                type="button"
                className="close-chip-btn"
                onClick={() => setShowLeftPreview(false)}
                title="Hide preview panel"
              >
                <X size={13} />
              </button>
            </div>

            <div className="floating-card-body">
              <div className="preview-summary-box">
                <div className="preview-row">
                  <span className="preview-label">Document</span>
                  <strong className="preview-value">{docId}</strong>
                </div>
                {(docType || docSize) && (
                  <div className="preview-row">
                    <span className="preview-label">File Meta</span>
                    <span className="preview-muted">
                      {[docType, docSize].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                )}
                {submittedBy && (
                  <div className="preview-row">
                    <span className="preview-label">Recipient</span>
                    <span className="preview-muted">{submittedBy}</span>
                  </div>
                )}
                <div className="preview-row">
                  <span className="preview-label">Progress</span>
                  <span className="preview-value">
                    {workflow.taskSummary.completed}/{workflow.taskSummary.total} tasks ·{' '}
                    {durationLabel(workflow.startedAt, workflow.finishedAt)}
                  </span>
                </div>
                {workflow.idempotencyKey && (
                  <div className="preview-row">
                    <span className="preview-label">Idempotency</span>
                    <code className="preview-code">{workflow.idempotencyKey}</code>
                  </div>
                )}
              </div>

              {notifyTask && notifyOut ? (
                <div className="email-card">
                  <div className="email-card-head">
                    <span>
                      <Mail size={13} /> Email Delivery
                    </span>
                    <span className="mode-pill">
                      {typeof notifyOut.deliveryMode === 'string'
                        ? notifyOut.deliveryMode
                        : 'email'}
                    </span>
                  </div>
                  <p className="email-subject">
                    {typeof notifyOut.subject === 'string'
                      ? notifyOut.subject
                      : 'Workflow completion notification dispatched'}
                  </p>
                  <p className="email-meta">
                    To:{' '}
                    <strong>
                      {typeof notifyOut.recipient === 'string'
                        ? notifyOut.recipient
                        : (submittedBy ?? 'requester')}
                    </strong>
                  </p>
                  {emailPreviewUrl && (
                    <a
                      href={emailPreviewUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="btn btn-primary btn-xs email-open-btn"
                    >
                      Open Email Preview
                      <ExternalLink size={12} />
                    </a>
                  )}
                </div>
              ) : (
                <div className="preview-empty-mail">
                  <Mail size={14} />
                  <span>
                    {workflow.status === 'FAILED'
                      ? 'Workflow stopped before email delivery.'
                      : 'Email delivery preview appears once notify finishes.'}
                  </span>
                </div>
              )}

              <div className="preview-controls-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={!canPause || busyAction !== null}
                  onClick={() =>
                    void runOperatorAction('pause', async () => {
                      await apiClient.pauseWorkflow(workflow.id);
                      return { message: 'Workflow paused — new task claims blocked.' };
                    })
                  }
                >
                  <Pause size={12} /> Pause
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  disabled={!canResume || busyAction !== null}
                  onClick={() =>
                    void runOperatorAction('resume', async () => {
                      await apiClient.resumeWorkflow(workflow.id);
                      return { message: 'Workflow resumed — tasks unlocked for workers.' };
                    })
                  }
                >
                  <Play size={12} /> Resume
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-xs"
                  disabled={!canCancel || busyAction !== null}
                  onClick={() =>
                    void runOperatorAction('cancel', async () => {
                      const res = await apiClient.cancelWorkflow(workflow.id);
                      return {
                        message: res.meta.alreadyCancelled
                          ? 'Workflow was already cancelled.'
                          : 'Workflow cancelled.',
                      };
                    })
                  }
                >
                  <XOctagon size={12} /> Cancel
                </button>
              </div>
            </div>
          </aside>
        )}

        {/* Center Dotted Flowchart DAG Canvas */}
        <div className="dag-canvas-container">
          <WorkflowDagCanvas
            workflow={workflow}
            tasks={tasks}
            selectedTaskId={selectedTask?.id ?? null}
            onSelectTask={handleSelectTask}
            onRetryTask={handleRetryTask}
            busyAction={busyAction}
            zoom={zoom}
          />
        </div>

        {/* Right Floating Inspector Card: Task / History / Payload */}
        {showRightInspector && (
          <aside className="floating-card floating-right">
            <div className="floating-tabs-bar">
              <div className="floating-tabs">
                <button
                  type="button"
                  className={`tab-pill ${rightTab === 'task' ? 'active' : ''}`}
                  onClick={() => setRightTab('task')}
                >
                  <SlidersHorizontal size={13} />
                  Task
                </button>
                <button
                  type="button"
                  className={`tab-pill ${rightTab === 'history' ? 'active' : ''}`}
                  onClick={() => setRightTab('history')}
                >
                  <History size={13} />
                  History ({events.length})
                </button>
                <button
                  type="button"
                  className={`tab-pill ${rightTab === 'payload' ? 'active' : ''}`}
                  onClick={() => setRightTab('payload')}
                >
                  <Braces size={13} />
                  Payload
                </button>
              </div>
              <button
                type="button"
                className="close-chip-btn"
                onClick={() => setShowRightInspector(false)}
                title="Hide inspector panel"
              >
                <X size={13} />
              </button>
            </div>

            <div className="floating-card-body inspector-scroll">
              {rightTab === 'task' &&
                (selectedTask ? (
                  <div className="inspector-pane">
                    <div className="selected-node-banner">
                      <div>
                        <span className="meta-label">Selected Node</span>
                        <div className="selected-node-heading">
                          <strong>{selectedTask.taskKey}</strong>
                          <code>{selectedTask.taskType}</code>
                        </div>
                      </div>
                      <StatusBadge status={selectedTask.status} size="sm" />
                    </div>

                    <div className="kv-list">
                      <div className="kv-item">
                        <span>Attempts</span>
                        <strong>
                          {selectedTask.attemptCount} / {selectedTask.maxAttempts}
                        </strong>
                      </div>
                      <div className="kv-item">
                        <span>Depends On</span>
                        <strong>
                          {selectedTask.dependsOnTaskKeys.length > 0
                            ? selectedTask.dependsOnTaskKeys.join(', ')
                            : 'Start Flow'}
                        </strong>
                      </div>
                      {selectedTask.workerId && (
                        <div className="kv-item">
                          <span>Worker Lease</span>
                          <code>{selectedTask.workerId}</code>
                        </div>
                      )}
                      {selectedTask.retryAt && (
                        <div className="kv-item">
                          <span>Next Retry</span>
                          <strong>{formatTime(selectedTask.retryAt)}</strong>
                        </div>
                      )}
                    </div>

                    {selectedTask.latestError && selectedTask.status === 'FAILED' && (
                      <div className="alert alert-error compact-alert">
                        <strong>{selectedTask.latestError.code ?? 'TASK_FAILED'}:</strong>{' '}
                        {selectedTask.latestError.message ?? 'Task execution failed'}
                      </div>
                    )}

                    {canRetrySelected && selectedTask && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm full-width-btn"
                        disabled={busyAction !== null}
                        onClick={() => handleRetryTask(selectedTask)}
                      >
                        <RotateCcw size={14} />
                        Retry Failed Task Now
                      </button>
                    )}

                    <div className="subblock">
                      <h4>Execution Attempts ({selectedTask.attempts.length})</h4>
                      {selectedTask.attempts.length === 0 ? (
                        <p className="muted-xs">No attempts recorded yet.</p>
                      ) : (
                        <div className="attempt-mini-list">
                          {selectedTask.attempts.map((attempt) => (
                            <div key={attempt.id} className="attempt-mini-card">
                              <div className="attempt-mini-top">
                                <strong>Attempt #{attempt.attemptNumber}</strong>
                                <StatusBadge status={attempt.status} size="sm" />
                              </div>
                              <div className="attempt-mini-time">
                                {formatTime(attempt.startedAt)} → {formatTime(attempt.finishedAt)}
                              </div>
                              {attempt.errorCode && (
                                <div className="error-text">
                                  {attempt.errorCode}: {attempt.errorMessage ?? ''}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {selectedTask.outputJson && (
                      <div className="subblock">
                        <h4>Node Output JSON</h4>
                        <pre className="code-pre">
                          {JSON.stringify(selectedTask.outputJson, null, 2)}
                        </pre>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="muted">Click any node on the canvas to inspect its details.</p>
                ))}

              {rightTab === 'history' && (
                <div className="inspector-pane">
                  <p className="muted-xs">
                    Immutable PostgreSQL transition audit log ({events.length} events).
                  </p>
                  <div className="event-mini-list">
                    {events.map((ev) => {
                      const open = Boolean(expandedEventIds[ev.id]);
                      return (
                        <div key={ev.id} className="event-mini-item">
                          <button
                            type="button"
                            className="event-mini-row"
                            onClick={() => toggleEvent(ev.id)}
                          >
                            <span className="event-type">{ev.eventType}</span>
                            <span className="event-time">{formatTime(ev.createdAt)}</span>
                          </button>
                          {open ? (
                            <pre className="code-pre">
                              {JSON.stringify(ev.payloadJson, null, 2)}
                            </pre>
                          ) : (
                            <div className="event-mini-summary">
                              {JSON.stringify(ev.payloadJson)}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {rightTab === 'payload' && (
                <div className="inspector-pane">
                  <div className="subblock">
                    <h4>Workflow Input JSON</h4>
                    <pre className="code-pre">{JSON.stringify(workflow.inputJson, null, 2)}</pre>
                  </div>
                  {workflow.outputJson && (
                    <div className="subblock">
                      <h4>Aggregated Output JSON</h4>
                      <pre className="code-pre">{JSON.stringify(workflow.outputJson, null, 2)}</pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* Bottom-Left Zoom Controls (matching mockup) */}
        <div className="canvas-zoom-pill">
          <button
            type="button"
            className="zoom-btn"
            onClick={() => setZoom((z) => Math.max(75, z - 10))}
            title="Zoom out"
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="zoom-label"
            onClick={() => setZoom(100)}
            title="Reset zoom to 100%"
          >
            {zoom}%
          </button>
          <button
            type="button"
            className="zoom-btn"
            onClick={() => setZoom((z) => Math.min(125, z + 10))}
            title="Zoom in"
          >
            <Plus size={14} />
          </button>
        </div>

        {/* Bottom-Center Floating Dark Dock (matching mockup) */}
        <div className="canvas-dock">
          <button
            type="button"
            className={`dock-btn ${showLeftPreview ? 'active' : ''}`}
            onClick={() => setShowLeftPreview((v) => !v)}
            title="Toggle Run Overview & Email Preview card"
          >
            <PanelLeft size={16} />
          </button>
          <button
            type="button"
            className={`dock-btn ${showRightInspector && rightTab === 'task' ? 'active' : ''}`}
            onClick={() => {
              setRightTab('task');
              setShowRightInspector(true);
            }}
            title="Inspect selected task"
          >
            <Activity size={16} />
          </button>
          <button
            type="button"
            className={`dock-btn ${showRightInspector && rightTab === 'history' ? 'active' : ''}`}
            onClick={() => {
              setRightTab('history');
              setShowRightInspector(true);
            }}
            title="View audit log history"
          >
            <History size={16} />
          </button>
          <button
            type="button"
            className={`dock-btn ${showRightInspector ? 'active' : ''}`}
            onClick={() => setShowRightInspector((v) => !v)}
            title="Toggle Right Inspector panel"
          >
            <PanelRight size={16} />
          </button>
          <span className="dock-divider" />
          <button
            type="button"
            className="dock-btn dock-btn-accent"
            onClick={onOpenLaunch}
            title="Start New Workflow Run"
          >
            <Plus size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}
