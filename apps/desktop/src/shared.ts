/**
 * Shared types for the AIOmne desktop client (main process, preload bridge and
 * renderer docs).
 *
 * These are deliberately local copies of the handful of `@aiomne/protocol`
 * shapes the desktop client needs. Importing `@aiomne/protocol` from the
 * Electron main process would drag TypeScript sources into the runtime bundle
 * (the package's `exports` points at `src/index.ts`), so the desktop app stays
 * self-contained instead. Keep in sync with `packages/protocol/src/index.ts`
 * and `docs/PROTOCOL.md` §6 when the local control API changes.
 */

/** Permission level of the local agent; mirrors `AgentMode` in the protocol. */
export type AgentMode = 'plan' | 'edit' | 'bypass';

export const AGENT_MODES: readonly AgentMode[] = ['plan', 'edit', 'bypass'] as const;

export function isAgentMode(value: unknown): value is AgentMode {
  return value === 'plan' || value === 'edit' || value === 'bypass';
}

export type DesktopLocale = 'en' | 'zh-CN' | 'zh-TW';
export type LanguagePreference = 'system' | DesktopLocale;
export interface DesktopLanguage {
  preference: LanguagePreference;
  locale: DesktopLocale;
}

export type UpdateRequest = { enabled: boolean } | { check: true };
export type DeviceRequest =
  | { action: 'enableEncryption'; hub: string; room: string }
  | { action: 'list' }
  | { action: 'create'; name: string; mode: AgentMode; webUrl?: string }
  | { action: 'update'; id: string; mode: AgentMode }
  | { action: 'revoke'; id: string };
export interface DeviceList {
  devices: Array<{
    id: string; name: string; mode: AgentMode; createdAt: number;
    expiresAt?: number; pairedAt?: number; online: boolean;
  }>;
  /** Only returned once, during creation. Never include these in a state push or log. */
  url?: string;
  qr?: string;
  expiresAt?: number;
}
export interface ClientUpdates {
  enabled: boolean;
  state: 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'failed' | 'unsupported';
  version?: string;
  checkedAt?: number;
}

/**
 * `GET /status` of the agent's localhost control API
 * (`docs/PROTOCOL.md` §6), plus tolerant defaults so a slightly different
 * agent build cannot crash the UI.
 */
export interface AgentStatus {
  /** Stable machine id reported by the agent. */
  id: string;
  name: string;
  hub: string;
  room: string;
  mode: AgentMode;
  /** True only when the running agent enforces the narrower Edit permissions. */
  editRestricted: boolean;
  encrypted: boolean;
  /** Native desktop invitation support and whether this computer joined by invitation. */
  canInvite: boolean;
  joined: boolean;
  connected: boolean;
  version?: string;
  /** Absent on agents that predate local client updates. */
  updates?: ClientUpdates;
  /** False while waiting for initial setup. Older agents omit this field. */
  configured?: boolean;
}

/** `GET /config` — the token is masked (write-only) in the response. */
export interface AgentConfig {
  hub: string;
  room: string;
  hasToken?: boolean;
  name: string;
  tags: string[];
  mode: AgentMode;
  /**
   * Administrators can edit the room key. Invited computers never expose
   * a key to the renderer, even when end-to-end encryption is enabled.
   */
  e2e: string;
  /** Whether the agent has end-to-end encryption enabled. */
  hasE2e: boolean;
}

/** `POST /config` body. `token` is only sent when the user typed a new one. */
export interface ConfigUpdate {
  hub?: string;
  room?: string;
  name?: string;
  tags?: string[];
  mode?: AgentMode;
  token?: string;
  /** Set the E2E secret; send '' to disable E2E. Minimum 8 chars unless empty. */
  e2e?: string;
  /** Ask the agent to mint + persist a fresh 32-byte hex secret in `e2e`. */
  generateE2e?: boolean;
}

/** Subset of the protocol `MetricsSample` used by the Overview page. */
export interface MetricsSample {
  /** Unix ms. */
  ts: number;
  cpu: { usage: number; perCore?: number[] };
  mem: { total: number; used: number; free?: number; usage: number };
  swap?: { total: number; used: number };
  disks?: { mount: string; total: number; used: number; usage: number }[];
  net?: { rxBps: number; txBps: number };
  uptimeSec?: number;
  load?: number[];
  battery?: { percent: number; charging: boolean } | null;
  tempC?: number | null;
}

/** Where the desktop client thinks the local agent is. */
export type LocalPhase =
  | 'connecting'
  | 'connected'
  | 'not_installed'
  | 'not_running'
  | 'unauthorized'
  | 'error';

export interface AutostartState {
  /** Whether the OS will launch AIOmne at login. */
  enabled: boolean;
  /** Registering the bare Electron.app on macOS would omit the project path. */
  supported: boolean;
  detail?: string;
}

export interface LogEntry {
  /** Unix ms. */
  ts: number;
  level: 'info' | 'warn' | 'error';
  source: 'app' | 'agent';
  msg: string;
}

/** Snapshot pushed to the renderer (and rendered in the tray tooltip). */
export interface LocalState {
  phase: LocalPhase;
  /** Local-only "pause reporting" flag set from the tray / settings page. */
  paused: boolean;
  tokenFile: string;
  /** Port from the token file, when it could be read. */
  port: number | null;
  /** Human readable reason for a non-connected phase. */
  error?: string;
  status: AgentStatus | null;
  autostart: AutostartState;
  appVersion: string;
  electronVersion: string;
  nodeVersion: string;
  platform: string;
  arch: string;
}

export interface ApiError {
  /** `not_installed` | `not_running` | `unauthorized` | `token_invalid` | `timeout` | `http` | `invalid` | `agent` */
  kind: string;
  message: string;
}

export type ApiResult<T> = ({ ok: true } & T) | { ok: false; error: ApiError };

export interface GetStateResult {
  ok: true;
  state: LocalState;
}

export type GetStatusResult = ApiResult<{ status: AgentStatus | null }>;
export type UpdateResult = ApiResult<{ updates: ClientUpdates }>;
export type GetConfigResult = ApiResult<{ config: AgentConfig | null }>;
export type SaveConfigResult = ApiResult<{ config: AgentConfig | null; modeApplied: boolean }>;
export type SetModeResult = ApiResult<{ mode: AgentMode }>;
export type GetMetricsResult = { ok: true; paused: boolean; at: number; sample: MetricsSample | null } | { ok: false; error: ApiError };
export interface GetLogsResult {
  ok: true;
  logs: LogEntry[];
}
export type SetPauseResult = ApiResult<{ paused: boolean }>;
export type SetAutostartResult = ApiResult<AutostartState>;
/** Copy a value (e.g. the E2E secret) to the OS clipboard from the main process. */
export type CopyTextResult = ApiResult<{ bytes: number }>;
export type CopyConnectionCodeResult =
  | { ok: true }
  | { ok: false; error: { kind: 'offline' | 'unsupported' | 'clipboard' | 'unavailable' } };

/**
 * The complete, deliberately narrow surface exposed on `window.aiomne` by
 * `src/preload.ts`. There is no `ipcRenderer`/`require`/Node access in the
 * renderer.
 */
export interface AIOmneApi {
  desktopUpdate(): Promise<{ payload: string; signature: string } | null>;
  getLanguage(): Promise<DesktopLanguage>;
  setLanguage(preference: LanguagePreference): Promise<DesktopLanguage>;
  getState(): Promise<GetStateResult>;
  getStatus(): Promise<GetStatusResult>;
  updateClient(request: UpdateRequest): Promise<UpdateResult>;
  manageDevices(request: DeviceRequest): Promise<ApiResult<DeviceList>>;
  getConfig(): Promise<GetConfigResult>;
  saveConfig(cfg: ConfigUpdate): Promise<SaveConfigResult>;
  setMode(mode: AgentMode): Promise<SetModeResult>;
  getMetrics(): Promise<GetMetricsResult>;
  getLogs(): Promise<GetLogsResult>;
  setPause(paused: boolean): Promise<SetPauseResult>;
  restart(): Promise<{ ok: true }>;
  setAutostart(on: boolean): Promise<SetAutostartResult>;
  getAutostart(): Promise<SetAutostartResult>;
  /** Write text to the OS clipboard (main process, works while the window is focused). */
  copyText(text: string): Promise<CopyTextResult>;
  /** Copy directly from the authenticated local Agent without returning credentials. */
  copyConnectionCode(): Promise<CopyConnectionCodeResult>;
  /** Subscribe to main-process state pushes; returns an unsubscribe function. */
  onState(cb: (state: LocalState) => void): () => void;
}

/** Product identity, used for the window/document title and app user model id. */
export const APP_NAME = 'AIOmne';
export const APP_ID = 'com.aiomne.desktop';
export const WINDOW_TITLE = 'AIOmne';

/** Bounded local log ring; the current local API has no log buffer endpoint. */
export const LOG_RING_SIZE = 100;

/** Fixed default from `docs/PROTOCOL.md` §6; the token file may override it. */
export const DEFAULT_LOCAL_PORT = 8791;
