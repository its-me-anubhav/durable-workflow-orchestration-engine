/**
 * Typed domain error thrown by task handlers to communicate failure semantics
 * (retryable transient failure vs. non-retryable permanent failure).
 */
export class TaskExecutionError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.retryable = retryable;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class PermanentTaskError extends TaskExecutionError {
  constructor(code: string, message: string) {
    super(code, message, false);
  }
}

export class TransientTaskError extends TaskExecutionError {
  constructor(code: string, message: string) {
    super(code, message, true);
  }
}
