/**
 * @aiomne/protocol — the wire contract between the hub, agents and any UI.
 *
 * v2 (this file) = v1 + capability negotiation + subscriptions + structured
 * errors. Everything a custom UI needs is here; docs/PROTOCOL.md is the prose
 * version. Keep it dependency-free (browser, Node agent, tests).
 *
 * The normalized AI-session data model lives in ./ai.ts and is re-exported
 * here, so `@aiomne/protocol` stays a single import for clients and agents.
 */

import type {
  AiApproveArgs,
  AiCodexApprovalAlert,
  AiSetCodexApprovalArgs,
  AiSetCodexApprovalData,
  AiAnswerArgs,
  AiAnswerData,
  AiApproveData,
  AiCancelQueuedArgs,
  AiCancelQueuedData,
  AiDeleteArgs,
  AiDeleteData,
  AiExportArgs,
  AiExportData,
  AiForkArgs,
  AiForkData,
  AiInterruptArgs,
  AiInterruptData,
  AiMetaArgs,
  AiMetaData,
  AiModelsData,
  AiSetModelArgs,
  AiSetModelData,
  AiNewArgs,
  AiNewData,
  AiProviderId,
  AiQueueArgs,
  AiQueueData,
  AiUpdateQueueArgs,
  AiUpdateQueueData,
  AiSearchArgs,
  AiSearchData,
  AiSendArgs,
  AiSendData,
  AiSessionArgs,
  AiSessionDetail,
  AiSessionsArgs,
  AiSessionsData,
  AiShareAttachmentsData,
  AiProviderListData,
  AiSteerArgs,
  AiSteerData,
  AiUsageArgs,
  AiUsageData,
  AiRateLimitSnapshot,
} from './ai.js';

export * from './ai.js';

export const PROTOCOL_VERSION = 2;

/* ------------------------------------------------------------------ frames */

export type ClientFrame =
  | HelloAgentFrame
  | HelloUiFrame
  | CmdFrame
  | SubFrame
  | UnsubFrame
  | CancelFrame
  | ResultFrame
  // agent → hub
  | SubOkFrame
  | EventFrame
  | GapFrame
  | PingFrame;

export type ServerFrame =
  | HelloOkFrame
  | PeersFrame
  | CmdFrame
  // hub → agent
  | SubFrame
  | UnsubFrame
  | CancelFrame
  | ResultFrame
  | SubOkFrame
  | EventFrame
  | GapFrame
  | ErrorFrame
  | PongFrame;

export interface HelloAgentFrame {
  type: 'hello';
  role: 'agent';
  room: string;
  token: string;
  agent: AgentInfo;
}

export interface HelloUiFrame {
  type: 'hello';
  role: 'ui';
  room: string;
  token: string;
  /** Optional label for hub logs ("my laptop", "phone", …). */
  client?: string;
}

export interface HelloOkFrame {
  type: 'hello_ok';
  protocolVersion: number;
  /** This connection's id (agent id, or a generated UI id). */
  self: string;
  /** Agents currently online in the room. */
  peers: AgentInfo[];
}

export interface PeersFrame {
  type: 'peers';
  peers: AgentInfo[];
}

/** Opaque wire format, usable on the Hub without a browser crypto runtime. */
export interface EncEnvelope {
  v: number;
  iv: string;
  ct: string;
}
export interface Sealed {
  enc: EncEnvelope;
}

/** Set only by the hub, never forwarded from user input. Agents verify the
 * sealed grant with the room key before opening a device's payload. */
export interface DeviceGrant {
  id: string;
  mode: AgentMode;
  grant: Sealed;
}

/** Request from a UI to an agent (or `to: "hub"` for hub-local ops). */
export interface CmdFrame {
  type: 'cmd';
  device?: DeviceGrant;
  /** Unique per UI; echoed back in the matching result. */
  id: string;
  to: string;
  op: string;
  args?: Record<string, unknown>;
}

/** Subscribe to a stream (`topic`) produced by an agent. */
export interface SubFrame {
  type: 'sub';
  device?: DeviceGrant;
  /** UI-chosen id; the hub replaces it with a routing id in `sub_ok`. */
  id: string;
  to: string;
  topic: string;
  args?: Record<string, unknown>;
  /** Replay from this sequence number (inclusive) when the hub has it buffered. */
  since?: number;
}

export interface UnsubFrame {
  type: 'unsub';
  /** Subscription id returned by `sub_ok`. */
  subId: string;
}

/** Stop an in-flight request (best effort; the agent may already be done). */
export interface CancelFrame {
  type: 'cancel';
  /** The UI request id to cancel. */
  id: string;
}

export interface ResultFrame {
  type: 'result';
  id: string;
  ok: boolean;
  data?: unknown;
  /** Present when `ok` is false. */
  error?: string;
  err?: FleetError;
}

export interface SubOkFrame {
  type: 'sub_ok';
  /** The UI's original id. */
  id: string;
  /** Routing id to use in `unsub`; also the `subId` in every event. */
  subId: string;
  /** Sequence number of the next event (so a UI can detect gaps). */
  seq: number;
}

export interface EventFrame {
  type: 'event';
  subId: string;
  topic: string;
  seq: number;
  data: unknown;
}

/** Emitted when the hub had to drop events (slow client) or lost the stream. */
export interface GapFrame {
  type: 'gap';
  subId: string;
  from: number;
  to: number;
}

export interface ErrorFrame {
  type: 'error';
  error: string;
  code?: ErrorCode;
}

export interface PingFrame {
  type: 'ping';
  at?: number;
}

export interface PongFrame {
  type: 'pong';
  at?: number;
}

/* ------------------------------------------------------------------ errors */

export type ErrorCode =
  | 'BAD_REQUEST'
  | 'UNKNOWN_OP'
  | 'UNKNOWN_AGENT'
  | 'UNKNOWN_TOPIC'
  | 'MODE_DENIED'
  | 'NOT_FOUND'
  | 'TIMEOUT'
  | 'BUSY'
  | 'UNSUPPORTED'
  | 'INTERNAL';

export interface FleetError {
  code: ErrorCode;
  message: string;
  /** Whether retrying the same call may succeed. */
  retriable?: boolean;
}

export function fleetError(code: ErrorCode, message: string, retriable = false): FleetError {
  return { code, message, retriable };
}

/* ------------------------------------------------------------------- agent */

/** Capability name → version. A UI must gate its panels on this map. */
export type Capabilities = Record<string, number>;

export interface AgentInfo {
  id: string;
  name: string;
  os: string;
  arch: string;
  tags: string[];
  version: string;
  /** e.g. { "metrics.stream": 1, "pty": 1, "fs.write": 1 } */
  caps: Capabilities;
  /** Unix ms. */
  connectedAt?: number;
  /** Fresh random identifier for the Agent connection, used to scope device writes. */
  deviceChannel?: string;
  mode?: AgentMode;
  /** Hub-computed: live connections sharing this machine's id. */
  connections?: number;
}

export type AgentMode = 'plan' | 'edit' | 'bypass';

export function effectiveMode(machine: AgentMode | undefined, device: AgentMode): AgentMode {
  if (!machine || machine === 'plan' || device === 'plan') return 'plan';
  return machine === 'bypass' && device === 'bypass' ? 'bypass' : 'edit';
}

/* --------------------------------------------------------------------- ops */

/** Ops answered by the hub itself (`to: "hub"`). */
export const HUB_OPS = ['hub.peers', 'hub.ping', 'hub.info'] as const;

export interface SysInfo {
  hostname: string;
  platform: string;
  arch: string;
  home: string;
  cwd: string;
  nodeVersion: string;
  uptimeSec: number;
  mode: AgentMode;
  cpuModel?: string;
  cpuCount?: number;
  memTotal?: number;
  osRelease?: string;
}

export interface MetricsSample {
  /** Unix ms. */
  ts: number;
  cpu: { usage: number; perCore: number[] };
  mem: { total: number; used: number; free: number; usage: number };
  swap?: { total: number; used: number };
  disks: { mount: string; total: number; used: number; usage: number }[];
  net: { rxBps: number; txBps: number };
  uptimeSec: number;
  load?: number[];
  battery?: { percent: number; charging: boolean } | null;
  tempC?: number | null;
}

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
  cpu: number;
  mem: number;
  /** Unix ms. */
  started: number;
  command: string;
  user?: string;
}

export interface ServiceInfo {
  name: string;
  /** Provider-specific state: running / stopped / unknown. */
  state: string;
  startup?: string;
  description?: string;
}

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

export interface SessionRef {
  provider: string;
  id: string;
  title: string;
  cwd: string;
  updated: number;
  resumable: boolean;
}

export interface ProviderStatus {
  provider: string;
  available: boolean;
  count: number;
  error?: string;
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  text: string;
  ts?: number;
}

export interface SearchHit {
  provider: string;
  id: string;
  title: string;
  cwd: string;
  /** Matching snippet with the query highlighted by [brackets]. */
  snippet: string;
  score: number;
}

/** Payload contracts, by op name. */
export interface OpMap {
  'sys.info': { args: Record<string, never>; data: SysInfo };

  exec: {
    args: { command: string; cwd?: string; timeoutMs?: number };
    data: { stdout: string; stderr: string; code: number | null; durationMs: number; timedOut: boolean };
  };

  'metrics.snapshot': { args: Record<string, never>; data: MetricsSample };

  'proc.list': { args: { sort?: 'cpu' | 'mem'; limit?: number }; data: { processes: ProcInfo[]; total: number } };
  'proc.kill': { args: { pid: number; force?: boolean }; data: { pid: number; killed: boolean } };

  'svc.list': { args: { filter?: string }; data: { services: ServiceInfo[] } };
  'svc.control': { args: { name: string; action: 'start' | 'stop' | 'restart' }; data: { name: string; state: string } };

  'fs.list': { args: { path: string }; data: { path: string; entries: DirEntry[] } };
  'fs.stat': { args: { path: string }; data: { path: string; size: number; isDir: boolean; isFile: boolean; mtimeMs: number; mode: number } };
  'fs.read': { args: { path: string; offset?: number; len?: number }; data: { path: string; data: string; size: number; eof: boolean } };
  'fs.write': { args: { path: string; content: string }; data: { path: string; bytes: number } };
  'fs.mkdir': { args: { path: string }; data: { path: string } };
  'fs.rm': { args: { path: string; recursive?: boolean }; data: { path: string; removed: boolean } };
  'fs.mv': { args: { from: string; to: string }; data: { from: string; to: string } };

  'sessions.list': { args: { providers?: string[]; limit?: number }; data: { sessions: SessionRef[]; providers: ProviderStatus[] } };
  'sessions.get': { args: { provider: string; id: string; limit?: number }; data: { messages: ChatMessage[]; truncated: boolean } };
  'sessions.search': { args: { q: string; providers?: string[]; limit?: number }; data: { hits: SearchHit[] } };

  /* ------------------------------------------------------------- ai sessions */
  /** Registered AI providers + their control capabilities. */
  'ai.providers': { args: Record<string, never>; data: AiProviderListData };
  /** Read the provider's model picker without opening a session or starting a turn. */
  'ai.models': { args: { provider: AiProviderId; id?: string }; data: AiModelsData };
  'ai.setModel': { args: AiSetModelArgs; data: AiSetModelData };
  /** Normalized session index across providers (title/cwd/stats/controls). */
  'ai.sessions': { args: AiSessionsArgs; data: AiSessionsData };
  /** One session: classified events, paged with a real offset/limit/kinds filter. */
  'ai.session': { args: AiSessionArgs; data: AiSessionDetail };
  /** Discover shareable attachments from a session over its owner's encrypted paired-device channel. */
  'ai.shareAttachments': { args: { provider: AiProviderId; id: string }; data: AiShareAttachmentsData };
  /** Start a brand-new provider session/thread (write op; capability `create`). */
  'ai.new': { args: AiNewArgs; data: AiNewData };
  /** Full-text search across normalized sessions (titles, cwd, event text). */
  'ai.search': { args: AiSearchArgs; data: AiSearchData };
  /** Rename / pin / archive / hide a session (write op; overlay + native rename). */
  'ai.meta': { args: AiMetaArgs; data: AiMetaData };
  /** Hide or delete a session (write op; file removal only with `deleteFiles`). */
  'ai.delete': { args: AiDeleteArgs; data: AiDeleteData };
  /** Fork a session into a new thread (write op; capability `fork`). */
  'ai.fork': { args: AiForkArgs; data: AiForkData };
  /** Export a transcript as markdown or JSONL. */
  'ai.export': { args: AiExportArgs; data: AiExportData };
  /** Aggregate token usage per provider. */
  'ai.usage': { args: AiUsageArgs; data: AiUsageData };
  /** Read only quota windows for the paired machine's current Codex login. */
  'ai.codexRateLimits': { args: { refresh?: boolean }; data: { limits: AiRateLimitSnapshot[] } };
  /** Codex dictation only, no conversation turn. Mono PCM16 LE, 16 kHz, up to 90 s. */
  'ai.codexDictation': { args: { pcmBase64: string }; data: { text: string } };
  'ai.connectCodexDesktop': { args: Record<string, never>; data: { connected: boolean; message: string } };
  'ai.setCodexApproval': { args: AiSetCodexApprovalArgs; data: AiSetCodexApprovalData };
  'ai.codexApprovalAlerts': { args: Record<string, never>; data: { alerts: AiCodexApprovalAlert[] } };
  /** Deliver a user message to a session (write op; dsh + codex in this phase). */
  'ai.send': { args: AiSendArgs; data: AiSendData };
  /** Enqueue a user message for a session's current/next run (write op). */
  'ai.queue': { args: AiQueueArgs; data: AiQueueData };
  'ai.resumeCodexQueue': {
    args: { id: string; queueId: string; queueVersion: string };
    data: { id: string; turnId: string };
  };
  'ai.updateQueue': { args: AiUpdateQueueArgs; data: AiUpdateQueueData };
  'ai.cancelQueued': { args: AiCancelQueuedArgs; data: AiCancelQueuedData };
  /** Steer the active turn of a session without ending it (write op). */
  'ai.steer': { args: AiSteerArgs; data: AiSteerData };
  /** Answer one pending provider approval request (write op). */
  'ai.approve': { args: AiApproveArgs; data: AiApproveData };
  'ai.answer': { args: AiAnswerArgs; data: AiAnswerData };
  /** Cancel the active run of a session (write op). */
  'ai.interrupt': { args: AiInterruptArgs; data: AiInterruptData };
}

export type OpName = keyof OpMap;

/* ---------------------------------------------------------------- topics */

/**
 * Stream topics an agent can serve (advertised via caps as the topic name):
 * - `metrics`  → MetricsSample every `intervalMs` (args: { intervalMs?: number })
 * - `logs`     → { level, msg, ts } lines
 * - `pty.<id>` → { data: string } chunks (base64) + { exit: number } at the end
 * - `watch.<id>` → { event: 'add'|'change'|'unlink', path } from fs.watch
 * - `ai.session` → newly appended `AiEvent`s for one session
 *   (args: { provider, id }; `since` = last event seq the client already has).
 */
export interface SubTopics {
  metrics: { args: { intervalMs?: number }; data: MetricsSample };
  logs: { args: Record<string, never>; data: { level: string; msg: string; ts: number } };
  'ai.session': { args: { provider: AiProviderId; id: string }; data: import('./ai.js').AiEvent };
}

export const DEFAULT_PORT = 8787;

/** Direct host controls require full access, including input to an existing terminal. */
export const FULL_ACCESS_OPS = [
  'exec',
  'proc.kill',
  'svc.control',
  'pty.create',
  'pty.write',
  'pty.resize',
  'pty.kill',
] as const;

export function opNeedsFullAccess(op: string): boolean {
  // Listing shells exposes their IDs and working directories, even though
  // the operation itself does not write to the terminal.
  return op === 'pty.list' || (FULL_ACCESS_OPS as readonly string[]).includes(op);
}

/** All writes are denied in plan. Edit permits only the file and AI operations. */
export const WRITE_OPS = [
  ...FULL_ACCESS_OPS,
  'fs.write',
  'fs.mkdir',
  'fs.rm',
  'fs.mv',
  // Sending a message to an AI starts a real provider run, so it is a write.
  'ai.send',
  // Sends audio to the signed-in Codex dictation service.
  'ai.codexDictation',
  'ai.connectCodexDesktop',
  'ai.setCodexApproval',
  'ai.setModel',
  // Creating a session spawns a provider run (and writes a transcript).
  'ai.new',
  // Session management mutates AIOmne metadata and/or provider transcripts.
  'ai.meta',
  'ai.delete',
  // Forking starts a provider thread from an existing one.
  'ai.fork',
  // Queueing a message mutates the provider's pending-input state; interrupting
  // kills a running provider process. Both are control writes (plan mode denies).
  'ai.queue',
  'ai.resumeCodexQueue',
  'ai.updateQueue',
  'ai.cancelQueued',
  'ai.interrupt',
  // Steering injects input into a running turn; approving releases a blocked
  // provider action (a command/patch). Both are control writes.
  'ai.steer',
  'ai.approve',
  'ai.answer',
] as const;

export function opNeedsWrite(op: string): boolean {
  return (WRITE_OPS as readonly string[]).includes(op);
}

/** Capability keys used by agents and UIs (version = 1 unless stated). */
export const CAPS = {
  sysInfo: 'sys.info',
  editRestricted: 'mode.editRestricted',
  exec: 'exec',
  fsRead: 'fs.read',
  fsWrite: 'fs.write',
  fsManage: 'fs.manage',
  sessions: 'sessions',
  sessionsSearch: 'sessions.search',
  /** Normalized AI-session data layer (ai.providers / ai.sessions / ai.session). */
  ai: 'ai',
  aiModels: 'ai.models',
  aiShareAttachments: 'ai.shareAttachments',
  aiSkipQuestion: 'ai.skipQuestion',
  aiSetModel: 'ai.setModel',
  /** `ai.session` event subscription (ai.watch). */
  aiWatch: 'ai.watch',
  /** Two-way control: `ai.new` / `ai.send` / `ai.queue` / `ai.steer` / `ai.approve` / `ai.interrupt` (capability-gated). */
  aiControl: 'ai.control',
  aiCreateProject: 'ai.createProject',
  aiCodexDictation: 'ai.codexDictation',
  aiCodexRateLimits: 'ai.codexRateLimits',
  aiCodexDesktopApprovals: 'ai.codexDesktopApprovals',
  aiCodexApprovalSettings: 'ai.codexApprovalSettings',
  metrics: 'metrics',
  metricsStream: 'metrics.stream',
  procs: 'proc',
  services: 'svc',
  pty: 'pty',
} as const;
