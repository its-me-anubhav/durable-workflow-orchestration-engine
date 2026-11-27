import { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { ApiClientError, apiClient } from '../api/client';
import { WorkflowDefinition, WorkflowRun } from '../types';

interface LaunchModalProps {
  open: boolean;
  definitions: WorkflowDefinition[];
  onClose: () => void;
  onDefinitionsUpdated: () => Promise<void>;
  onLaunched: (run: WorkflowRun, replayed: boolean) => void;
}

const PRESETS: Array<{
  id: string;
  label: string;
  description: string;
  input: Record<string, unknown>;
}> = [
  {
    id: 'happy',
    label: 'Happy Path',
    description: 'Runs validate -> process -> approval -> notify cleanly.',
    input: { documentId: 'invoice-2026-01', submittedBy: 'anubhav@example.com' },
  },
  {
    id: 'retry',
    label: 'Transient Retry (2x)',
    description: 'Fails notify twice transiently, backs off, and succeeds on attempt 3.',
    input: {
      documentId: 'retry-demo-1',
      submittedBy: 'anubhav@example.com',
      simulateTransientFailures: { notify: 2 },
    },
  },
  {
    id: 'slow',
    label: 'Slow Task (12s)',
    description: 'Holds process RUNNING for 12s so you can test Pause, Cancel, or worker crash.',
    input: {
      documentId: 'slow-demo-1',
      submittedBy: 'anubhav@example.com',
      simulateDelayMs: { process: 12000 },
    },
  },
  {
    id: 'invalid',
    label: 'Validation Failure',
    description: 'Omits documentId to trigger permanent DOCUMENT_VALIDATION_FAILED.',
    input: {},
  },
];

export function LaunchModal({
  open,
  definitions,
  onClose,
  onDefinitionsUpdated,
  onLaunched,
}: LaunchModalProps) {
  const [definitionId, setDefinitionId] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [inputText, setInputText] = useState(JSON.stringify(PRESETS[0].input, null, 2));
  const [submitting, setSubmitting] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (definitions.length > 0 && !definitions.some((d) => d.id === definitionId)) {
      setDefinitionId(definitions[0].id);
    }
  }, [definitions, definitionId]);

  if (!open) return null;

  async function handleSeedDefault() {
    setSeeding(true);
    setError(null);
    try {
      const res = await apiClient.createDefaultDocumentReviewDefinition();
      await onDefinitionsUpdated();
      setDefinitionId(res.data.id);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : 'Failed to create default template');
    } finally {
      setSeeding(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    let parsedInput: Record<string, unknown>;
    try {
      const candidate = JSON.parse(inputText) as unknown;
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        throw new Error('Input payload must be a JSON object');
      }
      parsedInput = candidate as Record<string, unknown>;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid JSON');
      return;
    }

    if (!definitionId) {
      setError('Please select or create a workflow definition first.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await apiClient.startWorkflow({
        definitionId,
        input: parsedInput,
        idempotencyKey: idempotencyKey.trim() || undefined,
      });
      onLaunched(result.data, result.meta.idempotentReplay);
      onClose();
    } catch (err) {
      setError(
        err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to start workflow',
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal-card">
        <div className="modal-header">
          <div>
            <h2>Start Workflow Run</h2>
            <p className="muted">Submit a durable DAG execution to PostgreSQL</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="modal-form">
          <div className="form-group">
            <div className="label-row">
              <label htmlFor="definition-select">Workflow Template</label>
              {definitions.length === 0 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={handleSeedDefault}
                  disabled={seeding}
                >
                  <Plus size={13} />
                  {seeding ? 'Creating...' : 'Create document-review v1'}
                </button>
              )}
            </div>
            <select
              id="definition-select"
              value={definitionId}
              onChange={(e) => setDefinitionId(e.target.value)}
            >
              {definitions.length === 0 ? (
                <option value="">No templates yet — click Create document-review v1</option>
              ) : (
                definitions.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name} (v{d.version}) — {d.definitionJson.tasks.length} tasks
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="form-group">
            <label>Demo Scenario Presets</label>
            <div className="preset-grid">
              {PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="preset-btn"
                  onClick={() => setInputText(JSON.stringify(preset.input, null, 2))}
                >
                  <strong>{preset.label}</strong>
                  <span>{preset.description}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="form-group">
            <label htmlFor="idempotency-key">Idempotency-Key (Optional)</label>
            <input
              id="idempotency-key"
              type="text"
              placeholder="e.g. invoice-order-500"
              value={idempotencyKey}
              onChange={(e) => setIdempotencyKey(e.target.value)}
            />
          </div>

          <div className="form-group">
            <label htmlFor="input-json">Input JSON</label>
            <textarea
              id="input-json"
              rows={6}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              spellCheck={false}
            />
          </div>

          {error && <div className="alert alert-error">{error}</div>}

          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting || !definitionId}>
              {submitting ? 'Submitting...' : 'Launch Workflow'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
