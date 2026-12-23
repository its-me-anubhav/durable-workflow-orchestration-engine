import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Database,
  ExternalLink,
  GitBranch,
  Layers,
  ListChecks,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Workflow,
} from 'lucide-react';
import { API_BASE, ApiClientError, SWAGGER_DOCS_URL, apiClient } from './api/client';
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

type NavSection = 'workflows' | 'templates' | 'runs';

const STATUS_FILTERS: Array<WorkflowStatus | 'ALL'> = [
  'ALL',
  'RUNNING',
  'PAUSED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];

export function App() {
  const [navSection, setNavSection] = useState<NavSection>('workflows');
  const [searchQuery, setSearchQuery] = useState('');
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
  const [seedingTemplate, setSeedingTemplate] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const hasActiveWorkflow =
    workflows.some((r) => r.status === 'RUNNING' || r.status === 'PAUSED') ||
    selectedRun?.status === 'RUNNING' ||
    selectedRun?.status === 'PAUSED';
  const pollIntervalMs = hasActiveWorkflow ? 1500 : 5000;

  const filteredWorkflows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return workflows;
    return workflows.filter((run) => {
      const doc = typeof run.inputJson.documentId === 'string' ? run.inputJson.documentId : '';
      const email =
        typeof run.inputJson.submittedBy === 'string' ? run.inputJson.submittedBy : '';
      return (
        run.id.toLowerCase().includes(q) ||
        run.status.toLowerCase().includes(q) ||
        doc.toLowerCase().includes(q) ||
        email.toLowerCase().includes(q)
      );
    });
  }, [workflows, searchQuery]);

  const activeDefinition = useMemo(() => {
    if (!selectedRun) return null;
    return definitions.find((d) => d.id === selectedRun.definitionId) ?? null;
  }, [definitions, selectedRun]);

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

  const refreshAll = useCallback(
    async (includeDefinitions = false) => {
      try {
        const [readyRes, listRes, defsRes] = await Promise.all([
          apiClient.checkReadiness().catch(() => null),
          apiClient.listWorkflows(statusFilter === 'ALL' ? undefined : statusFilter),
          includeDefinitions ? apiClient.listDefinitions() : Promise.resolve(null),
        ]);

        setReadiness(readyRes);
        if (defsRes) {
          setDefinitions(defsRes.data);
        }
        setWorkflows(listRes.data);
        setApiError(null);

        const currentSelectedId = selectedIdRef.current;
        const targetId =
          currentSelectedId && listRes.data.some((r) => r.id === currentSelectedId)
            ? currentSelectedId
            : (listRes.data[0]?.id ?? null);

        if (targetId) {
          if (targetId !== currentSelectedId) {
            selectedIdRef.current = targetId;
            setSelectedId(targetId);
          }
          await loadSelectedDetails(targetId);
        } else {
          selectedIdRef.current = null;
          setSelectedId(null);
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
    },
    [statusFilter, loadSelectedDetails],
  );

  useEffect(() => {
    void refreshAll(true);
  }, [refreshAll]);

  useEffect(() => {
    if (!autoRefresh) return undefined;

    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshAll(false);
      }
    }, pollIntervalMs);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refreshAll(false);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [autoRefresh, pollIntervalMs, refreshAll]);

  function openLaunchModal() {
    setLaunchOpen(true);
    void loadDefinitions().catch(() => undefined);
  }

  async function handleSelectWorkflow(id: string) {
    selectedIdRef.current = id;
    setSelectedId(id);
    setBanner(null);
    setNavSection('workflows');
    try {
      await loadSelectedDetails(id);
      setApiError(null);
    } catch (err) {
      setApiError(
        err instanceof Error
          ? err.message
          : `Cannot reach API server (${API_BASE || 'http://localhost:3000'}). Verify the backend is running.`,
      );
    }
  }

  async function handleSeedTemplate() {
    setSeedingTemplate(true);
    try {
      await apiClient.createDefaultDocumentReviewDefinition();
      await loadDefinitions();
      setBanner('Created default template "document-review" (v1).');
    } catch (err) {
      setApiError(err instanceof ApiClientError ? err.message : 'Failed to create template');
    } finally {
      setSeedingTemplate(false);
    }
  }

  const activeDocLabel =
    selectedRun && typeof selectedRun.inputJson.documentId === 'string'
      ? selectedRun.inputJson.documentId
      : null;

  return (
    <div className="studio-app">
      {/* Left Studio Sidebar */}
      <aside className="studio-sidebar">
        <div className="studio-brand-row">
          <div className="studio-logo-badge">
            <GitBranch size={18} />
          </div>
          <div className="studio-brand-copy">
            <strong>FlowEngine</strong>
            <span>Durable DAG Studio</span>
          </div>
        </div>

        <div className="sidebar-search">
          <Search size={14} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search runs or documents..."
            aria-label="Search workflow runs"
          />
        </div>

        <nav className="sidebar-nav" aria-label="Main sections">
          <button
            type="button"
            className={`nav-item ${navSection === 'workflows' ? 'active' : ''}`}
            onClick={() => setNavSection('workflows')}
          >
            <Workflow size={15} />
            <span>Workflows</span>
          </button>
          <button
            type="button"
            className={`nav-item ${navSection === 'templates' ? 'active' : ''}`}
            onClick={() => {
              setNavSection('templates');
              void loadDefinitions().catch(() => undefined);
            }}
          >
            <Layers size={15} />
            <span>Templates ({definitions.length})</span>
          </button>
          <button
            type="button"
            className={`nav-item ${navSection === 'runs' ? 'active' : ''}`}
            onClick={() => setNavSection('runs')}
          >
            <ListChecks size={15} />
            <span>Executions ({workflows.length})</span>
          </button>
          <a href={SWAGGER_DOCS_URL} target="_blank" rel="noreferrer" className="nav-item">
            <BookOpen size={15} />
            <span>API Docs</span>
            <ExternalLink size={12} className="nav-ext-icon" />
          </a>
        </nav>

        <div className="sidebar-runs-section">
          <div className="sidebar-runs-head">
            <span>Recent Runs ({filteredWorkflows.length})</span>
          </div>

          <div className="filter-chips">
            {STATUS_FILTERS.map((st) => (
              <button
                key={st}
                type="button"
                className={`filter-chip ${statusFilter === st ? 'active' : ''}`}
                onClick={() => setStatusFilter(st)}
              >
                {st}
              </button>
            ))}
          </div>

          <div className="sidebar-run-list">
            {filteredWorkflows.length === 0 ? (
              <div className="sidebar-empty">
                <p>No matching workflow runs.</p>
                <button type="button" className="btn btn-primary btn-xs" onClick={openLaunchModal}>
                  <Plus size={12} /> Start First Run
                </button>
              </div>
            ) : (
              filteredWorkflows.map((run) => {
                const doc =
                  typeof run.inputJson.documentId === 'string'
                    ? run.inputJson.documentId
                    : run.id.slice(0, 8);
                return (
                  <button
                    key={run.id}
                    type="button"
                    className={`sidebar-run-card ${
                      selectedId === run.id && navSection === 'workflows' ? 'selected' : ''
                    }`}
                    onClick={() => void handleSelectWorkflow(run.id)}
                  >
                    <div className="sidebar-run-top">
                      <span className="sidebar-run-doc" title={doc}>
                        {doc}
                      </span>
                      <StatusBadge status={run.status} size="sm" />
                    </div>
                    <div className="sidebar-run-bottom">
                      <code>{run.id.slice(0, 8)}</code>
                      <span>
                        {run.taskSummary.completed}/{run.taskSummary.total} steps ·{' '}
                        {new Date(run.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Bottom Violet Engine Card (mirrors mockup promo card cleanly) */}
        <div className="engine-status-card">
          <div className="engine-status-top">
            <span className="engine-status-icon">
              <Database size={14} />
            </span>
            <span className="engine-status-badge">
              <span
                className={`status-dot ${readiness?.status === 'ready' ? 'online' : 'offline'}`}
              />
              {readiness?.status === 'ready' ? 'PostgreSQL Ready' : 'API Offline'}
            </span>
          </div>
          <strong>Durable Engine Active</strong>
          <p>Launch a document pipeline or test retries & live email delivery.</p>
          <button type="button" className="engine-cta-btn" onClick={openLaunchModal}>
            <Sparkles size={13} />
            Start Workflow
          </button>
        </div>
      </aside>

      {/* Main Studio Area */}
      <div className="studio-main">
        <header className="studio-topbar">
          <div className="topbar-breadcrumb">
            <span className="crumb-root">
              {navSection === 'workflows'
                ? 'Workflow'
                : navSection === 'templates'
                  ? 'Templates'
                  : 'Executions'}
            </span>
            <span className="crumb-sep">/</span>
            <strong className="crumb-title">
              {navSection === 'workflows' && selectedRun
                ? `${activeDefinition?.name ?? 'document-review'} · ${activeDocLabel ?? selectedRun.id.slice(0, 8)}`
                : navSection === 'templates'
                  ? 'DAG Blueprints'
                  : 'Workflow Run Ledger'}
            </strong>
            {navSection === 'workflows' && selectedRun && (
              <StatusBadge status={selectedRun.status} size="sm" />
            )}
          </div>

          <div className="studio-topbar-actions">
            <label className="mode-switch" title="Toggle live polling">
              <span className="mode-switch-label">
                Live poll ({hasActiveWorkflow ? '1.5s' : '5s'})
              </span>
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
              />
              <span className="switch-track">
                <span className="switch-thumb" />
              </span>
            </label>

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void refreshAll(true)}
              title="Refresh now"
            >
              <RefreshCw size={14} />
              Refresh
            </button>

            <button type="button" className="btn btn-dark btn-sm" onClick={openLaunchModal}>
              <Plus size={14} />
              Start Workflow
            </button>
          </div>
        </header>

        {apiError && (
          <div className="alert alert-error studio-banner">
            {apiError} (Make sure API <code>npm run dev</code> and worker <code>npm run worker</code>{' '}
            are running.)
          </div>
        )}

        {banner && <div className="alert alert-success studio-banner">{banner}</div>}

        {navSection === 'workflows' &&
          (selectedRun ? (
            <WorkflowInspector
              workflow={selectedRun}
              tasks={selectedTasks}
              events={selectedEvents}
              onUpdated={() => refreshAll(false)}
              onOpenLaunch={openLaunchModal}
            />
          ) : (
            <div className="studio-canvas-empty">
              <div className="empty-box">
                <GitBranch size={36} />
                <h2>Start Your First Durable Workflow</h2>
                <p>
                  Watch each DAG step validate, process, approve, and send a real email on this
                  live interactive flowchart canvas.
                </p>
                <button type="button" className="btn btn-dark" onClick={openLaunchModal}>
                  <Plus size={16} />
                  Start Workflow Run
                </button>
              </div>
            </div>
          ))}

        {navSection === 'templates' && (
          <div className="studio-page">
            <div className="studio-page-head">
              <div>
                <h2>Workflow Templates (DAG Blueprints)</h2>
                <p>Versioned task graphs stored in PostgreSQL and validated against cycles.</p>
              </div>
              {definitions.length === 0 && (
                <button
                  type="button"
                  className="btn btn-dark btn-sm"
                  disabled={seedingTemplate}
                  onClick={() => void handleSeedTemplate()}
                >
                  <Plus size={14} />
                  {seedingTemplate ? 'Creating...' : 'Create document-review v1'}
                </button>
              )}
            </div>

            {definitions.length === 0 ? (
              <div className="empty-box">
                <Layers size={32} />
                <p>No workflow definitions yet. Create the default document-review pipeline.</p>
              </div>
            ) : (
              <div className="template-grid">
                {definitions.map((def) => (
                  <div key={def.id} className="template-card">
                    <div className="template-card-head">
                      <div>
                        <strong>{def.name}</strong>
                        <span className="version-pill">v{def.version}</span>
                      </div>
                      <button type="button" className="btn btn-dark btn-xs" onClick={openLaunchModal}>
                        Run Template
                      </button>
                    </div>
                    <code className="template-id">{def.id}</code>
                    <div className="template-steps">
                      {def.definitionJson.tasks.map((t, idx) => (
                        <div key={t.key} className="template-step">
                          <span className="step-num">{idx + 1}</span>
                          <div>
                            <strong>{t.key}</strong>
                            <span>{t.type}</span>
                          </div>
                          {t.dependsOn.length > 0 && (
                            <span className="dep-tag">after {t.dependsOn.join(', ')}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {navSection === 'runs' && (
          <div className="studio-page">
            <div className="studio-page-head">
              <div>
                <h2>Workflow Executions ({filteredWorkflows.length})</h2>
                <p>Click any execution row to inspect its interactive DAG flowchart and logs.</p>
              </div>
            </div>

            <div className="runs-table-wrap">
              <table className="runs-table">
                <thead>
                  <tr>
                    <th>Document</th>
                    <th>Run ID</th>
                    <th>Status</th>
                    <th>Tasks</th>
                    <th>Created</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredWorkflows.map((run) => (
                    <tr key={run.id}>
                      <td>
                        <strong>
                          {typeof run.inputJson.documentId === 'string'
                            ? run.inputJson.documentId
                            : '—'}
                        </strong>
                      </td>
                      <td>
                        <code>{run.id.slice(0, 8)}...</code>
                      </td>
                      <td>
                        <StatusBadge status={run.status} size="sm" />
                      </td>
                      <td>
                        {run.taskSummary.completed}/{run.taskSummary.total}
                      </td>
                      <td>{new Date(run.createdAt).toLocaleString()}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => void handleSelectWorkflow(run.id)}
                        >
                          Open Flow
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      <LaunchModal
        open={launchOpen}
        definitions={definitions}
        onClose={() => setLaunchOpen(false)}
        onDefinitionsUpdated={loadDefinitions}
        onLaunched={(run, replayed) => {
          selectedIdRef.current = run.id;
          setSelectedId(run.id);
          setNavSection('workflows');
          setBanner(
            replayed
              ? `Idempotent replay matched existing workflow ${run.id}.`
              : `Workflow ${run.id} created and queued for workers.`,
          );
          void refreshAll(false);
        }}
      />
    </div>
  );
}

export default App;
