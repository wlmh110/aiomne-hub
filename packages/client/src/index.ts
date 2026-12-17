// UI-side SDK: connect to a hub, call ops, subscribe to streams.
// Runs in a browser or Node 22+ (both have a global WebSocket + WebCrypto).
import {
  AI_PAGE_ENCODING,
  type AgentInfo,
  type ClientFrame,
  type CmdFrame,
  type EventFrame,
  type FleetError,
  type ResultFrame,
  type ServerFrame,
  type SubFrame,
} from '@aiomne/protocol';
import { deriveE2eKey, isSealed, open as openSealed, seal } from '@aiomne/protocol/crypto';
import { unpackAiPage } from './ai-page.js';

export interface FleetClientOptions {
  /** e.g. "ws://127.0.0.1:8787" or "wss://hub.example.com" */
  url: string;
  room: string;
  token: string;
  /**
   * Optional end-to-end encryption secret. When set, `args` and `data` are
   * sealed with AES-256-GCM derived from it, and the hub only sees ciphertext.
   * Hub-local ops (`to: "hub"`) stay plaintext.
   */
  e2e?: string;
  /** Label shown in hub logs. */
  client?: string;
  onPeers?: (peers: AgentInfo[]) => void;
  onClose?: (reason: string) => void;
}

export class FleetErrorEx extends Error {
  code: string;
  retriable: boolean;
  constructor(e: Partial<FleetError> & { message: string }) {
    super(e.message);
    this.code = e.code || 'INTERNAL';
    this.retriable = Boolean(e.retriable);
  }
}

export interface Subscription<T = unknown> {
  subId: string;
  close(): void;
  onEvent?: (data: T, seq: number) => void;
  onGap?: (from: number, to: number) => void;
}

interface SubState {
  subId: string;
  uiId: string;
  topic: string;
  to: string;
  onEvent?: (d: unknown, s: number) => void;
  onGap?: (f: number, t: number) => void;
}

/** Request queued, response received, then payload opened before optional gzip decoding. */
export type CallProgress = 'sent' | 'received' | 'decoded';

interface PendingCall {
  ws: WebSocket;
  aiPage: boolean;
  receive?: (frame: ResultFrame) => void;
  reject: (reason: unknown) => void;
}

export class FleetClient {
  peers: AgentInfo[] = [];
  self = '';
  /** True when payloads are encrypted end-to-end. */
  encrypted = false;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private e2eKey: CryptoKey | null = null;
  private pending = new Map<string, PendingCall>();
  private subs = new Map<string, SubState>();
  private opts: FleetClientOptions;

  constructor(opts: FleetClientOptions) {
    this.opts = opts;
  }

  private disconnectReads(ws: WebSocket): void {
    // A write may already be running on the agent. Never signal that it is
    // safe to replay it just because the response path has disappeared.
    for (const call of this.pending.values()) {
      if (call.ws === ws && call.aiPage) {
        call.reject(new FleetErrorEx({ code: 'INTERNAL', message: 'connection closed while reading AI page', retriable: true }));
      }
    }
  }

  async connect(): Promise<AgentInfo[]> {
    if (this.opts.e2e) {
      this.e2eKey = await deriveE2eKey(this.opts.e2e);
      this.encrypted = true;
    }
    const url = this.opts.url.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws';
    const ws = new WebSocket(url);
    if (this.ws) this.close();
    this.ws = ws;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error('connect timeout'));
      }, 10_000);

      ws.onopen = () => {
        const hello: ClientFrame = {
          type: 'hello',
          role: 'ui',
          room: this.opts.room,
          token: this.opts.token,
          client: this.opts.client,
        };
        ws.send(JSON.stringify(hello));
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('socket error (is the hub reachable? wrong URL?)'));
      };

      ws.onclose = (ev) => {
        clearTimeout(timer);
        reject(new Error('socket closed before handshake'));
        if (this.ws !== ws) return;
        this.ws = null;
        this.subs.clear();
        this.disconnectReads(ws);
        this.opts.onClose?.(ev.reason || `closed (${ev.code})`);
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        let frame: ServerFrame;
        try {
          frame = JSON.parse(String(ev.data)) as ServerFrame;
        } catch {
          return;
        }
        switch (frame.type) {
          case 'hello_ok':
            clearTimeout(timer);
            this.self = frame.self;
            this.peers = frame.peers;
            this.opts.onPeers?.(this.peers);
            resolve(this.peers);
            return;
          case 'peers':
            this.peers = frame.peers;
            this.opts.onPeers?.(this.peers);
            return;
          case 'result': {
            const p = this.pending.get(frame.id);
            if (!p || p.ws !== ws || !p.receive) return;
            const receive = p.receive;
            p.receive = undefined;
            receive(frame);
            return;
          }
          case 'event': {
            const s = this.subs.get(frame.subId);
            if (!s?.onEvent) return;
            void (async () => {
              const data = await this.maybeOpen((frame as EventFrame).data);
              // The user may have switched conversations during decryption.
              if (this.ws === ws && this.subs.get(s.subId) === s) s.onEvent?.(data, (frame as EventFrame).seq);
            })();
            return;
          }
          case 'gap': {
            const s = this.subs.get(frame.subId);
            s?.onGap?.(frame.from, frame.to);
            return;
          }
          case 'sub_ok': {
            if (this.subs.has(frame.subId)) return;
            const entry = this.subs.get(frame.id);
            if (entry?.uiId === frame.id) {
              this.subs.delete(frame.id);
              entry.subId = frame.subId;
              this.subs.set(frame.subId, entry);
            } else if (ws.readyState === WebSocket.OPEN) {
              // Closed after send but before acknowledgement. Only the hub's
              // routing ID, never the original UI ID, can cancel its watcher.
              ws.send(JSON.stringify({ type: 'unsub', subId: frame.subId }));
            }
            return;
          }
          case 'error':
            this.close();
            this.opts.onClose?.(frame.error);
            return;
          default:
            return;
        }
      };
    });
  }

  private async maybeOpen(value: unknown): Promise<unknown> {
    if (!this.e2eKey || !isSealed(value)) return value;
    return openSealed(this.e2eKey, value);
  }

  /** Call an agent op (or `hub` for hub-local ops). */
  async call<T = unknown>(
    to: string, op: string, args: Record<string, unknown> = {}, timeoutMs = 60_000,
    onProgress?: (stage: CallProgress) => void,
  ): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('not connected');
    const id = `r${this.nextId++}`;
    const aiPage = op === 'ai.sessions' || op === 'ai.session';
    const acceptsPage = aiPage && typeof DecompressionStream === 'function';
    const request = acceptsPage ? { ...args, acceptEncoding: AI_PAGE_ENCODING } : args;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const release = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const fail = (reason: unknown) => {
        release();
        reject(reason);
      };
      const timeout = () => fail(new FleetErrorEx({ code: 'TIMEOUT', message: `timeout: ${op}`, retriable: true }));
      const progress = (stage: CallProgress) => {
        try { onProgress?.(stage); } catch { /* Observers cannot affect delivery. */ }
      };
      // Page reads stay cancellable through encryption, response decoding
      // and decompression. Other operations keep their wire-only deadline.
      if (aiPage) timer = setTimeout(timeout, timeoutMs);
      this.pending.set(id, {
        ws, aiPage, reject: fail,
        receive: (frame) => {
          if (!aiPage) release();
          void Promise.resolve().then(async () => {
            if (aiPage && !this.pending.has(id)) return;
            progress('received');
            if (!frame.ok) throw new FleetErrorEx(frame.err || { code: 'INTERNAL', message: frame.error || 'op failed' });
            const value = await this.maybeOpen(frame.data);
            if (aiPage && !this.pending.has(id)) return;
            progress('decoded');
            const data = acceptsPage ? await unpackAiPage(value) : value;
            release();
            resolve(data as T);
          }).catch(fail);
        },
      });
      void (async () => {
        const payload = this.e2eKey && to !== 'hub' ? await seal(this.e2eKey, request) : request;
        if (!this.pending.has(id)) return;
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) throw new Error('not connected');
        if (!aiPage) timer = setTimeout(timeout, timeoutMs);
        const cmd: CmdFrame = { type: 'cmd', id, to, op, args: payload as Record<string, unknown> };
        ws.send(JSON.stringify(cmd));
        progress('sent');
      })().catch(fail);
    });
  }

  /** Subscribe to an agent stream. Events are decrypted when E2E is on. */
  subscribe<T = unknown>(
    to: string,
    topic: string,
    args: Record<string, unknown> = {},
    handlers: { onEvent?: (data: T, seq: number) => void; onGap?: (from: number, to: number) => void; since?: number } = {},
  ): Subscription<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('not connected');
    const uiId = `s${this.nextId++}`;
    const state: SubState = {
      subId: uiId,
      uiId,
      topic,
      to,
      onEvent: handlers.onEvent as ((d: unknown, s: number) => void) | undefined,
      onGap: handlers.onGap,
    };
    this.subs.set(uiId, state);
    void (async () => {
      const payload = this.e2eKey && to !== 'hub' ? await seal(this.e2eKey, args) : args;
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.subs.get(uiId) !== state) return;
      const frame: SubFrame = { type: 'sub', id: uiId, to, topic, args: payload as Record<string, unknown>, since: handlers.since };
      ws.send(JSON.stringify(frame));
    })();
    const self = this;
    return {
      get subId() {
        return state.subId;
      },
      close() {
        if (self.subs.get(state.subId) !== state) return;
        self.subs.delete(state.subId);
        if (state.subId !== uiId && self.ws === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'unsub', subId: state.subId }));
        }
      },
      get onEvent() {
        return state.onEvent as ((d: T, s: number) => void) | undefined;
      },
      set onEvent(fn) {
        state.onEvent = fn as ((d: unknown, s: number) => void) | undefined;
      },
      get onGap() {
        return state.onGap;
      },
      set onGap(fn) {
        state.onGap = fn;
      },
    };
  }

  close(): void {
    this.subs.clear();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      this.disconnectReads(ws);
      ws.close();
    }
  }
}

/** Convenience wrappers for common calls (keeps UI code short). */
export const ops = {
  info: (agent: string) => ({ to: agent, op: 'sys.info', args: {} }),
  exec: (agent: string, command: string, cwd?: string) => ({ to: agent, op: 'exec', args: { command, cwd } }),
  metrics: (agent: string) => ({ to: agent, op: 'metrics.snapshot', args: {} }),
  procs: (agent: string, sort: 'cpu' | 'mem' = 'cpu', limit = 30) => ({ to: agent, op: 'proc.list', args: { sort, limit } }),
  services: (agent: string) => ({ to: agent, op: 'svc.list', args: {} }),
  listDir: (agent: string, path: string) => ({ to: agent, op: 'fs.list', args: { path } }),
  readFile: (agent: string, path: string) => ({ to: agent, op: 'fs.read', args: { path } }),
  writeFile: (agent: string, path: string, content: string) => ({ to: agent, op: 'fs.write', args: { path, content } }),
  sessions: (agent: string) => ({ to: agent, op: 'sessions.list', args: {} }),
  session: (agent: string, provider: string, id: string) => ({ to: agent, op: 'sessions.get', args: { provider, id } }),
};
