// Model accounting is on demand. Avoid hydrating transcript events or asking
// app-server to resume a session just to count its historical token usage.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AiModelUsage, AiRateLimitSnapshot, AiUsage } from '@aiomne/protocol';
import { mapLimit } from '../util.js';
import { rolloutLines } from './codex-history.js';
import { combineModels, UsageCalls, type LocalSessionUsage } from './local-model-usage.js';
import { HOME, asRecord, num, parseJsonLine, statOrNull, str, timeOf } from './util.js';

/** Codex includes cached input in input_tokens and reasoning in output_tokens. */
export function codexUsage(usage: Record<string, unknown>): AiUsage {
  const input = num(usage.input_tokens) ?? 0;
  const cached = num(usage.cached_input_tokens) ?? 0;
  const output = num(usage.output_tokens) ?? 0;
  const known = Object.keys(usage).length > 0;
  return {
    input: Math.max(0, input - cached),
    output,
    cached,
    total: num(usage.total_tokens) ?? (known ? input + output : undefined),
  };
}

type Ref = { id: string; file: string; catalog?: { model?: string } };
type Entry = { stamp: string; bases: [string, string][]; data: LocalSessionUsage };
type Rollouts = ReadonlyMap<string, string>;
const accepts = (prefix: string) =>
  /"type"\s*:\s*"(?:session_meta|turn_context|token_usage_record|token_count|task_started|thread_settings_applied)"/.test(prefix);

async function fingerprint(file: string, model?: string): Promise<string> {
  const st = await statOrNull(file);
  if (!st?.isFile()) throw new Error('Missing Codex rollout');
  return createHash('sha256').update(JSON.stringify([file, st.size, st.mtimeMs, model])).digest('hex');
}

function validUsage(raw: unknown): AiUsage | undefined {
  const value = asRecord(raw);
  if (!value || (value.input_tokens === undefined && value.output_tokens === undefined)) return;
  for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens']) {
    const n = value[key] === undefined ? 0 : num(value[key]);
    if (n === undefined || !Number.isSafeInteger(n) || n < 0) return;
  }
  if ((num(value.cached_input_tokens) ?? 0) > (num(value.input_tokens) ?? 0)) return;
  return codexUsage(value);
}

function readLimit(raw: unknown, updatedAt: number): AiRateLimitSnapshot | undefined {
  const r = asRecord(raw);
  const limitId = str(r?.limit_id)?.trim();
  if (!limitId || !updatedAt) return;
  const windows: AiRateLimitSnapshot['windows'] = [];
  for (const item of [r?.primary, r?.secondary]) {
    const window = asRecord(item);
    const usedPercent = num(window?.used_percent);
    const windowMinutes = num(window?.window_minutes);
    const resetsAt = timeOf(window?.resets_at);
    if (usedPercent === undefined || usedPercent < 0 || usedPercent > 100 ||
        !windowMinutes || windowMinutes <= 0 || !resetsAt) continue;
    windows.push({ usedPercent, windowMinutes, resetsAt });
  }
  if (windows.length) return { limitId, updatedAt, windows };
}

/** Per-response counters and legacy cumulative snapshots often describe the
 * same call. Keep snapshots only for turns with no per-response records. */
class Accounting {
  readonly bases: [string, string][] = [];
  private readonly calls = new UsageCalls();
  private readonly recorded = new Set<string>();
  private readonly fallback = new Map<string, AiModelUsage[]>();
  private readonly contexts = new Map<string, string>();
  private readonly limits = new Map<string, AiRateLimitSnapshot>();
  private readonly seen = new Set<string>();
  private turn = '';
  private sequence = 0;
  private settings?: string;
  private previous?: AiUsage;

  constructor(private ref: Ref, private files: Rollouts) {}

  async scan(file: string, end?: number): Promise<void> {
    if (this.seen.has(file) || this.seen.size >= 16) {
      this.calls.partial = true;
      return;
    }
    this.seen.add(file);
    let line = 0;
    let own = true, ownHeader = true;
    try {
      for await (const text of rolloutLines(file, accepts)) {
        if (end !== undefined && line >= end) break;
        line++;
        if (!text) continue;
        const rec = asRecord(parseJsonLine(text));
        const p = asRecord(rec?.payload);
        if (!p) { this.calls.partial = true; continue; }
        const kind = rec?.type === 'event_msg' ? p.type : rec?.type;
        if (kind === 'session_meta') {
          own = ownHeader = !p.id || p.id === this.ref.id;
          const base = asRecord(p.history_base);
          if (base && line === 1) {
            const key = str(base.thread_id);
            const parent = key && this.files.get(key);
            const count = num(base.end_ordinal_exclusive);
            if (parent && count && count > 0 && Number.isSafeInteger(count)) {
              const stamp = await fingerprint(parent).catch(() => undefined);
              if (stamp) {
                this.bases.push([key, stamp]);
                await this.scan(parent, count);
              } else this.calls.partial = true;
            } else if (count !== 0) this.calls.partial = true;
          }
        } else if (kind === 'task_started' || kind === 'turn_context') {
          own = ownHeader;
          this.turn = str(p.turn_id) ?? (kind === 'task_started' ? '#' + ++this.sequence : this.turn);
          const model = str(p.model)?.trim();
          if (model) this.contexts.set(this.turn, model);
        } else if (kind === 'thread_settings_applied') {
          this.settings = str(asRecord(p.thread_settings)?.model ?? p.model);
        } else if (kind === 'token_usage_record') {
          const key = str(p.turn_id) ?? this.turn;
          // Child logs may repeat the parent's session_meta. An explicit
          // thread id identifies the billable call and its mirrored token_count.
          own = p.thread_id ? p.thread_id === this.ref.id : ownHeader;
          const currentModel = !this.turn || this.turn.startsWith('#') ? this.contexts.get(this.turn) : undefined;
          this.turn = key;
          if (!own) {
            this.recorded.add(key);
            continue;
          }
          const tokens = validUsage(p.usage);
          if (!tokens) { this.calls.partial = true; continue; }
          this.recorded.add(key);
          const model = str(p.model)?.trim() || this.contexts.get(key) || currentModel;
          this.calls.record(str(p.response_id) || undefined, tokens, model, this.settings || this.ref.catalog?.model);
        } else if (kind === 'token_count') {
          if (own) {
            const limit = readLimit(p.rate_limits, timeOf(rec?.timestamp));
            if (limit && limit.updatedAt >= (this.limits.get(limit.limitId)?.updatedAt ?? 0)) this.limits.set(limit.limitId, limit);
          }
          const info = asRecord(p.info);
          if (!info) continue; // Rate-limit-only update.
          const cumulative = validUsage(info.total_token_usage);
          const before = this.previous;
          if (cumulative) this.previous = cumulative;
          if (!own || this.recorded.has(this.turn) || (cumulative && before && cumulative.total === before.total)) continue;
          let tokens = validUsage(info.last_token_usage);
          if (!tokens && cumulative) {
            const base = before && before.total! <= cumulative.total! ? before : undefined;
            tokens = { input: cumulative.input - (base?.input ?? 0), output: cumulative.output - (base?.output ?? 0),
              cached: (cumulative.cached ?? 0) - (base?.cached ?? 0) };
          }
          if (!tokens || tokens.input < 0 || tokens.output < 0 || (tokens.cached ?? 0) < 0) {
            this.calls.partial = true;
            continue;
          }
          if (!tokens.input && !tokens.output && !tokens.cached) continue;
          const exact = str(p.model)?.trim() || this.contexts.get(this.turn);
          const model = exact || this.settings || this.ref.catalog?.model;
          const group = this.fallback.get(this.turn) ?? [];
          group.push({ tokens, ...(model && { model }), ...(!exact && model && { estimated: true }) });
          this.fallback.set(this.turn, group);
        }
      }
      if (end !== undefined && line < end) this.calls.partial = true;
    } catch { this.calls.partial = true; }
  }

  result(): LocalSessionUsage {
    const data = this.calls.breakdown();
    for (const [key, records] of this.fallback) {
      if (!this.recorded.has(key)) for (const item of records) data.models.push(item);
    }
    return { id: this.ref.id, ...data, models: combineModels(data.models),
      ...(this.limits.size && { limits: [...this.limits.values()] }) };
  }
}

/** Two concurrent scans at most across overlapping batches. Cache only compact
 * results, validating both the selected leaf and any inherited file prefix. */
export class CodexUsageReader {
  private readonly file = path.join(HOME, '.aiomne', 'ai-model-usage-codex.json');
  private readonly cache = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<LocalSessionUsage>>();
  private readonly lanes = [Promise.resolve(), Promise.resolve()];
  private next = 0;
  private loaded?: Promise<void>;
  private dirty = false;
  private saving = Promise.resolve();

  async read(refs: readonly Ref[], files: Rollouts): Promise<LocalSessionUsage[]> {
    if (!refs.length) return [];
    await (this.loaded ??= this.load());
    const results = await mapLimit(refs, 2, async ref => {
      const pending = this.pending.get(ref.id);
      if (pending) return pending;
      const lane = this.next++ % this.lanes.length;
      const work = this.lanes[lane]!.then(() => this.readOne(ref, files))
        .catch(() => ({ id: ref.id, models: [], partial: true }))
        .finally(() => this.pending.delete(ref.id));
      this.lanes[lane] = work.then(() => {});
      this.pending.set(ref.id, work);
      return work;
    });
    if (this.dirty) await (this.saving = this.saving.then(() => this.flush()));
    return results;
  }

  private async readOne(ref: Ref, files: Rollouts): Promise<LocalSessionUsage> {
    const stamp = await fingerprint(ref.file, ref.catalog?.model);
    const hit = this.cache.get(ref.id);
    if (hit?.stamp === stamp) {
      let valid = true;
      for (const [key, expected] of hit.bases) {
        const file = files.get(key);
        if (!file || await fingerprint(file) !== expected) { valid = false; break; }
      }
      if (valid) return hit.data;
    }
    const scan = new Accounting(ref, files);
    await scan.scan(ref.file);
    const data = scan.result();
    if (!data.partial) {
      this.cache.set(ref.id, { stamp, data, bases: scan.bases });
      this.dirty = true;
    }
    return data;
  }

  private async load(): Promise<void> {
    try {
      const stored = JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
      if (stored?.v !== 1 || !Array.isArray(stored.entries)) return;
      for (const entry of stored.entries) {
        if (entry?.data?.id && Array.isArray(entry.data.models) && Array.isArray(entry.bases)) {
          this.cache.set(entry.data.id, entry);
        }
      }
    } catch { /* Missing or invalid cache. */ }
  }

  private async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      await fs.promises.writeFile(tmp, JSON.stringify({ v: 1, entries: [...this.cache.values()] }), { mode: 0o600 });
      await fs.promises.rename(tmp, this.file);
    } catch { await fs.promises.unlink(tmp).catch(() => {}); }
  }
}
