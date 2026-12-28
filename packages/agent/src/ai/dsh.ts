// dsh provider adapter.
//
// Data: `~/.dsh/sessions/<workspace>/<session-dir>/session.v4.jsonl.zstd`
// (zstd, multi-frame, append-only) with a projection cache at
// `~/.dsh/storages/session_projcache/sessions/<id>.json` that carries the
// authoritative title / turn+step counts / token totals / permission + inbox
// state that the desktop app itself renders.
//
// Event taxonomy (each JSON event has `type` [+ `seq`/`time`/`data`]):
//   session                 -> session.meta   (header: id/cwd/agentPreset/depth/origin)
//   session/title           -> session.meta   (title text)
//   request/header|context  -> session.meta   (provider/model/contextWindow)
//   model/selection         -> session.meta
//   agent-preset/selected   -> session.meta
//   working-directory/change-> session.meta   (cwd)
//   turn/start|turn/end     -> turn.start / turn.end
//   step/start|step/end     -> step.start / step.end
//   assistant/message       -> message.assistant, or reasoning when the record
//                              carries only a reasoning summary (tool calls are
//                              logged on their own tool/call lines)
//   user/message            -> message.user for prompts, message.system for injected context
//   system/message          -> message.system
//   developer/message       -> message.developer
//   tool/call|tool/result   -> tool.call / tool.result / tool.error
//   agent/inbox/spliced     -> queue.enqueue (target next-turn) / steer (next-step, steer)
//   job/registered|job/settled -> job.registered / job.settled
//   subagent/catalog        -> subagent.catalog
//   subagent/descriptor     -> subagent.start   (child session's own descriptor)
//   team/task               -> subagent.progress (task board: status/owner extracted)
//   permission/preset       -> permission.preset
//   sandbox/mode            -> sandbox.mode
//   approval/policy|asked|decided -> approval.policy
//   goal/change             -> goal.change
//   compaction/prune|start|summary|end -> compaction
//   workspace/changes       -> workspace.changes
//   everything else         -> raw (original object preserved)
//
// Control (phase 2):
//   ai.send      -> `dsh --profile headless --session-id <id> --json -` (task on stdin)
//   ai.queue     -> in-process per-session FIFO while a AIOmne-driven headless
//                   run is active; each entry is dispatched as the next headless
//                   run after the previous one exits (dsh has no queue CLI)
//   ai.interrupt -> kill the active headless child (whole process tree)
// Live run events (stdout JSON) are forwarded to `ai.session` watchers with
// synthetic live seqs from ./control.ts, which never collide with transcript seqs.
import childProcess, { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { dshModelRoute } from '@aiomne/protocol';
import type {
  AiApproveArgs,
  AiApproveData,
  AiAttachment,
  AiEvent,
  AiInterruptArgs,
  AiInterruptData,
  AiLastTurnStatus,
  AiModelOption,
  AiNewArgs,
  AiNewData,
  AiPendingApproval,
  AiProviderCapabilities,
  AiProviderDescriptor,
  AiQueueArgs,
  AiQueueData,
  AiQueuedItem,
  AiUpdateQueueArgs,
  AiUpdateQueueData,
  AiSendArgs,
  AiSendData,
  AiSetModelArgs,
  AiSetModelData,
  AiSessionDetail,
  AiSessionStats,
  AiSessionSummary,
  AiSteerArgs,
  AiSteerData,
  AiSubagentNode,
  AiUsage,
} from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { applyQueueChange, planQueueChange, queueChanged, queueGroupItems } from './queue-edit.js';
import { mapLimit } from '../util.js';
import type { AiFollowHandle, AiFollowHooks, AiLiveEmit, AiNewEmit, AiProviderAdapter, AiSessionQuery } from './types.js';
import { aiControl, nextLiveSeq, spawnCli, type PendingMessage } from './control.js';
import { SummaryCache } from './summary-cache.js';
import { combineModels, LocalUsageCache, type LocalSessionUsage, type UsageCalls } from './local-model-usage.js';
import { decodeFrames, decompressFrame, scanZstdFrames } from './zstd-frames.js';
import { DshAcpControl, acpUpdateEvents } from './dsh-acp.js';
import {
  HOME,
  addUsage,
  asArray,
  asRecord,
  cleanText,
  compactControl,
  exists,
  firstLine,
  makeTool,
  parseJsonLine,
  readHeadBytes,
  sessionStatus,
  statOrNull,
  str,
  timeOf,
  walkFiles,
  zstdText,
} from './util.js';

const PROVIDER = 'dsh';
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const SESSIONS_ROOT = path.join(DSH_HOME, 'sessions');
const PROJCACHE_ROOT = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions');
const FOLLOW_POLL_MS = 700;
const SEND_LINE_MAX = 4 * 1024 * 1024;

/* ---------------------------------------------------------------- runtime */

export interface DshCli {
  kind: 'electron' | 'cmd';
  /** Electron executable (kind=electron). */
  exe?: string;
  /** cli.js entry inside app.asar (kind=electron). */
  cli?: string;
  /** dsh.cmd launcher (kind=cmd). */
  cmd?: string;
  via: string;
}

/* ---------------------------------------------------- DSH CLI resolution */

/** File check that tolerates ACLs / asar-virtual paths (never throws). */
function isFileSync(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Install dirs implied by the agent's own environment (DSH_* present). */
function envInstallRoots(): string[] {
  const roots: string[] = [];
  const local = process.env.LOCALAPPDATA;
  if (local) roots.push(path.join(local, 'Programs', 'deepseekharness'), path.join(local, 'deepseekharness'));
  for (const key of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const value = process.env[key];
    if (value) roots.push(path.join(value, 'deepseekharness'));
  }
  // The agent may be launched from an installation on another drive; derive the
  // install root from the harness's own env (`DSH_INSTALL_DIR` points at
  // `<root>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`).
  const installDir = process.env.DSH_INSTALL_DIR;
  if (installDir) {
    const marker = `${path.sep}resources${path.sep}`;
    const at = installDir.indexOf(marker);
    if (at > 0) roots.push(installDir.slice(0, at));
    else roots.push(path.dirname(path.dirname(path.dirname(path.dirname(path.dirname(installDir))))));
  }
  return roots;
}

/**
 * Common install locations probed with no DSH_* environment at all: the default
 * Windows installer targets (environment-derived, plus C:) and the drives the
 * desktop app is commonly installed on (D:/E:/F:). Other installs use the bounded
 * registry lookup that runs after this list.
 */
function commonInstallRoots(): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const push = (root: string): void => {
    if (!root) return;
    const key = root.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(root);
  };
  for (const root of envInstallRoots()) push(root);
  const local = process.env.LOCALAPPDATA;
  if (local) push(path.join(local, 'Programs', 'deepseekharness'));
  const home = process.env.USERPROFILE;
  if (home) push(path.join(home, 'deepseekharness'));
  if (process.platform === 'win32') {
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      push(`${drive}\\Program Files\\deepseekharness`);
      push(`${drive}\\Program Files (x86)\\deepseekharness`);
      push(`${drive}\\deepseekharness`);
    }
  }
  return roots;
}

// Keep a single search order for synchronous command-line diagnostics and the
// asynchronous Agent. A file probe returns the path or '', a command its stdout.
interface DshLookup { tool: string; args: string[]; timeout: number }
type DshSearch<T = DshCli | null> = Generator<string | DshLookup, T, string>;

/** Best launcher for one install root (Electron host entry preferred if reachable). */
function* cliFromInstallRoot(root: string, via: string): DshSearch {
  const cmd = launcherIn(root);
  if (!(yield cmd)) return null;
  const exe = path.join(root, 'DeepSeek Harness.exe');
  const cli = path.join(root, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  // A plain Node agent cannot stat inside app.asar; only use the Electron entry
  // when it really resolves (an Electron-hosted agent can).
  if (process.platform === 'win32' && (yield exe) && (yield cli)) {
    return { kind: 'electron', exe, cli, cmd, via };
  }
  return { kind: 'cmd', cmd, via };
}

/**
 * Turn an explicit env path into a control channel. A desktop-app executable
 * (`DeepSeek Harness.exe`) is resolved through its install root so the shipped
 * `dsh.cmd` launcher is used; anything else is treated as the launcher itself.
 */
function* cliFromFile(file: string, via: string): DshSearch {
  if (!file || !(yield file)) return null;
  const base = path.basename(file).toLowerCase();
  if (base.endsWith('.exe') && !base.startsWith('dsh')) {
    return yield* cliFromInstallRoot(path.dirname(file), via);
  }
  return { kind: 'cmd', cmd: file, via };
}

/** The shipped launcher inside one install root, by convention. */
function launcherIn(root: string): string {
  return path.join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
}

/** `dsh` on PATH; `where dsh` / `which dsh` as a fallback for shell-resolved names. */
function* findDshOnPath(): DshSearch<string | null> {
  const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh.bat', 'dsh'] : ['dsh'];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (yield candidate) return candidate;
    }
  }
  const tool = process.platform === 'win32' ? 'where.exe' : 'which';
  const out = yield { tool, args: ['dsh'], timeout: 3000 };
  for (const line of out.split(/\r?\n/)) {
    const candidate = line.trim();
    if (candidate && (yield candidate)) return candidate;
  }
  return null;
}

/**
 * Bounded registry lookup for the DeepSeek Harness install dir. NSIS/MSI
 * installers record `InstallLocation` (or a `DisplayIcon`/`UninstallString`
 * executable) under the per-user or machine uninstall keys; one `reg.exe`
 * query finds it even when the app lives on an unusual drive/path.
 */
function* dshFromRegistry(): DshSearch {
  if (process.platform !== 'win32') return null;
  const bases = [
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  for (const base of bases) {
    const out = yield { tool: 'reg.exe', args: ['query', base, '/s', '/f', 'deepseekharness', '/t', 'REG_SZ'], timeout: 4000 };
    for (const line of out.split(/\r?\n/)) {
      const match = /^\s*(InstallLocation|DisplayIcon|UninstallString)\s+REG_SZ\s+(.+)$/i.exec(line);
      if (!match) continue;
      const raw = (match[2] ?? '').trim();
      const exe = (/^"(.*?)"/.exec(raw)?.[1] ?? raw.split(',')[0] ?? '').trim();
      if (!exe) continue;
      const root = /\.[a-z0-9]{2,4}$/i.test(exe) ? path.dirname(exe) : exe;
      const cli = yield* cliFromInstallRoot(root, `registry (${base.split('\\')[0]})`);
      if (cli) return cli;
    }
  }
  return null;
}

/**
 * Locate the DSH CLI used for control (`ai.send` / `ai.queue` dispatch).
 *
 * Order (must work for a scheduled-task agent whose environment has no DSH_*
 * variables at all):
 *   1. explicit `AIOMNE_DSH_BIN` (authoritative override; also scopes control
 *      away in tests/read-only setups),
 *   2. legacy DSH_* discovery: `DSH_CLI` → `DSH_NODE_EXECUTABLE` →
 *      `DSH_INSTALL_DIR` → `$DSH_HOME/runtime/cli/bin/dsh.cmd`,
 *   3. `dsh` on PATH (plain scan, then `where dsh` / `which dsh`),
 *   4. common install locations (`%ProgramFiles%\deepseekharness`,
 *      `%LOCALAPPDATA%\Programs\deepseekharness`, C:/D:/E:/F: variants), then a
 *      bounded uninstall-registry lookup for the `InstallLocation`.
 *
 * The Electron host entry (`DeepSeek Harness.exe` + asar cli.js) is only used
 * when it is actually reachable; otherwise the shipped `dsh.cmd` is used.
 * Callers that need caching use `DshCliResolver` (below).
 */
function* searchDshCli(explicitOnly = false): DshSearch {
  // 1) explicit override
  const override = process.env.AIOMNE_DSH_BIN?.trim();
  if (override) return yield* cliFromFile(override, 'AIOMNE_DSH_BIN');

  // 2) legacy explicit + DSH_* based discovery (kept for the desktop-hosted agent)
  const explicit = process.env.DSH_CLI?.trim();
  if (explicit) {
    const cli = yield* cliFromFile(explicit, 'DSH_CLI');
    if (cli) return cli;
  }
  const nodeExe = process.env.DSH_NODE_EXECUTABLE;
  if (nodeExe) {
    const cli = yield* cliFromFile(nodeExe, `DSH_NODE_EXECUTABLE (${path.basename(nodeExe)})`);
    if (cli) return cli;
  }
  const installDir = process.env.DSH_INSTALL_DIR;
  if (installDir) {
    const marker = `${path.sep}resources${path.sep}`;
    const at = installDir.indexOf(marker);
    const root =
      at > 0 ? installDir.slice(0, at) : path.dirname(path.dirname(path.dirname(path.dirname(path.dirname(installDir)))));
    const cli = yield* cliFromInstallRoot(root, 'DSH_INSTALL_DIR');
    if (cli) return cli;
  }
  if (explicitOnly) return null;
  const homeLauncher = launcherIn(DSH_HOME);
  if (yield homeLauncher) return { kind: 'cmd', cmd: homeLauncher, via: 'DSH_HOME runtime' };

  // 3) PATH / `where dsh`
  const onPath = yield* findDshOnPath();
  if (onPath) {
    const cli = yield* cliFromFile(onPath, 'PATH');
    if (cli) return cli;
  }

  // 4) common install locations, then bounded registry lookup
  for (const root of commonInstallRoots()) {
    const cli = yield* cliFromInstallRoot(root, root);
    if (cli) return cli;
  }
  return yield* dshFromRegistry();
}

/** Standalone diagnostics retain the legacy synchronous interface. */
export function resolveDshCli(): DshCli | null {
  const search = searchDshCli();
  let step = search.next();
  while (!step.done) {
    const probe = step.value;
    let result = '';
    if (typeof probe === 'string') result = isFileSync(probe) ? probe : '';
    else {
      try {
        result = childProcess.execFileSync(probe.tool, probe.args, {
          encoding: 'utf8', windowsHide: true, timeout: probe.timeout, stdio: ['ignore', 'pipe', 'ignore'],
        });
      } catch (e) {
        const stdout = (e as { stdout?: unknown }).stdout;
        if (probe.tool === 'reg.exe' && typeof stdout === 'string') result = stdout;
      }
    }
    step = search.next(result);
  }
  return step.value;
}

function runDshLookup({ tool, args, timeout }: DshLookup): Promise<string> {
  return new Promise(resolve => {
    try {
      childProcess.execFile(tool, args, { encoding: 'utf8', windowsHide: true, timeout }, (error, out) => {
        // reg.exe can return a non-zero exit code with useful matches.
        resolve(!error || (tool === 'reg.exe' && error.code === 1) ? out : '');
      });
    } catch {
      resolve('');
    }
  });
}

async function discoverDshCli(): Promise<DshCli | null> {
  const search = searchDshCli();
  let step = search.next();
  while (!step.done) {
    const probe = step.value;
    step = search.next(typeof probe === 'string'
      ? (await statOrNull(probe))?.isFile() ? probe : ''
      : await runDshLookup(probe));
  }
  return step.value;
}

/**
 * Resolve and cache the DSH CLI. A successful resolution is cached (the install
 * path does not change under a running agent); a failed probe is cached only
 * briefly so a fresh install, repaired PATH or newly available drive is picked
 * up without restarting the agent. `invalidate()` forces an immediate re-probe
 * (used when a spawn fails).
 */
export class DshCliResolver {
  private cached: { at: number; cli: DshCli | null } | null = null;
  private pending?: Promise<DshCli | null>;
  private configuration?: string;

  constructor(
    private readonly successTtlMs = 5 * 60_000,
    private readonly failureTtlMs = 5_000,
  ) {}

  resolve(force = false): DshCli | null {
    if (this.fresh() && !force) return this.cached!.cli;
    this.pending = undefined;
    return this.remember(resolveDshCli());
  }

  private fresh(): boolean {
    const key = JSON.stringify([process.env.AIOMNE_DSH_BIN, process.env.DSH_CLI,
      process.env.DSH_NODE_EXECUTABLE, process.env.DSH_INSTALL_DIR]);
    if (key !== this.configuration) {
      this.invalidate();
      this.configuration = key;
    }
    return !!this.cached && Date.now() - this.cached.at < (this.cached.cli ? this.successTtlMs : this.failureTtlMs);
  }

  private remember(cli: DshCli | null): DshCli | null {
    this.cached = { at: Date.now(), cli };
    return cli;
  }

  /** Capability getters may be read before describe(). Honor explicit paths
   * immediately, but never scan PATH, launch commands or walk drives here. */
  current(): DshCli | null {
    if (this.fresh() || this.pending) return this.cached?.cli ?? null;
    if (!this.cached) {
      const search = searchDshCli(true);
      let step = search.next();
      while (!step.done && typeof step.value === 'string') {
        step = search.next(isFileSync(step.value) ? step.value : '');
      }
      if (step.done && (step.value || process.env.AIOMNE_DSH_BIN?.trim())) return this.remember(step.value);
    }
    void this.resolveAsync();
    return this.cached?.cli ?? null;
  }

  /** In-flight commands and provider probes share one asynchronous discovery. */
  resolveAsync(): Promise<DshCli | null> {
    if (this.fresh()) return Promise.resolve(this.cached!.cli);
    if (this.pending) return this.pending;
    const pending = discoverDshCli().catch(() => null).then(cli => {
      if (this.pending !== pending) return this.cached?.cli ?? null;
      this.pending = undefined;
      return this.remember(cli);
    });
    return this.pending = pending;
  }

  /** Drop the cache so the next `resolve()` re-probes the filesystem/registry. */
  invalidate(): void {
    this.cached = null;
    this.pending = undefined;
  }
}

/* ------------------------------------------------------------------- types */

interface DshHeader {
  id: string;
  cwd: string;
  createdAt: number;
  origin?: string;
  parentSession?: string;
  delegationDepth: number;
  agentPreset?: string;
  version?: number;
  isSeeded?: boolean;
}

interface DshModel {
  model: string;
  provider?: string;
  reasoningEffort?: string;
  seq?: number;
}

/** A side conversation or delegated writer must not be promoted to a main Agent. */
function editableModelSession(header: DshHeader): boolean {
  return !header.parentSession && !header.delegationDepth &&
    (!header.origin || header.origin === 'rewind' || header.origin === 'main');
}

function dshModel(value: unknown, seq?: number): DshModel | undefined {
  const data = asRecord(value);
  const model = str(data?.model)?.trim();
  return model ? { model, provider: str(data?.provider), reasoningEffort: str(data?.reasoningEffort), seq } : undefined;
}

function validEffort(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.trim() === value && value.length <= 80 && !/[\x00-\x1f\x7f]/.test(value);
}

function checkedSelection(model: string, effort?: string): { model: string; effort?: string } {
  if (!dshModelRoute(model) || (effort !== undefined && !validEffort(effort))) {
    throw new AgentError('BAD_REQUEST', '请从 DSH 可用列表中选择服务商、模型及推理强度。');
  }
  return { model, ...(effort && { effort }) };
}

/** Keep only advertised routes and display fields. Provider configuration never leaves DSH. */
function bridgeModels(raw: unknown): AiModelOption[] {
  const result = new Map<string, AiModelOption>();
  for (const value of asArray(raw)) {
    const row = asRecord(value);
    const id = str(row?.id);
    const route = dshModelRoute(id);
    if (!row || !id || !route || result.has(id)) continue;
    const efforts = [...new Set(asArray(row.efforts).filter(validEffort))];
    const names = asRecord(row.effortNames);
    const defaultEffort = str(row.defaultEffort);
    result.set(id, {
      id, name: str(row.name)?.trim().slice(0, 520) || route.provider + ' · ' + route.model,
      efforts, ...(row.isDefault === true && { isDefault: true }),
      ...(efforts.length && { effortNames: Object.fromEntries(efforts.map(level =>
        [level, str(names?.[level])?.trim().slice(0, 256) || level])) }),
      ...(defaultEffort && efforts.includes(defaultEffort) && { defaultEffort }),
    });
  }
  if (!result.size) throw new AgentError('UNSUPPORTED', 'DSH 未返回可用模型，请先检查本机模型配置。');
  return [...result.values()];
}

interface DshState {
  id: string;
  file: string;
  header: DshHeader;
  events: AiEvent[];
  toolNames: Map<string, string>;
  parsing: Promise<void> | null;
  /** Byte offset just past the last decoded complete zstd frame. */
  frameOffset: number;
  /** Hash of the file's first bytes: a replaced log must restart from zero. */
  headerHash: string;
  /** Decoded tail of a record whose frame ended mid-line. */
  pendingText: string;
  /** Record sequence number for the next classified line (rawRef.line). */
  lineNo: number;
  mtimeMs: number;
  size: number;
  activityAt: number;
  lastTurnEndedAt?: number;
  title?: string;
  model?: DshModel;
  pendingModel?: DshModel;
  modelChangedSeq?: number;
  permissionPreset?: string;
  sandboxMode?: string;
  approvalPolicy?: string;
  agentPreset?: string;
  cwd: string;
  turns: number;
  steps: number;
  toolCalls: number;
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number };
  openTurn: boolean;
  lastTurnStatus: AiLastTurnStatus;
  doneMarked: boolean;
  firstUserText?: string;
  catalogNodes: Map<string, AiSubagentNode>;
  /** Internal entries occupy positions in DSH's splice log, but are not user input. */
  inbox: Record<'next-turn' | 'next-step', (AiQueuedItem | undefined)[]>;
  inboxSeq?: number;
}

interface DesktopIndex {
  listed: Set<string>;
  archived: Set<string>;
  pinned: Set<string>;
}

interface DshFileRef {
  file: string;
  header: DshHeader;
  mtimeMs: number;
  size: number;
}

// Earlier versions sorted by file mtime, which also changes on desktop housekeeping.
const summaryKey = (ref: DshFileRef) => 'v4:' + ref.header.id;

interface ProjCache {
  size: number;
  mtimeMs: number;
  title?: string;
  turns?: number;
  steps?: number;
  tokens?: { input: number; output: number; cached: number };
  permissionPreset?: string;
  sandboxMode?: string;
  approvalPolicy?: string;
  agentPreset?: string;
  lastUsedModel?: DshModel;
  pendingModel?: DshModel;
  cwd?: string;
  inbox?: AiQueuedItem[];
  inboxSeq?: number;
}

/** A pending desktop selection is for the next request. A projection can
 * lag behind the log or be rewritten without any change to its selection. */
function displaySelection(parsed: DshState | undefined, projection: ProjCache | undefined, cached?: string): DshModel | undefined {
  // A context record from a call already in flight can arrive after the
  // selection for the next step. Only a matching request header consumes it.
  const current = parsed?.pendingModel ?? parsed?.model;
  if (!projection?.pendingModel) return current ?? (cached ? { model: cached } : projection?.lastUsedModel);
  const pending = projection.pendingModel;
  if (!parsed || !current) return pending;
  const fresh = pending.seq !== undefined && current.seq !== undefined
    ? pending.seq >= current.seq : projection.mtimeMs >= parsed.mtimeMs;
  return fresh ? pending : current;
}

/* --------------------------------------------------------------- adapter */

export class DshAdapter implements AiProviderAdapter {
  readonly id = PROVIDER;
  readonly label = 'DeepSeek Harness';
  readonly kind = 'local-file' as const;
  private readonly cliResolver = new DshCliResolver();
  private states = new Map<string, DshState>();
  private discoverCache: { at: number; refs: DshFileRef[] } | null = null;
  private projCache: { at: number; map: Map<string, ProjCache> } | null = null;
  private discovering?: Promise<DshFileRef[]>;
  private loadingProjections?: Promise<Map<string, ProjCache>>;
  private readonly usageCache = new LocalUsageCache();
  /** Header parse cache keyed by file path (invalidated by mtime/size). */
  private headerCache = new Map<string, { mtimeMs: number; size: number; header: DshHeader }>();
  /** Long-lived ACP control child (`dsh --profile acp`): the permission channel. */
  private acpControl: DshAcpControl | null = null;
  private acpProbe: 'unknown' | 'ready' | 'failed' = 'unknown';
  /** Sessions already resumed on the current ACP child. */
  private acpResumed = new Set<string>();
  /** Live `ai.session` sinks per session for ACP updates. */
  private acpEmits = new Map<string, AiLiveEmit>();
  /** In-flight ACP prompt per session (cancel/serialization). */
  private acpRuns = new Map<string, Promise<string>>();
  /** In-process queue drained when an ACP prompt finishes. */
  private acpPending = new Map<string, PendingMessage[]>();
  private readonly changingModels = new Set<string>();
  private readonly submitting = new Set<string>();
  /** Headless resume replaces the chosen route with its global default. */
  private readonly modelWriters = new Map<string, 'desktop' | 'acp'>();

  /**
   * Resolved DSH CLI (cached by `DshCliResolver`; re-probed after a failure, so
   * an agent that starts before the app is installed/path is ready recovers).
   */
  private cli(): DshCli | null {
    return this.cliResolver.current();
  }

  async ensureCapabilities(): Promise<void> {
    if (!this.cli()) await this.cliResolver.resolveAsync();
  }

  /* --------------------------------------------------------------- ACP ---- */

  /** ACP is the default control channel; `AIOMNE_DSH_CONTROL=headless` opts out. */
  private acpEnabled(): boolean {
    return process.env.AIOMNE_DSH_CONTROL !== 'headless' && this.cli() !== null;
  }

  private acp(): DshAcpControl {
    if (!this.acpControl) {
      const cli = this.requireCli('ai.acp');
      this.acpControl = new DshAcpControl(cli, {
        onUpdate: (id, update) => {
          const emit = this.acpEmits.get(id);
          if (!emit) return;
          for (const event of acpUpdateEvents(update)) emit(event);
        },
        onClosed: () => {
          this.acpProbe = 'failed';
          this.acpControl = null;
          this.acpResumed.clear();
          this.acpRuns.clear();
          this.acpEmits.clear();
        },
      });
    }
    return this.acpControl;
  }

  /** Working directory ACP needs to resume a session (absolute). */
  private async acpCwd(id: string): Promise<string> {
    const state = this.states.get(id);
    if (state?.cwd) return state.cwd;
    try {
      const detail = await this.getSession(id, { limit: 1, withRaw: false });
      if (detail.summary.cwd) return detail.summary.cwd;
    } catch {
      /* not discovered yet: fall back to the agent's cwd */
    }
    return process.cwd();
  }

  private async acpEnsureResumed(id: string): Promise<DshAcpControl> {
    const control = this.acp();
    await control.start();
    this.acpProbe = 'ready';
    if (!this.acpResumed.has(id)) {
      await control.resume(id, await this.acpCwd(id));
      this.acpResumed.add(id);
    }
    return control;
  }

  /** Race a control op against a deadline so a wedged child cannot hang the RPC. */
  private async raceWithDeadline<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AgentError('TIMEOUT', message, true)), timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    try {
      return await Promise.race([work, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Watch the transcript for the prompt we just sent.
   *
   * ACP accepts a `session/prompt` without proving that the provider wrote it,
   * and a session owned by the desktop app swallows it (single writer). The
   * file is the only ground truth, so poll the parsed log for a matching
   * `message.user` recorded after `baseline`.
   */
  private async waitForUserMessage(id: string, text: string, timeoutMs: number, baseline: number): Promise<boolean> {
    const want = text.replace(/\s+/g, ' ').trim();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let state = this.states.get(id);
      if (!state) {
        try {
          await this.getSession(id, { offset: 0, limit: 1, withRaw: false });
          state = this.states.get(id);
        } catch {
          /* not discoverable yet: keep waiting until the deadline */
        }
      }
      if (state) {
        await this.ensureParsed(state);
        for (let i = Math.max(0, baseline); i < state.events.length; i++) {
          const ev = state.events[i];
          if (ev && ev.kind === 'message.user' && (ev.text ?? '').replace(/\s+/g, ' ').trim() === want) return true;
        }
      }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }

  /** Start one prompt and stream its turn + queue drain through `emit`. */  private acpPrompt(control: DshAcpControl, id: string, text: string, emit: AiLiveEmit): Promise<string> {
    const run = control.prompt(id, text);
    this.acpRuns.set(id, run);
    emit({ seq: nextLiveSeq(), time: Date.now(), kind: 'turn.start', control: { source: 'dsh.acp', live: true } });
    void run
      .then((stop) => {
        emit({ seq: nextLiveSeq(), time: Date.now(), kind: 'turn.end', control: { source: 'dsh.acp', stopReason: stop, live: true } });
      })
      .catch((error: unknown) => {
        emit({
          seq: nextLiveSeq(),
          time: Date.now(),
          kind: 'error',
          text: (error as Error).message || String(error),
          control: { source: 'dsh.acp', live: true },
        });
        emit({ seq: nextLiveSeq(), time: Date.now(), kind: 'turn.end', control: { source: 'dsh.acp', failed: true, live: true } });
      })
      .finally(() => {
        if (this.acpRuns.get(id) === run) this.acpRuns.delete(id);
        this.drainAcpPending(id, emit);
      });
    return run;
  }

  private drainAcpPending(id: string, emit: AiLiveEmit): void {
    const pending = this.acpPending.get(id) ?? [];
    const next = pending.shift();
    if (!next) {
      this.acpPending.delete(id);
      return;
    }
    this.acpPending.set(id, pending);
    emit({ seq: nextLiveSeq(), time: Date.now(), kind: 'queue.dequeue', text: next.text, control: { source: 'dsh.acp', live: true } });
    void this.acpEnsureResumed(id)
      .then((control) => {
        this.acpEmits.set(id, emit);
        this.acpPrompt(control, id, next.text, emit);
      })
      .catch((error: unknown) => {
        emit({
          seq: nextLiveSeq(),
          time: Date.now(),
          kind: 'error',
          text: `ai.queue dispatch failed: ${(error as Error).message}`,
          control: { source: 'dsh.acp', live: true },
        });
        this.drainAcpPending(id, emit);
      });
  }

  private async sendViaAcp(args: AiSendArgs, emit: AiLiveEmit): Promise<AiSendData> {
    const id = this.validateSessionId(args.id, 'ai.send');
    const text = String(args.text ?? '');
    if (!text.trim()) throw new AgentError('BAD_REQUEST', 'ai.send: text must not be empty');
    if (text.length > 256 * 1024) throw new AgentError('BAD_REQUEST', 'ai.send: text is too long');
    if (this.acpRuns.has(id)) {
      throw new AgentError('BUSY', `ai.send: a run is already in flight for session ${id}`, true);
    }
    const control = await this.acpEnsureResumed(id);
    this.acpEmits.set(id, emit);
    const baseline = this.states.get(id)?.events.length ?? 0;
    const run = this.acpPrompt(control, id, text, emit);
    // A prompt the provider refuses immediately (the session writer is held by
    // the desktop app, or the ACP child is wedged) must fail the op: returning
    // `started: true` leaves the UI waiting for a message that will never be
    // written to the transcript. Wait briefly for an early failure only.
    const early = await new Promise<AgentError | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 2500);
      (timer as unknown as { unref?: () => void }).unref?.();
      run.then(
        () => {
          clearTimeout(timer);
          resolve(null);
        },
        (error: unknown) => {
          clearTimeout(timer);
          resolve(
            error instanceof AgentError
              ? error
              : new AgentError('UNSUPPORTED', `DSH ACP prompt failed: ${(error as Error).message || String(error)}`),
          );
        },
      );
    });
    if (early) throw early;
    // The ACP prompt can be accepted and still never reach the transcript when
    // the session is open in the desktop app (single writer). Confirm the user
    // message actually landed before reporting the send as started — otherwise
    // the UI waits for a turn that does not exist.
    const landed = await this.waitForUserMessage(id, text, 12_000, baseline);
    if (!landed) {
      try {
        await control.cancel(id);
      } catch {
        /* cancel is best effort */
      }
      throw new AgentError(
        'TIMEOUT',
        'DSH accepted the prompt but did not write it to the session — the session is probably open in the DSH desktop app (single writer). Write there, or wait until it is idle.',
        true,
      );
    }
    return {
      provider: PROVIDER,
      id,
      started: true,
      ...(control.pid !== undefined ? { pid: control.pid } : {}),
      via: 'dsh ACP session/prompt',
    };
  }

  /**
   * Observation is file-based and always available. Control runs through the
   * ACP profile by default (`dsh --profile acp`), which is the only channel that
   * can answer `session/request_permission`; set `AIOMNE_DSH_CONTROL=headless`
   * to force the one-shot headless CLI instead.
   */
  get capabilities(): AiProviderCapabilities {
    const hasCli = this.cli() !== null;
    const bridge = this.bridgeCapabilities();
    return {
      read: true,
      watch: true,
      create: hasCli,
      manage: false,
      fork: false,
      // The bridge (a host plugin) carries images through the app's attachment
      // store; the headless CLI has no attachment channel at all.
      attach: bridge.ok,
      queueAttachments: hasCli && bridge.ok,
      modelSwitch: false,
      sessionModelSwitch: bridge.models || [...this.acpResumed].some(id => !!this.acpControl?.currentModel(id)),
      createModelSwitch: hasCli && bridge.models && bridge.workspace,
      send: hasCli,
      // queue: ACP FIFO drained when the running prompt ends (headless: same
      // idea around the child). interrupt: session/cancel (headless: kill).
      queue: hasCli,
      steer: hasCli,
      steerMode: 'interrupt-resume',
      interrupt: hasCli,
      // approve exists only through ACP; a failed probe (or headless mode) flips it off.
      approve: hasCli && this.acpEnabled() && this.acpProbe !== 'failed',
    };
  }

  roots(): string[] {
    return [SESSIONS_ROOT, PROJCACHE_ROOT];
  }

  /* --------------------------------------------------------------- discovery */

  private async projCacheMap(): Promise<Map<string, ProjCache>> {
    if (this.projCache && Date.now() - this.projCache.at < 1500) return this.projCache.map;
    return this.loadingProjections ??= this.scanProjections().finally(() => { this.loadingProjections = undefined; });
  }

  private async scanProjections(): Promise<Map<string, ProjCache>> {
    const map = new Map<string, ProjCache>();
    if (await exists(PROJCACHE_ROOT)) {
      let files: string[] = [];
      try {
        files = (await fs.promises.readdir(PROJCACHE_ROOT)).filter((f) => f.endsWith('.json'));
      } catch {
        files = [];
      }
      await mapLimit(files, 8, async (file) => {
        const id = file.replace(/\.json$/, '');
        const fullPath = path.join(PROJCACHE_ROOT, file);
        const stat = await statOrNull(fullPath);
        if (!stat?.isFile()) return;
        const cached = this.projCache?.map.get(id);
        if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          map.set(id, cached);
          return;
        }
        try {
          const rec = JSON.parse(await fs.promises.readFile(fullPath, 'utf8')) as Record<string, unknown>;
          const rows = asRecord(asRecord(rec.record)?.rows) ?? {};
          const identity = asRecord(asRecord(rec.record)?.identity) ?? {};
          const val = (key: string): unknown => asRecord(rows[key])?.val;
          const sessionStats = asRecord(val('sessionStats'));
          const tokenUsage = asRecord(val('tokenUsage'));
          const totals = asRecord(tokenUsage?.totals);
          const permissions = asRecord(val('permissions'));
          const sandbox = val('sandboxMode');
          const approval = asRecord(val('approvalState'));
          const modelSelection = asRecord(val('modelSelection'));
          const inboxState = asRecord(val('inbox'));
          // DSH 0.3 stores pending queues beside separate claim metadata.
          const inbox = asRecord(inboxState?.queues) ?? inboxState;
          map.set(id, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            title: typeof val('title') === 'string' ? String(val('title')) : undefined,
            turns: numOr(sessionStats?.turns),
            steps: numOr(sessionStats?.steps),
            tokens: totals
              ? {
                  input: (numOr(totals.uncachedInputTokens) ?? 0) + (numOr(totals.cacheWriteTokens) ?? 0),
                  output: numOr(totals.outputTokens) ?? 0,
                  cached: numOr(totals.cacheReadTokens) ?? 0,
                }
              : undefined,
            permissionPreset: typeof permissions?.preset === 'string' ? permissions.preset : undefined,
            sandboxMode: typeof sandbox === 'string' ? sandbox : typeof permissions?.sandbox === 'string' ? permissions.sandbox : undefined,
            approvalPolicy: typeof approval?.policy === 'string' ? approval.policy : typeof permissions?.approval === 'string' ? permissions.approval : undefined,
            agentPreset: typeof val('agentPreset') === 'string' ? String(val('agentPreset')) : undefined,
            lastUsedModel: dshModel(modelSelection?.lastUsed),
            pendingModel: dshModel(modelSelection?.pending, numOr(asRecord(rows.modelSelection)?.seq)),
            cwd: typeof identity.cwd === 'string' ? identity.cwd : typeof val('workingDirectory') === 'string' ? String(val('workingDirectory')) : undefined,
            inboxSeq: numOr(asRecord(rows.inbox)?.seq),
            inbox: inbox ? (['next-turn', 'next-step'] as const).flatMap((target) =>
              asArray(inbox[target]).flatMap((entry) => {
                const item = inboxItem(entry, target);
                return item ? [item] : [];
              }),
            ) : undefined,
          });
        } catch {
          /* corrupt projection record: the transcript is still authoritative */
        }
      });
    }
    this.projCache = { at: Date.now(), map };
    return map;
  }

  private async headerOf(file: string): Promise<DshHeader | null> {
    // The session header normally occupies one tiny frame. Decoding the
    // following transcript frames here was the main cost of a cold list,
    // even when the persisted summaries were all valid.
    const head = await readHeadBytes(file, 4096);
    if (!head) return null;
    const first = scanZstdFrames(head)[0];
    let rec: Record<string, unknown> | undefined;
    if (first) {
      try {
        rec = asRecord(parseJsonLine(decodeFrames(head, [first]).split('\n', 1)[0] ?? ''));
      } catch {
        // Try the streaming decoder below for nonstandard headers.
      }
    }
    if (!rec) {
      // Older logs can split the header across frames or pack it together
      // with a large first record. Keep the previous bounded fallback.
      const prefix = head.length < 4096 ? head : await readHeadBytes(file, 128 * 1024);
      if (!prefix) return null;
      rec = asRecord(parseJsonLine(zstdText(prefix).split('\n', 1)[0] ?? ''));
    }
    if (!rec || rec.type !== 'session') return null;
    const id = str(rec.id) ?? path.basename(path.dirname(file)).replace(/^session-/, '');
    return {
      id,
      cwd: str(rec.cwd) ?? '',
      createdAt: timeOf(rec.createdAt) || timeOf(rec.time),
      origin: str(rec.origin),
      parentSession: str(rec.parentSession),
      delegationDepth: numOr(rec.delegationDepth) ?? 0,
      agentPreset: str(rec.agentPreset),
      version: numOr(rec.version),
      isSeeded: rec.isSeeded === true,
    };
  }

  private async discover(): Promise<DshFileRef[]> {
    if (this.discoverCache && Date.now() - this.discoverCache.at < 1500) return this.discoverCache.refs;
    return this.discovering ??= this.scanSessions().finally(() => { this.discovering = undefined; });
  }

  private async scanSessions(): Promise<DshFileRef[]> {
    if (!(await exists(SESSIONS_ROOT))) {
      this.discoverCache = { at: Date.now(), refs: [] };
      return [];
    }
    const files = await walkFiles(SESSIONS_ROOT, (p) => p.endsWith('session.v4.jsonl.zstd'), 6);
    const refs: DshFileRef[] = [];
    const seen = new Set<string>();
    const candidates = await mapLimit(files, 8, async (file) => {
      const st = await statOrNull(file);
      if (!st?.isFile()) return;
      const cached = this.headerCache.get(file);
      let header: DshHeader | null;
      if (cached && cached.size === st.size && Math.round(cached.mtimeMs) === Math.round(st.mtimeMs)) {
        header = cached.header;
      } else {
        header = await this.headerOf(file);
        if (header) {
          if (!header.createdAt) header.createdAt = st.birthtimeMs || 0;
          this.headerCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, header });
        }
      }
      if (header) return { file, header, mtimeMs: st.mtimeMs, size: st.size };
    });
    for (const ref of candidates) {
      if (!ref || seen.has(ref.header.id)) continue;
      seen.add(ref.header.id);
      refs.push(ref);
    }
    refs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    this.discoverCache = { at: Date.now(), refs };
    return refs;
  }

  async describe(): Promise<AiProviderDescriptor> {
    await this.cliResolver.resolveAsync();
    this.bridgeReady = undefined;
    // Probe the ACP control channel once: approve is only real when it answers.
    if (this.acpEnabled() && this.acpProbe === 'unknown') {
      try {
        await this.acp().start();
        this.acpProbe = 'ready';
      } catch {
        this.acpProbe = 'failed';
      }
    }
    const refs = await this.discover();
    const available = await exists(SESSIONS_ROOT);
    const descriptor: AiProviderDescriptor = {
      id: PROVIDER,
      label: this.label,
      kind: this.kind,
      capabilities: this.capabilities,
      status: available ? 'available' : 'unavailable',
      count: refs.length,
      roots: this.roots(),
    };
    if (!available) descriptor.error = 'no dsh session logs found (~/.dsh/sessions)';
    else if (!this.cli()) {
      descriptor.error =
        'read-only: DSH CLI not found — set AIOMNE_DSH_BIN (or DSH_CLI / DSH_NODE_EXECUTABLE) or install the DeepSeek Harness desktop app for send/queue/interrupt';
    } else if (this.acpProbe === 'failed') {
      descriptor.error =
        'approve/steer fall back to the one-shot headless CLI: the ACP control channel (dsh --profile acp) did not start — set AIOMNE_DSH_CONTROL=headless to silence this';
    }
    return descriptor;
  }

  /* --------------------------------------------------------------- parsing */

  private stateFor(ref: DshFileRef): DshState {
    let state = this.states.get(ref.header.id);
    if (!state || state.file !== ref.file) {
      state = {
        id: ref.header.id,
        file: ref.file,
        header: ref.header,
        events: [],
        toolNames: new Map(),
        parsing: null,
        frameOffset: 0,
        headerHash: '',
        pendingText: '',
        lineNo: 0,
        mtimeMs: -1,
        size: -1,
        activityAt: 0,
        cwd: ref.header.cwd,
        turns: 0,
        steps: 0,
        toolCalls: 0,
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        openTurn: false,
        lastTurnStatus: 'unknown',
        doneMarked: false,
        catalogNodes: new Map(),
        inbox: { 'next-turn': [], 'next-step': [] },
      };
      this.states.set(ref.header.id, state);
    }
    return state;
  }

  /** Read once per list/detail request. Workspace edits do not touch transcripts. */
  private async desktopIndex(): Promise<DesktopIndex | undefined> {
    try {
      const raw = await fs.promises.readFile(path.join(DSH_HOME, 'storages', 'workspace.json'), 'utf8');
      const doc = asRecord(JSON.parse(raw));
      const workspaces = asRecord(asRecord(doc?.tables)?.workspaces);
      if (!workspaces) return undefined;
      const global = asRecord(doc?.global);
      const ids = (value: unknown) => asArray(value).filter((v): v is string => typeof v === 'string' && !!v);
      const active = Array.isArray(global?.workspaceIds) ? ids(global.workspaceIds) : Object.keys(workspaces);
      const listed = new Set<string>();
      for (const key of active) {
        for (const id of ids(asRecord(workspaces[key])?.sessionIds)) listed.add(id);
      }
      return { listed, archived: new Set(ids(global?.archivedSessionIds)), pinned: new Set(ids(global?.pinnedSessionIds)) };
    } catch {
      // Missing/unreadable metadata is not evidence that every session is hidden.
      return undefined;
    }
  }

  private async ensureParsed(state: DshState): Promise<void> {
    if (state.parsing) return state.parsing;
    state.parsing = this.parse(state).finally(() => {
      state.parsing = null;
    });
    return state.parsing;
  }

  /**
   * Parse the log.
   *
   * The provider appends zstd frames to an append-only file, so a read can end
   * in the middle of a frame at any time. Decoding only the newly appended bytes
   * through a decoder kept across polls sounds cheap but is not resynchronisable:
   * one partial frame wedges the decoder and the session's event list freezes
   * (observed as "the transcript stops at an old turn"). So each parse decodes
   * the whole file with a FRESH streaming decoder — which happily stops at a
   * partial tail — and classifies only the lines not seen yet.
   *
   * Cost is one decompression per changed session per poll: a few MB, a few ms,
   * and unchanged sessions return before doing any work.
   */
  private async parse(state: DshState): Promise<void> {
    const st = await statOrNull(state.file);
    if (!st) return;
    if (state.size === st.size && Math.round(state.mtimeMs) === Math.round(st.mtimeMs)) return;
    let buf: Buffer;
    try {
      buf = await fs.promises.readFile(state.file);
    } catch {
      return; // transient read error: retried on the next poll
    }
    // A shrunk file, a replaced log (same or larger size, different header) or the
    // first parse starts over. Without the header check a replaced log leaves a
    // stale frame offset that no longer lands on a frame, and the session freezes
    // at whatever it had read before the replacement.
    const headerHash = createHash('sha1').update(buf.subarray(0, 64)).digest('hex');
    if (state.size < 0 || buf.length < state.frameOffset || state.headerHash !== headerHash) this.resetState(state);
    // Decode only the frames written since the last complete one. The provider
    // appends whole zstd frames, so this is both fast (native zstd per frame) and
    // safe: a partially flushed frame stays unread until it completes instead of
    // desynchronising a long-lived streaming decoder.
    let frames = scanZstdFrames(buf, state.frameOffset);
    if (!frames.length && buf.length >= state.frameOffset + 4) {
      const magic = buf.readUInt32LE(state.frameOffset);
      const atBoundary = magic === 0xfd2fb528 || (magic & 0xfffffff0) >>> 0 === 0x184d2a50;
      if (!atBoundary) {
        // The remembered offset is not a frame boundary any more: rebuild.
        this.resetState(state);
        frames = scanZstdFrames(buf, 0);
      }
    }
    if (!frames.length) {
      state.size = buf.length;
      state.mtimeMs = st.mtimeMs;
      state.headerHash = headerHash;
      return;
    }
    const text = decodeFrames(buf, frames);
    const lastFrame = frames[frames.length - 1]!;
    state.frameOffset = lastFrame.offset + lastFrame.length;
    state.size = buf.length;
    state.mtimeMs = st.mtimeMs;
    state.headerHash = headerHash;
    const combined = state.pendingText + text;
    const lines = combined.split('\n');
    let tail = lines.pop() ?? '';
    // A record without a trailing newline is complete once it parses; otherwise
    // it stays buffered for the next frame.
    if (tail && parseJsonLine(tail) !== undefined) {
      lines.push(tail);
      tail = '';
    }
    for (const line of lines) this.consumeLine(state, line);
    state.pendingText = tail;
  }

  private consumeLine(state: DshState, line: string): void {
    if (!line.trim()) return;
    const lineNo = state.lineNo;
    state.lineNo += 1;
    const obj = parseJsonLine(line);
    if (obj === undefined) {
      state.events.push({
        seq: lineNo,
        time: 0,
        kind: 'error',
        text: `malformed JSONL record: ${line.slice(0, 200)}`,
        raw: line,
        rawRef: { file: state.file, line: lineNo },
      });
      return;
    }
    const event = this.classify(state, obj, lineNo);
    state.events.push(event);
    // Opening a session may append settings, workspace snapshots or injected
    // context. Only actual conversation and turn activity advance its position.
    switch (event.kind) {
      case 'message.user': case 'message.assistant': case 'reasoning':
      case 'turn.start': case 'turn.end': case 'step.start': case 'step.end':
      case 'tool.call': case 'tool.result': case 'tool.error':
        state.activityAt = Math.max(state.activityAt, event.time);
    }
  }

  private resetState(state: DshState): void {
    state.events = [];
    state.toolNames.clear();
    state.title = undefined;
    state.model = undefined;
    state.pendingModel = undefined;
    state.modelChangedSeq = undefined;
    state.permissionPreset = undefined;
    state.sandboxMode = undefined;
    state.approvalPolicy = undefined;
    state.agentPreset = undefined;
    state.cwd = state.header.cwd;
    state.turns = 0;
    state.steps = 0;
    state.toolCalls = 0;
    state.usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    state.openTurn = false;
    state.lastTurnStatus = 'unknown';
    state.lastTurnEndedAt = undefined;
    state.activityAt = 0;
    state.doneMarked = false;
    state.firstUserText = undefined;
    state.catalogNodes.clear();
    state.inbox = { 'next-turn': [], 'next-step': [] };
    state.inboxSeq = undefined;
    // Full re-parse: frames are decoded again from the start of the file.
    state.frameOffset = 0;
    state.headerHash = '';
    state.pendingText = '';
    state.lineNo = 0;
  }

  private seqOf(obj: Record<string, unknown>, line: number): number {
    const seq = numOr(obj.seq);
    if (seq !== undefined) return seq;
    return line === 0 ? -1 : line;
  }

  /* ---------------------------------------------------------- classification */

  private classify(state: DshState, raw: unknown, line: number): AiEvent {
    const obj = asRecord(raw);
    if (!obj) {
      return { seq: line, time: 0, kind: 'raw', raw, rawRef: { file: state.file, line } };
    }
    const type = str(obj.type) ?? 'unknown';
    const seq = this.seqOf(obj, line);
    const data = asRecord(obj.data) ?? {};
    const time = timeOf(obj.time) || timeOf(obj.createdAt) || 0;
    const ev: AiEvent = { seq, time, kind: 'raw', rawRef: { file: state.file, line } };
    const markRaw = (): AiEvent => {
      ev.raw = raw; // dsh raw records are few (control/projection lines) — keep in memory
      return ev;
    };
    switch (type) {
      case 'session': {
        ev.kind = 'session.meta';
        ev.time = time || state.header.createdAt;
        ev.control = compactControl({
          id: state.header.id,
          version: state.header.version,
          cwd: state.header.cwd,
          parentSession: state.header.parentSession,
          origin: state.header.origin,
          delegationDepth: state.header.delegationDepth,
          agentPreset: state.header.agentPreset,
          isSeeded: state.header.isSeeded,
          createdAt: state.header.createdAt,
        });
        return ev;
      }
      case 'session/title': {
        const title = str(data.title);
        if (title) state.title = title;
        ev.kind = 'session.meta';
        if (title) ev.text = title;
        ev.control = compactControl({ title, messageSeqs: data.messageSeqs, source: asRecord(data.source)?.kind });
        return ev;
      }
      case 'request/header':
      case 'request/context':
      case 'model/selection': {
        ev.kind = 'session.meta';
        const header = type === 'request/header' ? asRecord(data.header) : undefined;
        const fields = type === 'request/header' ? asRecord(header?.config) : data;
        const next = dshModel(fields, seq);
        const prev = state.model;
        if (next && asRecord(header?.adapterDefaults)?.reasoningEffort === true) next.reasoningEffort = undefined;
        if (type === 'request/context' && next && prev?.model === next.model && (!next.provider || next.provider === prev.provider)) {
          next.provider ??= prev.provider;
          next.reasoningEffort ??= prev.reasoningEffort;
        }
        if (type === 'model/selection' && next) state.pendingModel = next;
        const pending = state.pendingModel;
        if (type === 'request/header' && next && pending && pending.model === next.model &&
            pending.provider === next.provider && pending.reasoningEffort === next.reasoningEffort) {
          state.pendingModel = undefined;
        }
        if (type === 'model/selection' && next && prev && (next.model !== prev.model ||
            (next.provider && prev.provider && next.provider !== prev.provider))) state.modelChangedSeq = seq;
        if (next) state.model = next;
        ev.control = compactControl({
          provider: next?.provider,
          model: next?.model,
          reasoningEffort: next?.reasoningEffort,
          contextWindow: numOr(fields?.contextWindow),
          systemPromptUpdate: str(fields?.systemPromptUpdate),
        });
        return ev;
      }
      case 'agent-preset/selected': {
        ev.kind = 'session.meta';
        if (str(data.agentPreset)) state.agentPreset = str(data.agentPreset);
        ev.control = compactControl({ agentPreset: str(data.agentPreset) });
        return ev;
      }
      case 'working-directory/change': {
        ev.kind = 'session.meta';
        const cwd = str(data.cwd);
        if (cwd) state.cwd = cwd;
        ev.control = compactControl({ cwd });
        return ev;
      }
      case 'turn/start': {
        ev.kind = 'turn.start';
        ev.turn = numOr(data.turn);
        state.turns += 1;
        state.openTurn = true;
        state.lastTurnStatus = 'inProgress';
        state.lastTurnEndedAt = undefined;
        // A resumed session must not stay "done" because it ended once before.
        state.doneMarked = false;
        ev.control = compactControl({ turn: ev.turn });
        return ev;
      }
      case 'turn/end': {
        ev.kind = 'turn.end';
        ev.turn = numOr(data.turn);
        state.openTurn = false;
        ev.time ||= timeOf(data.endedAt) || timeOf(data.completedAt);
        state.lastTurnEndedAt = ev.time || undefined;
        const reason = asRecord(data.reason);
        switch (reason?.kind) {
          case 'completed': state.lastTurnStatus = 'completed'; break;
          case 'failed': case 'error': state.lastTurnStatus = 'failed'; break;
          case 'aborted': case 'interrupted': case 'cancelled': case 'canceled': state.lastTurnStatus = 'interrupted'; break;
          default: state.lastTurnStatus = 'unknown';
        }
        ev.control = compactControl({ turn: ev.turn, reason: str(reason?.kind), aborted: reason?.kind !== 'completed' });
        if (state.lastTurnStatus === 'failed' && asRecord(reason?.error)?.code === 'MISSING_CREDENTIAL') {
          ev.control.errorCode = 'MISSING_CREDENTIAL';
          ev.text = 'DSH 当前模型缺少 API 密钥，本轮失败。请在 DSH 桌面端检查模型配置，确认后再发送。';
        }
        return ev;
      }
      case 'step/start': {
        ev.kind = 'step.start';
        ev.turn = numOr(data.turn);
        ev.step = numOr(data.step);
        state.steps += 1;
        ev.control = compactControl({ turn: ev.turn, step: ev.step });
        return ev;
      }
      case 'step/end': {
        ev.kind = 'step.end';
        ev.turn = numOr(data.turn);
        ev.step = numOr(data.step);
        ev.control = compactControl({ turn: ev.turn, step: ev.step });
        return ev;
      }
      case 'assistant/message': {
        const usage = dshUsage(asRecord(data.usage));
        if (usage) {
          ev.usage = usage;
          addUsage(state.usage, usage);
        }
        const event = assistantEvent(ev, data);
        if (event.kind === 'raw') event.raw = raw;
        return event;
      }
      case 'user/message': {
        const message = userEvent(ev, data);
        message.turn = numOr(data.turn) ?? (state.turns || 1);
        if (message.kind === 'message.user' && !state.openTurn) {
          state.lastTurnStatus = 'unknown';
          state.lastTurnEndedAt = undefined;
        }
        if (message.kind === 'message.user' && !state.firstUserText && message.text) {
          state.firstUserText = cleanText(message.text) || undefined;
        }
        return message;
      }
      case 'system/message': {
        ev.kind = 'message.system';
        ev.role = 'system';
        ev.turn = numOr(data.turn);
        ev.step = numOr(data.step);
        ev.text = dshMessageText(data.message);
        return ev;
      }
      case 'developer/message': {
        ev.kind = 'message.developer';
        ev.role = 'developer';
        ev.turn = numOr(data.turn);
        ev.step = numOr(data.step);
        ev.text = dshMessageText(data.message);
        const message = asRecord(data.message);
        const additions = asArray(message?.content)
          .map((block) => str(asRecord(block)?.toolName))
          .filter(Boolean);
        if (additions.length) ev.control = { toolAdditions: additions };
        return ev;
      }
      case 'tool/call': {
        const name = str(data.name) ?? 'unknown';
        const callId = str(data.callId);
        ev.kind = 'tool.call';
        ev.turn = numOr(data.turn);
        ev.step = numOr(data.step);
        const argsRaw = data.arguments;
        let input: unknown = argsRaw;
        if (typeof argsRaw === 'string') {
          const parsed = parseJsonLine(argsRaw);
          if (parsed !== undefined) input = parsed;
        }
        ev.tool = makeTool({ name, id: callId, input, status: 'running' });
        if (callId) state.toolNames.set(callId, name);
        state.toolCalls += 1;
        return ev;
      }
      case 'tool/result': {
        const callId = str(data.toolCallId) ?? str(asRecord(data.message)?.toolCallId);
        const name = (callId ? state.toolNames.get(callId) : undefined) ?? 'unknown';
        const output = dshMessageText(data.message);
        const isError = data.isError === true || data.error !== undefined;
        ev.kind = isError ? 'tool.error' : 'tool.result';
        ev.turn = numOr(data.turn);
        ev.step = numOr(data.step);
        ev.tool = makeTool({ name, id: callId, output, status: isError ? 'error' : 'ok' });
        ev.text = output;
        return ev;
      }
      case 'agent/inbox/spliced': {
        const target = data.target === 'next-step' || data.target === 'steer' ? 'next-step' : 'next-turn';
        const inserted = asArray(data.inserted).map((entry) => inboxItem(entry, target, ev));
        const start = numOr(data.start) ?? state.inbox[target].length;
        const removed = state.inbox[target].splice(start, numOr(data.removedCount) ?? 0, ...inserted);
        state.inboxSeq = ev.seq;
        const prompts = inserted.filter((item): item is AiQueuedItem => !!item);
        if (prompts.length) {
          ev.kind = target === 'next-step' ? 'steer' : 'queue.enqueue';
          ev.text = prompts.map((item) => item.text).join('\n');
        } else if (removed.some(Boolean)) {
          ev.kind = 'queue.dequeue';
        } else {
          return markRaw();
        }
        ev.control = compactControl({
          target, start, insertedCount: inserted.length, removedCount: removed.length,
          messageIds: prompts.map((item) => item.id).filter(Boolean),
          images: prompts.reduce((sum, item) => sum + (item.images ?? 0), 0) || undefined,
        });
        return ev;
      }
      case 'job/registered': {
        ev.kind = 'job.registered';
        ev.time = numOr(data.startedAt) ?? time;
        ev.control = compactControl({
          jobId: str(data.jobId),
          owner: str(data.owner),
          jobKind: str(data.kind),
          label: str(data.label),
          startedAt: numOr(data.startedAt),
          toolCall: asRecord(data.toolCall),
        });
        return ev;
      }
      case 'job/settled': {
        ev.kind = 'job.settled';
        ev.time = numOr(data.finishedAt) ?? time;
        ev.control = compactControl({
          jobId: str(data.jobId),
          owner: str(data.owner),
          jobKind: str(data.kind),
          label: str(data.label),
          status: str(data.status),
          cause: str(data.cause),
          detail: str(data.detail),
          durationMs: numOr(data.finishedAt) !== undefined && numOr(data.startedAt) !== undefined ? (numOr(data.finishedAt) ?? 0) - (numOr(data.startedAt) ?? 0) : undefined,
        });
        if (str(data.detail)) ev.text = str(data.detail);
        return ev;
      }
      case 'subagent/catalog': {
        const childId = str(data.childId) ?? 'child';
        const name = str(data.label) ?? str(data.name);
        ev.kind = 'subagent.catalog';
        ev.subagent = {
          id: childId,
          name,
          parentId: state.id,
          depth: (state.header.delegationDepth ?? 0) + 1,
          status: str(data.mode),
        };
        ev.control = compactControl({
          childCreatedAt: numOr(data.childCreatedAt),
          mode: str(data.mode),
          name: str(data.name),
          version: numOr(data.version),
        });
        state.catalogNodes.set(childId, {
          id: childId,
          name,
          label: str(data.label),
          parentId: state.id,
          depth: (state.header.delegationDepth ?? 0) + 1,
          sessionId: childId,
          provider: 'local-file',
          status: str(data.mode),
          startedAt: numOr(data.childCreatedAt),
          control: { name: str(data.name), mode: str(data.mode) },
        });
        return ev;
      }
      case 'subagent/descriptor': {
        ev.kind = 'subagent.start';
        const children = asArray(data.children);
        ev.subagent = {
          id: state.id,
          name: str(data.label),
          depth: state.header.delegationDepth,
          status: str(data.mode),
        };
        ev.control = compactControl({
          mode: str(data.mode),
          provider: str(data.provider),
          agentProvider: str(data.agentProvider),
          agentModel: str(data.agentModel),
          agentReasoningEffort: str(data.agentReasoningEffort),
          children: children.length || undefined,
        });
        return ev;
      }
      case 'team/task': {
        const task = asRecord(data.task) ?? {};
        ev.kind = 'subagent.progress';
        const ownerId = str(task.ownerId);
        const ownerName = str(task.ownerName);
        if (ownerId || ownerName) {
          ev.subagent = {
            id: ownerId ?? ownerName ?? 'team',
            name: ownerName ?? ownerId,
            parentId: state.id,
            status: str(task.status),
            progress: str(task.subject),
          };
        }
        ev.control = compactControl({
          teamId: str(data.teamId),
          taskId: str(task.id),
          revision: numOr(task.revision),
          subject: str(task.subject),
          status: str(task.status),
          ownerId,
          ownerName,
          blockedBy: task.blockedBy,
          writeScopes: task.writeScopes,
        });
        return ev;
      }
      case 'permission/preset':
        ev.kind = 'permission.preset';
        if (str(data.preset)) state.permissionPreset = str(data.preset);
        ev.control = compactControl({ preset: str(data.preset) });
        return ev;
      case 'sandbox/mode':
        ev.kind = 'sandbox.mode';
        if (str(data.mode)) state.sandboxMode = str(data.mode);
        ev.control = compactControl({ mode: str(data.mode), source: str(data.source) });
        return ev;
      case 'approval/policy':
        ev.kind = 'approval.policy';
        if (str(data.policy)) state.approvalPolicy = str(data.policy);
        ev.control = compactControl({ policy: str(data.policy), source: str(data.source) });
        return ev;
      case 'approval/asked':
        ev.kind = 'approval.policy';
        ev.control = compactControl({
          stage: 'asked',
          approvalId: str(data.id),
          toolName: str(data.toolName),
          callId: str(data.callId),
          reason: str(data.reason),
        });
        return ev;
      case 'approval/decided':
        ev.kind = 'approval.policy';
        ev.control = compactControl({ stage: 'decided', approvalId: str(data.id), outcome: str(data.outcome) });
        return ev;
      case 'goal/change': {
        ev.kind = 'goal.change';
        const goal = asRecord(data.goal);
        ev.control = compactControl({
          operation: str(data.operation),
          goalId: str(goal?.id),
          revision: numOr(goal?.revision),
          objective: str(goal?.objective),
          phase: str(goal?.phase),
          roundsStarted: numOr(data.roundsStarted),
        });
        return ev;
      }
      case 'compaction/prune': {
        ev.kind = 'compaction';
        ev.control = compactControl({
          shadowedRange: asRecord(data.shadowedRange),
          shadowedSeqs: data.shadowedSeqs,
          shadowedTokenCount: numOr(data.shadowedTokenCount),
        });
        return ev;
      }
      case 'compaction/start':
      case 'compaction/end': {
        ev.kind = 'compaction';
        ev.control = compactControl({ phase: type.slice('compaction/'.length), compactionId: str(data.compactionId), turn: numOr(data.turn) });
        return ev;
      }
      case 'compaction/summary': {
        ev.kind = 'compaction';
        ev.text = Array.isArray(data.summary) ? asArray(data.summary).map((b) => str(asRecord(b)?.text) ?? '').filter(Boolean).join('\n') : str(data.summary);
        ev.control = compactControl({ phase: 'summary', compactionId: str(data.compactionId) });
        return ev;
      }
      case 'workspace/changes': {
        ev.kind = 'workspace.changes';
        ev.control = compactControl({ turn: numOr(data.turn), callId: str(data.callId), files: data.files });
        return ev;
      }
      case 'error': {
        ev.kind = 'error';
        ev.text = str(data.message) ?? str(obj.message) ?? 'provider error';
        return ev;
      }
      case 'session/end-seed':
        state.doneMarked = true;
        ev.kind = 'raw';
        ev.raw = raw;
        return ev;
      default:
        return markRaw();
    }
  }

  /* -------------------------------------------------------------- summaries */

  private summaryOf(state: DshState): AiSessionSummary {
    const openTurn = state.openTurn;
    // A headless/ACP run this agent is carrying is live even if the transcript
    // has no open turn marker yet (or already recorded an end for an older turn).
    const liveRun = this.acpRuns.has(state.id) || Boolean(aiControl.get(PROVIDER, state.id));
    const updatedAt = state.activityAt || state.header.createdAt;
    const status = liveRun ? 'active' : sessionStatus(openTurn, openTurn ? state.mtimeMs : updatedAt, state.doneMarked);
    const title =
      state.title?.trim() ||
      (state.firstUserText ? firstLine(state.firstUserText) : undefined) ||
      `Untitled · ${state.id.replace(/^session-/, '').slice(0, 8)}`;
    // A DSH session file whose header names a parentSession is a spawned
    // subagent run; nest it under that parent instead of listing it flat.
    const parentSession = state.header.parentSession;
    const kind: AiSessionSummary['kind'] = parentSession ? 'subagent' : 'main';
    return {
      id: state.id,
      provider: PROVIDER,
      title,
      cwd: state.cwd,
      createdAt: state.header.createdAt,
      updatedAt,
      model: state.model?.model,
      status,
      lastTurnStatus: liveRun ? 'inProgress' : state.lastTurnStatus,
      lastTurnEndedAt: liveRun ? undefined : state.lastTurnEndedAt,
      turns: state.turns,
      events: state.events.length,
      queued: this.queueItems(state).length,
      subagents: state.catalogNodes.size,
      kind,
      ...(parentSession ? { parentId: parentSession } : {}),
      ...(state.header.delegationDepth ? { delegationDepth: state.header.delegationDepth } : {}),
      control: compactControl({
        permissionPreset: state.permissionPreset,
        sandboxMode: state.sandboxMode,
        approvalPolicy: state.approvalPolicy,
        delegationDepth: state.header.delegationDepth,
        agentPreset: state.agentPreset ?? state.header.agentPreset,
      }) as AiSessionSummary['control'],
    };
  }

  private withDesktopMetadata(
    summary: AiSessionSummary, ref: DshFileRef, index: DesktopIndex | undefined, proj: ProjCache | undefined, children: number,
  ): AiSessionSummary {
    const id = summary.id;
    const archived = index?.archived.has(id);
    const listed = index?.listed.has(id) || archived;
    const desktopLayout = path.basename(path.dirname(ref.file)).startsWith('session-');
    const origin = listed ? 'desktop' : !desktopLayout && !ref.header.parentSession ? 'headless' : index ? 'unlisted' : undefined;
    const parsed = this.states.get(id);
    const title = proj?.title?.trim() || summary.title;
    const inbox = parsed ? this.queueItems(parsed, proj).length : proj?.inbox?.length ?? summary.queued;
    const queued = inbox + (this.acpPending.get(id)?.length ?? 0) + (aiControl.get(PROVIDER, id)?.pending.length ?? 0);
    return {
      ...summary, title, origin, queued,
      cwd: summary.cwd || proj?.cwd || '',
      model: displaySelection(parsed, proj, summary.model)?.model,
      turns: proj?.turns ?? summary.turns,
      tokens: proj?.tokens,
      control: compactControl({
        permissionPreset: proj?.permissionPreset, sandboxMode: proj?.sandboxMode,
        approvalPolicy: proj?.approvalPolicy, agentPreset: proj?.agentPreset, ...summary.control,
      }),
      subagents: Math.max(summary.subagents, children),
      ...(archived ? { archived: true } : {}),
      ...(index?.pinned.has(id) ? { pinned: true } : {}),
    };
  }

  async listSessions(): Promise<AiSessionSummary[]> {
    const cache = this.summaryCache();
    const [refs, proj, index] = await Promise.all([this.discover(), this.projCacheMap(), this.desktopIndex(), cache.load()]);
    const children = new Map<string, number>();
    for (const { header } of refs) {
      const parent = header.parentSession;
      if (parent) children.set(parent, (children.get(parent) ?? 0) + 1);
    }
    // Older summaries could use injected context as the title or retain a
    // stale origin. Only cache transcript facts, then overlay the current index.
    const summaries = await mapLimit(refs, 4, async (ref) => {
      const id = ref.header.id;
      const projection = proj.get(id);
      const hit = cache.get(summaryKey(ref), ref.size, ref.mtimeMs);
      let summary: AiSessionSummary;
      // A persisted summary has no model event sequence. Only a conflicting
      // pending selection needs to consult its transcript on a cold start.
      if (hit && (!projection?.pendingModel || projection.pendingModel.model === hit.summary.model || this.states.has(id))) {
        const live = this.acpRuns.has(id) || Boolean(aiControl.get(PROVIDER, id));
        const status = live ? 'active' : sessionStatus(hit.openTurn ?? false,
          hit.openTurn ? ref.mtimeMs : hit.summary.updatedAt, hit.doneMarked ?? false);
        const result = hit.summary.lastTurnStatus ?? (hit.openTurn ? 'inProgress' : 'unknown');
        summary = { ...hit.summary, status, lastTurnStatus: live ? 'inProgress' : result,
          lastTurnEndedAt: live ? undefined : hit.summary.lastTurnEndedAt };
      } else {
        const state = this.stateFor(ref);
        await this.ensureParsed(state);
        summary = this.summaryOf(state);
        cache.set(summaryKey(ref), state.size, state.mtimeMs,
          { ...summary, lastTurnStatus: state.lastTurnStatus, lastTurnEndedAt: state.lastTurnEndedAt },
          { openTurn: state.openTurn, doneMarked: state.doneMarked });
      }
      return this.withDesktopMetadata(summary, ref, index, projection, children.get(id) ?? 0);
    });
    cache.prune(new Set(refs.map(summaryKey)));
    return summaries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  async modelUsage(ids: readonly string[]): Promise<LocalSessionUsage[]> {
    if (!ids.length) return [];
    const requested = new Set(ids);
    const [refs, projections] = await Promise.all([this.discover(), this.projCacheMap()]);
    return mapLimit(refs.filter(ref => requested.has(ref.header.id)), 2, async ({ header, file }) => {
      const { id } = header;
      const usage = await this.usageCache.read(file, calls => scanDshUsage(file, calls));
      return projectedUsage({ id, ...usage }, projections.get(id));
    });
  }

  /** Cached summaries so a cold list does not re-parse every transcript. */
  private summaryCacheRef: SummaryCache | undefined;

  private summaryCache(): SummaryCache {
    return (this.summaryCacheRef ??= new SummaryCache(path.join(homedir(), '.aiomne', 'ai-summaries-dsh.json')));
  }

  /* ---------------------------------------------------------------- detail */

  async getSession(id: string, query: AiSessionQuery = {}): Promise<AiSessionDetail> {
    // Parse only the requested transcript: the first click in the web UI must not
    // pay for every other session in the home directory.
    const summaries = this.summaryCache();
    const [refs, proj, index] = await Promise.all([this.discover(), this.projCacheMap(), this.desktopIndex(), summaries.load()]);
    const ref = refs.find((candidate) => candidate.header.id === id);
    if (!ref) throw new AgentError('NOT_FOUND', `dsh session not found: ${id}`);
    const state = this.stateFor(ref);
    await this.ensureParsed(state);
    const cache = proj.get(state.id);
    const children = refs.filter((candidate) => candidate.header.parentSession === id);
    const facts = this.summaryOf(state);
    // A detail read can see new bytes before the next discovery scan. Do not
    // let a subsequent list return an older result for the same session.
    const key = summaryKey(ref);
    const existing = summaries.get(key, state.size, state.mtimeMs);
    if (!existing?.summary.lastTurnStatus && state.size >= 0) {
      summaries.set(key, state.size, state.mtimeMs,
        { ...facts, lastTurnStatus: state.lastTurnStatus, lastTurnEndedAt: state.lastTurnEndedAt },
        { openTurn: state.openTurn, doneMarked: state.doneMarked });
    }
    const summary = this.withDesktopMetadata(facts, ref, index, cache, children.length);
    const selection = displaySelection(state, cache);
    const modelId = selection?.provider && JSON.stringify([selection.provider, selection.model]);
    const owned = this.acpResumed.has(id);
    const liveModel = owned ? this.acpControl?.currentModel(id) : undefined;
    const current = liveModel?.model;
    const currentRoute = dshModelRoute(current);
    if (currentRoute) summary.model = currentRoute.model;
    const kinds = query.kinds?.length ? new Set<string>(query.kinds) : null;
    const all = kinds ? state.events.filter((e) => kinds.has(e.kind)) : state.events;
    const limit = Math.min(5000, Math.max(1, Math.trunc(query.limit ?? 500)));
    const offset = Math.max(0, query.tail ? all.length - limit : Math.trunc(query.offset ?? 0));
    const page = all.slice(offset, offset + limit).map(event => {
      if (event.control?.errorCode === 'MISSING_CREDENTIAL' && state.modelChangedSeq !== undefined &&
          event.seq < state.modelChangedSeq) {
        return { ...event, text: '当时使用的 DSH 模型缺少 API 密钥，这一轮已失败。后来已切换模型，可重新发送。' };
      }
      return query.withRaw === false && event.raw !== undefined ? { ...event, raw: undefined } : event;
    });
    const stats = this.statsOf(state, cache);
    return {
      summary,
      events: page,
      total: all.length,
      offset,
      limit,
      hasMore: offset + page.length < all.length,
      ...(query.kinds?.length ? { kinds: [...query.kinds] } : {}),
      stats,
      subagents: this.subagentNodes(state, children, proj),
      queue: [...this.queueItems(state, cache), ...this.liveQueue(id)],
      controls: compactControl({
        permissionPreset: state.permissionPreset ?? cache?.permissionPreset,
        sandboxMode: state.sandboxMode ?? cache?.sandboxMode,
        approvalPolicy: state.approvalPolicy ?? cache?.approvalPolicy,
        delegationDepth: state.header.delegationDepth,
        agentPreset: state.agentPreset ?? state.header.agentPreset ?? cache?.agentPreset,
        model: summary.model,
        modelId: current ?? (dshModelRoute(modelId) ? modelId : undefined),
        reasoningEffort: liveModel ? liveModel.effort : selection?.reasoningEffort,
        sessionModelSwitch: editableModelSession(ref.header) && !aiControl.get(PROVIDER, id) &&
          (owned ? !!currentRoute : this.bridgeCapabilities().models),
        cwd: state.cwd || cache?.cwd,
        origin: state.header.origin,
        parentSession: state.header.parentSession,
        title: summary.title,
        goal: this.goalOf(state),
      }),
      providers: [PROVIDER],
    };
  }

  private statsOf(state: DshState, cache: ProjCache | undefined): AiSessionStats {
    return {
      turns: cache?.turns ?? state.turns,
      steps: cache?.steps ?? state.steps,
      toolCalls: state.toolCalls,
      inputTokens: cache?.tokens ? cache.tokens.input : state.usage.inputTokens,
      outputTokens: cache?.tokens ? cache.tokens.output : state.usage.outputTokens,
      cachedTokens: cache?.tokens ? cache.tokens.cached : state.usage.cachedTokens,
    };
  }

  private subagentNodes(state: DshState, children: DshFileRef[], proj: Map<string, ProjCache>): AiSubagentNode[] {
    const nodes = new Map(state.catalogNodes);
    for (const ref of children) {
      const { id, delegationDepth, createdAt } = ref.header;
      const cache = proj.get(id);
      const existing = nodes.get(id);
      const child = this.states.get(id);
      const title = cache?.title || child?.title || child?.firstUserText;
      nodes.set(id, {
        ...existing,
        id,
        name: existing?.name ?? title,
        label: existing?.label ?? title,
        parentId: state.id,
        depth: delegationDepth,
        sessionId: id,
        provider: 'local-file',
        model: displaySelection(child, cache)?.model,
        status: child ? sessionStatus(child.openTurn, child.openTurn ? child.mtimeMs : child.activityAt || createdAt, child.doneMarked) : existing?.status ?? 'unknown',
        startedAt: existing?.startedAt ?? createdAt,
        endedAt: child ? child.lastTurnEndedAt : existing?.endedAt,
        events: child?.events.length,
        control: compactControl({ ...existing?.control, agentPreset: ref.header.agentPreset, title }),
      });
    }
    return [...nodes.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  }

  /** Pending ACP and CLI follow-ups aren't in the desktop inbox yet. Never
   * persist them in summaryOf or they'd survive a cancellation or restart. */
  private liveQueue(id: string): AiQueuedItem[] {
    const acp = this.acpPending.get(id) ?? [];
    const cli = aiControl.get(PROVIDER, id)?.pending ?? [];
    const rows = (entries: PendingMessage[]): AiQueuedItem[] => entries.map(({ id, text, time }) =>
      ({ id, text, time, target: 'next-turn', status: 'queued' }));
    return [...queueGroupItems('acp', rows(acp)), ...queueGroupItems('cli', rows(cli))];
  }

  async updateQueue(args: AiUpdateQueueArgs): Promise<AiUpdateQueueData> {
    const id = this.validateSessionId(args.id, 'ai.updateQueue');
    if (args.queueGroup !== 'acp' && args.queueGroup !== 'cli') {
      throw new AgentError('UNSUPPORTED', '此消息由 DSH 桌面端管理，请在原客户端修改。');
    }
    const { queue } = await this.getSession(id, { limit: 1, tail: true, withRaw: false });
    // The headless process may have drained some messages while loading the inbox.
    // Check its actual pending array and apply synchronously.
    const pending = args.queueGroup === 'acp' ? this.acpPending.get(id) : aiControl.get(PROVIDER, id)?.pending;
    if (!pending) throw queueChanged();
    const rows = this.liveQueue(id).filter(row => row.queueGroup === args.queueGroup);
    applyQueueChange(pending, planQueueChange(rows, args));
    return { provider: PROVIDER, id, queue: [...queue.filter(row => !row.queueGroup), ...this.liveQueue(id)] };
  }

  private queueItems(state: DshState, cache?: ProjCache): AiQueuedItem[] {
    if (cache?.inbox && (cache.inboxSeq ?? -1) >= (state.inboxSeq ?? -1)) return cache.inbox;
    return [...state.inbox['next-turn'], ...state.inbox['next-step']].filter((item): item is AiQueuedItem => !!item);
  }

  private goalOf(state: DshState): Record<string, unknown> | undefined {
    for (let i = state.events.length - 1; i >= 0; i--) {
      const event = state.events[i];
      if (event?.kind === 'goal.change') return event.control;
    }
    return undefined;
  }

  /* ------------------------------------------------------------------ tail */

  follow(id: string, sinceSeq: number, hooks: AiFollowHooks): AiFollowHandle {
    let closed = false;
    let timer: NodeJS.Timeout | null = null;
    let state: DshState | null = null;
    let cursor = Number.isFinite(sinceSeq) ? sinceSeq : -1;
    const emitNew = (): void => {
      if (!state) return;
      const fresh = state.events.filter((e) => e.seq > cursor).sort((a, b) => a.seq - b.seq);
      if (!fresh.length) return;
      cursor = Math.max(cursor, fresh[fresh.length - 1]?.seq ?? cursor);
      hooks.onEvents(fresh);
    };
    const poll = async (): Promise<void> => {
      if (closed) return;
      try {
        if (!state) {
          const ref = (await this.discover()).find((r) => r.header.id === id);
          if (!ref) return;
          state = this.stateFor(ref);
          await this.ensureParsed(state);
          emitNew();
          return;
        }
        const st = await statOrNull(state.file);
        if (!st) return;
        if (Math.round(st.mtimeMs) === Math.round(state.mtimeMs) && st.size === state.size) return;
        await this.ensureParsed(state);
        emitNew();
      } catch (e) {
        hooks.onError?.(e instanceof Error ? e : new Error(String(e)));
      }
    };
    timer = setInterval(() => void poll(), FOLLOW_POLL_MS);
    timer.unref();
    void poll();
    return {
      close: (): void => {
        closed = true;
        if (timer) clearInterval(timer);
        timer = null;
      },
    };
  }

  /* --------------------------------------------------------------- control */

  cliInfo(): DshCli | null {
    return this.cli();
  }

  private requireCli(op: string): DshCli {
    const cli = this.cli();
    if (!cli) {
      throw new AgentError(
        'UNSUPPORTED',
        `${op}: DSH CLI not found (set AIOMNE_DSH_BIN or DSH_CLI / DSH_NODE_EXECUTABLE; a running agent re-probes every few seconds)`,
      );
    }
    return cli;
  }

  private validateSessionId(value: string, op: string): string {
    const id = String(value ?? '');
    if (id === '.' || id === '..' || !/^[A-Za-z0-9._-]{1,200}$/.test(id)) throw new AgentError('BAD_REQUEST', `${op}: invalid session id`);
    return id;
  }

  /** Only an already-owned ACP session or an explicitly model-aware bridge
   * can supply a catalog. Never open a writer to populate a picker. */
  async listModels(id?: string): Promise<AiModelOption[]> {
    if (id !== undefined) {
      this.validateSessionId(id, 'ai.models');
      if (this.acpResumed.has(id)) {
        const options = this.acpControl?.modelOptions(id);
        if (!options?.length) throw new AgentError('UNSUPPORTED', '当前 DSH ACP 会话未提供可用模型。');
        return options;
      }
    }
    const response = await this.postToBridge({ mode: 'models' });
    if (!response?.ok || response.result?.ok !== true) {
      throw new AgentError('UNSUPPORTED', '未获得 DSH 模型列表，请更新桥接插件并打开 DSH 桌面端。');
    }
    return bridgeModels(response.result.models);
  }

  async setModel(args: AiSetModelArgs): Promise<AiSetModelData> {
    const id = this.validateSessionId(args.id, 'ai.setModel');
    if (args.provider !== PROVIDER) throw new AgentError('BAD_REQUEST', '请指定 DSH 会话。');
    const choice = checkedSelection(args.model, args.effort);
    if (this.changingModels.has(id) || this.submitting.has(id) || aiControl.get(PROVIDER, id) || this.acpRuns.has(id)) {
      throw new AgentError('BUSY', 'DSH 正在处理这个会话，请稍后再试。', true);
    }
    this.changingModels.add(id);
    try {
      const ref = (await this.discover()).find(entry => entry.header.id === id);
      if (!ref) throw new AgentError('NOT_FOUND', '未找到 DSH 会话，请刷新列表。');
      if (!editableModelSession(ref.header)) {
        throw new AgentError('MODE_DENIED', '不能通过主会话接口修改 DSH 子代理或内部会话的模型。');
      }
      let actual: { model: string; effort?: string };
      const owned = this.acpResumed.has(id);
      if (owned) {
        const control = this.acpControl;
        if (!control) throw new AgentError('BUSY', 'DSH ACP 连接已断开，请刷新会话。');
        actual = await control.setModel(id, choice.model, choice.effort);
        if (this.acpControl !== control || actual.model !== choice.model ||
            (choice.effort && actual.effort !== choice.effort) || (actual.effort !== undefined && !validEffort(actual.effort))) {
          throw new AgentError('TIMEOUT', 'DSH ACP 未确认所选模型和推理强度，请刷新核对。');
        }
      } else {
        const reply = await this.postToBridge({ mode: 'setModel', sessionId: id, ...choice });
        if (!reply) throw new AgentError('UNSUPPORTED', '请先打开 DSH 桌面端并更新模型切换插件。');
        const { result } = reply;
        if (!reply.ok || result?.ok !== true || result.sessionId !== id ||
            result.model !== choice.model || result.effort !== choice.effort) {
          throw new AgentError('TIMEOUT', 'DSH 桌面端未确认所选模型和推理强度，请刷新核对。');
        }
        actual = choice;
      }
      this.modelWriters.set(id, owned ? 'acp' : 'desktop');
      return { provider: PROVIDER, id, ...actual, appliesFrom: 'nextStep', via: owned ? 'DSH ACP' : 'DSH desktop' };
    } finally {
      // A failed acknowledgement may follow a successful change.
      this.changingModels.delete(id);
      this.projCache = null;
      this.discoverCache = null;
    }
  }

  private spawnControlChild(cli: DshCli, cliArgs: string[], cwd?: string): ChildProcess {
    if (cli.kind === 'electron' && cli.exe && cli.cli) {
      return spawn(cli.exe, ['--expose-internals', cli.cli, ...cliArgs], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(cwd ? { cwd } : {}),
      });
    }
    if (cli.cmd) return spawnCli(cli.cmd, cliArgs, cwd ? { cwd } : {});
    throw new AgentError('UNSUPPORTED', 'no runnable DSH CLI launcher found');
  }

  /**
   * Deliver a user message by resuming the persisted session with the DSH
   * headless profile. The provider process is the control channel: stdout JSON
   * lines are classified and emitted live through `emit`, and the durable copy
   * of the run lands in the session log (which `follow` tails).
   */
  async send(args: AiSendArgs, emit: AiLiveEmit): Promise<AiSendData> {
    const id = this.validateSessionId(args.id, 'ai.send');
    if (this.changingModels.has(id) || this.submitting.has(id)) {
      throw new AgentError('BUSY', 'DSH 正在切换模型或提交消息，请稍后重试。', true);
    }
    this.submitting.add(id);
    try {
      return await this.dispatchSend(args, emit);
    } finally {
      this.submitting.delete(id);
    }
  }

  private async dispatchSend(args: AiSendArgs, emit: AiLiveEmit): Promise<AiSendData> {
    if (!this.cli()) await this.ensureCapabilities();
    this.requireCli('ai.send');
    if (args.attachments?.length && !this.bridgeCapabilities().ok) {
      throw new AgentError(
        'UNSUPPORTED',
        'ai.send: the DSH headless CLI has no attachment channel; images need the AIOmne DSH bridge plugin installed in the desktop app',
      );
    }
    if ((args.model && args.model.trim()) || (args.effort && args.effort.trim())) {
      throw new AgentError('UNSUPPORTED', 'ai.send: DSH headless has no per-turn model/effort override (capabilities.modelSwitch is false)');
    }
    const id = this.validateSessionId(args.id, 'ai.send');
    const permissionMode = args.permissionMode;
    if (permissionMode !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(permissionMode)) {
      throw new AgentError('BAD_REQUEST', 'ai.send: invalid permissionMode');
    }
    const approvalPolicy = args.approvalPolicy;
    if (approvalPolicy !== undefined && !/^(ask|never)$/.test(approvalPolicy)) {
      throw new AgentError('BAD_REQUEST', 'ai.send: approvalPolicy must be "ask" or "never"');
    }
    if (aiControl.get(PROVIDER, id) || this.acpRuns.has(id)) {
      throw new AgentError('BUSY', `ai.send: a run is already in flight for session ${id}`, true);
    }
    // The DSH desktop app owns the sessions it has open (agent preset + write
    // lease), so a second process can never continue them. The bridge plugin runs
    // inside that app and forwards the prompt to its live agent: try it first.
    // A requested permissionMode/approvalPolicy cannot be applied through the host
    // (the session keeps its own policy), but refusing the bridge because of them
    // made every web-UI send fall through to a path that cannot work at all.
    const bridged = await this.sendViaBridge(id, args.text, 'prompt', args.attachments);
    if (bridged) return bridged;
    if (args.attachments?.length) throw this.bridgeImageError();
    const owned = this.acpResumed.has(id);
    if (!owned && this.modelWriters.get(id) === 'desktop') {
      throw new AgentError('BUSY', '未连接到已选择模型的 DSH 桌面端，消息未发送。请恢复连接后重试。', true);
    }
    if (owned || (this.acpEnabled() && this.acpProbe !== 'failed')) {
      try {
        // The ACP child handshake can wedge (a crashed/blocked `dsh --profile
        // acp`), and that must not leave the send pending forever: the UI would
        // sit on "发送中…" with nothing to report.
        return await this.raceWithDeadline(
          this.sendViaAcp(args, emit),
          20_000,
          'ai.send: DSH ACP did not answer in 20s (the ACP child may be wedged)',
        );
      } catch (error) {
        // An existing ACP writer owns the selected route. Even a failed prompt
        // can have reached it. Do not resend via headless or reset its model.
        if (owned || this.acpResumed.has(id) || this.modelWriters.has(id)) throw error;
        if (error instanceof AgentError && (error.code === 'BUSY' || error.code === 'BAD_REQUEST')) throw error;
        if (error instanceof AgentError && error.code === 'TIMEOUT') {
          // Drop the wedged ACP child so the next attach starts a fresh one.
          try {
            this.acpControl?.dispose();
          } catch {
            /* best effort */
          }
          this.acpControl = null;
          this.acpResumed.clear();
          this.acpRuns.clear();
          this.acpEmits.clear();
        }
        // ACP cannot take this session (writer held, handshake failed): fall
        // back to the one-shot headless CLI instead of failing the send.
        this.acpProbe = 'failed';
      }
    }
    if (this.modelWriters.has(id) || await this.hasPendingModel(id)) {
      throw new AgentError('BUSY', '当前 DSH 连接无法保留会话所选模型，消息未发送。请打开桌面端后重试。');
    }
    const baseline = this.states.get(id)?.events.length ?? 0;
    const result = await this.startRun(
      { id, text: args.text, ...(permissionMode ? { permissionMode } : {}), ...(approvalPolicy ? { approvalPolicy } : {}) },
      emit,
      'ai.send',
      [],
    );
    // The headless CLI resolves on spawn, so a session locked by the desktop app
    // would look started while nothing is ever written. Confirm the write when
    // the session is already discovered (the UI always lists before sending; a
    // test shim has no transcript to check).
    const discoverable = Boolean(this.states.get(id));
    if (discoverable) {
      const landed = await this.waitForUserMessage(id, args.text, 15_000, baseline);
      if (!landed) {
        try {
          await aiControl.interrupt(PROVIDER, id);
        } catch {
          /* best effort */
        }
        throw new AgentError(
          'TIMEOUT',
          'DSH 未确认写入消息。请先核对原会话，再检查桌面端和桥接插件是否正在运行。',
          true,
        );
      }
    }
    return result;
  }

  /* --------------------------------------------------------- DSH bridge */

  /** Headless replaces the route on resume. After an agent restart, check
   * only this session's projection rather than scanning every transcript. */
  private async hasPendingModel(id: string): Promise<boolean> {
    const parsed = this.states.get(id);
    if (parsed?.pendingModel) return true;
    try {
      const raw = await fs.promises.readFile(path.join(PROJCACHE_ROOT, id + '.json'), 'utf8');
      const record = asRecord(asRecord(JSON.parse(raw))?.record);
      const row = asRecord(asRecord(record?.rows)?.modelSelection);
      const pending = dshModel(asRecord(row?.val)?.pending, numOr(row?.seq));
      if (!pending) return false;
      return pending.seq === undefined || parsed?.model?.seq === undefined || pending.seq >= parsed.model.seq;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new AgentError('BUSY', '暂时无法核对 DSH 待用模型，请刷新后重试。', true);
    }
  }

  /** Cached "the bridge plugin is installed" answer (its discovery file). */
  private bridgeReady: { at: number; ok: boolean; workspace: boolean; models: boolean } | undefined;

  private desktopHome(): boolean {
    return process.env.AIOMNE_DSH_CONTROL !== 'headless' && path.resolve(DSH_HOME) === path.resolve(homedir(), '.dsh');
  }

  /** Whether the AIOmne DSH bridge plugin published a discovery file. */
  private bridgeCapabilities() {
    const now = Date.now();
    if (this.bridgeReady && now - this.bridgeReady.at < 10_000) return this.bridgeReady;
    let info: Record<string, unknown> | undefined;
    try {
      info = asRecord(JSON.parse(fs.readFileSync(path.join(homedir(), '.aiomne', 'dsh-bridge.json'), 'utf8')));
    } catch {
      // A missing or temporarily unreadable discovery file advertises no bridge.
    }
    const ok = typeof info?.token === 'string' && info.token.length >= 32 && info.path === '/aiomne/prompt' &&
      typeof info.port === 'number' && Number.isInteger(info.port) && info.port >= 1 && info.port <= 65535;
    return this.bridgeReady = {
      at: now, ok, workspace: ok && info?.workspaceApi === 1,
      models: ok && this.desktopHome() && info?.modelApi === 1,
    };
  }

  private bridgeImageError(): AgentError {
    return new AgentError('UNSUPPORTED', 'DSH 未确认接收图片，请检查桌面端桥接插件和原会话后再试。');
  }

  private async sendViaBridge(
    id: string,
    text: string,
    mode: 'prompt' | 'queue' | 'steer' = 'prompt',
    attachments?: AiAttachment[],
  ): Promise<AiSendData | null> {
    // Queue and steer must stay with the active local writer, even if a
    // desktop bridge was installed after the run started.
    if (this.changingModels.has(id)) throw new AgentError('BUSY', 'DSH 正在切换模型，请稍后重试。', true);
    if (this.acpResumed.has(id) || this.acpRuns.has(id) || aiControl.get(PROVIDER, id)) return null;
    const reply = await this.postToBridge({
      sessionId: id, text, mode,
      ...(attachments?.length
        ? { attachments: attachments.map(({ name, mime, dataBase64 }) => ({ name, mime, dataBase64 })) }
        : {}),
    });
    if (!reply) return null;
    const { result } = reply;
    if (!reply.ok || result?.ok !== true || result.delivered !== true || result.sessionId !== id ||
        (attachments?.length && result.images !== attachments.length)) {
      throw new AgentError('INTERNAL', 'DSH 桌面端未确认接收消息，请先核对原会话，避免重复发送。');
    }
    return {
      provider: PROVIDER, id, started: true,
      via: mode === 'prompt' ? 'dsh bridge (host followup)' : `dsh bridge (host ${mode})`,
    };
  }

  /** Only fall back before delivery is possible. Once the bridge receives a
   * request, a lost reply must never trigger a second submission via ACP/CLI. */
  private async postToBridge(body: Record<string, unknown>) {
    const creating = body.mode === 'create';
    const models = body.mode === 'models' || body.mode === 'setModel' || (creating && body.model !== undefined);
    if (models && !this.desktopHome()) return;
    let info: Record<string, unknown> | undefined;
    try {
      info = asRecord(JSON.parse(await fs.promises.readFile(path.join(homedir(), '.aiomne', 'dsh-bridge.json'), 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new AgentError('BUSY', '暂时无法读取 DSH 桌面桥接状态，请稍后重试。', true);
    }
    if (creating && info?.workspaceApi !== 1) return;
    // Legacy plugins ignore unknown create fields and would run the first
    // prompt with their own default model. Require the explicit handshake.
    if (models && info?.modelApi !== 1) return;
    const { port, token } = info ?? {};
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
        typeof token !== 'string' || token.length < 32 || info?.path !== '/aiomne/prompt') {
      throw new AgentError('UNSUPPORTED', 'DSH 桌面桥接配置无效，请检查桌面端插件。');
    }
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${port}/aiomne/prompt`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(creating ? 30_000 : 15_000),
        headers: { 'content-type': 'application/json', 'x-aiomne-token': token },
        body: JSON.stringify(body),
      });
    } catch (error) {
      if ((error as { cause?: NodeJS.ErrnoException }).cause?.code === 'ECONNREFUSED') {
        if (models) throw new AgentError('BUSY', 'DSH 桌面端未连接，请先打开 DeepSeek Harness。', true);
        if (!creating) return;
        throw new AgentError('BUSY', 'DSH 桌面端未连接。请先在这台电脑上打开 DeepSeek Harness，再新建会话。', true);
      }
      if (models && !creating) throw new AgentError('TIMEOUT', '未收到 DSH 模型请求的结果，请刷新核对。');
      throw new AgentError('TIMEOUT', creating
        ? '未收到 DSH 桌面端的创建结果。请先刷新会话列表，避免重复创建。'
        : '未收到 DSH 桌面端的发送结果。请先核对原会话，避免重复发送。');
    }
    // Host authentication errors can be plain text. Never relay host error
    // bodies, which can include local paths, credentials or message text.
    const status = response.status;
    if (status >= 400 && status < 500 && status !== 408) {
      void response.body?.cancel().catch(() => {});
      if (status === 401 || status === 403) {
        throw new AgentError('INTERNAL', 'DSH 桌面端拒绝了桥接请求，请更新 AIOmne DSH 桥接插件并重启 DSH。');
      }
      if (status === 409) {
        if (models) throw new AgentError('BUSY', 'DSH 无法确认模型变更，请刷新并核对原会话。');
        throw new AgentError('BUSY', 'DSH 桌面端无法恢复此会话，请先在桌面端打开原会话。');
      }
      if (models && (status === 400 || status === 422)) {
        throw new AgentError('BAD_REQUEST', 'DSH 模型或推理强度不可用，请检查模型配置或刷新列表。');
      }
      if (body.attachments) {
        throw new AgentError('UNSUPPORTED', `DSH 拒绝接收图片（HTTP ${status}），请检查图片格式和大小。`);
      }
      throw new AgentError('BAD_REQUEST', `DSH 桌面端拒绝了请求（HTTP ${status}），请检查会话和桥接插件。`);
    }
    // A failed create can still return a usable session ID.
    return { ok: response.ok, result: asRecord(await response.json().catch(() => null)) };
  }

  /* ------------------------------------------------------------- ai.new */

  private async createOnDesktop(cwd: string, text: string, choice?: { model: string; effort?: string }): Promise<AiNewData | undefined> {
    if (!this.desktopHome()) return;
    const response = await this.postToBridge({ mode: 'create', cwd, text, ...choice });
    if (!response) return;
    const { result } = response;
    const id = str(result?.sessionId);
    if (!id || id === '.' || id === '..' || !/^[A-Za-z0-9._-]{1,200}$/.test(id)) {
      throw new AgentError('INTERNAL', 'DSH 桌面端未确认创建会话。请检查工作目录和桌面端列表，避免重复提交。');
    }
    if (choice) this.modelWriters.set(id, 'desktop');
    const confirmed = response.ok && result?.ok === true &&
      (!choice || (result.model === choice.model && result.effort === choice.effort));
    const started = confirmed && result.delivered === true;
    return {
      provider: PROVIDER, id, started, via: 'dsh desktop workspace',
      ...(choice && !confirmed
        ? { warning: 'DSH 已创建会话，但未确认所选模型和首条消息。请核对原会话后再发送。' }
        : text && !started ? { warning: 'DSH 已创建会话，但未确认收到首条消息。请核对会话内容后再发送。' } : {}),
    };
  }

  async create(args: AiNewArgs, emit: AiNewEmit): Promise<AiNewData> {
    const result = await this.createSession(args, emit);
    // Let pre-creation scans finish before invalidating their results. They
    // would otherwise hide the new transcript for the whole cache lifetime.
    await Promise.allSettled([this.discovering, this.loadingProjections]);
    this.discoverCache = null;
    this.projCache = null;
    return result;
  }

  private async createSession(args: AiNewArgs, emit: AiNewEmit): Promise<AiNewData> {
    const choice = args.model !== undefined || args.effort !== undefined ? checkedSelection(args.model ?? '', args.effort) : undefined;
    if (!this.cli()) await this.ensureCapabilities();
    const cli = this.requireCli('ai.new');
    if (args.text !== undefined && !args.text.trim()) {
      throw new AgentError('BAD_REQUEST', 'ai.new: text must not be empty when provided');
    }
    const text = String(args.text ?? '').trim();
    if (text.length > 256 * 1024) throw new AgentError('BAD_REQUEST', 'ai.new: text is too long');
    const permissionMode = args.permissionMode;
    if (permissionMode !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(permissionMode)) {
      throw new AgentError('BAD_REQUEST', 'ai.new: invalid permissionMode');
    }
    const approvalPolicy = args.approvalPolicy;
    if (approvalPolicy !== undefined && !/^(ask|never)$/.test(approvalPolicy)) {
      throw new AgentError('BAD_REQUEST', 'ai.new: approvalPolicy must be "ask" or "never"');
    }
    if (args.attachments?.length) {
      throw new AgentError('UNSUPPORTED', 'ai.new: the DSH headless CLI has no attachment channel (capabilities.attach is false)');
    }
    const cwd = await this.validateCreateCwd(args.cwd);
    if (!permissionMode && !approvalPolicy) {
      const desktop = await this.createOnDesktop(cwd ?? process.cwd(), text, choice);
      if (desktop) return desktop;
    }
    if (choice) throw new AgentError('UNSUPPORTED', '指定模型新建会话需要支持模型选择的 DSH 桌面桥接插件，未提交消息。');
    if (this.acpEnabled() && this.acpProbe !== 'failed') {
      let requested = false;
      try {
        const control = this.acp();
        await control.start();
        // ACP requires an absolute cwd; the agent's cwd is the default.
        requested = true;
        const id = await control.newSession(cwd ?? process.cwd());
        this.acpResumed.add(id);
        let started = false;
        if (text) {
          const emitForSession = (sessionId: string, event: AiEvent): void => emit(sessionId, event);
          this.acpEmits.set(id, (event) => emitForSession(id, event));
          this.acpPrompt(control, id, text, (event) => emitForSession(id, event));
          started = true;
        }
        return {
          provider: PROVIDER,
          id,
          started,
          ...(control.pid !== undefined ? { pid: control.pid } : {}),
          via: 'dsh ACP session/new',
        };
      } catch (error) {
        if (requested) throw error;
        this.acpProbe = 'failed';
      }
    }
    if (!text) {
      throw new AgentError('UNSUPPORTED', 'ai.new: the DSH headless profile always runs a task, so text is required to create a session');
    }
    const cliArgs = ['--profile', 'headless', '--json', '-'];
    if (permissionMode) cliArgs.push('--permission-mode', permissionMode);
    if (approvalPolicy) cliArgs.push('--approval-policy', approvalPolicy);
    const via = 'dsh --profile headless --json - (new session)';
    return this.startCreateRun(cli, cliArgs, text, { via, ...(cwd ? { cwd } : {}) }, emit);
  }

  /** `ai.new` cwd: must be an absolute path to an existing directory. */
  private async validateCreateCwd(value: string | undefined): Promise<string | undefined> {
    if (value === undefined || !value.trim()) return undefined;
    const cwd = String(value).trim();
    if (!path.isAbsolute(cwd)) throw new AgentError('BAD_REQUEST', 'ai.new: cwd must be an absolute path');
    const stat = await statOrNull(cwd);
    if (!stat || !stat.isDirectory()) throw new AgentError('BAD_REQUEST', `ai.new: cwd is not a directory: ${cwd}`);
    return cwd;
  }

  /**
   * Spawn one headless run that creates its own session. The task is written to
   * stdin on spawn; the session id arrives as the first stdout record, so the
   * run is registered under a provisional key and re-keyed when it is known.
   */
  private startCreateRun(
    cli: DshCli,
    cliArgs: string[],
    text: string,
    opts: { via: string; cwd?: string },
    emit: AiNewEmit,
  ): Promise<AiNewData> {
    return new Promise<AiNewData>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnControlChild(cli, cliArgs, opts.cwd);
      } catch (e) {
        this.cliResolver.invalidate();
        reject(e instanceof AgentError ? e : new AgentError('UNSUPPORTED', `ai.new: cannot start DSH CLI: ${(e as Error).message}`));
        return;
      }
      let sessionId = '';
      const run = aiControl.startRun({
        provider: PROVIDER,
        id: `pending-${String(child.pid ?? Date.now())}`,
        kind: 'send',
        via: opts.via,
        child,
        emit: (event) => {
          if (sessionId) emit(sessionId, event);
        },
      });
      let settled = false;
      let outBuf = '';
      let errBuf = '';
      let liveErrorEmitted = false;
      let terminalSeen = false;
      const finishCreate = (id: string): void => {
        if (settled) return;
        settled = true;
        resolve({
          provider: PROVIDER,
          id,
          started: true,
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          via: opts.via,
        });
      };
      const emitLine = (line: string): void => {
        if (!line.trim()) return;
        const obj = parseJsonLine(line);
        if (obj === undefined) {
          if (sessionId) {
            emit(sessionId, { seq: nextLiveSeq(), time: Date.now(), kind: 'raw', text: line.slice(0, 4000), control: { source: 'stdout', live: true } });
          }
          return;
        }
        const record = asRecord(obj);
        if (!sessionId && str(record?.type) === 'session') {
          const id = str(record?.sessionId);
          if (!id) return;
          sessionId = id;
          aiControl.rekey(run, id);
          emit(id, {
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'session.meta',
            ...(str(record?.cwd) ? { text: str(record?.cwd) } : {}),
            control: { source: 'dsh.headless', sessionId: id, live: true },
          });
          finishCreate(id);
          return;
        }
        if (!sessionId) return;
        const event = sendEventFrom(obj, nextLiveSeq(), Date.now());
        if (event.kind === 'turn.end') terminalSeen = true;
        emit(sessionId, { ...event, control: { ...(event.control ?? {}), source: 'stdout', live: true } });
      };
      child.on('spawn', () => {
        // `dsh headless -` reads the task from stdin; write it immediately, the
        // session record only arrives afterwards.
        try {
          child.stdin?.end(text);
        } catch {
          /* already closed */
        }
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        outBuf += chunk.toString('utf8');
        if (outBuf.length > SEND_LINE_MAX) {
          if (sessionId) {
            emit(sessionId, {
              seq: nextLiveSeq(),
              time: Date.now(),
              kind: 'raw',
              text: outBuf.slice(0, 4000),
              control: { source: 'stdout', live: true, truncated: true },
            });
          }
          outBuf = '';
        }
        let nl = outBuf.indexOf('\n');
        while (nl >= 0) {
          const line = outBuf.slice(0, nl);
          outBuf = outBuf.slice(nl + 1);
          emitLine(line);
          nl = outBuf.indexOf('\n');
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        errBuf += chunk.toString('utf8');
        if (errBuf.length > 64 * 1024) errBuf = errBuf.slice(-64 * 1024);
      });
      child.on('error', (error) => {
        if (!settled) {
          settled = true;
          this.cliResolver.invalidate();
          aiControl.finish(run);
          reject(new AgentError('UNSUPPORTED', `ai.new: failed to run DSH CLI: ${error.message}`));
        } else if (sessionId) {
          emit(sessionId, {
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'error',
            text: error.message,
            control: { source: 'dsh', live: true },
          });
        }
      });
      child.on('close', (code) => {
        if (outBuf.trim()) emitLine(outBuf);
        outBuf = '';
        const tail = errBuf.trim();
        if (sessionId) {
          if (code !== 0 && !run.interrupted && !liveErrorEmitted) {
            liveErrorEmitted = true;
            emit(sessionId, {
              seq: nextLiveSeq(),
              time: Date.now(),
              kind: 'error',
              text: tail || `DSH headless exited with code ${String(code)}`,
              control: { source: 'stderr', exitCode: code, live: true },
            });
          }
          if (!terminalSeen || code !== 0 || run.interrupted) {
            emit(sessionId, {
              seq: nextLiveSeq(),
              time: Date.now(),
              kind: 'turn.end',
              control: {
                source: 'ai.new',
                exitCode: code,
                ...(run.interrupted ? { interrupted: true } : {}),
                live: true,
                via: opts.via,
              },
            });
          }
        }
        aiControl.finish(run);
        if (!settled) {
          settled = true;
          reject(
            new AgentError(
              'UNSUPPORTED',
              `ai.new: DSH CLI exited before reporting a session id (code ${String(code)})${tail ? `: ${tail.slice(0, 400)}` : ''}`,
            ),
          );
        }
      });
    });
  }

  /**
   * `ai.queue` for dsh: there is no queue CLI, so AIOmne keeps a per-session
   * FIFO while a AIOmne-driven headless run is active. When the run exits, the
   * queued messages are dispatched in order as follow-up headless runs (each
   * entry becomes the next resume task). Without an active run there is nothing
   * to queue into — the caller should use `ai.send`.
   */
  async queue(args: AiQueueArgs, emit: AiLiveEmit): Promise<AiQueueData> {
    if (!this.cli()) await this.ensureCapabilities();
    this.requireCli('ai.queue');
    const id = this.validateSessionId(args.id, 'ai.queue');
    const text = String(args.text ?? '');
    if (!text.trim() && !args.attachments?.length) throw new AgentError('BAD_REQUEST', 'ai.queue: text or images required');
    if (text.length > 256 * 1024) throw new AgentError('BAD_REQUEST', 'ai.queue: text is too long');
    // A session the desktop app holds has no AIOmne-driven child to queue into:
    // hand the text to the host agent, which delivers it as the next turn.
    const bridged = await this.sendViaBridge(id, text, 'queue', args.attachments);
    if (bridged) {
      emit({
        seq: nextLiveSeq(),
        time: Date.now(),
        kind: 'queue.enqueue',
        text,
        control: { source: 'ai.queue', target: 'next-turn', live: true, position: 1, images: args.attachments?.length },
      });
      return { provider: PROVIDER, id, queued: true, position: 1, pending: 1, via: 'dsh bridge (host next-turn)' };
    }
    // ACP and the CLI can only deliver text. Never strip images or replay
    // a message whose bridge acknowledgement may have been lost.
    if (args.attachments?.length) throw this.bridgeImageError();
    if (this.acpEnabled() && this.acpProbe !== 'failed' && this.acpRuns.has(id)) {
      const pending = this.acpPending.get(id) ?? [];
      pending.push({ id: randomUUID(), text, time: Date.now() });
      this.acpPending.set(id, pending);
      emit({
        seq: nextLiveSeq(),
        time: Date.now(),
        kind: 'queue.enqueue',
        text,
        control: { source: 'ai.queue', target: 'next-turn', live: true, fifo: true, position: pending.length },
      });
      return { provider: PROVIDER, id, queued: true, position: pending.length, pending: pending.length, via: 'dsh ACP fifo' };
    }
    const queued = aiControl.enqueue(PROVIDER, id, text);
    const run = aiControl.get(PROVIDER, id);
    if (!queued || !run) {
      throw new AgentError(
        'UNSUPPORTED',
        `ai.queue: no AIOmne-driven run is active for session ${id} — dsh queue only holds messages for an in-flight run; use ai.send to start a turn`,
      );
    }
    emit({
      seq: nextLiveSeq(),
      time: Date.now(),
      kind: 'queue.enqueue',
      text,
      control: { source: 'ai.queue', target: 'next-turn', live: true, fifo: true, position: queued.position },
    });
    return { provider: PROVIDER, id, queued: true, position: queued.position, pending: queued.pending, via: `${run.via} fifo` };
  }

  /**
   * `ai.steer` for dsh: the headless CLI is one-shot, so the honest channel is
   * stop-and-resume — interrupt the AIOmne-driven run, then start a new run on
   * the same persisted session with the steering text. Watchers see a `steer`
   * event first (`control.mode = interrupt-resume`), then the interrupted
   * `turn.end`, then the new run. `capabilities.steerMode` says so.
   */
  async steer(args: AiSteerArgs, emit: AiLiveEmit): Promise<AiSteerData> {
    if (!this.cli()) await this.ensureCapabilities();
    this.requireCli('ai.steer');
    const id = this.validateSessionId(args.id, 'ai.steer');
    const text = String(args.text ?? '').trim();
    if (!text) throw new AgentError('BAD_REQUEST', 'ai.steer: text must not be empty');
    if (text.length > 256 * 1024) throw new AgentError('BAD_REQUEST', 'ai.steer: text is too long');
    // A session the desktop app holds runs inside that app: steer its live agent
    // directly (next-step input) instead of interrupting a child we do not own.
    const bridged = await this.sendViaBridge(id, text, 'steer');
    if (bridged) {
      emit({
        seq: nextLiveSeq(),
        time: Date.now(),
        kind: 'steer',
        text,
        control: { source: 'dsh bridge', live: true },
      });
      return { provider: PROVIDER, id, steered: true, via: 'dsh bridge (host steer)' };
    }
    if (this.acpEnabled() && this.acpProbe !== 'failed' && this.acpRuns.has(id)) {
      emit({
        seq: nextLiveSeq(),
        time: Date.now(),
        kind: 'steer',
        text,
        control: { source: 'dsh.acp', mode: 'interrupt-resume', live: true },
      });
      await this.acpControl?.cancel(id);
      const run = this.acpRuns.get(id);
      if (run) await Promise.race([run.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
      this.acpPending.delete(id);
      await this.sendViaAcp({ provider: PROVIDER, id, text }, emit);
      return { provider: PROVIDER, id, steered: true, via: 'dsh ACP (session/cancel + session/prompt)' };
    }
    const active = aiControl.get(PROVIDER, id);
    if (!active) {
      throw new AgentError(
        'UNSUPPORTED',
        'ai.steer: no AIOmne-driven DSH run is active for this session — dsh steer = interrupt + resume, so there must be a run to redirect; use ai.send for a new turn',
      );
    }
    emit({
      seq: nextLiveSeq(),
      time: Date.now(),
      kind: 'steer',
      text,
      control: { source: 'dsh.headless', mode: 'interrupt-resume', live: true },
    });
    const stopped = await aiControl.interrupt(PROVIDER, id);
    // Let the killed child's close handler publish turn.end before the new run.
    await Promise.race([active.exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
    // Windows: give the killed cmd.exe tree a moment to release the pipe handles
    // before the resumed run opens its own.
    await new Promise((resolve) => setTimeout(resolve, 500));
    // Resume the same persisted session with the steering text as the next task.
    await this.send({ provider: PROVIDER, id, text }, emit);
    return {
      provider: PROVIDER,
      id,
      steered: true,
      via: `dsh --profile headless (interrupt${stopped.exitCode !== undefined ? ` ${String(stopped.exitCode)}` : ''} + resume)`,
    };
  }

  /** Kill the active headless child for this session (whole process tree). */
  async interrupt(args: AiInterruptArgs): Promise<AiInterruptData> {
    if (!this.cli()) await this.ensureCapabilities();
    this.requireCli('ai.interrupt');
    const id = this.validateSessionId(args.id, 'ai.interrupt');
    if (this.acpEnabled() && this.acpProbe !== 'failed' && this.acpRuns.has(id)) {
      await this.acpControl?.cancel(id);
      const dropped = this.acpPending.get(id)?.length ?? 0;
      this.acpPending.delete(id);
      return {
        provider: PROVIDER,
        id,
        interrupted: true,
        active: true,
        via: 'dsh ACP session/cancel',
        ...(dropped ? { queuedDropped: dropped } : {}),
      };
    }
    const result = await aiControl.interrupt(PROVIDER, id);
    return {
      provider: PROVIDER,
      id,
      interrupted: result.interrupted,
      active: result.interrupted,
      ...(result.pid !== undefined ? { pid: result.pid } : {}),
      ...(result.via ? { via: result.via } : {}),
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.pendingDropped ? { queuedDropped: result.pendingDropped } : {}),
    };
  }

  /* ----------------------------------------------------------- approvals */

  /** Pending ACP permission requests of one session (merged into ai.session). */
  pendingApprovals(id: string): AiPendingApproval[] {
    return this.acpControl?.approvals.list(id) ?? [];
  }

  /** `ai.approve`: answer a pending ACP `session/request_permission`. */
  async approve(args: AiApproveArgs, emit: AiLiveEmit): Promise<AiApproveData> {
    const id = this.validateSessionId(args.id, 'ai.approve');
    const scope = args.scope ?? 'once';
    const answered = this.acpControl?.approvals.answer(args.requestId, args.decision, scope) ?? false;
    if (!answered) {
      throw new AgentError(
        'NOT_FOUND',
        `ai.approve: no pending ACP permission ${args.requestId} for session ${id} (unknown or already resolved)`,
      );
    }
    emit({
      seq: nextLiveSeq(),
      time: Date.now(),
      kind: 'approval.policy',
      text: `${args.decision}${scope === 'session' ? ' (session)' : ''}`,
      control: { source: 'dsh.acp', requestId: args.requestId, decision: args.decision, scope, live: true },
    });
    return {
      provider: PROVIDER,
      id,
      requestId: args.requestId,
      decision: args.decision,
      scope,
      answered: true,
      via: 'dsh ACP session/request_permission',
    };
  }

  /** Shut the ACP child down with the agent (pending approvals are cancelled). */
  dispose(): void {
    this.acpControl?.dispose();
    this.acpControl = null;
    this.acpEmits.clear();
    this.acpRuns.clear();
    this.acpPending.clear();
  }

  private buildCliArgs(spec: DshRunSpec): string[] {
    const cliArgs = ['--profile', 'headless', '--session-id', spec.id, '--json', '-'];
    if (spec.permissionMode) cliArgs.push('--permission-mode', spec.permissionMode);
    if (spec.approvalPolicy) cliArgs.push('--approval-policy', spec.approvalPolicy);
    return cliArgs;
  }

  /** Spawn one headless run and wire its stdout/stderr/close lifecycle. */
  private startRun(
    spec: DshRunSpec,
    emit: AiLiveEmit,
    source: 'ai.send' | 'queue',
    seedPending: PendingMessage[],
  ): Promise<AiSendData> {
    const cli = this.requireCli(source === 'ai.send' ? 'ai.send' : 'ai.queue');
    const via = `dsh --profile headless --session-id ${spec.id} --json -`;
    return new Promise<AiSendData>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnControlChild(cli, this.buildCliArgs(spec));
      } catch (e) {
        // A cached launcher that no longer spawns must be re-probed next call.
        this.cliResolver.invalidate();
        reject(
          e instanceof AgentError
            ? e
            : new AgentError('UNSUPPORTED', `${source}: cannot start DSH CLI: ${(e as Error).message}`),
        );
        return;
      }
      const run = aiControl.startRun({
        provider: PROVIDER,
        id: spec.id,
        kind: 'send',
        via,
        child,
        emit,
        pending: seedPending,
      });
      let settled = false;
      let outBuf = '';
      let errBuf = '';
      let liveErrorEmitted = false;
      let terminalSeen = false;
      const emitLine = (line: string): void => {
        if (!line.trim()) return;
        const obj = parseJsonLine(line);
        if (obj === undefined) {
          emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'raw',
            text: line.slice(0, 4000),
            control: { source: 'stdout', live: true },
          });
          return;
        }
        const event = sendEventFrom(obj, nextLiveSeq(), Date.now());
        if (event.kind === 'turn.end') terminalSeen = true;
        emit({ ...event, control: { ...(event.control ?? {}), source: 'stdout', live: true } });
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        outBuf += chunk.toString('utf8');
        if (outBuf.length > SEND_LINE_MAX) {
          emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'raw',
            text: outBuf.slice(0, 4000),
            control: { source: 'stdout', live: true, truncated: true },
          });
          outBuf = '';
        }
        let nl = outBuf.indexOf('\n');
        while (nl >= 0) {
          const line = outBuf.slice(0, nl);
          outBuf = outBuf.slice(nl + 1);
          emitLine(line);
          nl = outBuf.indexOf('\n');
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        errBuf += chunk.toString('utf8');
        if (errBuf.length > 64 * 1024) errBuf = errBuf.slice(-64 * 1024);
      });
      child.on('error', (error) => {
        if (!settled) {
          settled = true;
          this.cliResolver.invalidate();
          aiControl.finish(run);
          reject(new AgentError('UNSUPPORTED', `${source}: failed to run DSH CLI: ${error.message}`));
        } else {
          emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'error',
            text: error.message,
            control: { source: 'dsh', live: true },
          });
        }
      });
      child.on('spawn', () => {
        if (settled) return;
        settled = true;
        // The task is read from stdin by `dsh headless -` (no shell quoting risk).
        try {
          child.stdin?.end(spec.text);
        } catch {
          /* already closed */
        }
        resolve({
          provider: PROVIDER,
          id: spec.id,
          started: true,
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          via,
        });
      });
      child.on('close', (code) => {
        if (outBuf.trim()) emitLine(outBuf);
        outBuf = '';
        const tail = errBuf.trim();
        // A cancelled run is not a provider error: interrupt() reports it.
        if (code !== 0 && !run.interrupted && !liveErrorEmitted) {
          liveErrorEmitted = true;
          emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'error',
            text: tail || `DSH headless exited with code ${String(code)}`,
            control: { source: 'stderr', exitCode: code, live: true },
          });
        }
        // A clean run may already have closed its turn via stdout (`turn/end`);
        // synthesize turn.end only when the child died without one.
        if (!terminalSeen || code !== 0 || run.interrupted) {
          emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'turn.end',
            control: {
              source,
              exitCode: code,
              ...(run.interrupted ? { interrupted: true } : {}),
              live: true,
              via,
            },
          });
        }
        const { pending } = aiControl.finish(run);
        if (!run.interrupted && pending.length) this.dispatchPending(spec, emit, pending);
        if (!settled) {
          settled = true;
          reject(
            new AgentError(
              'UNSUPPORTED',
              `${source}: DSH CLI exited before it started (code ${String(code)})${tail ? `: ${tail.slice(0, 400)}` : ''}`,
            ),
          );
        }
      });
    });
  }

  /** Drain the FIFO: dispatch the next queued message as a follow-up run. */
  private dispatchPending(spec: DshRunSpec, emit: AiLiveEmit, pending: PendingMessage[]): void {
    const next = pending[0];
    const rest = pending.slice(1);
    if (!next) return;
    emit({
      seq: nextLiveSeq(),
      time: Date.now(),
      kind: 'queue.dequeue',
      text: next.text,
      control: { source: 'ai.queue', target: 'next-turn', dispatched: true, live: true },
    });
    void this.startRun({ ...spec, text: next.text }, emit, 'queue', rest).catch((e: unknown) => {
      emit({
        seq: nextLiveSeq(),
        time: Date.now(),
        kind: 'error',
        text: `ai.queue dispatch failed: ${(e as Error).message}`,
        control: { source: 'ai.queue', live: true },
      });
      this.dispatchPending(spec, emit, rest);
    });
  }
}

/** One AIOmne-driven dsh run (send, a queued message dispatched as a run, or a steer resume). */
interface DshRunSpec {
  id: string;
  text: string;
  permissionMode?: string;
  approvalPolicy?: string;
}

/* ------------------------------------------------------------------ helpers */

function numOr(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** dsh model usage → normalized AiUsage (cache reads/writes kept explicit). */
function dshUsage(usage: Record<string, unknown> | undefined): AiUsage | undefined {
  if (!usage) return undefined;
  const input = numOr(usage.uncachedInputTokens) ?? numOr(usage.inputTokens);
  const output = numOr(usage.outputTokens);
  const cacheRead = numOr(usage.cacheReadTokens) ?? 0;
  const cacheWrite = numOr(usage.cacheWriteTokens) ?? 0;
  if (input === undefined && output === undefined && !cacheRead && !cacheWrite) return undefined;
  return {
    input: (input ?? 0) + cacheWrite,
    output: output ?? 0,
    cached: cacheRead,
    total: numOr(usage.totalTokens) ?? (input ?? 0) + cacheWrite + cacheRead + (output ?? 0),
  };
}

/** Read only accounting facts, without populating full session detail for
 * every cached summary. DSH's desktop counters exclude compaction/summary. */
async function scanDshUsage(file: string, calls: UsageCalls): Promise<void> {
  const buf = await fs.promises.readFile(file);
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let offset = 0;
  let contextModel: string | undefined;
  function consume(line: string): void {
    if (!line.trim()) return;
    const event = asRecord(parseJsonLine(line));
    if (!event) { calls.partial = true; return; }
    const data = asRecord(event.data);
    if (!data) return;
    if (event.type === 'request/context' || event.type === 'model/selection') {
      contextModel = str(data.model) || contextModel;
      return;
    }
    if (event.type !== 'assistant/message') return;
    const message = asRecord(data.message);
    const usage = asRecord(data.usage) ?? asRecord(message?.usage);
    if (!usage) return;
    const model = str(asRecord(message?.source)?.model) || str(data.model) || str(message?.model);
    const id = str(message?.id) || str(data.messageId) || numOr(event.seq);
    calls.record(id, dshUsage(usage), model, contextModel);
  }
  for (const frame of scanZstdFrames(buf)) {
    offset = frame.offset + frame.length;
    const text = decoder.write(decompressFrame(buf.subarray(frame.offset, offset)));
    const lines = (pending + text).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) consume(line);
  }
  consume(pending + decoder.end());
  if (offset < buf.length) calls.partial = true;
}

/** The desktop projection is a cumulative session total, never an extra call.
 * Keep exact attribution when possible. A last-used model cannot identify all
 * of the missing calls in a mixed-model session. */
function projectedUsage(session: LocalSessionUsage, projection?: ProjCache): LocalSessionUsage {
  const totals = projection?.tokens;
  if (!totals || !(totals.input || totals.output || totals.cached)) return session;
  const delta = { ...totals };
  for (const { tokens } of session.models) {
    delta.input -= tokens.input;
    delta.output -= tokens.output;
    delta.cached -= tokens.cached ?? 0;
  }
  if (!delta.input && !delta.output && !delta.cached) return session;
  const conflict = delta.input < 0 || delta.output < 0 || delta.cached < 0;
  const hint = projection?.lastUsedModel?.model.trim();
  const model = session.models.length > 1 ? undefined : hint || session.models[0]?.model;
  const missing = { ...(model && { model, estimated: true }), tokens: conflict ? totals : delta };
  const models = combineModels(conflict ? [missing] : [...session.models, missing]);
  return { id: session.id, models, partial: true };
}

/** The DSH log uses the user role for context injected by the runtime too. */
function dshInput(data: Record<string, unknown>) {
  const source = str(asRecord(data.source)?.kind) ?? str(data.source);
  const text = dshMessageText(data);
  return { source, text, prompt: (!source || source === 'user') && !!text.trim() };
}

function userEvent(event: AiEvent, data: Record<string, unknown>): AiEvent {
  const { source, text, prompt } = dshInput(data);
  const contentTypes = asArray(data.content).map((block) => str(asRecord(block)?.type)).filter(Boolean);
  return {
    ...event,
    kind: prompt ? 'message.user' : 'message.system',
    role: prompt ? 'user' : 'system',
    text,
    control: compactControl({
      ...event.control, sourceKind: source, messageId: str(data.id),
      contentTypes: contentTypes.some((type) => type !== 'text') ? contentTypes : undefined,
    }),
  };
}

function inboxItem(raw: unknown, target: 'next-turn' | 'next-step', event?: AiEvent): AiQueuedItem | undefined {
  const data = asRecord(raw);
  if (!data) return undefined;
  const { text, prompt } = dshInput(data);
  if (!prompt) return undefined;
  const blocks = asArray(data.content);
  const images = blocks.filter((block) => asRecord(block)?.type === 'image').length;
  const caption = images ? dshMessageText({ content: blocks.filter((block) => asRecord(block)?.type !== 'image') }) : text;
  return { id: str(data.id), text: caption, ...(images ? { images } : {}), time: event?.time, seq: event?.seq, target, status: 'queued' };
}

/** Use the same content rules for durable records and headless CLI output. */
function assistantEvent(event: AiEvent, data: Record<string, unknown>): AiEvent {
  const content = asRecord(data.message)?.content;
  const blocks = asArray(content).map(asRecord);
  const extract = (type: string) => blocks
    .filter((block) => block?.type === type)
    .map((block) => str(block?.text))
    .filter(Boolean)
    .join('\n');
  const text = str(content) ?? extract('text');
  const tools = blocks.filter((block) => block?.type === 'tool-call').map((block) => str(block?.name) ?? 'unknown');
  const base = { ...event, turn: numOr(data.turn), step: numOr(data.step) };
  if (tools.length) base.control = { ...base.control, toolCalls: tools };
  if (text.trim()) return { ...base, kind: 'message.assistant', role: 'assistant', text };
  const reasoning = extract('reasoning');
  if (reasoning.trim()) return { ...base, kind: 'reasoning', role: 'reasoning', text: reasoning };
  // The actual tool calls follow as tool/call records. Keep the envelope's
  // sequence and usage in the detail stream without creating an empty reply.
  return { ...base, kind: 'raw' };
}

/** Text of a dsh message record ({content:[{type:'text',text}]}). */
function dshMessageText(message: unknown): string {
  const rec = asRecord(message);
  if (!rec) return '';
  if (typeof rec.content === 'string') return rec.content;
  return asArray(rec.content)
    .map((block) => {
      const b = asRecord(block);
      if (!b) return '';
      if (str(b.type) === 'text') return str(b.text) ?? '';
      if (str(b.type) === 'tool-addition') return `[tool: ${str(b.toolName) ?? '?'}]`;
      if (str(b.type) === 'image') return '[image]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Map one live `dsh headless --json` stdout record to a normalized event. */
function sendEventFrom(obj: unknown, seq: number, now: number): AiEvent {
  const rec = asRecord(obj);
  if (!rec) return { seq, time: now, kind: 'raw', raw: obj };
  const type = str(rec.type) ?? 'unknown';
  const data = asRecord(rec.data) ?? rec;
  const base: AiEvent = { seq, time: numOr(rec.time) ?? now, kind: 'raw' };
  switch (type) {
    case 'turn/start':
      return { ...base, kind: 'turn.start', turn: numOr(data.turn) };
    case 'turn/end':
      return { ...base, kind: 'turn.end', turn: numOr(data.turn) };
    case 'step/start':
      return { ...base, kind: 'step.start', turn: numOr(data.turn), step: numOr(data.step) };
    case 'step/end':
      return { ...base, kind: 'step.end', turn: numOr(data.turn), step: numOr(data.step) };
    case 'assistant/message':
      return assistantEvent({ ...base, control: { live: true } }, data);
    case 'user/message':
      return userEvent({ ...base, control: { live: true } }, data);
    case 'tool/call': {
      let input: unknown = data.arguments;
      if (typeof input === 'string') {
        const parsed = parseJsonLine(input);
        if (parsed !== undefined) input = parsed;
      }
      return { ...base, kind: 'tool.call', turn: numOr(data.turn), step: numOr(data.step), tool: makeTool({ name: str(data.name) ?? 'unknown', id: str(data.callId), input, status: 'running' }), control: { live: true } };
    }
    case 'tool/result': {
      const message = asRecord(data.message);
      const output = asArray(message?.content)
        .map((block) => str(asRecord(block)?.text) ?? '')
        .filter(Boolean)
        .join('\n');
      return { ...base, kind: 'tool.result', turn: numOr(data.turn), step: numOr(data.step), tool: makeTool({ name: 'unknown', id: str(data.toolCallId), output, status: 'ok' }), ...(output ? { text: output } : {}), control: { live: true } };
    }
    case 'error':
      return { ...base, kind: 'error', text: str(data.message) ?? str(rec.message) ?? 'provider error' };
    default:
      return { ...base, kind: 'raw', raw: obj };
  }
}

export function createDshAdapter(): DshAdapter {
  return new DshAdapter();
}
