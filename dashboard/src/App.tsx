import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Database,
  ExternalLink,
  GitBranch,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { API_BASE, SWAGGER_DOCS_URL, apiClient } from './api/client';
import { LaunchModal } from './components/LaunchModal';
import { StatusBadge } from './components/StatusBadge';
import { WorkflowInspector } from './components/WorkflowInspector';
import {
  ReadinessResponse,
  TaskRun,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowRun,
  WorkflowStatus,
} from './types';

const STATUS_FILTERS: Array<WorkflowStatus | 'ALL'> = [
  'ALL',
  'RUNNING',
  'PAUSED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];

export function App() {
  const [readiness, setReadiness] = useState<ReadinessResponse | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const [definitions, setDefinitions] = useState<WorkflowDefinition[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowRun[]>([]);
  const [statusFilter, setStatusFilter] = useState<WorkflowStatus | 'ALL'>('ALL');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [selectedRun, setSelectedRun] = useState<WorkflowRun | null>(null);
  const [selectedTasks, setSelectedTasks] = useState<TaskRun[]>([]);
  const [selectedEvents, setSelectedEvents] = useState<WorkflowEvent[]>([]);

  const [autoRefresh, setAutoRefresh] = useState(true);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const loadDefinitions = useCallback(async () => {
    const res = await apiClient.listDefinitions();
    setDefinitions(res.data);
  }, []);

  const loadSelectedDetails = useCallback(async (workflowId: string) => {
    const [wfRes, tasksRes, eventsRes] = await Promise.all([
      apiClient.getWorkflow(workflowId),
      apiClient.getWorkflowTasks(workflowId),
      apiClient.getWorkflowEvents(workflowId),
    ]);
    setSelectedRun(wfRes.data);
    setSelectedTasks(tasksRes.data);
    setSelectedEvents(eventsRes.data);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [readyRes, defsRes, listRes] = await Promise.all([
        apiClient.checkReadiness().catch(() => null),
        apiClient.listDefinitions(),
        apiClient.listWorkflows(statusFilter === 'ALL' ? undefined : statusFilter),
      ]);

      setReadiness(readyRes);
      setDefinitions(defsRes.data);
      setWorkflows(listRes.data);
      setApiError(null);

      const targetId =
        selectedId && listRes.data.some((r) => r.id === selectedId)
          ? selectedId
          : (listRes.data[0]?.id ?? null);

      if (targetId) {
        if (targetId !== selectedId) {
          setSelectedId(targetId);
        }
        await loadSelectedDetails(targetId);
      } else {
        setSelectedRun(null);
        setSelectedTasks([]);
        setSelectedEvents([]);
      }
    } catch (err) {
      setApiError(
        err instanceof Error
          ? err.message
          : `Cannot reach API server (${API_BASE || 'http://localhost:3000'}). Verify the backend is running.`,
      );
    }
  }, [statusFilter, selectedId, loadSelectedDetails]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const timer = setInterval(() => {
      void refreshAll();
    }, 1500);
    return () => clearInterval(timer);
  }, [autoRefresh, refreshAll]);

  async function handleSelectWorkflow(id: string) {
    setSelectedId(id);
    setBanner(null);
    await loadSelectedDetails(id);
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon">
            <GitBranch size={20} />
          </div>
          <div>
            <h1>Workflow Inspector</h1>
            <p className="muted">Durable Workflow Orchestration Engine</p>
          </div>
        </div>

        <div className="topbar-actions">
          <div className={`health-pill ${readiness?.status === 'ready' ? 'ok' : 'down'}`}>
            <Database size={14} />
            <span>
              {readiness?.status === 'ready' ? 'API & PostgreSQL Ready' : 'API Disconnected'}
            </span>
          </div>

          <label className="toggle-pill">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            <Activity size={14} />
            <span>Live Poll (1.5s)</span>
          </label>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void refreshAll()}
            title="Refresh now"
          >
            <RefreshCw size={15} />
          </button>

          <a
            href={SWAGGER_DOCS_URL}
            target="_blank"
            rel="noreferrer"
            className="btn btn-secondary"
          >
            Swagger Docs
            <ExternalLink size={14} />
          </a>

          <button type="button" className="btn btn-primary" onClick={() => setLaunchOpen(true)}>
            <Plus size={16} />
            Start Workflow
          </button>
        </div>
      </header>

      {apiError && (
        <div className="alert alert-error global-banner">
          {apiError} (Make sure API <code>npm run dev</code> and worker <code>npm run worker</code>{' '}
          are running.)
        </div>
      )}

      {banner && <div className="alert alert-success global-banner">{banner}</div>}

      <main className="main-grid">
        <aside className="sidebar panel">
          <div className="sidebar-header">
            <h3>Workflow Runs ({workflows.length})</h3>
          </div>

          <div className="filter-tabs">
            {STATUS_FILTERS.map((st) => (
              <button
                key={st}
                type="button"
                className={`filter-tab ${statusFilter === st ? 'active' : ''}`}
                onClick={() => setStatusFilter(st)}
              >
                {st}
              </button>
            ))}
          </div>

          <div className="run-list">
            {workflows.length === 0 ? (
              <div className="empty-state">
                <p>No workflow runs found.</p>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setLaunchOpen(true)}
                >
                  <Plus size={14} />
                  Start First Workflow
                </button>
              </div>
            ) : (
              workflows.map((run) => (
                <button
                  key={run.id}
                  type="button"
                  className={`run-card ${selectedId === run.id ? 'selected' : ''}`}
                  onClick={() => void handleSelectWorkflow(run.id)}
                >
                  <div className="run-card-top">
                    <StatusBadge status={run.status} size="sm" />
                    <span className="muted-xs">
                      {new Date(run.createdAt).toLocaleTimeString()}
                    </span>
                  </div>
                  <div className="run-card-id">{run.id.slice(0, 8)}...</div>
                  <div className="run-card-meta">
                    <span>
                      Tasks: {run.taskSummary.completed}/{run.taskSummary.total}
                    </span>
                    {typeof run.inputJson.documentId === 'string' && (
                      <span className="doc-tag">{run.inputJson.documentId}</span>
                    )}
                  </div>
                </button>
              ))
            )}
          </div>
        </aside>

        <section className="content-area">
          {selectedRun ? (
            <WorkflowInspector
              workflow={selectedRun}
              tasks={selectedTasks}
              events={selectedEvents}
              onUpdated={refreshAll}
            />
          ) : (
            <div className="panel empty-inspector">
              <GitBranch size={36} />
              <h2>Select or Launch a Workflow</h2>
              <p className="muted">
                Submit a new workflow run to watch DAG tasks execute, retry transient failures, and
                stream PostgreSQL audit events live.
              </p>
              <button type="button" className="btn btn-primary" onClick={() => setLaunchOpen(true)}>
                <Plus size={16} />
                Start Workflow Run
              </button>
            </div>
          )}
        </section>
      </main>

      <LaunchModal
        open={launchOpen}
        definitions={definitions}
        onClose={() => setLaunchOpen(false)}
        onDefinitionsUpdated={loadDefinitions}
        onLaunched={(run, replayed) => {
          setSelectedId(run.id);
          setBanner(
            replayed
              ? `Idempotent replay matched existing workflow ${run.id}.`
              : `Workflow ${run.id} created and queued for workers.`,
          );
          void refreshAll();
        }}
      />
    </div>
  );
}
export default App;
