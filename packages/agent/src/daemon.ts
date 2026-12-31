// Agent daemon: connects out to a hub, executes ops from UIs, and serves the
// local control API the desktop client talks to. One process per machine.
//
//   hub  <-ws(out)-  agent  -127.0.0.1:8791->  desktop GUI
//
// The wire contract lives in @aiomne/protocol (v2): caps, subscriptions,
// structured errors. Agent-only modules: metrics.ts, procs.ts, pty.ts,
// subscriptions.ts, localapi.ts, ops.ts.
import { WebSocket } from 'ws';
import { randomBytes } from 'node:crypto';
import {
  opNeedsWrite,
  type AgentInfo,
  type AgentMode,
  type Capabilities,
  type CmdFrame,
  type ClientFrame,
  type PingFrame,
  type FleetError,
  type ResultFrame,
  type ServerFrame,
} from '@aiomne/protocol';
import { isSealed, seal } from '@aiomne/protocol/crypto';
import { AgentError, toFleetError } from './errors.js';
import { DEFAULT_HUB, isAgentMode, isHubAddress, loadStoredConfig, resolveIdentity, sameHubAddress, saveStoredConfig, startupAccess } from './config.js';
import { buildConnectionCode } from './connection-code.js';
import { DeviceSession, openDeviceRequest, type DeviceResult } from './devices.js';
import { LogBus } from './logbus.js';
import { MetricsSampler } from './metrics.js';
import { startMacMenu } from './tray.js';
import { PtyManager } from './pty.js';
import { FsWatcher } from './watcher.js';
import { SubscriptionManager } from './subscriptions.js';
import { handleOp } from './ops.js';
import { aiRegistry } from './ai/index.js';
import { SessionShares, type ShareOp } from './ai/session-share.js';
import { decodePayload, encodePayload, initE2e, e2eEnabled, prepareE2e } from './e2e.js';
import { codexSpeechAvailable } from './ai/transcribe.js';
import { canConnectCodexDesktop } from './ai/codex-desktop-link.js';
import { AI_PAGE_ENCODING, AI_TOOL_OUTPUT_ENCODING } from '@aiomne/protocol';
import { packAiPage } from './ai/pack.js';
import {
  LOCAL_API_PORT,
  MASKED_TOKEN,
  isMaskedToken,
  startLocalApi,
  type LocalApiHandle,
  type LocalApiRuntime,
  type LocalConfig,
  type LocalStatus,
} from './localapi.js';

import { CLIENT_VERSION as VERSION } from './update-bundle.js';
import { ClientUpdater } from './updates.js';

const updates = new ClientUpdater();

/* ------------------------------------------------------------------ logging */

const logs = new LogBus();
logs.installConsole();

/* ------------------------------------------------------------------- config */

interface Config {
  id: string;
  name: string;
  hub: string;
  token: string;
  room: string;
  tags: string[];
  mode: AgentMode;
  /** Optional E2E secret: when set, payloads are sealed and the hub sees ciphertext. */
  e2e?: string;
}

function die(msg: string): never {
  console.error(`aiomne-agent: ${msg}`);
  process.exit(2);
}

const HELP = `aiomne-agent — one per machine

Usage: aiomne-agent [--hub ws://host:8787] [--token <secret>] [options]

Without a saved or supplied token, the local desktop API stays available for
setup. The agent does not contact the hub until a token is configured.

  --hub <url>     hub websocket (default ws://127.0.0.1:8787, env AIOMNE_HUB)
  --token <s>     shared secret for connecting to a hub (env AIOMNE_TOKEN)
  --room <name>   room to join (default main)
  --name <n>      display name (default hostname; id persisted in ~/.aiomne/agent.json)
  --tags a,b      free-form tags for filtering in UIs
  --mode <m>      plan (read-only) | edit (AI + files) | bypass (full access)  (default plan)
  --e2e <secret>  encrypt payloads end-to-end (hub only sees ciphertext; optional)

Settings persist in ~/.aiomne/agent.json and the desktop client can change them
at runtime through the local control API:
  http://127.0.0.1:8791/status
  (auth header x-aiomne-token, token file ~/.aiomne/local-token.json)
`;

function parseArgs(argv: string[]): Config {
  const stored = loadStoredConfig();
  const identity = resolveIdentity(stored);
  const env = process.env;
  // Legacy AIDESKHIV_* / FLEETKIT_* variables keep working.
  const envOr = (name: string): string | undefined =>
    env[`AIOMNE_${name}`] ?? env[`AIDESKHIV_${name}`] ?? env[`FLEETKIT_${name}`];
  const envMode = envOr('MODE');
  const overrides: Pick<Partial<Config>, 'token' | 'mode' | 'e2e'> = {
    token: envOr('TOKEN') || undefined,
    e2e: envOr('E2E') || undefined,
    mode: isAgentMode(envMode) ? envMode : undefined,
  };
  const cfg: Config = {
    id: identity.id,
    name: envOr('NAME') || stored.name || identity.name,
    hub: envOr('HUB') || stored.hub || DEFAULT_HUB,
    token: '',
    room: envOr('ROOM') || stored.room || 'main',
    tags: stored.tags?.length ? [...stored.tags] : (envOr('TAGS') || '').split(',').map((s) => s.trim()).filter(Boolean),
    mode: 'plan',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) die(`${a} requires a value`);
      return v;
    };
    if (a === '--hub') cfg.hub = value();
    else if (a === '--token') overrides.token = value();
    else if (a === '--room') cfg.room = value();
    else if (a === '--name') cfg.name = value();
    else if (a === '--tags') cfg.tags = value().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--mode') {
      const m = value();
      if (!isAgentMode(m)) die(`invalid --mode "${m}" (expected plan|edit|bypass)`);
      overrides.mode = m;
    } else if (a === '--e2e') overrides.e2e = value();
    else if (a === '--id') cfg.id = value();
    else if (a === '--help' || a === '-h') {
      console.log(HELP);
      process.exit(0);
    } else {
      die(`unknown argument "${a}" (try --help)`);
    }
  }
  Object.assign(cfg, startupAccess(stored, cfg.hub, overrides));
  if (!cfg.token.trim() || isMaskedToken(cfg.token.trim())) cfg.token = '';
  if (!cfg.token && !cfg.hub.trim()) cfg.hub = DEFAULT_HUB;
  if (!isAgentMode(cfg.mode)) die('mode must be plan|edit|bypass');
  if (!isHubAddress(cfg.hub)) die('invalid hub URL');
  return cfg;
}

const cfg = parseArgs(process.argv.slice(2));

/* -------------------------------------------------------------- agent state */

let mode: AgentMode = cfg.mode;

const metrics = new MetricsSampler();
const ptys = new PtyManager();
const watchers = new FsWatcher();

// Terminal reality check: "conpty"/"forkpty" means a true PTY (resize works);
// "piped-shell" means the native addon failed to load and we degraded to pipes.
const ptyBackend = ptys.backend();
console.log(
  `[agent] pty backend: ${ptyBackend.name} (${ptyBackend.resizeSupported ? 'resize supported' : 'resize unsupported'})${
    ptyBackend.nativeError ? ` — ${ptyBackend.nativeError}` : ''
  }`,
);

/** v2 capability map: capability -> version. UIs gate their panels on this. */
const caps: Capabilities = {
  'sys.info': 1,
  'mode.editRestricted': 1,
  exec: 1,
  'fs.read': 1,
  'fs.write': 1,
  'fs.manage': 1,
  'fs.watch': 1,
  sessions: 1,
  'sessions.search': 1,
  /** Normalized AI-session data layer (ai.providers / ai.sessions / ai.session). */
  ai: 1,
  'ai.models': 1,
  'ai.sessionPreview': 1,
  'ai.skipQuestion': 1,
  /** `ai.session` watch subscription (newly appended normalized events). */
  'ai.watch': 1,
  /** Provider control: ai.new / ai.send / ai.queue / ai.steer / ai.approve / ai.interrupt (capability-gated per provider). */
  'ai.control': 1,
  'ai.createProject': 1,
  metrics: 1,
  'metrics.stream': 1,
  proc: 1,
  svc: 1,
  pty: 1,
  logs: 1,
};

const info: AgentInfo = {
  id: cfg.id,
  name: cfg.name,
  os: process.platform,
  arch: process.arch,
  tags: [...cfg.tags],
  version: VERSION,
  caps,
  mode,
};

/* --------------------------------------------------------------- connection */

let ws: WebSocket | null = null;
let connected = false;
let peers: AgentInfo[] = [];
let backoff = 500;
let reconnectTimer: NodeJS.Timeout | null = null;
let shuttingDown = false;
let localApi: LocalApiHandle | null = null;
let devices: DeviceSession | undefined;
const pendingSubs = new Map<string, symbol>();

// Outbound frames go through one queue so async sealing cannot reorder events.
let outQueue: Promise<void> = Promise.resolve();

function sendToHub(frame: ServerFrame, deviceKey?: CryptoKey, active?: () => boolean): void {
  const sock = ws;
  const current = () => sock === ws && hubReady() && (!active || active());
  outQueue = outQueue
    .then(async () => {
      if (!sock || !current()) return;
      const out = frame.type !== 'event' ? frame : {
        ...frame, data: await (deviceKey ? seal(deviceKey, frame.data) : encodePayload(frame.data)),
      };
      if (current()) sock.send(JSON.stringify(out));
    })
    .catch((e) => console.error('[agent] send failed:', (e as Error).message));
}

const subscriptions = new SubscriptionManager(sendToHub, { metrics, logs, ptys, watchers, ai: aiRegistry });
const sessionShares = new SessionShares(aiRegistry);
let updatingEncryption = false;

/** In-flight cmds by protocol id, so hub `cancel` frames can abort them. */
const inflight = new Map<string, AbortController>();

function closeConnectionState(): void {
  connected = false;
  subscriptions.closeAll();
  pendingSubs.clear();
  devices?.close();
  devices = undefined;
  for (const controller of inflight.values()) controller.abort();
  inflight.clear();
}

function deviceSession(): DeviceSession {
  if (!hubReady() || !devices || !e2eEnabled()) {
    throw new AgentError('MODE_DENIED', '请先连接服务器并启用端到端加密。');
  }
  return devices;
}

function hubUrl(): string {
  return `${cfg.hub.replace(/^http/i, 'ws').replace(/\/+$/, '')}/ws`;
}

function scheduleConnect(delayMs: number): void {
  if (shuttingDown || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delayMs);
}

let connectionAttempt = 0;
async function connect(): Promise<void> {
  if (shuttingDown) return;
  const attempt = ++connectionAttempt;
  // First launch still serves authenticated local settings. A mode change or
  // partial save must not trigger a credential-free hello or a retry loop.
  if (!cfg.token) {
    console.log('[agent] waiting for connection settings from the local desktop');
    return;
  }
  // Never advertise the former offline or model-turn operations.
  const dictation = e2eEnabled() && mode !== 'plan' && await codexSpeechAvailable();
  const codex = aiRegistry.getAdapter('codex');
  const quotaEnabled = e2eEnabled() && process.env.AIOMNE_CODEX_DISABLE !== '1' &&
    process.env.AIOMNE_CODEX_APP_SERVER_DISABLE !== '1' && !!codex?.readRateLimits;
  if (quotaEnabled) await codex?.ensureCapabilities?.().catch(() => {});
  if (attempt !== connectionAttempt || shuttingDown) return;
  if (quotaEnabled && codex?.capabilities.create) caps['ai.codexRateLimits'] = 1;
  else delete caps['ai.codexRateLimits'];
  if (canConnectCodexDesktop()) caps['ai.codexDesktopApprovals'] = 1;
  else delete caps['ai.codexDesktopApprovals'];
  if (e2eEnabled() && process.env.AIOMNE_CODEX_DISABLE !== '1') caps['ai.codexApprovalSettings'] = 1;
  else delete caps['ai.codexApprovalSettings'];
  if (dictation) caps['ai.codexDictation'] = 1;
  else delete caps['ai.codexDictation'];
  if (e2eEnabled()) {
    caps['ai.setModel'] = 1;
    caps['ai.sessionShare'] = 1;
    caps['ai.shareAttachments'] = 1;
    caps['device.pair'] = 1;
  } else {
    delete caps['ai.shareAttachments'];
    delete caps['ai.sessionShare'];
    delete caps['ai.setModel'];
    delete caps['device.pair'];
  }
  let sock: WebSocket;
  try {
    sock = new WebSocket(hubUrl());
  } catch {
    console.error('[agent] cannot create websocket for configured hub');
    scheduleConnect(backoff);
    backoff = Math.min(backoff * 2, 15_000);
    return;
  }
  ws = sock;

  const ping = setInterval(() => {
    if (sock.readyState === WebSocket.OPEN) {
      sock.send(JSON.stringify({ type: 'ping', at: Date.now() } satisfies ClientFrame));
    }
  }, 20_000);

  sock.on('open', () => {
    if (sock !== ws) return;
    if (e2eEnabled()) info.deviceChannel = randomBytes(16).toString('base64url');
    else delete info.deviceChannel;
    // The TCP/WebSocket handshake does not authenticate the room or token.
    const hello: ClientFrame = { type: 'hello', role: 'agent', room: cfg.room, token: cfg.token, agent: info };
    sock.send(JSON.stringify(hello));
  });

  sock.on('message', (raw) => {
    void onMessage(sock, raw);
  });

  sock.on('close', () => {
    clearInterval(ping);
    if (sock !== ws) return;
    ws = null;
    closeConnectionState();
    console.log(`[agent] disconnected — retrying in ${backoff}ms`);
    scheduleConnect(backoff);
    backoff = Math.min(backoff * 2, 15_000);
  });

  sock.on('error', (e) => {
    // ECONNREFUSED lands here on every retry; keep it one short line, not a crash.
    if (sock !== ws) return;
    console.error(`[agent] socket error: ${(e as Error).message}`);
  });
}

/** Drop the current socket (if any) and reconnect right away — used for config/mode changes. */
function reconnectNow(reason: string): void {
  if (shuttingDown) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const old = ws;
  ws = null;
  closeConnectionState();
  if (old) {
    try {
      old.close();
    } catch {
      /* ignore */
    }
  }
  backoff = 500;
  if (cfg.token) console.log(`[agent] reconnecting (${reason})`);
  connect();
}

async function onMessage(sock: WebSocket, raw: WebSocket.RawData): Promise<void> {
  if (sock !== ws) return;
  // ServerFrame covers the hub→agent side (incl. sub/unsub/cancel in v2); ping
  // is client-oriented but accepted defensively.
  let frame: ServerFrame | PingFrame | DeviceResult;
  try {
    frame = JSON.parse(String(raw)) as typeof frame;
  } catch {
    return;
  }
  switch (frame.type) {
    case 'hello_ok':
      if (connected) return;
      backoff = 500;
      connected = true;
      if (e2eEnabled()) {
        devices = new DeviceSession(cfg.hub, cfg.room, message => {
          if (sock !== ws || !hubReady()) throw new Error('Connection changed');
          sock.send(JSON.stringify(message));
        }, info.deviceChannel);
      }
      peers = frame.peers ?? [];
      console.log(`[agent] joined room "${cfg.room}" (protocol v${frame.protocolVersion})`);
      return;
    case 'peers':
      peers = frame.peers ?? [];
      return;
    case 'device.result':
      devices?.receive(frame);
      return;
    case 'cmd':
      if (hubReady()) void executeCmd(sock, frame);
      return;
    case 'sub': {
      if (!hubReady()) return;
      // An unsubscribe can arrive while the device key is being derived.
      const pending = Symbol();
      pendingSubs.set(frame.id, pending);
      const current = () => sock === ws && hubReady() && pendingSubs.get(frame.id) === pending;
      try {
        const access = frame.device === undefined ? undefined : await deviceSession().authorize(frame.device, mode);
        const args = access ? await openDeviceRequest(frame, access.key, cfg.id) : await decodePayload(frame.args);
        if (current()) subscriptions.handleSub({ ...frame, args }, access?.key,
          access && isSealed(frame.args) ? frame.args.enc.iv : undefined, access?.mode ?? mode);
      } catch {
        if (current()) sendToHub({ type: 'error', code: 'MODE_DENIED', error: 'Invalid subscription authorization' });
      } finally {
        if (pendingSubs.get(frame.id) === pending) pendingSubs.delete(frame.id);
      }
      return;
    }
    case 'unsub':
      pendingSubs.delete(frame.subId);
      subscriptions.handleUnsub(frame);
      return;
    case 'cancel': {
      const controller = inflight.get(frame.id);
      if (controller) {
        console.log(`[agent] cancelling in-flight ${frame.id}`);
        controller.abort();
      }
      return;
    }
    case 'ping':
      sock.send(JSON.stringify({ type: 'pong', at: frame.at }));
      return;
    case 'pong':
    case 'result':
    case 'sub_ok':
    case 'event':
    case 'gap':
      return;
    case 'error':
      console.error(`[agent] hub error: ${frame.error}${frame.code ? ` (${frame.code})` : ''}`);
      return;
    default:
      return;
  }
}

// Guest requests never enter the regular operation dispatcher. Their results
// are already encrypted for the guest and must not be sealed with the room key.
async function executeShareCmd(sock: WebSocket, cmd: CmdFrame, op: ShareOp): Promise<void> {
  const controller = new AbortController();
  const initialMode = mode;
  const isCurrent = () => !controller.signal.aborted && !shuttingDown && !updatingEncryption &&
    initialMode === mode && sock === ws && sock.readyState === WebSocket.OPEN;
  inflight.set(cmd.id, controller);
  try {
    if (cmd.to !== cfg.id) throw new AgentError('MODE_DENIED', '分享的目标不可用。');
    const access = cmd.device === undefined ? undefined : await deviceSession().authorize(cmd.device, initialMode);
    const data = await sessionShares.execute(op, cmd.args, {
      agentId: cfg.id, mode: access?.mode ?? initialMode, ownerKey: access?.key, isCurrent,
    });
    if (isCurrent()) {
      sock.send(JSON.stringify({ type: 'result', id: cmd.id, ok: true, data } satisfies ResultFrame));
      if (op === 'share.send') logs.push('info', 'op share.send ok');
    }
  } catch (error) {
    // Adapter / decryption errors may contain paths, credentials or private session data.
    const err: FleetError = error instanceof AgentError && error.code === 'BUSY'
      ? { code: 'BUSY', message: '会话正在运行，请稍后再试。', retriable: true }
      : { code: 'MODE_DENIED', message: '暂时无法访问该会话，请检查分享权限和有效期。', retriable: false };
    if (isCurrent()) {
      sock.send(JSON.stringify({ type: 'result', id: cmd.id, ok: false, error: err.message, err } satisfies ResultFrame));
    }
  } finally {
    if (inflight.get(cmd.id) === controller) inflight.delete(cmd.id);
  }
}

async function executeCmd(sock: WebSocket, cmd: CmdFrame): Promise<void> {
  const op = String(cmd.op || '');
  if (op === 'share.read' || op === 'share.send' || op === 'share.file') return executeShareCmd(sock, cmd, op);
  const started = Date.now();
  // Register before decrypting so a downgrade/cancel during key derivation
  // cannot start a command after its owner has disconnected.
  const controller = new AbortController();
  inflight.set(cmd.id, controller);
  const current = () => sock === ws && hubReady() && inflight.get(cmd.id) === controller;
  let reply: { key: CryptoKey; requestIv: string } | undefined;
  try {
    const access = cmd.device === undefined ? undefined : await deviceSession().authorize(cmd.device, mode);
    const args = access ? await openDeviceRequest(cmd, access.key, cfg.id, deviceSession()) :
      await decodePayload(cmd.args).catch(e => { throw new AgentError('BAD_REQUEST', e.message); });
    if (access && isSealed(cmd.args)) reply = { key: access.key, requestIv: cmd.args.enc.iv };
    if (!current() || controller.signal.aborted) return;
    const data = await handleOp({ ...cmd, args }, {
      mode: access?.mode ?? mode, metrics, ptys, logs, watchers, signal: controller.signal,
      authenticatedDeviceId: reply ? cmd.device?.id : undefined,
    });
    // Settings can change while a Codex request runs. Never return a
    // plaintext transcript if encryption was switched off during the request.
    if (op === 'ai.codexDictation' && !e2eEnabled()) throw new AgentError('MODE_DENIED', 'Codex 听写需要端到端加密。');
    if (op === 'ai.setModel' && !e2eEnabled()) throw new AgentError('MODE_DENIED', '修改模型需要端到端加密。');
    if (op === 'ai.codexRateLimits' && (!reply || !e2eEnabled())) {
      throw new AgentError('MODE_DENIED', '查询 Codex 额度需要已配对设备的加密连接。');
    }
    if (op === 'ai.shareAttachments' && (!reply || !e2eEnabled())) {
      throw new AgentError('MODE_DENIED', '查看可分享附件需要已配对设备的加密连接。');
    }
    if ((op === 'ai.codexApprovalAlerts' || op === 'ai.setCodexApproval') && !e2eEnabled()) {
      throw new AgentError('MODE_DENIED', 'Codex 审批同步需要端到端加密。');
    }
    if (opNeedsWrite(op)) logs.push('info', `op ${op} ok (${Date.now() - started}ms)`);
    else logs.push('debug', `op ${op} ok (${Date.now() - started}ms)`);
    if (current()) {
      const gzip = (op === 'ai.session' || op === 'ai.sessions') && args?.acceptEncoding === AI_PAGE_ENCODING;
      const toolOutputRefs = op === 'ai.session' && args?.acceptToolOutput === AI_TOOL_OUTPUT_ENCODING;
      const payload = gzip || toolOutputRefs ? await packAiPage(data, { gzip, toolOutputRefs }) : data;
      if (!current()) return;
      const encoded = reply ? await seal(reply.key, { kind: 'result', requestIv: reply.requestIv, data: payload })
        : await encodePayload(payload);
      const frame: ResultFrame = { type: 'result', id: cmd.id, ok: true, data: encoded };
      if (current()) sock.send(JSON.stringify(frame));
    }
  } catch (e) {
    const err = toFleetError(e);
    console.error(`[agent] op ${op} failed: ${err.code}`);
    if (current()) {
      if (reply) {
        // Error messages can contain file paths, provider output or snippets.
        // The hub only needs the routing ID, even when the operation failed.
        const data = await seal(reply.key, { kind: 'result', requestIv: reply.requestIv, err });
        if (current()) sock.send(JSON.stringify({ type: 'result', id: cmd.id, ok: true, data } satisfies ResultFrame));
        return;
      }
      // `error` for v1 clients, structured `err` for v2 clients.
      const frame: ResultFrame = { type: 'result', id: cmd.id, ok: false, error: err.message, err };
      sock.send(JSON.stringify(frame));
    }
  } finally {
    if (inflight.get(cmd.id) === controller) inflight.delete(cmd.id);
  }
}

/* ------------------------------------------------------- local control API */

function hubReady(): boolean {
  return connected && !updatingEncryption && !shuttingDown && ws?.readyState === WebSocket.OPEN;
}

function currentConfig(): LocalConfig {
  return {
    id: cfg.id,
    hub: cfg.hub,
    token: cfg.token ? MASKED_TOKEN : '',
    hasToken: Boolean(cfg.token),
    room: cfg.room,
    name: cfg.name,
    tags: [...cfg.tags],
    mode,
    e2e: cfg.e2e ?? '',
    hasE2e: Boolean(cfg.e2e),
  };
}

const localRuntime: LocalApiRuntime = {
  status: (): LocalStatus => ({
    version: VERSION,
    updates: updates.status(),
    id: cfg.id,
    name: cfg.name,
    mode,
    hub: cfg.hub,
    room: cfg.room,
    configured: Boolean(cfg.token),
    connected: hubReady(),
    peers,
    caps,
  }),

  config: currentConfig,
  update: (request) => updates.request(request),
  devices: (request) => deviceSession().manage(request),
  connectionCode: () => hubReady() ? buildConnectionCode(cfg) : null,

  applyConfig: async (patch): Promise<LocalConfig> => {
    // Derive the new key first. Only publish the updated configuration and
    // invalidate the previous socket together, with no await between them.
    if (updatingEncryption) throw new AgentError('BUSY', 'Connection settings are changing', true);
    const keepToken = !patch.token || isMaskedToken(patch.token);
    const switching = patch.hub && !sameHubAddress(patch.hub, cfg.hub);
    if (switching && cfg.token && keepToken)
      throw new AgentError('BAD_REQUEST', '切换服务器时，请提供新服务器的令牌或桌面连接码。');
    if (switching && cfg.e2e && patch.e2e === undefined)
      throw new AgentError('BAD_REQUEST', '切换服务器时，请明确配置新服务器的端到端密钥或使用桌面连接码。');
    const next = { ...cfg, mode, ...patch, token: keepToken ? cfg.token : patch.token! };
    if (switching && !patch.mode) next.mode = 'plan';
    if (!next.e2e) next.e2e = undefined;
    updatingEncryption = true;
    try {
      const install = patch.e2e !== undefined ? await prepareE2e(next.e2e) : undefined;
      if (!saveStoredConfig(next)) throw new AgentError('INTERNAL', 'Could not persist connection settings');
      install?.();
      Object.assign(cfg, next);
      info.name = cfg.name;
      info.tags = [...cfg.tags];
      info.mode = mode = cfg.mode;
      if (cfg.e2e) caps.e2e = 1;
      else delete caps.e2e;
    } finally {
      updatingEncryption = false;
    }
    reconnectNow('config changed via local control API');
    return currentConfig();
  },

  setMode: async (next): Promise<void> => {
    if (updatingEncryption) throw new AgentError('BUSY', 'Connection settings are changing', true);
    if (!isAgentMode(next)) throw new AgentError('BAD_REQUEST', 'mode must be plan|edit|bypass');
    if (mode === next) return;
    if (!saveStoredConfig({ mode: next })) throw new AgentError('INTERNAL', 'Could not persist permission settings');
    cfg.mode = mode = next;
    info.mode = next;
    console.log(`[agent] mode -> ${next} (local control API)`);
    // The hub caches AgentInfo from the hello frame; reconnect so peers see the
    // new mode. Streams are re-established by the hub after the reconnect.
    reconnectNow('mode changed');
  },

  metrics: () => metrics.sample(),
};

/* ---------------------------------------------------------------- lifecycle */

function shutdown(reason: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  updates.stop();
  console.log(`[agent] ${reason} - shutting down`);
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  closeConnectionState();
  // Kill any provider child (ai.send / ai.queue dispatch) before the process exits.
  aiRegistry.disposeAll();
  ptys.disposeAll();
  watchers.disposeAll();
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  const finish = (): void => process.exit(0);
  if (localApi) localApi.close().then(finish, finish);
  else setTimeout(finish, 50).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => {
  // Last line of defence: a bad shell/scope/etc. must never take the daemon down.
  console.error('[agent] uncaught exception:', e);
});
process.on('unhandledRejection', (e) => {
  console.error('[agent] unhandled rejection:', e);
});

console.log(`[agent] aiomne-agent ${VERSION} starting (id ${cfg.id.slice(0, 8)}) mode=${mode} caps=${Object.keys(caps).length}`);

async function bootstrap(ready: () => void): Promise<void> {
  // Task Scheduler may stop just the hidden launcher. Its direct child must
  // release the desktop port too. Standalone CLI agents have no such owner.
  const managed = process.platform === 'win32' && process.env.AIOMNE_TASK_LAUNCHER === '1';
  delete process.env.AIOMNE_TASK_LAUNCHER;
  if (managed) {
    const launcher = process.ppid;
    setInterval(() => {
      try {
        process.kill(launcher, 0); // existence probe, no signal
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') shutdown('task launcher exited');
      }
    }, 1000).unref();
  }
  if (cfg.e2e) {
    updatingEncryption = true;
    try {
      await initE2e(cfg.e2e);
    } finally {
      updatingEncryption = false;
    }
    caps.e2e = 1;
    console.log('[agent] end-to-end encryption enabled — the hub only sees ciphertext');
  }
  // Only the owner of the desktop API may advertise this identity to the Hub.
  // Allow a stopped task's previous child a moment to observe launcher exit.
  for (let attempt = 0; !shuttingDown; attempt++) {
    try {
      localApi = await startLocalApi(localRuntime, { port: LOCAL_API_PORT });
      break;
    } catch (err) {
      if (!managed || !(err instanceof AgentError) || err.code !== 'BUSY' || attempt >= 6) throw err;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  if (!localApi || shuttingDown) return;
  ready();
  updates.start();
  console.log(`[agent] local control API on http://${localApi.host}:${localApi.port} (token file ${localApi.tokenFile})`);
  startMacMenu();
  await connect();
}

export function start(ready: () => void, busy?: () => void): void {
  void bootstrap(ready).catch((err: unknown) => {
    if (err instanceof AgentError && err.code === 'BUSY') busy?.();
    die(`startup failed: ${toFleetError(err).message}`);
  });
}

export { VERSION };
