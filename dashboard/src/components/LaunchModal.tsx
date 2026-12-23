import { useEffect, useRef, useState } from 'react';
import { FileText, Plus, Upload, X } from 'lucide-react';
import { ApiClientError, apiClient } from '../api/client';
import { WorkflowDefinition, WorkflowRun } from '../types';

interface LaunchModalProps {
  open: boolean;
  definitions: WorkflowDefinition[];
  onClose: () => void;
  onDefinitionsUpdated: () => Promise<void>;
  onLaunched: (run: WorkflowRun, replayed: boolean) => void;
}

interface SelectedFileMeta {
  name: string;
  sizeBytes: number;
  documentType: string;
  sha256: string | null;
}

const DEFAULT_NOTIFICATION_EMAIL = 'anubhavshakya543@gmail.com';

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
    input: { documentId: 'invoice-2026-01', submittedBy: DEFAULT_NOTIFICATION_EMAIL },
  },
  {
    id: 'retry',
    label: 'Transient Retry (2x)',
    description: 'Fails notify twice transiently, backs off, and succeeds on attempt 3.',
    input: {
      documentId: 'retry-demo-1',
      submittedBy: DEFAULT_NOTIFICATION_EMAIL,
      simulateTransientFailures: { notify: 2 },
    },
  },
  {
    id: 'slow',
    label: 'Slow Task (12s)',
    description: 'Holds process RUNNING for 12s so you can test Pause, Cancel, or worker crash.',
    input: {
      documentId: 'slow-demo-1',
      submittedBy: DEFAULT_NOTIFICATION_EMAIL,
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

function inferDocumentType(file: File): string {
  const parts = file.name.split('.');
  if (parts.length > 1) {
    const ext = parts[parts.length - 1]?.trim().toLowerCase();
    if (ext) return ext;
  }
  return file.type || 'general';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function computeFileSha256(file: File): Promise<string | null> {
  if (!globalThis.crypto?.subtle) {
    return null;
  }
  try {
    const buffer = await file.arrayBuffer();
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

export function LaunchModal({
  open,
  definitions,
  onClose,
  onDefinitionsUpdated,
  onLaunched,
}: LaunchModalProps) {
  const [definitionId, setDefinitionId] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [notificationEmail, setNotificationEmail] = useState(DEFAULT_NOTIFICATION_EMAIL);
  const [inputText, setInputText] = useState(JSON.stringify(PRESETS[0].input, null, 2));
  const [selectedFile, setSelectedFile] = useState<SelectedFileMeta | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hashing, setHashing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (definitions.length > 0 && !definitions.some((d) => d.id === definitionId)) {
      setDefinitionId(definitions[0].id);
    }
  }, [definitions, definitionId]);

  if (!open) return null;

  async function handleFileSelected(file: File) {
    setError(null);
    setHashing(true);
    try {
      const documentType = inferDocumentType(file);
      const sha256 = await computeFileSha256(file);

      let baseObj: Record<string, unknown> = {};
      try {
        const current = JSON.parse(inputText) as unknown;
        if (current && typeof current === 'object' && !Array.isArray(current)) {
          baseObj = { ...(current as Record<string, unknown>) };
        }
      } catch {
        baseObj = {};
      }

      const nextPayload: Record<string, unknown> = {
        ...baseObj,
        documentId: file.name,
        documentType,
        sizeBytes: file.size,
        ...(sha256 ? { fileSha256: sha256 } : {}),
        submittedBy:
          notificationEmail.trim() ||
          (typeof baseObj.submittedBy === 'string' && baseObj.submittedBy.trim().length > 0
            ? baseObj.submittedBy
            : DEFAULT_NOTIFICATION_EMAIL),
      };

      setSelectedFile({
        name: file.name,
        sizeBytes: file.size,
        documentType,
        sha256,
      });
      setInputText(JSON.stringify(nextPayload, null, 2));
    } finally {
      setHashing(false);
    }
  }

  function handleClearFile() {
    setSelectedFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    setInputText(
      JSON.stringify(
        {
          ...PRESETS[0].input,
          ...(notificationEmail.trim() ? { submittedBy: notificationEmail.trim() } : {}),
        },
        null,
        2,
      ),
    );
  }

  function handleEmailChange(nextEmail: string) {
    setNotificationEmail(nextEmail);
    try {
      const parsed = JSON.parse(inputText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const updated = { ...(parsed as Record<string, unknown>) };
        if (nextEmail.trim()) {
          updated.submittedBy = nextEmail.trim();
        } else {
          delete updated.submittedBy;
        }
        setInputText(JSON.stringify(updated, null, 2));
      }
    } catch {
      // Leave malformed manual JSON untouched while user is editing it
    }
  }

  function handleInputTextChange(nextText: string) {
    setInputText(nextText);
    try {
      const parsed = JSON.parse(nextText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rawEmail = (parsed as Record<string, unknown>).submittedBy;
        if (typeof rawEmail === 'string') {
          setNotificationEmail(rawEmail);
        }
      }
    } catch {
      // Ignore while JSON is mid-edit
    }
  }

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
            <label htmlFor="document-file-input">Choose Document File (Optional)</label>
            <input
              ref={fileInputRef}
              id="document-file-input"
              type="file"
              accept=".pdf,.doc,.docx,.txt,.md,.png,.jpg,.jpeg,.json,.csv"
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleFileSelected(file);
              }}
            />

            {!selectedFile ? (
              <div
                className={`file-dropzone ${dragging ? 'dragging' : ''}`}
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) void handleFileSelected(file);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
              >
                <Upload size={18} />
                <div>
                  <strong>
                    {hashing
                      ? 'Reading file metadata & SHA-256...'
                      : 'Click or drop a document (.pdf, .docx, .txt, .png)'}
                  </strong>
                  <p className="muted-xs">
                    Extracts file name, type, byte size, and SHA-256 in-browser into Input JSON.
                  </p>
                </div>
              </div>
            ) : (
              <div className="file-selected-chip">
                <div className="file-chip-info">
                  <FileText size={16} />
                  <div>
                    <strong>{selectedFile.name}</strong>
                    <span className="muted-xs">
                      {selectedFile.documentType.toUpperCase()} · {formatBytes(selectedFile.sizeBytes)}
                      {selectedFile.sha256 ? ` · sha256:${selectedFile.sha256.slice(0, 12)}...` : ''}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={handleClearFile}
                >
                  Clear
                </button>
              </div>
            )}
          </div>

          <div className="form-group">
            <label>Demo Scenario Presets</label>
            <div className="preset-grid">
              {PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="preset-btn"
                  onClick={() => {
                    setSelectedFile(null);
                    if (fileInputRef.current) fileInputRef.current.value = '';
                    const payload =
                      preset.id === 'invalid'
                        ? preset.input
                        : {
                            ...preset.input,
                            ...(notificationEmail.trim()
                              ? { submittedBy: notificationEmail.trim() }
                              : {}),
                          };
                    setInputText(JSON.stringify(payload, null, 2));
                  }}
                >
                  <strong>{preset.label}</strong>
                  <span>{preset.description}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="form-group">
            <label htmlFor="notification-email">Notification Email (submittedBy)</label>
            <input
              id="notification-email"
              type="email"
              placeholder="recipient@example.com"
              value={notificationEmail}
              onChange={(e) => handleEmailChange(e.target.value)}
            />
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
              onChange={(e) => handleInputTextChange(e.target.value)}
              spellCheck={false}
            />
          </div>

          {error && <div className="alert alert-error">{error}</div>}

          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || hashing || !definitionId}
            >
              {submitting ? 'Submitting...' : 'Launch Workflow'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
