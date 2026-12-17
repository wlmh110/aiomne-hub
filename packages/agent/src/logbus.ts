// Ring buffer of the agent's own log lines, served over the `logs` topic and
// shown in the desktop client's log page. Also mirrors console.* into the buffer.
import util from 'node:util';

export interface LogEntry {
  /** Monotonic per-process sequence number (starts at 1). */
  seq: number;
  level: string;
  msg: string;
  /** Unix ms. */
  ts: number;
}

const MAX_ENTRIES = 500;
const MAX_MSG_CHARS = 4000;

export class LogBus {
  private buf: LogEntry[] = [];
  private nextSeq = 1;
  private listeners = new Set<(entry: LogEntry) => void>();

  push(level: string, msg: string): LogEntry {
    const entry: LogEntry = {
      seq: this.nextSeq++,
      level,
      msg: msg.length > MAX_MSG_CHARS ? `${msg.slice(0, MAX_MSG_CHARS)}…` : msg,
      ts: Date.now(),
    };
    this.buf.push(entry);
    if (this.buf.length > MAX_ENTRIES) this.buf.splice(0, this.buf.length - MAX_ENTRIES);
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {
        /* a broken subscriber must not break logging */
      }
    }
    return entry;
  }

  /** Entries with `seq > since`, newest last, capped at `limit`. */
  tail(since = 0, limit = MAX_ENTRIES): LogEntry[] {
    return this.buf.filter((e) => e.seq > since).slice(-limit);
  }

  on(fn: (entry: LogEntry) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /**
   * Mirror console.* into the buffer (still writes to stdout/stderr). Call once,
   * as early as possible, so connection/op logs also reach `logs` subscribers.
   */
  installConsole(): void {
    type Level = 'log' | 'info' | 'warn' | 'error' | 'debug';
    const levels: Level[] = ['log', 'info', 'warn', 'error', 'debug'];
    for (const level of levels) {
      const original = console[level].bind(console);
      (console as unknown as Record<Level, (...args: unknown[]) => void>)[level] = (...args: unknown[]) => {
        original(...args);
        try {
          const msg = args
            .map((a) => (typeof a === 'string' ? a : util.inspect(a, { depth: 3, breakLength: 160 })))
            .join(' ');
          this.push(level, msg);
        } catch {
          /* never let logging crash the agent */
        }
      };
    }
  }
}
