/**
 * Structured logging. Records are plain objects so they can cross worker boundaries, be kept in a
 * ring buffer for the diagnostics export, and be written to rotating files by the dedicated server.
 * Never pass secrets or raw player-authored private data as fields.
 */
import { describeError } from './errors.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export interface LogRecord {
  readonly time: number;
  readonly level: LogLevel;
  readonly subsystem: string;
  readonly message: string;
  readonly fields?: Readonly<Record<string, unknown>>;
}

export type LogSink = (record: LogRecord) => void;

const REDACT_KEYS = /pass(word)?|token|secret|authorization|session/i;

const sanitize = (fields: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  if (!fields) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (REDACT_KEYS.test(k)) out[k] = '[redacted]';
    else if (v instanceof Error) out[k] = describeError(v);
    else out[k] = v;
  }
  return out;
};

class LogHub {
  level: LogLevel = 'info';
  private readonly sinks = new Set<LogSink>();
  private readonly ring: LogRecord[] = [];
  private ringSize = 500;

  addSink(sink: LogSink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  clearSinks(): void {
    this.sinks.clear();
  }

  emit(record: LogRecord): void {
    if (LEVEL_ORDER[record.level] < LEVEL_ORDER[this.level]) return;
    this.ring.push(record);
    if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize);
    for (const sink of this.sinks) {
      try {
        sink(record);
      } catch {
        /* a broken sink must never take the game down */
      }
    }
  }

  /** Most recent records, oldest first. Used by the diagnostics export. */
  recent(): readonly LogRecord[] {
    return this.ring;
  }
}

export const logHub = new LogHub();

export const consoleSink: LogSink = (r) => {
  const line = `[${new Date(r.time).toISOString()}] ${r.level.toUpperCase().padEnd(5)} ${r.subsystem}: ${r.message}`;
  const fn = r.level === 'error' ? console.error : r.level === 'warn' ? console.warn : console.log;
  if (r.fields && Object.keys(r.fields).length > 0) fn(line, r.fields);
  else fn(line);
};

export class Logger {
  private readonly subsystem: string;

  constructor(subsystem: string) {
    this.subsystem = subsystem;
  }

  private write(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
    logHub.emit({ time: Date.now(), level, subsystem: this.subsystem, message, fields: sanitize(fields) });
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.write('debug', message, fields);
  }
  info(message: string, fields?: Record<string, unknown>): void {
    this.write('info', message, fields);
  }
  warn(message: string, fields?: Record<string, unknown>): void {
    this.write('warn', message, fields);
  }
  error(message: string, fields?: Record<string, unknown>): void {
    this.write('error', message, fields);
  }
}

export const getLogger = (subsystem: string): Logger => new Logger(subsystem);
