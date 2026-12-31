import type { AiRateLimitSnapshot } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { CodexAppServerError, type CodexAppServer } from './codex-appserver.js';
import { asRecord, num, str, timeOf } from './util.js';

type Server = Pick<CodexAppServer, 'request'>;
type Connect = () => Promise<Server | null>;
const method = 'account/rateLimits/read';

/** Keep only public quota windows. Account IDs, plan details, credits, and
 * any error text from the upstream service must stay on this computer. */
function snapshots(raw: unknown, updatedAt: number): AiRateLimitSnapshot[] {
  const page = asRecord(raw);
  const buckets = asRecord(page?.rateLimitsByLimitId);
  const single = asRecord(page?.rateLimits);
  if (!buckets && !single) throw new AgentError('INTERNAL', 'Codex 未返回有效的额度数据。', true);
  const result = new Map<string, AiRateLimitSnapshot>();
  const add = (value: unknown, fallback: string) => {
    const row = asRecord(value);
    if (!row) return;
    const limitId = str(row.limitId)?.trim() || fallback;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(limitId) || result.has(limitId)) return;
    const windows: AiRateLimitSnapshot['windows'] = [];
    for (const part of [row.primary, row.secondary]) {
      const window = asRecord(part);
      const usedPercent = num(window?.usedPercent);
      const windowMinutes = num(window?.windowDurationMins);
      const resetsAt = timeOf(window?.resetsAt);
      if (usedPercent === undefined || usedPercent < 0 || usedPercent > 100 ||
          !windowMinutes || windowMinutes <= 0 || !Number.isSafeInteger(windowMinutes) ||
          !Number.isSafeInteger(resetsAt) || resetsAt <= updatedAt || resetsAt > 8.64e15) continue;
      windows.push({ usedPercent, windowMinutes, resetsAt });
    }
    if (windows.length) result.set(limitId, { limitId, updatedAt, windows });
  };
  // The legacy view mirrors a bucket in the new map; don't duplicate it.
  for (const [id, row] of Object.entries(buckets ?? {})) add(row, id);
  if (!result.size) add(single, 'codex');
  return [...result.values()];
}

function unavailable() {
  return new AgentError('UNSUPPORTED', '当前设备没有可用的 Codex 额度查询接口。');
}

/** One short-lived, machine-local read shared by all paired dashboards.
 * Failed refreshes replace the previous result, never revive an old success. */
export class CodexRateLimits {
  private memo?: { task: Promise<AiRateLimitSnapshot[]>; expiresAt: number; refreshAt: number };
  private readonly legacy = new WeakSet<Server>();
  private accountRevision = 0;

  invalidate(): void {
    this.accountRevision++;
    this.memo = undefined;
  }

  read(connect: Connect, refresh: boolean, retryAccountChange = true): Promise<AiRateLimitSnapshot[]> {
    const previous = this.memo;
    if (previous && Date.now() < (refresh ? previous.refreshAt : previous.expiresAt)) return previous.task;
    const entry = { task: this.fetch(connect, retryAccountChange), expiresAt: Infinity, refreshAt: Infinity };
    this.memo = entry;
    entry.task.then(rows => {
      const now = Date.now();
      entry.expiresAt = now + 45_000;
      for (const row of rows) for (const window of row.windows) {
        entry.expiresAt = Math.min(entry.expiresAt, window.resetsAt);
      }
      entry.refreshAt = Math.min(entry.expiresAt, now + 5_000);
    }, error => {
      // Avoid repeatedly probing machines without Codex, including on manual refresh.
      const now = Date.now();
      const unsupported = error instanceof AgentError && error.code === 'UNSUPPORTED';
      entry.expiresAt = now + (unsupported ? 60_000 : 10_000);
      entry.refreshAt = unsupported ? entry.expiresAt : now + 5_000;
    });
    return entry.task;
  }

  private async request(server: Server): Promise<unknown> {
    const legacy = this.legacy.has(server);
    try {
      return await server.request(method, legacy ? undefined : { excludeResetCreditDetails: true }, 15_000);
    } catch (err) {
      if (legacy || !(err instanceof CodexAppServerError) || err.code !== -32602) throw err;
      const response = await server.request(method, undefined, 15_000);
      this.legacy.add(server);
      return response;
    }
  }

  private async fetch(connect: Connect, retryAccountChange: boolean): Promise<AiRateLimitSnapshot[]> {
    const revision = this.accountRevision;
    const server = await Promise.resolve().then(connect).catch(() => null);
    if (!server) throw unavailable();
    let response: unknown;
    try {
      response = await this.request(server);
    } catch (err) {
      if (err instanceof CodexAppServerError) {
        if (err.timeout) throw new AgentError('TIMEOUT', '读取 Codex 额度超时。', true);
        if (err.code === -32601 || err.code === -32602) throw unavailable();
      }
      throw new AgentError('INTERNAL', '读取 Codex 额度失败，请检查这台设备上的登录状态和网络。', true);
    }
    if (revision !== this.accountRevision) {
      // Codex can announce the account during its first read after startup.
      // Discard that result and retry once unless a newer read superseded us.
      if (retryAccountChange && !this.memo) return this.read(connect, false, false);
      throw new AgentError('BUSY', 'Codex 账号已变化，请重新读取额度。', true);
    }
    return snapshots(response, Date.now());
  }
}
