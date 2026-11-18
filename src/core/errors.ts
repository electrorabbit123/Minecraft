/**
 * Structured errors. Every subsystem fails visibly: an error states how severe it is, which
 * subsystem raised it, what it was doing, and what the caller or player can do about it.
 */

export type Severity = 'warning' | 'error' | 'fatal';

export type Subsystem =
  | 'core'
  | 'registry'
  | 'content'
  | 'world'
  | 'generation'
  | 'lighting'
  | 'save'
  | 'network'
  | 'server'
  | 'client'
  | 'render'
  | 'input'
  | 'ui'
  | 'physics';

export interface ErrorDetails {
  readonly severity?: Severity;
  readonly subsystem: Subsystem;
  /** Stable machine-readable code, e.g. "save.checksum_mismatch". */
  readonly code: string;
  readonly context?: Readonly<Record<string, unknown>>;
  /** What can be done about it, in plain language. */
  readonly recovery?: string;
  readonly cause?: unknown;
}

export class GameError extends Error {
  readonly severity: Severity;
  readonly subsystem: Subsystem;
  readonly code: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly recovery: string | undefined;

  constructor(message: string, details: ErrorDetails) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'GameError';
    this.severity = details.severity ?? 'error';
    this.subsystem = details.subsystem;
    this.code = details.code;
    this.context = details.context ?? {};
    this.recovery = details.recovery;
  }

  toJSON(): Record<string, unknown> {
    return {
      message: this.message,
      severity: this.severity,
      subsystem: this.subsystem,
      code: this.code,
      context: this.context,
      recovery: this.recovery,
    };
  }
}

/** Normalises anything thrown into a plain serialisable record (for logs and worker messages). */
export const describeError = (e: unknown): Record<string, unknown> => {
  if (e instanceof GameError) return e.toJSON();
  if (e instanceof Error) return { message: e.message, name: e.name, stack: e.stack };
  return { message: String(e) };
};

/** A list of validation problems collected before failing, so authors see every issue at once. */
export class ValidationReport {
  readonly errors: string[] = [];
  readonly warnings: string[] = [];

  error(msg: string): void {
    this.errors.push(msg);
  }

  warn(msg: string): void {
    this.warnings.push(msg);
  }

  get ok(): boolean {
    return this.errors.length === 0;
  }

  /** Throws one fatal error describing all problems. */
  throwIfFailed(what: string, subsystem: Subsystem = 'content'): void {
    if (this.ok) return;
    throw new GameError(`${what} failed validation:\n  - ${this.errors.join('\n  - ')}`, {
      severity: 'fatal',
      subsystem,
      code: 'validation.failed',
      context: { errorCount: this.errors.length },
      recovery: 'Fix the listed data definitions and restart.',
    });
  }
}
