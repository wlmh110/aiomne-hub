// Persisted per-session summaries keyed by the transcript's file identity.
//
// Listing sessions is the web UI's first call, and it must not re-read every
// transcript whenever the agent starts: with 100+ sessions (tens of MB of JSONL)
// a cold list took ~40s. A summary is a pure function of the transcript bytes, so
// cache it beside the byte size + mtime and skip the parse when both match. Only
// changed transcripts are parsed; an unchanged one reuses its cached summary and
// recomputes only the time-dependent status from the stored turn facts.
import fs from 'node:fs';
import path from 'node:path';
import type { AiSessionSummary } from '@aiomne/protocol';

/** One cached summary plus the file identity and turn facts it was derived from. */
export interface SummaryCacheEntry {
  size: number;
  mtimeMs: number;
  summary: AiSessionSummary;
  /** Open turn as parsed; `sessionStatus` needs it to age the status correctly. */
  openTurn?: boolean;
  /** Provider "done" marker as parsed. */
  doneMarked?: boolean;
}

/** JSON-file store of summaries; failures are never fatal. */
export class SummaryCache {
  private readonly entries = new Map<string, SummaryCacheEntry>();
  private loaded = false;
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly file: string) {}

  /** Read the file once; a missing/corrupt cache simply means parse everything. */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(await fs.promises.readFile(this.file, 'utf8')) as {
        v?: unknown;
        entries?: Record<string, SummaryCacheEntry>;
      };
      // v2: a v1 entry could have been written by a parse that had gone stale,
      // so discard the old cache and re-parse once.
      if (raw?.v !== 2 || !raw.entries || typeof raw.entries !== 'object') return;
      for (const [id, entry] of Object.entries(raw.entries)) {
        if (entry && typeof entry.size === 'number' && typeof entry.mtimeMs === 'number' && entry.summary) {
          this.entries.set(id, entry);
        }
      }
    } catch {
      /* first run or unreadable cache */
    }
  }

  /** The cached summary for `id` when the file identity still matches. */
  get(id: string, size: number, mtimeMs: number): SummaryCacheEntry | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.size !== size || Math.round(entry.mtimeMs) !== Math.round(mtimeMs)) return null;
    return entry;
  }

  /** Store one parsed summary (flushed shortly after, atomically). */
  set(
    id: string,
    size: number,
    mtimeMs: number,
    summary: AiSessionSummary,
    facts: { openTurn?: boolean; doneMarked?: boolean } = {},
  ): void {
    this.entries.set(id, { size, mtimeMs, summary, ...facts });
    this.dirty = true;
    this.schedule();
  }

  /** Forget sessions that no longer exist. */
  prune(keep: Set<string>): void {
    let changed = false;
    for (const id of [...this.entries.keys()]) {
      if (!keep.has(id)) {
        this.entries.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.dirty = true;
      this.schedule();
    }
  }

  private schedule(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 2000);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify({ v: 2, entries: Object.fromEntries(this.entries) }));
      await fs.promises.rename(tmp, this.file);
    } catch {
      /* the cache never affects correctness */
    }
  }
}
