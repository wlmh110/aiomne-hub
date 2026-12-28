// Provider control plane (phase 2): CLI resolution, the child-process registry,
// per-session live run state, live event sequencing and interrupt.
//
// The data layer in ./index.ts only *observes* provider transcripts. This module
// owns the write side: it finds the provider CLI, spawns one child per control
// action, remembers which AIOmne-driven run is active for which session, and
// provides the shared infrastructure every adapter needs:
//
// - `resolveCodexCli()` / `CodexCliResolver` — where the Codex CLI lives
//   (explicit override, unmanaged PATH, registered desktop package, legacy installs).
// - `spawnCli()` — spawn an argv array across exe/cmd launchers without ever
//   passing user text through a shell.
// - `killProcessTree()` — whole-tree kill (a Windows cmd shim owns its child).
// - `nextLiveSeq()` — synthetic, strictly increasing seqs for live provider
//   stdout. They start at LIVE_SEQ_BASE, far above transcript seqs (source line
//   index / provider event seq), so a live event can never collide with a durable
//   event in `ai.session` pagination or replay.
// - `AiControlPlane` — session-keyed registry of active child runs. Adapters
//   register a run when they spawn a CLI; interrupt kills it and reports the exit
//   code; the adapter's `close` handler publishes the final events through the
//   stored `emit` callback, which is the `ai.session` watch bus from
//   `AiRegistry.emitSessionEvent`.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AiEvent } from '@aiomne/protocol';
import { AgentError } from '../errors.js';

/* ------------------------------------------------------------- live seqs */

/**
 * First synthetic seq handed to live provider output. Transcript seqs are line
 * indexes / provider sequence numbers (small non-negative integers), so the live
 * domain starts at 1e12: monotonic, globally unique, and impossible to confuse
 * with a durable event.
 */
export const LIVE_SEQ_BASE = 1_000_000_000_000;
let liveSeq = LIVE_SEQ_BASE;

/** Next synthetic seq for one live provider event (strictly increasing). */
export function nextLiveSeq(): number {
  liveSeq += 1;
  return liveSeq;
}

/** True when `seq` belongs to the live (non-durable) domain. */
export function isLiveSeq(seq: number): boolean {
  return seq >= LIVE_SEQ_BASE;
}

/* ------------------------------------------------------- codex CLI lookup */

export interface CodexCli {
  /** Absolute path of the Codex CLI executable (exe or cmd shim). */
  path: string;
  /** How the CLI was discovered, for `ai.send`/`ai.sessions` diagnostics. */
  via: string;
}

/** null means definitely gone. A temporary ACL or sharing error is inconclusive. */
function cliFile(candidate: string): fs.Stats | null | undefined {
  try {
    const file = fs.statSync(candidate);
    return file.isFile() ? file : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
  }
}

/**
 * Newer Codex installs keep the CLI outside the MSIX package, one folder per
 * build: `%LOCALAPPDATA%\OpenAI\Codex\bin\<build-id>\codex.exe`. Upgrades add a
 * folder instead of replacing the old one, so the newest executable wins.
 */
export function findCodexInLocalAppData(localAppData = process.env.LOCALAPPDATA): CodexCli | null {
  if (process.platform !== 'win32' || !localAppData) return null;
  const binRoot = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
  const direct = path.join(binRoot, 'codex.exe');
  const directFile = cliFile(direct);
  let best = directFile ? { cli: { path: direct, via: 'LocalAppData CLI (bin)' }, at: directFile.mtimeMs } : null;
  let builds: fs.Dirent[];
  try {
    builds = fs.readdirSync(binRoot, { withFileTypes: true });
  } catch {
    return best?.cli ?? null;
  }
  for (const build of builds) {
    if (!build.isDirectory()) continue;
    const exe = path.join(binRoot, build.name, 'codex.exe');
    const at = cliFile(exe)?.mtimeMs;
    if (at === undefined) continue;
    if (!best || at > best.at) best = { cli: { path: exe, via: `LocalAppData CLI (${build.name})` }, at };
  }
  return best?.cli ?? null;
}

function windowsAppsRoots(): string[] {
  const roots = new Set<string>();
  for (const key of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const value = process.env[key];
    if (value) roots.add(path.join(value, 'WindowsApps'));
  }
  if (process.platform === 'win32') roots.add('C:\\Program Files\\WindowsApps');
  return [...roots];
}

/**
 * The Codex desktop app ships a full CLI at
 * `<WindowsApps>/OpenAI.Codex_<version>_<arch>__<publisher>/app/resources/codex.exe`.
 * Directory listings may include staged updates or old packages still in use.
 * Only scan them if the current user's AppX registration was unavailable.
 */
function findCodexInWindowsApps(): CodexCli | null {
  for (const root of windowsAppsRoots()) {
    try {
      const packages = fs
        .readdirSync(root)
        .filter((name) => /^OpenAI\.Codex_/i.test(name))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const name of packages) {
        const exe = path.join(root, name, 'app', 'resources', 'codex.exe');
        if (cliFile(exe)) return { path: exe, via: `WindowsApps glob (${name})` };
      }
    } catch {
      /* WindowsApps is often not listable. */
    }
  }
  return null;
}

const registrationArgs = ['-NoProfile', '-NonInteractive', '-Command',
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
  'Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | ForEach-Object { $_.InstallLocation }'];
const registrationOptions = { encoding: 'utf8', windowsHide: true, timeout: 8000 } as const;

function registeredInstall(out: string): CodexCli | null {
  for (const line of out.split(/\r?\n/)) {
    const dir = line.trim();
    if (!path.isAbsolute(dir)) continue;
    const exe = path.join(dir, 'app', 'resources', 'codex.exe');
    if (cliFile(exe)) return { path: exe, via: 'WindowsApps package (Get-AppxPackage)' };
  }
  return null;
}

function registeredCodexCli(): CodexCli | null {
  try {
    const out = execFileSync('powershell.exe', registrationArgs, {
      ...registrationOptions,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return registeredInstall(out);
  } catch {
    /* PowerShell unavailable or no packaged Codex app */
  }
  return null;
}

function registeredCodexCliAsync(): Promise<CodexCli | null> {
  return new Promise<string>((resolve) => {
    execFile('powershell.exe', registrationArgs, registrationOptions, (err, stdout) => resolve(err ? '' : stdout));
  }).then(registeredInstall, () => null);
}

/**
 * A scheduled task may have no Codex on PATH even though the desktop is
 * installed. Compare both install layouts by binary mtime, just as we do
 * for per-user builds. A stale LocalAppData build can lack thread/queue/add.
 */
export function preferNewerCodexInstall(local: CodexCli | null, packaged: CodexCli | null): CodexCli | null {
  if (!local || !packaged) return local ?? packaged;
  const localTime = cliFile(local.path)?.mtimeMs ?? 0;
  const packagedTime = cliFile(packaged.path)?.mtimeMs ?? 0;
  return packagedTime > localTime ? packaged : local;
}

/**
 * Resolve the Codex CLI in this order:
 *   1. explicit `AIOMNE_CODEX_BIN` (a bad value never falls through — tests and
 *      operators must be able to scope it),
 *   2. ordinary PATH installs, e.g. npm shims,
 *   3. the current user's registered Windows package, then older layouts.
 * `AIOMNE_CODEX_DISABLE=1` forces "no control CLI" (capability gating tests,
 * read-only agents).
 */
function findCliCandidate(): CodexCli | null | { legacy: CodexCli | null } {
  if (process.env.AIOMNE_CODEX_DISABLE === '1') return null;
  const explicit = process.env.AIOMNE_CODEX_BIN?.trim();
  if (explicit) return cliFile(explicit) ? { path: explicit, via: 'AIOMNE_CODEX_BIN' } : null;
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex'];
  let legacy: CodexCli | null = null;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    if (process.platform === 'win32') {
      const normalized = path.normalize(dir).replace(/\\+$/, '');
      // App execution aliases keep the same path across upgrades. The package's
      // app\Codex.exe is the GUI, distinct from app\resources\codex.exe.
      if (/\\Microsoft\\WindowsApps(?:\\OpenAI\.Codex_[^\\]+)?$/i.test(normalized) ||
          /\\WindowsApps\\OpenAI\.Codex_[^\\]+(?:\\app)?$/i.test(normalized)) continue;
      if (/\\WindowsApps\\OpenAI\.Codex_[^\\]+\\app\\resources$/i.test(normalized) ||
          /\\OpenAI\\Codex\\bin(?:\\[^\\]+)?$/i.test(normalized)) {
        const exe = path.join(dir, 'codex.exe');
        if (!legacy && cliFile(exe)) legacy = { path: exe, via: 'PATH' };
        continue;
      }
    }
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (cliFile(candidate)) return { path: candidate, via: 'PATH' };
    }
  }
  if (process.platform !== 'win32') return null;
  return { legacy };
}

function fallbackInstall(legacy: CodexCli | null): CodexCli | null {
  return preferNewerCodexInstall(findCodexInLocalAppData(), findCodexInWindowsApps()) ?? legacy;
}

/** Synchronous entry point for standalone tools only. */
export function resolveCodexCli(): CodexCli | null {
  const hit = findCliCandidate();
  if (!hit || !('legacy' in hit)) return hit;
  return registeredCodexCli() ?? fallbackInstall(hit.legacy);
}

/** Cached resolver (the LocalAppData/WindowsApps probes can cost a few hundred ms). */
export class CodexCliResolver {
  private cached: { at: number; cli: CodexCli | null; explicit: string | undefined } | null = null;
  private pending?: Promise<CodexCli | null>;

  constructor(private readonly ttlMs = 60_000) {}

  invalidate(): void {
    this.cached = null;
    this.pending = undefined;
  }

  private lookup(): CodexCli | null | undefined {
    if (process.env.AIOMNE_CODEX_DISABLE === '1') {
      this.invalidate();
      return null;
    }
    const explicit = process.env.AIOMNE_CODEX_BIN?.trim() || undefined;
    const cached = this.cached;
    if (cached && cached.explicit === explicit) {
      const age = Date.now() - cached.at;
      if (cached.cli) {
        const file = cliFile(cached.cli.path);
        if (file === undefined || (file && age < this.ttlMs)) return cached.cli;
        if (!file) this.cached = null;
      } else if (age < Math.min(this.ttlMs, 5_000)) return null;
    }
    return undefined;
  }

  resolve(force = false): CodexCli | null {
    const hit = force ? undefined : this.lookup();
    if (hit !== undefined) return hit;
    this.invalidate();
    const cli = resolveCodexCli();
    this.cached = { at: Date.now(), cli, explicit: process.env.AIOMNE_CODEX_BIN?.trim() || undefined };
    return cli;
  }

  /** Capability reads can use a still-installed build during a background refresh. */
  current(): CodexCli | null {
    const hit = this.lookup();
    if (hit !== undefined) return hit;
    if (process.platform !== 'win32' || process.env.AIOMNE_CODEX_BIN?.trim()) return this.resolve(true);
    if (this.cached?.explicit) this.invalidate();
    if (!this.pending) {
      const candidate = findCliCandidate();
      if (!candidate || !('legacy' in candidate)) {
        this.cached = { at: Date.now(), cli: candidate, explicit: undefined };
        return candidate;
      }
      const probe = registeredCodexCliAsync().then((found) => {
        // A replacement probe or an explicit override supersedes this lookup.
        if (this.pending !== probe) return this.cached?.cli ?? null;
        this.pending = undefined;
        if (process.env.AIOMNE_CODEX_DISABLE === '1' || process.env.AIOMNE_CODEX_BIN?.trim()) return this.current();
        const cli = found ?? fallbackInstall(candidate.legacy);
        this.cached = { at: Date.now(), cli, explicit: undefined };
        return cli;
      });
      this.pending = probe;
    }
    return this.cached?.cli ?? null;
  }

  resolveAsync(): Promise<CodexCli | null> {
    const cli = this.current();
    return this.pending ?? Promise.resolve(cli);
  }
}

/* ------------------------------------------------------------- spawning */

/** Windows cmd.exe quoting for one already-separated argv element. */
function quoteForCmd(value: string): string {
  if (!/[\s"&|<>^%()]/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

export interface SpawnCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Spawn a resolved provider CLI with an argv array. `.cmd`/`.bat` launchers go
 * through cmd.exe with `windowsVerbatimArguments` (the argv is passed exactly as
 * built — no shell interpolation of the caller's text), every other launcher is
 * spawned directly. stdin/stdout/stderr are pipes.
 */
export function spawnCli(bin: string, args: string[], options: SpawnCliOptions = {}): ChildProcess {
  const ext = path.extname(bin).toLowerCase();
  const base = {
    windowsHide: true,
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
  };
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    const commandLine = `""${bin}" ${args.map(quoteForCmd).join(' ')}"`;
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', commandLine], {
      ...base,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(bin, args, base);
}

/** Kill one child and every process it started (a cmd shim owns the real CLI). */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
    let fellBack = false;
    const fallback = (): void => {
      if (fellBack) return;
      fellBack = true;
      try {
        child.kill();
      } catch {
        /* already exited */
      }
    };
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', fallback);
      killer.on('exit', (code) => {
        if (code !== 0) fallback();
      });
    } catch {
      fallback();
    }
    return;
  }
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      /* fall through to a plain kill */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already exited */
  }
}

/* --------------------------------------------------------- run registry */

export type LiveRunKind = 'send' | 'queue';

/** One message waiting in an adapter's in-process FIFO (dsh queue). */
export interface PendingMessage {
  id: string;
  text: string;
  time: number;
}

/** One active provider child process, keyed by (provider, session id). */
export interface LiveRun {
  /** `${provider}\u0000${id}`. */
  key: string;
  provider: string;
  id: string;
  kind: LiveRunKind;
  /** Human-readable control channel (e.g. `codex exec resume --json`). */
  via: string;
  child: ChildProcess;
  pid?: number;
  startedAt: number;
  /** The `ai.session` live bus for this session (registry emit callback). */
  emit: (event: AiEvent) => void;
  /** Adapter-owned FIFO; the control plane only stores/drains it. */
  pending: PendingMessage[];
  /** Set by `interrupt()`: the close handler reports a cancellation, not an error. */
  interrupted: boolean;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  /** Resolves when the child closed (after the adapter's close handler ran). */
  exited: Promise<number | null>;
}

export interface StartRunInput {
  provider: string;
  id: string;
  kind: LiveRunKind;
  via: string;
  child: ChildProcess;
  emit: (event: AiEvent) => void;
  pending?: PendingMessage[];
}

export interface InterruptResult {
  interrupted: boolean;
  pid?: number;
  via?: string;
  exitCode?: number | null;
  /** Queued messages dropped from the adapter FIFO together with the run. */
  pendingDropped: number;
}

function sessionKey(provider: string, id: string): string {
  return `${provider}\u0000${id}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Session-keyed registry of live provider children. At most one control run per
 * session: `queue`/`send` refuse to start a second one (BUSY) and `interrupt`
 * identifies exactly one child to kill.
 */
export class AiControlPlane {
  private runs = new Map<string, LiveRun>();
  /** Short-lived control helper children (e.g. `codex queue`) tracked for shutdown. */
  private helpers = new Set<ChildProcess>();
  private interruptWaitMs = 5000;

  /** Register a freshly spawned child. The child may already have exited. */
  startRun(input: StartRunInput): LiveRun {
    const key = sessionKey(input.provider, input.id);
    const previous = this.runs.get(key);
    if (previous && previous.child !== input.child) {
      // Defensive: never leak the old handle; callers guard with BUSY first.
      this.runs.delete(key);
    }
    let resolveExit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => {
      resolveExit = resolve;
    });
    const run: LiveRun = {
      key,
      provider: input.provider,
      id: input.id,
      kind: input.kind,
      via: input.via,
      child: input.child,
      pid: input.child.pid,
      startedAt: Date.now(),
      emit: input.emit,
      pending: [...(input.pending ?? [])],
      interrupted: false,
      exited,
    };
    // Fallback cleanup: if an adapter close handler forgets to finish (or
    // throws), the run must still disappear and the exit must still be reported.
    input.child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      run.exitCode = code;
      run.signal = signal;
      // `rekey()` may have moved the run to the provider's real session id.
      if (this.runs.get(run.key) === run) this.runs.delete(run.key);
      resolveExit(code);
    });
    input.child.once('error', () => {
      // A spawn failure may not emit close on every platform; unblock interrupt.
      if (run.exitCode === undefined) resolveExit(null);
    });
    this.runs.set(key, run);
    return run;
  }

  get(provider: string, id: string): LiveRun | undefined {
    return this.runs.get(sessionKey(provider, id));
  }

  /**
   * Re-key a run once the provider reported the session id of a thread it just
   * created (`ai.new`): the child was registered under a provisional key before
   * the id existed, so interrupt/queue lookups must follow the real id.
   */
  rekey(run: LiveRun, id: string): void {
    if (this.runs.get(run.key) !== run) return;
    this.runs.delete(run.key);
    run.id = id;
    run.key = sessionKey(run.provider, id);
    this.runs.set(run.key, run);
  }

  /** Number of active control children (diagnostics/tests). */
  get size(): number {
    return this.runs.size;
  }

  /** Snapshot of active runs, for diagnostics. */
  active(): LiveRun[] {
    return [...this.runs.values()];
  }

  /** Register a short-lived helper child (not interruptible per session). */
  track(child: ChildProcess): void {
    this.helpers.add(child);
    const drop = (): void => {
      this.helpers.delete(child);
    };
    child.once('close', drop);
    child.once('error', drop);
  }

  /** Number of active helper children (diagnostics/tests). */
  get trackedChildren(): number {
    return this.helpers.size;
  }

  /**
   * Append one message to the active run's FIFO. Returns the queue position
   * (1 = next) and the messages still waiting, or `null` when no run is active.
   */
  enqueue(provider: string, id: string, text: string): { position: number; pending: number } | null {
    const run = this.get(provider, id);
    if (!run) return null;
    run.pending.push({ id: randomUUID(), text, time: Date.now() });
    return { position: run.pending.length, pending: run.pending.length };
  }

  /**
   * Remove a finished run and hand its remaining FIFO entries to the adapter's
   * drain chain. Called from the adapter's `close` handler, before the exit is
   * reported, so the next dispatched run starts with the right queue.
   */
  finish(run: LiveRun): { pending: PendingMessage[] } {
    if (this.runs.get(run.key) === run) this.runs.delete(run.key);
    return { pending: run.pending };
  }

  /** Kill the session's active child (whole tree) and report its exit code. */
  async interrupt(provider: string, id: string): Promise<InterruptResult> {
    const run = this.get(provider, id);
    if (!run) return { interrupted: false, pendingDropped: 0 };
    const pendingDropped = run.pending.length;
    run.interrupted = true;
    killProcessTree(run.child);
    await Promise.race([run.exited, delay(this.interruptWaitMs)]);
    // A signal or an error event does not prove the child has stopped.
    if (run.exitCode === undefined) {
      run.interrupted = false;
      throw new AgentError('TIMEOUT', '尚未确认命令行任务退出，请检查当前任务并重试中断。', true);
    }
    run.pending = [];
    return {
      interrupted: true,
      ...(run.pid !== undefined ? { pid: run.pid } : {}),
      via: run.via,
      ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
      pendingDropped,
    };
  }

  /** Kill every active child (agent shutdown); the close handlers still emit. */
  disposeAll(): void {
    for (const run of [...this.runs.values()]) {
      run.interrupted = true;
      killProcessTree(run.child);
    }
    this.runs.clear();
    for (const helper of [...this.helpers]) {
      try {
        killProcessTree(helper);
      } catch {
        /* already exited */
      }
    }
    this.helpers.clear();
  }
}

/** Process-wide control plane shared by the provider adapters and the ops layer. */
export const aiControl = new AiControlPlane();
