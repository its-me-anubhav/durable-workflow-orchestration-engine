import { useMemo } from 'react';
import {
  CheckCircle2,
  Clock,
  Cog,
  Cpu,
  FileCheck2,
  Flag,
  Mail,
  Play,
  RotateCcw,
  ShieldCheck,
  UserCheck,
  Zap,
} from 'lucide-react';
import { TaskRun, WorkflowRun } from '../types';
import { StatusBadge } from './StatusBadge';

interface WorkflowDagCanvasProps {
  workflow: WorkflowRun;
  tasks: TaskRun[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onRetryTask: (task: TaskRun) => void;
  busyAction: string | null;
  zoom: number;
}

interface PositionedNode {
  task: TaskRun;
  level: number;
  x: number;
  y: number;
}

interface EdgePath {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  state: 'completed' | 'running' | 'failed' | 'idle';
}

const NODE_WIDTH = 248;
const NODE_HEIGHT = 80;
const PILL_WIDTH = 176;
const PILL_HEIGHT = 44;
const ROW_GAP = 54;
const COL_GAP = 36;
const CANVAS_PADDING_X = 48;
const CANVAS_PADDING_Y = 34;

function getTaskVisualMeta(taskType: string): {
  toneClass: string;
  icon: JSX.Element;
} {
  switch (taskType) {
    case 'validate-document':
      return { toneClass: 'node-icon-violet', icon: <ShieldCheck size={17} /> };
    case 'process-document':
      return { toneClass: 'node-icon-sky', icon: <Cpu size={17} /> };
    case 'wait-for-approval':
      return { toneClass: 'node-icon-rose', icon: <UserCheck size={17} /> };
    case 'send-notification':
      return { toneClass: 'node-icon-emerald', icon: <Mail size={17} /> };
    default:
      return { toneClass: 'node-icon-amber', icon: <Cog size={17} /> };
  }
}

function buildConnectorPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.abs(x2 - x1);
  if (dx < 2) {
    return `M ${x1} ${y1} L ${x2} ${y2}`;
  }
  const midY = y1 + (y2 - y1) * 0.5;
  return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
}

export function WorkflowDagCanvas({
  workflow,
  tasks,
  selectedTaskId,
  onSelectTask,
  onRetryTask,
  busyAction,
  zoom,
}: WorkflowDagCanvasProps) {
  const layout = useMemo(() => {
    const taskByKey = new Map<string, TaskRun>();
    tasks.forEach((task) => taskByKey.set(task.taskKey, task));

    const levelMemo = new Map<string, number>();
    const visiting = new Set<string>();

    const computeLevel = (key: string): number => {
      if (levelMemo.has(key)) return levelMemo.get(key) ?? 0;
      if (visiting.has(key)) return 0;
      visiting.add(key);

      const task = taskByKey.get(key);
      if (!task || task.dependsOnTaskKeys.length === 0) {
        visiting.delete(key);
        levelMemo.set(key, 0);
        return 0;
      }

      let maxParent = -1;
      for (const depKey of task.dependsOnTaskKeys) {
        maxParent = Math.max(maxParent, computeLevel(depKey));
      }
      visiting.delete(key);
      const lvl = maxParent + 1;
      levelMemo.set(key, lvl);
      return lvl;
    };

    tasks.forEach((t) => computeLevel(t.taskKey));

    const groups = new Map<number, TaskRun[]>();
    let maxLevel = 0;
    for (const task of tasks) {
      const lvl = levelMemo.get(task.taskKey) ?? 0;
      maxLevel = Math.max(maxLevel, lvl);
      const list = groups.get(lvl) ?? [];
      list.push(task);
      groups.set(lvl, list);
    }

    let maxCols = 1;
    groups.forEach((list) => {
      maxCols = Math.max(maxCols, list.length);
    });

    const contentWidth = Math.max(
      340,
      maxCols * NODE_WIDTH + Math.max(0, maxCols - 1) * COL_GAP,
    );
    const totalWidth = contentWidth + CANVAS_PADDING_X * 2;
    const centerX = totalWidth / 2;

    const startY = CANVAS_PADDING_Y;
    const firstTaskY = startY + PILL_HEIGHT + ROW_GAP;

    const positionedNodes: PositionedNode[] = [];
    const nodeByKey = new Map<string, PositionedNode>();

    for (let lvl = 0; lvl <= maxLevel; lvl++) {
      const rowTasks = groups.get(lvl) ?? [];
      if (rowTasks.length === 0) continue;
      const rowWidth =
        rowTasks.length * NODE_WIDTH + Math.max(0, rowTasks.length - 1) * COL_GAP;
      const rowStartX = centerX - rowWidth / 2;
      const y = firstTaskY + lvl * (NODE_HEIGHT + ROW_GAP);

      rowTasks.forEach((task, idx) => {
        const x = rowStartX + idx * (NODE_WIDTH + COL_GAP);
        const placed: PositionedNode = { task, level: lvl, x, y };
        positionedNodes.push(placed);
        nodeByKey.set(task.taskKey, placed);
      });
    }

    const endY =
      tasks.length === 0
        ? startY + PILL_HEIGHT + ROW_GAP
        : firstTaskY + (maxLevel + 1) * (NODE_HEIGHT + ROW_GAP) - ROW_GAP + ROW_GAP;
    const totalHeight = endY + PILL_HEIGHT + CANVAS_PADDING_Y;

    const edges: EdgePath[] = [];

    // Root Start Flow -> tasks without dependencies
    const rootTasks = positionedNodes.filter((n) => n.task.dependsOnTaskKeys.length === 0);
    for (const node of rootTasks) {
      const state: EdgePath['state'] =
        node.task.status === 'COMPLETED'
          ? 'completed'
          : node.task.status === 'RUNNING' || node.task.status === 'READY'
            ? 'running'
            : node.task.status === 'FAILED'
              ? 'failed'
              : 'idle';
      edges.push({
        id: `start-${node.task.id}`,
        x1: centerX,
        y1: startY + PILL_HEIGHT,
        x2: node.x + NODE_WIDTH / 2,
        y2: node.y,
        state,
      });
    }

    // Dependency edges between tasks
    for (const node of positionedNodes) {
      for (const depKey of node.task.dependsOnTaskKeys) {
        const parent = nodeByKey.get(depKey);
        if (!parent) continue;
        const state: EdgePath['state'] =
          node.task.status === 'FAILED'
            ? 'failed'
            : node.task.status === 'RUNNING' || node.task.status === 'READY'
              ? 'running'
              : parent.task.status === 'COMPLETED'
                ? 'completed'
                : 'idle';
        edges.push({
          id: `${parent.task.id}-${node.task.id}`,
          x1: parent.x + NODE_WIDTH / 2,
          y1: parent.y + NODE_HEIGHT,
          x2: node.x + NODE_WIDTH / 2,
          y2: node.y,
          state,
        });
      }
    }

    // Leaf tasks -> End pill
    const dependedOnKeys = new Set<string>();
    tasks.forEach((t) => t.dependsOnTaskKeys.forEach((k) => dependedOnKeys.add(k)));
    const leafNodes = positionedNodes.filter((n) => !dependedOnKeys.has(n.task.taskKey));

    for (const leaf of leafNodes) {
      const state: EdgePath['state'] =
        leaf.task.status === 'FAILED'
          ? 'failed'
          : workflow.status === 'COMPLETED'
            ? 'completed'
            : leaf.task.status === 'RUNNING'
              ? 'running'
              : 'idle';
      edges.push({
        id: `${leaf.task.id}-end`,
        x1: leaf.x + NODE_WIDTH / 2,
        y1: leaf.y + NODE_HEIGHT,
        x2: centerX,
        y2: endY,
        state,
      });
    }

    return {
      totalWidth,
      totalHeight,
      centerX,
      startY,
      endY,
      positionedNodes,
      edges,
    };
  }, [tasks, workflow.status]);

  const docName =
    typeof workflow.inputJson.documentId === 'string' && workflow.inputJson.documentId.trim()
      ? workflow.inputJson.documentId
      : 'Workflow Payload';

  const scale = zoom / 100;

  return (
    <div className="dag-viewport">
      <div
        className="dag-stage-outer"
        style={{
          width: layout.totalWidth * scale,
          height: layout.totalHeight * scale,
        }}
      >
        <div
          className="dag-stage"
          style={{
            width: layout.totalWidth,
            height: layout.totalHeight,
            transform: `scale(${scale})`,
            transformOrigin: 'top left',
          }}
        >
          <svg
            className="dag-edges-svg"
            width={layout.totalWidth}
            height={layout.totalHeight}
            aria-hidden="true"
          >
            {layout.edges.map((edge) => {
              const d = buildConnectorPath(edge.x1, edge.y1, edge.x2, edge.y2);
              return (
                <g key={edge.id} className={`dag-edge dag-edge-${edge.state}`}>
                  <path d={d} className="dag-edge-path" />
                  <circle cx={edge.x1} cy={edge.y1} r={3.5} className="dag-port-dot" />
                  <circle cx={edge.x2} cy={edge.y2} r={3.5} className="dag-port-dot" />
                </g>
              );
            })}
          </svg>

          {/* Root Trigger Pill */}
          <div
            className="dag-pill dag-pill-start"
            style={{
              left: layout.centerX - PILL_WIDTH / 2,
              top: layout.startY,
              width: PILL_WIDTH,
              height: PILL_HEIGHT,
            }}
          >
            <span className="dag-pill-icon node-icon-violet">
              <Zap size={14} />
            </span>
            <div className="dag-pill-text">
              <strong>Start Flow</strong>
              <span title={docName}>{docName}</span>
            </div>
          </div>

          {/* Topological DAG Task Cards */}
          {layout.positionedNodes.map(({ task, x, y }) => {
            const isSelected = selectedTaskId === task.id;
            const visual = getTaskVisualMeta(task.taskType);
            const canRetryTask =
              task.status === 'FAILED' &&
              workflow.status !== 'COMPLETED' &&
              workflow.status !== 'CANCELLED';

            return (
              <div
                key={task.id}
                role="button"
                tabIndex={0}
                onClick={() => onSelectTask(task.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectTask(task.id);
                  }
                }}
                className={`dag-node dag-node-${task.status.toLowerCase()} ${
                  isSelected ? 'selected' : ''
                }`}
                style={{
                  left: x,
                  top: y,
                  width: NODE_WIDTH,
                  height: NODE_HEIGHT,
                }}
              >
                <div className="dag-node-top">
                  <div className="dag-node-identity">
                    <span className={`dag-node-icon ${visual.toneClass}`}>{visual.icon}</span>
                    <div className="dag-node-titles">
                      <strong>{task.taskKey}</strong>
                      <span>{task.taskType}</span>
                    </div>
                  </div>
                  <StatusBadge status={task.status} size="sm" />
                </div>

                <div className="dag-node-footer">
                  <span className="dag-node-attempts">
                    {task.status === 'COMPLETED' ? (
                      <CheckCircle2 size={12} />
                    ) : task.status === 'RUNNING' ? (
                      <Play size={12} />
                    ) : (
                      <Clock size={12} />
                    )}
                    Attempt {task.attemptCount}/{task.maxAttempts}
                  </span>

                  {canRetryTask ? (
                    <button
                      type="button"
                      className="dag-retry-btn"
                      disabled={busyAction !== null}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRetryTask(task);
                      }}
                    >
                      <RotateCcw size={11} />
                      Retry
                    </button>
                  ) : task.workerId ? (
                    <span className="dag-worker-chip" title={task.workerId}>
                      {task.workerId.split('-').slice(-1)[0]}
                    </span>
                  ) : (
                    <span className="dag-inspect-hint">Inspect</span>
                  )}
                </div>
              </div>
            );
          })}

          {/* Terminal End Pill */}
          <div
            className={`dag-pill dag-pill-end dag-pill-${workflow.status.toLowerCase()}`}
            style={{
              left: layout.centerX - PILL_WIDTH / 2,
              top: layout.endY,
              width: PILL_WIDTH,
              height: PILL_HEIGHT,
            }}
          >
            <span className="dag-pill-icon dag-pill-end-icon">
              {workflow.status === 'COMPLETED' ? (
                <FileCheck2 size={14} />
              ) : (
                <Flag size={14} />
              )}
            </span>
            <div className="dag-pill-text">
              <strong>
                {workflow.status === 'COMPLETED'
                  ? 'Workflow Done'
                  : workflow.status === 'FAILED'
                    ? 'Stopped (Failed)'
                    : workflow.status === 'CANCELLED'
                      ? 'Cancelled'
                      : 'Pending End'}
              </strong>
              <span>
                {workflow.taskSummary.completed}/{workflow.taskSummary.total} tasks
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
