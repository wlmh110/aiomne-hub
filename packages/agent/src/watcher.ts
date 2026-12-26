// Directory/file watching (node fs.watch) for the `fs.watch.start/stop` ops and
// the `watch.<id>` stream topic. One fs.watch handle per watched path; events are
// normalised to { event: 'add'|'change'|'unlink', path } and buffered for late
// subscribers (`since` replay), same pattern as the PTY scrollback.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AgentError } from './errors.js';
import { expandPath } from './util.js';

export type WatchEventType = 'add' | 'change' | 'unlink';

export interface WatchEvent {
  event: WatchEventType;
  path: string;
}

export interface WatchInfo {
  id: string;
  path: string;
  recursive: boolean;
  alive: boolean;
  note?: string;
}

export interface WatchStartResult {
  id: string;
  path: string;
  recursive: boolean;
  note?: string;
}

interface WatchEntry {
  id: string;
  owner?: string;
  path: string;
  recursive: boolean;
  note?: string;
  watcher: fs.FSWatcher | null;
  alive: boolean;
  /** Per-watch monotonic sequence (starts at 1) for buffered replay. */
  seq: number;
  buf: { seq: number; event: WatchEvent }[];
  listeners: Set<(event: WatchEvent) => void>;
}

const MAX_BUF_EVENTS = 200;

function existsSafe(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export class FsWatcher {
  private entries = new Map<string, WatchEntry>();

  start(rawPath: string, owner?: string): WatchStartResult {
    const target = expandPath(String(rawPath || '').trim());
    if (!rawPath || !String(rawPath).trim()) throw new AgentError('BAD_REQUEST', 'fs.watch.start: path is required');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new AgentError('NOT_FOUND', `fs.watch.start: no such path: ${target}`);
      }
      throw e;
    }

    const id = randomUUID();
    const entry: WatchEntry = {
      id,
      owner,
      path: target,
      recursive: false,
      watcher: null,
      alive: true,
      seq: 0,
      buf: [],
      listeners: new Set(),
    };

    const listener = (eventType: string, filename: string | Buffer | null): void => this.onRawEvent(entry, eventType, filename);

    if (stat.isDirectory()) {
      try {
        entry.watcher = fs.watch(target, { recursive: true, persistent: true }, listener);
        entry.recursive = true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? '';
        // Recursive watching is not available everywhere (older Linux kernels,
        // network filesystems). Fall back to the watched directory's top level.
        if (code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' || code === 'ERR_INVALID_ARG_VALUE' || code === 'ENOSYS' || code === 'EINVAL') {
          entry.watcher = fs.watch(target, { persistent: true }, listener);
          entry.note = 'recursive fs.watch not supported here; watching top-level directory only';
          console.error(`[agent] fs.watch ${target}: ${entry.note}`);
        } else {
          throw e;
        }
      }
    } else {
      entry.watcher = fs.watch(target, { persistent: true }, listener);
      entry.note = 'path is a file; watching that file only';
    }

    entry.watcher.on('error', (err) => {
      console.error(`[agent] fs.watch ${target} error: ${(err as Error).message}`);
    });
    entry.watcher.on('close', () => {
      entry.alive = false;
    });
    this.entries.set(id, entry);
    return { id, path: target, recursive: entry.recursive, ...(entry.note ? { note: entry.note } : {}) };
  }

  /** Stop watching; `{}` on success, NOT_FOUND for an unknown id. */
  stop(id: string): Record<string, never> {
    const entry = this.entries.get(id);
    if (!entry) throw new AgentError('NOT_FOUND', `fs.watch.stop: no such watch: ${id}`);
    this.entries.delete(id);
    entry.alive = false;
    entry.listeners.clear();
    try {
      entry.watcher?.close();
    } catch {
      /* already closed */
    }
    return {};
  }

  get(id: string): WatchInfo | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    return { id: entry.id, path: entry.path, recursive: entry.recursive, alive: entry.alive, ...(entry.note ? { note: entry.note } : {}) };
  }

  ownedBy(id: string, deviceId: string): boolean {
    return !!deviceId && this.entries.get(id)?.owner === deviceId;
  }

  list(): WatchInfo[] {
    return [...this.entries.values()].map((e) => this.get(e.id) as WatchInfo);
  }

  /** Buffered events with seq greater than `since` (0 replays everything held). */
  bufferSince(id: string, since = 0): WatchEvent[] {
    const entry = this.entries.get(id);
    if (!entry) return [];
    return entry.buf.filter((b) => b.seq > since).map((b) => b.event);
  }

  onEvent(id: string, fn: (event: WatchEvent) => void): () => void {
    const entry = this.entries.get(id);
    if (!entry) throw new AgentError('NOT_FOUND', `no such watch: ${id}`);
    entry.listeners.add(fn);
    return () => {
      entry.listeners.delete(fn);
    };
  }

  disposeAll(): void {
    for (const entry of this.entries.values()) {
      try {
        entry.watcher?.close();
      } catch {
        /* ignore */
      }
    }
    this.entries.clear();
  }

  /**
   * fs.watch reports only 'rename' | 'change'; `rename` means "something was
   * added, removed or moved", so disambiguate against the current filesystem
   * state (exists → add, else unlink).
   */
  private onRawEvent(entry: WatchEntry, eventType: string, filename: string | Buffer | null): void {
    if (!entry.alive) return;
    const name = typeof filename === 'string' ? filename : filename ? filename.toString() : '';
    const full = name ? path.join(entry.path, name) : entry.path;
    const event: WatchEvent = {
      event: eventType === 'change' ? 'change' : existsSafe(full) ? 'add' : 'unlink',
      path: full,
    };
    entry.seq += 1;
    entry.buf.push({ seq: entry.seq, event });
    if (entry.buf.length > MAX_BUF_EVENTS) entry.buf.splice(0, entry.buf.length - MAX_BUF_EVENTS);
    for (const fn of entry.listeners) {
      try {
        fn(event);
      } catch {
        /* a broken subscriber must not break the watcher */
      }
    }
  }
}
