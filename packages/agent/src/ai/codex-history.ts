// Read the local Codex catalogue without loading threads into an app-server.
// It is an optional index. Only files discovered under the sessions directory
// are ever opened, even when the db contains an absolute rollout_path.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import type { AiCodexApprovalSettings, AiEvent, AiLastTurnStatus, AiQueuedItem } from '@aiomne/protocol';
import { asRecord, num, parseJsonLine, str, timeOf } from './util.js';
import { decompressFrame } from './zstd-frames.js';
import { plainQueueInput } from './codex-queue.js';

export interface LocalThread {
  id: string;
  basename?: string;
  name?: string;
  title?: string;
  cwd?: string;
  model?: string;
  threadSource?: string;
  parentId?: string;
  agentPath?: string;
  nickname?: string;
  depth?: number;
  headless: boolean;
  archived: boolean;
  pinned: boolean;
  /** Native sidebar recency can stay fixed for the duration of a turn. */
  updatedAt: number;
  activityAt: number;
  createdAt: number;
  turns?: number;
  events?: number;
  projectedBytes?: number;
  settings?: AiCodexApprovalSettings;
  open?: boolean;
  lastTurnStatus?: AiLastTurnStatus;
  lastTurnStartedAt?: number;
  lastTurnEndedAt?: number;
  desktopUnread?: boolean;
}

function readIndex(home: string, stem: string, read: (db: DatabaseSync) => void): void {
  let db: DatabaseSync | undefined;
  try {
    const names = fs.readdirSync(home).filter((n) => new RegExp('^' + stem + '_[0-9]+\\.sqlite$').test(n));
    const file = names.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
    if (!file) return;
    // Old Node 22 builds and some Electron distributions have no node:sqlite.
    const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined;
    if (!sqlite) return;
    db = new sqlite.DatabaseSync(path.join(home, file), { readOnly: true });
    db.exec('PRAGMA query_only = ON');
    read(db);
  } catch {
    // Older schemas, a locked catalogue or an unavailable sqlite module all
    // fall back to the session index and ordinary file parsing.
  } finally {
    db?.close();
  }
}

/** The native queue has an index on (thread_id, queue_order). Listing the
 * sidebar should never materialize prompts or their embedded image data. */
export function readQueueCounts(home: string): Map<string, number> | undefined {
  let counts: Map<string, number> | undefined;
  readIndex(home, 'queue', (db) => {
    const rows = db.prepare('SELECT thread_id, COUNT(*) AS n FROM queued_items GROUP BY thread_id').all();
    counts = new Map(rows.map((row) => [String(row.thread_id), Number(row.n)]));
  });
  return counts;
}

export interface QueueSnapshot {
  items: AiQueuedItem[];
  revision?: number;
}

/** Read only the requested thread. Revisions change on insertion, reordering,
 * editing and removal. Unknown formats fall back to thread/queue/list. */
export function readLocalQueue(home: string, id: string, previous?: QueueSnapshot): QueueSnapshot | undefined {
  let snapshot: QueueSnapshot | undefined;
  readIndex(home, 'queue', (db) => {
    db.exec('BEGIN');
    try {
      const hasRevisions = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'queued_thread_revisions'").get();
      const revision = hasRevisions
        ? num(db.prepare('SELECT revision FROM queued_thread_revisions WHERE thread_id = ?').get(id)?.revision)
        : undefined;
      if (revision !== undefined && previous?.revision === revision) {
        snapshot = previous;
        return;
      }
      const rows = db.prepare('SELECT id, payload_json, created_at_ms FROM queued_items WHERE thread_id = ? ORDER BY queue_order');
      const items: AiQueuedItem[] = [];
      for (const row of rows.iterate(id)) {
        const payload = asRecord(parseJsonLine(str(row.payload_json) ?? ''));
        const content = asRecord(payload?.UserInput)?.content;
        if (!Array.isArray(content) || !row.id) return;
        const text: string[] = [];
        let images = 0;
        for (const raw of content) {
          const part = asRecord(raw);
          if (part?.type === 'text' && typeof part.text === 'string') text.push(part.text);
          else if (part?.type === 'image' || part?.type === 'localImage' || part?.type === 'local_image') images++;
          else return;
        }
        items.push({ id: String(row.id), target: 'next-turn', status: 'queued', time: num(row.created_at_ms),
          text: text.join('\n'), ...(images ? { images } : {}), ...(!plainQueueInput(content) && { canEditText: false }) });
      }
      snapshot = { revision, items };
    } finally {
      db.exec('COMMIT');
    }
  });
  // An empty snapshot is authoritative. Undefined means a read was unavailable.
  return snapshot;
}

export function codexTurnStatus(status: unknown): AiLastTurnStatus {
  return status === 'inProgress' || status === 'completed' || status === 'interrupted' || status === 'failed'
    ? status : 'unknown';
}

export function readLocalThreads(home: string): Map<string, LocalThread> {
  const threads = new Map<string, LocalThread>();
  readIndex(home, 'state', (db) => {
    const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map((r) => r.name));
    const fields = [
      'id', 'rollout_path', 'name', 'title', 'cwd', 'model', 'source', 'thread_source', 'agent_path', 'agent_nickname',
      'created_at', 'created_at_ms', 'updated_at', 'updated_at_ms', 'recency_at_ms', 'recency_at',
      'archived', 'is_pinned', 'attached_thread_parent_id', 'approval_mode', 'sandbox_policy',
    ].filter((name) => columns.has(name));
    if (!fields.includes('id')) return;
    for (const r of db.prepare('SELECT ' + fields.join(', ') + ' FROM threads').all()) {
      const id = str(r.id);
      if (!id) continue;
      const source = str(r.source);
      const sub = asRecord(asRecord(parseJsonLine(source ?? ''))?.subagent);
      const spawn = asRecord(sub?.thread_spawn);
      const activityAt = timeOf(r.updated_at_ms) || timeOf(r.updated_at);
      const policy = str(r.approval_mode);
      const sandbox = str(asRecord(parseJsonLine(str(r.sandbox_policy) ?? ''))?.type);
      // Keep only the mode, never send the native filesystem rules in a sidebar row.
      const settings: AiCodexApprovalSettings = {};
      if (policy) settings.approvalPolicy = policy.includes('granular') ? 'granular' : policy;
      if (sandbox) settings.sandboxMode = sandbox === 'disabled' ? 'danger-full-access' : sandbox;
      threads.set(id, {
        id,
        settings,
        basename: str(r.rollout_path)?.split(/[\\/]/).pop()?.replace(/\.zst$/, ''),
        name: str(r.name)?.trim() || undefined,
        title: str(r.title)?.trim() || undefined,
        cwd: str(r.cwd),
        model: str(r.model),
        threadSource: str(r.thread_source) ?? (sub ? 'subagent' : undefined),
        parentId: str(spawn?.parent_thread_id) ?? str(r.attached_thread_parent_id),
        agentPath: str(r.agent_path) ?? str(spawn?.agent_path),
        nickname: str(r.agent_nickname) ?? str(spawn?.agent_nickname),
        depth: num(spawn?.depth),
        headless: source === 'exec',
        archived: r.archived === 1,
        pinned: r.is_pinned === 1,
        updatedAt: timeOf(r.recency_at_ms) || timeOf(r.recency_at) || activityAt,
        activityAt,
        createdAt: timeOf(r.created_at_ms ?? r.created_at),
      });
    }
    // Absence of a receipt is different from an explicit read receipt.
    // Older builds have no receipt table at all.
    try {
      for (const r of db.prepare("SELECT thread_id, length(trim(first_unread_turn)) > 0 AS unread FROM thread_read_receipts").all()) {
        const row = threads.get(String(r.thread_id));
        if (row) row.desktopUnread = r.unread === 1;
      }
    } catch { /* Keep the local browser's read tracking on older databases. */ }
  });
  if (threads.size) readIndex(home, 'thread_history', (db) => {
    // Both queries read compact per-thread/turn data, never the large item_json table.
    try {
      const hasOffset = db.prepare("PRAGMA table_info(thread_history_projection_state)").all()
        .some(c => c.name === 'next_rollout_byte_offset');
      const fields = 'thread_id, next_rollout_ordinal' + (hasOffset ? ', next_rollout_byte_offset' : '');
      for (const r of db.prepare('SELECT ' + fields + ' FROM thread_history_projection_state').all()) {
        const row = threads.get(String(r.thread_id));
        if (row) {
          row.events = num(r.next_rollout_ordinal);
          row.projectedBytes = num(r.next_rollout_byte_offset);
        }
      }
    } catch { /* The turn table can still be available without projection counts. */ }
    const columns = new Set(db.prepare('PRAGMA table_info(thread_turns)').all().map(c => c.name));
    const fields = ['thread_id', 'status', 'started_at', 'completed_at'].filter(name => columns.has(name)).join(', ');
    for (const r of db.prepare('SELECT ' + fields + ' FROM thread_turns ORDER BY thread_id, rollout_ordinal').all()) {
      const row = threads.get(String(r.thread_id));
      if (!row) continue;
      row.turns = (row.turns ?? 0) + 1;
      row.open = r.status === 'inProgress';
      // Ordered by rollout ordinal, so the last row is authoritative even for failures.
      row.lastTurnStatus = codexTurnStatus(r.status);
      row.lastTurnStartedAt = timeOf(r.started_at) || undefined;
      row.lastTurnEndedAt = row.open ? undefined : timeOf(r.completed_at) || undefined;
    }
  });
  return threads;
}

// A compressed Codex snapshot records the uncompressed JSONL length in the
// Zstandard frame header. Unsupported or missing lengths require a real read.
async function snapshotSize(file: string): Promise<number | undefined> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const header = Buffer.alloc(18);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead < 6 || header.readUInt32LE(0) !== 0xfd2fb528) return;
    const descriptor = header[4]!;
    const single = !!(descriptor & 32);
    const start = 5 + Number(!single) + [0, 1, 2, 4][descriptor & 3]!;
    const length = [Number(single), 2, 4, 8][descriptor >>> 6]!;
    if (!length || bytesRead < start + length) return;
    if (length === 8) return Number(header.readBigUInt64LE(start));
    return header.readUIntLE(start, length) + (length === 2 ? 256 : 0);
  } finally { await handle.close(); }
}

interface TurnCursor {
  id: string;
  stat: fs.Stats;
  offset: number;
  ordinal: number;
  own: boolean;
  status?: AiLastTurnStatus;
  time?: number;
  snapshotBytes?: number;
}

// A resumed thread may have a new leaf while SQLite still describes its old
// one. Its global ordinals are comparable even when the byte offsets are not.
export class CodexTurnTail {
  private readonly cursors = new Map<string, TurnCursor>();

  async refresh(file: string, row: LocalThread): Promise<void> {
    if (row.projectedBytes === undefined || row.events === undefined) return;
    const compressed = file.endsWith('.jsonl.zst');
    if (!compressed && !file.endsWith('.jsonl')) return;
    if (row.basename && path.basename(file).replace(/\.zst$/, '') !== row.basename) return;
    // Skip settled child rows without newer activity. completed_at has second
    // precision on the desktop. Always verify the size of a primary leaf, even
    // in archives or if both SQLite indexes stopped updating together.
    const child = row.threadSource === 'subagent' || row.threadSource === 'guardian_review';
    if (child && row.lastTurnEndedAt && row.updatedAt <= row.lastTurnEndedAt &&
        row.activityAt < row.lastTurnEndedAt + 1000) return;
    try {
      const st = await fs.promises.stat(file);
      if ((!compressed && st.size === row.projectedBytes) || !st.size) {
        this.cursors.delete(file);
        return;
      }
      const old = this.cursors.get(file);
      const same = old?.id === row.id && old.stat.ino === st.ino && old.stat.birthtimeMs === st.birthtimeMs;
      const unchanged = same && old.stat.size === st.size && old.stat.mtimeMs === st.mtimeMs;
      const append = same && !compressed && st.size > old.stat.size;
      const cursor: TurnCursor = unchanged || append
        ? { ...old, stat: st } : { id: row.id, stat: st, offset: 0, ordinal: -1, own: true };
      if (compressed && !unchanged) cursor.snapshotBytes = await snapshotSize(file);
      if (compressed && cursor.snapshotBytes === row.projectedBytes) {
        if (!unchanged) this.remember(file, cursor);
        return;
      }
      if (!unchanged || (compressed && !cursor.offset)) {
        const match = (prefix: string) => /"type"\s*:\s*"(session_meta|task_started|task_complete|turn_aborted|task_failed)"/.test(prefix);
        // Leave partial records for the next poll, even across large tool outputs.
        const range = compressed ? undefined : { start: cursor.offset, end: st.size - 1, cursor };
        for await (const text of rolloutLines(file, match, range)) {
          if (!text) continue;
          const event = asRecord(parseJsonLine(text));
          const p = asRecord(event?.payload);
          if (event?.type === 'session_meta') {
            cursor.own = !p?.id || p.id === row.id;
            continue;
          }
          const ordinal = num(event?.ordinal);
          if (event?.type !== 'event_msg' || ordinal === undefined || ordinal <= cursor.ordinal ||
              (p?.thread_id ? p.thread_id !== row.id : !cursor.own)) continue;
          switch (p?.type) {
            case 'task_started': cursor.status = 'inProgress'; break;
            case 'task_complete': cursor.status = p.status === undefined ? 'completed' : codexTurnStatus(p.status); break;
            case 'turn_aborted': cursor.status = 'interrupted'; break;
            case 'task_failed': cursor.status = 'failed'; break;
            default: continue;
          }
          cursor.ordinal = ordinal;
          cursor.time = timeOf(cursor.status === 'inProgress' ? p.started_at : p.completed_at) ||
            timeOf(event.timestamp) || undefined;
        }
        if (compressed) cursor.offset = st.size;
        this.remember(file, cursor);
      }
      if (cursor.status && cursor.ordinal >= row.events) {
        row.lastTurnStatus = cursor.status;
        row.open = cursor.status === 'inProgress';
        row.lastTurnStartedAt = row.open ? cursor.time : undefined;
        row.lastTurnEndedAt = row.open ? undefined : cursor.time;
        // Only the original start timestamp can prove fresh activity here.
        // Copying or compressing a stale file must not resurrect its old turn.
        if (row.open && cursor.time) row.activityAt = Math.max(row.activityAt, cursor.time);
      }
    } catch { /* A rotated or locked leaf still has its SQLite snapshot. */ }
  }

  private remember(file: string, cursor: TurnCursor): void {
    this.cursors.set(file, cursor);
    if (this.cursors.size > 512) this.cursors.delete(this.cursors.keys().next().value!);
  }
}

/** Compressed rollouts are immutable snapshots. Never materialize a .jsonl
 * sibling, which Codex would mistake for a writable copy of this conversation.
 * A filtered read yields empty placeholders to preserve history-base ordinals. */
export async function* rolloutLines(file: string, accept?: (prefix: string) => boolean,
  range?: { start: number; end: number; cursor: { offset: number } }): AsyncGenerator<string> {
  const compressed = file.endsWith('.zst');
  if (compressed && typeof zlib.createZstdDecompress !== 'function') {
    const text = decompressFrame(await fs.promises.readFile(file)).toString('utf8');
    for (const line of text.split('\n')) yield !accept || accept(line.slice(0, 512)) ? line : '';
    return;
  }
  const stream = fs.createReadStream(file, { highWaterMark: 256 * 1024,
    ...(range ? { start: range.start, end: range.end } : {}) });
  const input = compressed ? stream.pipe(zlib.createZstdDecompress({ chunkSize: 256 * 1024 })) : stream;
  if (input !== stream) stream.on('error', (error) => input.destroy(error));
  // Some tool/image records span tens of MiB. Keeping byte chunks avoids
  // growing a UTF-16 string and splitting it at every decompression callback.
  let parts: Buffer[] = [];
  let skip = false;
  let pendingBytes = 0;
  let position = range?.start ?? 0;
  try {
    for await (const chunk of input) {
      const buffer = chunk as Buffer;
      let from = 0;
      for (;;) {
        const nl = buffer.indexOf(10, from);
        if (nl < 0) break;
        if (range) range.cursor.offset = position + nl + 1;
        const part = buffer.subarray(from, nl);
        const line = skip ? undefined : parts.length ? Buffer.concat([...parts, part]) : part;
        yield line && (!accept || accept(line.toString('latin1', 0, 512)))
          ? line.toString('utf8', 0, line.at(-1) === 13 ? line.length - 1 : line.length) : '';
        skip = false;
        pendingBytes = 0;
        parts = [];
        from = nl + 1;
      }
      position += buffer.length;
      if (!skip && from < buffer.length) {
        const tail = buffer.subarray(from);
        parts.push(tail);
        // A skipped tool result or image can span tens of MiB. Drop it as
        // soon as its record type is known, before buffering the entire line.
        if (accept && pendingBytes < 512 && pendingBytes + tail.length >= 512) {
          const prefix = parts.length === 1 ? tail : Buffer.concat(parts, 512);
          if (!accept(prefix.toString('latin1', 0, 512))) {
            parts = [];
            skip = true;
          }
        }
        pendingBytes += tail.length;
      }
    }
    if (parts.length && !range) {
      const line = Buffer.concat(parts);
      yield !accept || accept(line.toString('latin1', 0, 512)) ? line.toString('utf8') : '';
    }
  } finally {
    input.destroy();
    stream.destroy();
  }
}

// Codex includes full replacement histories in compaction markers and mirrors
// command output in item_completed. The normalized events only use the summary
// and timestamp respectively. Recognize the known serialized shapes narrowly,
// and defer loading raw records until a detail page actually requests them.
const MIRRORED_ITEM = /^\{"timestamp":"([\dT:.+Z-]+)",(?:"ordinal":\d+,)?"type":"event_msg","payload":\{"type":"item_completed","thread_id":"[\w-]+","turn_id":"[\w-]+","item":\{"type":"(?:CommandExecution|Reasoning|McpToolCall|Extension|FileChange|ImageView)",/;
const COMPACTION = /^\{"timestamp":"[\dT:.+Z-]+",(?:"ordinal":\d+,)?"type":"compacted","payload":\{"message":"/;
const REPLACEMENT_HISTORY = Buffer.from(',"replacement_history":');
const FULL = Buffer.from(',"full":');

/** The ordinary JSONL tailer can omit duplicated payloads before decoding.
 * Raw requests still read from the original file at the original byte offset. */
export function decodeRolloutLine(line: Buffer): string {
  if (line.length >= 1024 && line.at(-1) === 125 && line.at(-2) === 125) {
    const header = line.toString('latin1', 0, 384);
    const mirror = MIRRORED_ITEM.exec(header);
    if (mirror) return '{"type":"raw","timestamp":"' + mirror[1] + '"}';
    if (COMPACTION.test(header)) {
      const at = line.indexOf(REPLACEMENT_HISTORY);
      if (at > 0 && !line.includes(FULL)) return line.toString('utf8', 0, at) + '}}';
    }
  }
  return line.toString('utf8');
}

export function parseRolloutLine(text: string): unknown {
  if (text.length >= 1024 && text.endsWith('}}')) {
    const mirrored = MIRRORED_ITEM.exec(text);
    if (mirrored) return { type: 'raw', timestamp: mirrored[1] };
    if (COMPACTION.test(text)) {
      const at = text.indexOf(',"replacement_history":');
      if (at > 0 && !text.includes(',"full":')) {
        const summary = parseJsonLine(text.slice(0, at) + '}}');
        if (summary) return summary;
      }
    }
  }
  return parseJsonLine(text);
}

/** Offsets come from events in transcript order. Reuse a single handle and
 * small window instead of allocating and reading 8 MiB per raw event. */
export async function readRolloutRecords(file: string, records: Map<number, AiEvent>): Promise<void> {
  const handle = await fs.promises.open(file, 'r').catch(() => undefined);
  if (!handle) return;
  const window = Buffer.allocUnsafe(256 * 1024);
  const max = 8 * 1024 * 1024;
  let start = -1, end = -1;
  try {
    for (const [offset, event] of records) {
      let cursor = offset;
      const parts: Buffer[] = [];
      while (cursor - offset < max) {
        if (cursor < start || cursor >= end) {
          const read = await handle.read(window, 0, window.length, cursor);
          start = cursor;
          end = start + read.bytesRead;
          if (!read.bytesRead) break;
        }
        const bytes = window.subarray(cursor - start, Math.min(end, offset + max) - start);
        const newline = bytes.indexOf(10);
        if (newline !== -1) {
          parts.push(bytes.subarray(0, newline));
          break;
        }
        parts.push(Buffer.from(bytes));
        cursor += bytes.length;
      }
      if (parts.length) {
        const line = (parts.length === 1 ? parts[0]! : Buffer.concat(parts)).toString('utf8');
        event.raw = parseJsonLine(line) ?? line;
      }
    }
  } catch {
    // A concurrent rotation may remove the snapshot. Keep the classified page.
  } finally {
    await handle.close();
  }
}
