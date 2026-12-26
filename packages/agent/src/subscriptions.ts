// Subscription routing on the agent side.
//
// Hub → agent: `{type:'sub', id, to, topic, args, since}`
// agent → hub: `{type:'sub_ok', id, subId:id, seq:0}` then a stream of
//              `{type:'event', subId, topic, seq, data}` with seq 1,2,3,…
// Hub → agent: `{type:'unsub', subId}` stops the stream.
//
// Supported topics: `metrics`, `logs`, `pty.<id>`, `watch.<id>` and
// `ai.session` (normalized AiEvent stream for one AI session; args
// `{provider, id}`, `since` = last event seq the client already has).
//
// `ai.session` merges two event sources, in arrival order: durable transcript
// records appended after `since` (provider seq, small non-negative ints) and
// live control-run output (`ai.send` / `ai.queue` / `ai.interrupt`) whose
// synthetic seqs live in the `LIVE_SEQ_BASE` domain (see ai/control.ts). Both
// are classified AiEvents; the hub assigns its own monotonic wire seq on top.
import type { AgentMode, ErrorCode, EventFrame, ServerFrame, SubFrame, UnsubFrame } from '@aiomne/protocol';
import type { AiRegistry } from './ai/index.js';
import type { LogBus } from './logbus.js';
import type { MetricsSampler } from './metrics.js';
import type { PtyManager } from './pty.js';
import type { FsWatcher } from './watcher.js';
import { clamp } from './util.js';

export interface SubscriptionDeps {
  metrics: MetricsSampler;
  logs: LogBus;
  ptys: PtyManager;
  watchers: FsWatcher;
  /** Normalized AI-session layer: powers the `ai.session` topic. */
  ai: AiRegistry;
}

interface SubState {
  subId: string;
  topic: string;
  deviceKey?: CryptoKey;
  requestIv?: string;
  seq: number;
  cleanup: () => void;
}

const DEFAULT_METRICS_MS = 1000;
const MIN_METRICS_MS = 250;
const MAX_METRICS_MS = 60_000;
const LOG_REPLAY = 100;

export class SubscriptionManager {
  private subs = new Map<string, SubState>();

  constructor(
    private readonly send: (frame: ServerFrame, deviceKey?: CryptoKey, active?: () => boolean) => void,
    private readonly deps: SubscriptionDeps,
  ) {}

  handleSub(frame: SubFrame, deviceKey?: CryptoKey, requestIv?: string, mode?: AgentMode): void {
    const id = typeof frame.id === 'string' ? frame.id : '';
    const topic = typeof frame.topic === 'string' ? frame.topic : '';
    if (!id) {
      this.sendError('BAD_REQUEST', 'sub: missing id');
      return;
    }
    const args = (frame.args || {}) as Record<string, unknown>;
    const since = Number.isFinite(Number(frame.since)) ? Number(frame.since) : 0;

    // A topic ID is a routing identifier, never a credential. Check scope
    // before acknowledging or replaying the terminal/watcher buffer.
    if ((topic.startsWith('pty.') && (mode !== 'bypass' ||
        (frame.device && !this.deps.ptys.ownedBy(topic.slice(4), frame.device.id)))) ||
        (topic.startsWith('watch.') && frame.device && !this.deps.watchers.ownedBy(topic.slice(6), frame.device.id))) {
      this.sendError('MODE_DENIED', 'subscription not authorized');
      return;
    }
    // Validate before acking, so a typo'd topic is reported as an error frame.
    const kind = this.validateTopic(topic);
    if (!kind) return;

    // A second sub with the same id replaces the old one (hub retry semantics).
    if (this.subs.has(id)) this.stop(id);
    const sub: SubState = { subId: id, topic, deviceKey, requestIv, seq: 0, cleanup: () => {} };
    this.subs.set(id, sub);
    this.send({ type: 'sub_ok', id, subId: id, seq: 0 });
    try {
      if (kind === 'metrics') sub.cleanup = this.startMetrics(sub, args);
      else if (kind === 'logs') sub.cleanup = this.startLogs(sub, since);
      else if (kind === 'watch') sub.cleanup = this.startWatch(sub, topic, since);
      else if (kind === 'ai') sub.cleanup = this.startAi(sub, args, since);
      else sub.cleanup = this.startPty(sub, topic, since);
    } catch (e) {
      sub.cleanup();
      this.subs.delete(id);
      console.error(`[agent] failed to start subscription ${id} (${topic}):`, (e as Error).message);
      this.sendError('INTERNAL', `failed to start subscription: ${(e as Error).message}`);
    }
  }

  handleUnsub(frame: UnsubFrame): void {
    const subId = typeof frame.subId === 'string' ? frame.subId : '';
    if (!subId) return;
    this.stop(subId);
  }

  closeAll(): void {
    for (const id of [...this.subs.keys()]) this.stop(id);
  }

  private validateTopic(topic: string): 'metrics' | 'logs' | 'pty' | 'watch' | 'ai' | null {
    if (topic === 'metrics' || topic === 'logs') return topic;
    if (topic === 'ai.session') return 'ai';
    if (topic.startsWith('pty.')) {
      const ptyId = topic.slice(4);
      if (!ptyId) {
        this.sendError('UNKNOWN_TOPIC', `unknown topic: ${topic}`);
        return null;
      }
      if (!this.deps.ptys.get(ptyId)) {
        this.sendError('UNKNOWN_TOPIC', `unknown topic: ${topic} (no such pty)`);
        return null;
      }
      return 'pty';
    }
    if (topic.startsWith('watch.')) {
      const watchId = topic.slice(6);
      if (!watchId) {
        this.sendError('UNKNOWN_TOPIC', `unknown topic: ${topic}`);
        return null;
      }
      if (!this.deps.watchers.get(watchId)) {
        this.sendError('UNKNOWN_TOPIC', `unknown topic: ${topic} (no such watch)`);
        return null;
      }
      return 'watch';
    }
    this.sendError('UNKNOWN_TOPIC', `unknown topic: ${topic}`);
    return null;
  }

  private startMetrics(sub: SubState, args: Record<string, unknown>): () => void {
    const requested = Number(args.intervalMs);
    const intervalMs =
      Number.isFinite(requested) && requested > 0 ? clamp(Math.trunc(requested), MIN_METRICS_MS, MAX_METRICS_MS) : DEFAULT_METRICS_MS;
    let stopped = false;
    let busy = false;
    const tick = async (): Promise<void> => {
      if (stopped || busy) return;
      busy = true;
      try {
        const sample = await this.deps.metrics.sample();
        if (!stopped) this.emit(sub, 'metrics', sample);
      } catch (e) {
        console.error('[agent] metrics subscription sample failed:', (e as Error).message);
      } finally {
        busy = false;
      }
    };
    void tick();
    const timer = setInterval(() => {
      void tick();
    }, intervalMs);
    timer.unref();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  private startLogs(sub: SubState, since: number): () => void {
    for (const entry of this.deps.logs.tail(since, LOG_REPLAY)) {
      this.emit(sub, 'logs', { level: entry.level, msg: entry.msg, ts: entry.ts });
    }
    return this.deps.logs.on((entry) => this.emit(sub, 'logs', { level: entry.level, msg: entry.msg, ts: entry.ts }));
  }

  private startPty(sub: SubState, topic: string, since: number): () => void {
    const ptyId = topic.slice(4);
    const replay = this.deps.ptys.bufferSince(ptyId, since);
    for (const chunk of replay.chunks) this.emit(sub, topic, { data: chunk.data.toString('base64') });
    const offData = this.deps.ptys.onData(ptyId, (e) => this.emit(sub, topic, { data: e.data.toString('base64') }));
    const offExit = this.deps.ptys.onExit(ptyId, (e) => this.emit(sub, topic, { exit: e.code ?? -1 }));
    if (replay.exit) this.emit(sub, topic, { exit: replay.exit.code ?? -1 });
    return () => {
      offData();
      offExit();
    };
  }

  private startWatch(sub: SubState, topic: string, since: number): () => void {
    const watchId = topic.slice(6);
    for (const event of this.deps.watchers.bufferSince(watchId, since)) this.emit(sub, topic, event);
    return this.deps.watchers.onEvent(watchId, (event) => this.emit(sub, topic, event));
  }

  /**
   * `ai.session` topic: streams normalized events appended to a provider
   * transcript after `since` (the last event seq the client holds), plus live
   * provider events emitted by `ai.send` while it runs.
   */
  private startAi(sub: SubState, args: Record<string, unknown>, since: number): () => void {
    const provider = typeof args.provider === 'string' ? args.provider : '';
    const id = typeof args.id === 'string' ? args.id : '';
    if (!provider || !id) {
      this.sendError('BAD_REQUEST', 'ai.session: args.provider and args.id are required');
      return () => {};
    }
    try {
      const handle = this.deps.ai.follow(provider, id, since, {
        onEvents: (events) => {
          for (const event of events) this.emit(sub, 'ai.session', event);
        },
        onError: (e) => console.error(`[agent] ai.session watch (${provider}/${id}) error:`, e.message),
      });
      return () => handle.close();
    } catch (e) {
      const code = (e as { code?: ErrorCode }).code ?? 'UNKNOWN_TOPIC';
      this.sendError(code, (e as Error).message || String(e));
      return () => {};
    }
  }

  private emit(sub: SubState, topic: string, data: unknown): void {
    if (this.subs.get(sub.subId) !== sub) return;
    sub.seq += 1;
    const frame: EventFrame = { type: 'event', subId: sub.subId, topic, seq: sub.seq,
      data: sub.deviceKey ? { kind: 'event', requestIv: sub.requestIv, data } : data };
    this.send(frame, sub.deviceKey, () => this.subs.get(sub.subId) === sub);
  }

  private stop(subId: string): void {
    const sub = this.subs.get(subId);
    if (!sub) return;
    this.subs.delete(subId);
    try {
      sub.cleanup();
    } catch {
      /* ignore */
    }
  }

  private sendError(code: ErrorCode, message: string): void {
    this.send({ type: 'error', error: message, code });
  }
}
