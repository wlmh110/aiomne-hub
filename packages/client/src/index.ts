// UI-side SDK: connect to a hub, call ops, subscribe to streams.
// Runs in a browser or Node 22+ (both have a global WebSocket + WebCrypto).
import {
  AI_PAGE_ENCODING,
  AI_TOOL_OUTPUT_ENCODING,
  opNeedsWrite,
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

/** Browser-held, non-exportable keys for one paired device. */
export interface DeviceIdentity {
  id: string;
  privateKey: CryptoKey;
  key: CryptoKey;
}

export type FleetClientOptions = {
  /** e.g. "ws://127.0.0.1:8787" or "wss://hub.example.com" */
  url: string;
  /** Label shown in hub logs. */
  client?: string;
  onPeers?: (peers: AgentInfo[]) => void;
  onClose?: (reason: string, code?: number) => void;
} & ({
  device: DeviceIdentity;
  room?: never;
  token?: never;
  e2e?: never;
} | {
  device?: never;
  room: string;
  token: string;
  /**
   * Optional end-to-end encryption secret. When set, `args` and `data` are
   * sealed with AES-256-GCM derived from it, and the hub only sees ciphertext.
   * Hub-local ops (`to: "hub"`) stay plaintext.
   */
  e2e?: string;
});

async function signChallenge(device: DeviceIdentity, nonce: string): Promise<string> {
  const message = new TextEncoder().encode('aiomne.device.v1/' + device.id + '/' + nonce);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, device.privateKey, message);
  return btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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
  requestIv?: string;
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
  private writeStream = '';
  private e2eKey: CryptoKey | null = null;
  private pending = new Map<string, PendingCall>();
  private subs = new Map<string, SubState>();
  private opts: FleetClientOptions;

  constructor(opts: FleetClientOptions) {
    this.opts = opts;
  }

  private disconnectCalls(ws: WebSocket, code?: number): void {
    // A write may already be running on the agent. Never signal that it is
    // safe to replay it just because the response path has disappeared.
    for (const call of this.pending.values()) {
      if (call.ws !== ws) continue;
      if (this.opts.device && (code === 4003 || code === 4102)) {
        call.reject(new FleetErrorEx({ code: 'MODE_DENIED',
          message: code === 4003 ? '设备授权已失效。' : '设备权限已变更，请重新确认操作结果。', retriable: false }));
      } else if (call.aiPage) {
        call.reject(new FleetErrorEx({ code: 'INTERNAL', message: 'connection closed while reading AI page', retriable: true }));
      } else if (this.opts.device) {
        call.reject(new FleetErrorEx({ code: 'INTERNAL',
          message: '连接已断开，操作结果未知，请先检查状态再决定是否重试。', retriable: false }));
      }
    }
  }

  async connect(): Promise<AgentInfo[]> {
    const { device } = this.opts;
    if (device) {
      const endpoint = new URL(this.opts.url.replace(/^http/, 'ws'));
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
      if ((endpoint.protocol !== 'wss:' && !(endpoint.protocol === 'ws:' && local)) ||
          endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('invalid device endpoint');
      if (typeof device.id !== 'string' || !/^[\w-]{22}$/.test(device.id) || !device.key || !device.privateKey ||
          device.key.extractable || device.privateKey.extractable || device.key.algorithm.name !== 'AES-GCM' ||
          device.privateKey.algorithm.name !== 'ECDSA' || device.privateKey.type !== 'private' ||
          (device.privateKey.algorithm as EcKeyAlgorithm).namedCurve !== 'P-256' ||
          (device.key.algorithm as AesKeyAlgorithm).length !== 256) throw new Error('invalid device keys');
      this.e2eKey = device.key;
      this.writeStream = crypto.randomUUID();
      this.encrypted = true;
    } else if (this.opts.e2e) {
      this.e2eKey = await deriveE2eKey(this.opts.e2e);
      this.encrypted = true;
    }
    const url = this.opts.url.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws';
    const ws = new WebSocket(url);
    if (this.ws) this.close();
    this.ws = ws;
    return new Promise((resolve, reject) => {
      let stage: 'challenge' | 'signing' | 'hello' | 'connected' = device ? 'challenge' : 'hello';
      const failAuth = () => {
        clearTimeout(timer);
        reject(new Error('device authentication failed'));
        if (this.ws === ws) this.close();
      };
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error('connect timeout'));
      }, 10_000);

      ws.onopen = () => {
        if (this.ws !== ws) return;
        if (this.opts.device) {
          ws.send(JSON.stringify({ type: 'device.hello', id: this.opts.device.id }));
          return;
        }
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
        this.disconnectCalls(ws, ev.code);
        this.opts.onClose?.(ev.reason || `closed (${ev.code})`, ev.code);
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        let frame: ServerFrame | { type: 'device.challenge'; nonce: string };
        try {
          frame = JSON.parse(String(ev.data));
          if (!frame || typeof frame !== 'object') return;
        } catch {
          return;
        }
        if (device && stage !== 'connected') {
          if (stage === 'challenge' && frame.type === 'device.challenge' &&
              typeof frame.nonce === 'string' && /^[\w-]{43}$/.test(frame.nonce)) {
            stage = 'signing';
            void signChallenge(device, frame.nonce).then(signature => {
              if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
              stage = 'hello';
              ws.send(JSON.stringify({ type: 'device.auth', signature }));
            }).catch(failAuth);
            return;
          }
          if (stage !== 'hello' || frame.type !== 'hello_ok') return failAuth();
        }
        switch (frame.type) {
          case 'hello_ok':
            clearTimeout(timer);
            stage = 'connected';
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
              let data: unknown;
              try { data = await this.maybeOpen((frame as EventFrame).data, 'event', s.requestIv); }
              catch {
                if (this.ws === ws && this.subs.get(s.subId) === s) s.onGap?.(frame.seq, frame.seq);
                return;
              }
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

  private async maybeOpen(value: unknown, kind: 'event' | 'result', requestIv?: string): Promise<unknown> {
    if (this.opts.device && (!this.e2eKey || !isSealed(value) || value.enc.v !== 1))
      throw new Error('expected encrypted device response');
    if (!this.e2eKey || !isSealed(value)) return value;
    const response = await openSealed(this.e2eKey, value);
    if (!this.opts.device) return response;
    const reply = response as { kind: string; requestIv: string; data: unknown; err?: FleetError };
    if (!requestIv || reply?.kind !== kind || reply.requestIv !== requestIv)
      throw new Error('mismatched encrypted device response');
    if (reply.err) throw new FleetErrorEx(reply.err);
    return reply.data;
  }

  /** Call an agent op (or `hub` for hub-local ops). */
  async call<T = unknown>(
    to: string, op: string, args: Record<string, unknown> = {}, timeoutMs = 60_000,
    onProgress?: (stage: CallProgress) => void,
  ): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('not connected');
    const seq = this.nextId++;
    const id = `r${seq}`;
    const aiPage = op === 'ai.sessions' || op === 'ai.session';
    const gzip = aiPage && typeof DecompressionStream === 'function';
    const toolOutputRefs = op === 'ai.session';
    const request = aiPage ? {
      ...args,
      ...(gzip ? { acceptEncoding: AI_PAGE_ENCODING } : {}),
      ...(toolOutputRefs ? { acceptToolOutput: AI_TOOL_OUTPUT_ENCODING } : {}),
    } : args;
    let requestIv: string | undefined;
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
      const timeout = () => fail(new FleetErrorEx({ code: 'TIMEOUT', message: `timeout: ${op}`,
        retriable: !this.opts.device || !(opNeedsWrite(op) || op.startsWith('hub.link.') && op !== 'hub.link.list') }));
      const progress = (stage: CallProgress) => {
        try { onProgress?.(stage); } catch { /* Observers cannot affect delivery. */ }
      };
      // Page reads stay cancellable through encryption, response decoding
      // and decompression. Other operations keep their wire-only deadline.
      if (aiPage) timer = setTimeout(timeout, timeoutMs);
      this.pending.set(id, {
        ws, aiPage, reject: fail,
        receive: (frame) => {
          if (!aiPage && !this.opts.device) release();
          else if (!aiPage) clearTimeout(timer);
          void Promise.resolve().then(async () => {
            if ((aiPage || this.opts.device) && !this.pending.has(id)) return;
            progress('received');
            if (!frame.ok) throw new FleetErrorEx(frame.err || { code: 'INTERNAL', message: frame.error || 'op failed' });
            const value = to === 'hub' && this.opts.device ? frame.data : await this.maybeOpen(frame.data, 'result', requestIv);
            if ((aiPage || this.opts.device) && !this.pending.has(id)) return;
            progress('decoded');
            const data = aiPage ? await unpackAiPage(value, { gzip, toolOutputRefs }) : value;
            release();
            resolve(data as T);
          }).catch(fail);
        },
      });
      void (async () => {
        let write;
        if (this.opts.device && to !== 'hub' && opNeedsWrite(op)) {
          const channel = this.peers.find(peer => peer.id === to)?.deviceChannel;
          if (!channel) throw new FleetErrorEx({ code: 'MODE_DENIED', message: '目标电脑尚未就绪，请刷新后重试。' });
          write = { channel, stream: this.writeStream, seq };
        }
        const payload = this.e2eKey && to !== 'hub'
          ? await seal(this.e2eKey, this.opts.device ? { kind: 'cmd', to, op, args: request, write } : request)
          : request;
        if (this.opts.device && isSealed(payload)) requestIv = payload.enc.iv;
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
      const payload = this.e2eKey && to !== 'hub'
        ? await seal(this.e2eKey, this.opts.device ? { kind: 'sub', to, op: topic, args } : args)
        : args;
      if (this.opts.device && isSealed(payload)) state.requestIv = payload.enc.iv;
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
      this.disconnectCalls(ws);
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
