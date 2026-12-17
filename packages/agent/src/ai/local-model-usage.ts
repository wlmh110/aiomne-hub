import type { AiModelUsage, AiSessionUsage, AiUsage } from '@aiomne/protocol';
import { statOrNull } from './util.js';

export type LocalSessionUsage = Omit<AiSessionUsage, 'provider'>;
type Breakdown = Pick<LocalSessionUsage, 'models' | 'partial'>;

export function combineModels(rows: Iterable<AiModelUsage>): AiModelUsage[] {
  const groups = new Map<string | undefined, AiModelUsage>();
  for (const { model, tokens, estimated } of rows) {
    let group = groups.get(model);
    if (!group) {
      group = { ...(model && { model }), tokens: { input: 0, output: 0, cached: 0, total: 0 } };
      groups.set(model, group);
    }
    if (estimated) group.estimated = true;
    const sum = group.tokens;
    sum.input += tokens.input;
    sum.output += tokens.output;
    sum.cached = (sum.cached ?? 0) + (tokens.cached ?? 0);
    sum.total = sum.input + sum.output + sum.cached;
  }
  return [...groups.values()];
}

/** Usage belongs to a model call. Multiple content blocks can repeat its
 * running counters. Never collapse two independent calls with equal costs. */
export class UsageCalls {
  private readonly calls = new Map<string | number | symbol, AiModelUsage>();
  partial = false;

  record(id: string | number | undefined, tokens: AiUsage | undefined, model?: string, hint?: string): void {
    if (!tokens || ![tokens.input, tokens.output, tokens.cached ?? 0].every(n => Number.isSafeInteger(n) && n >= 0)) {
      this.partial = true;
      return;
    }
    if (!tokens.input && !tokens.output && !tokens.cached) return;
    const key = id ?? Symbol();
    const old = this.calls.get(key);
    const exact = model?.trim() || (!old?.estimated && old?.model);
    const name = exact || old?.model || hint?.trim();
    this.calls.set(key, {
      ...(name && { model: name }),
      ...(!exact && name && { estimated: true }),
      tokens: old ? {
        input: Math.max(old.tokens.input, tokens.input),
        output: Math.max(old.tokens.output, tokens.output),
        cached: Math.max(old.tokens.cached ?? 0, tokens.cached ?? 0),
      } : tokens,
    });
  }

  breakdown(): Breakdown {
    return { models: combineModels(this.calls.values()), ...(this.partial && { partial: true }) };
  }
}

/** On-demand only. Keep compact totals, never transcript lines or identifiers
 * of individual API calls. A read error in one file cannot hide its siblings. */
export class LocalUsageCache {
  private readonly entries = new Map<string, { size: number; mtimeMs: number; data: Promise<Breakdown> }>();

  async read(file: string, scan: (calls: UsageCalls) => Promise<void>): Promise<Breakdown> {
    const stat = await statOrNull(file);
    if (!stat?.isFile()) return { models: [], partial: true };
    const hit = this.entries.get(file);
    if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.data;
    const calls = new UsageCalls();
    const data = scan(calls).then(() => calls.breakdown(), () => {
      if (this.entries.get(file)?.data === data) this.entries.delete(file);
      calls.partial = true;
      return calls.breakdown();
    });
    this.entries.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, data });
    return data;
  }
}
