// Real pseudo-terminal for the agent.
//
// win32: node-pty's ConPTY backend (this fork ships only ConPTY prebuilds on
// Windows — there is no winpty dll at all); POSIX: forkpty. A real tty means
// job control, isatty(), and — the point of this file — working
// `resize(cols, rows)`. ConPTY re-encodes console output as UTF-8, so non-ASCII
// text (e.g. `echo 中文测试`) round-trips intact without a `chcp` dance.
//
// Graceful fallback: if the native addon cannot be loaded (unsupported
// platform/ABI, missing prebuild, require() throws), we keep the old piped
// child-process shell so the agent still works. The op/topic contract is
// identical; only true-tty behaviour degrades (`pty.resize` reports
// `supported: false` and full-screen TUIs will not render). The fallback logs a
// warning once, at startup.
//
// Wire contract (unchanged): a `pty.<id>` topic emits `{data: base64}` chunks
// and a final `{exit}`; see packages/agent/src/subscriptions.ts.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import { AgentError } from './errors.js';
import { clamp, expandPath } from './util.js';

/* --------------------------------------------------------------- public API */

export interface PtyCreateOptions {
  shell?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
}

export interface PtyInfo {
  id: string;
  shell: string;
  cwd: string;
  pid: number | null;
  alive: boolean;
  cols: number;
  rows: number;
  exitCode: number | null;
}

export interface PtyChunk {
  seq: number;
  data: Buffer;
}

export interface PtyDataEvent {
  id: string;
  seq: number;
  data: Buffer;
}

export interface PtyExitEvent {
  id: string;
  seq: number;
  code: number | null;
}

export type PtyBackendKind = 'pty' | 'pipe';

/** Which terminal implementation is live; logged at startup and useful in ops. */
export interface PtyBackendInfo {
  kind: PtyBackendKind;
  name: string;
  resizeSupported: boolean;
  /** Why the native addon could not be loaded (null when kind is `pty`). */
  nativeError: string | null;
}

export interface PtyManagerOptions {
  /**
   * Test seam: override how the native node-pty addon is loaded. Returning
   * `null` forces the piped fallback; the default loader requires
   * `@homebridge/node-pty-prebuilt-multiarch`.
   */
  loadNative?: () => NativePtyApi | null;
}

/* ------------------------------------------------- minimal node-pty typings */

/** The slice of the node-pty API this module actually uses (see its typings). */
interface NativeDisposable {
  dispose(): void;
}

interface NativePtyHandle {
  /** PID of the shell process (Windows: set asynchronously once ConPTY attaches). */
  readonly pid?: number;
  readonly cols: number;
  readonly rows: number;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string | Buffer) => void): NativeDisposable;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): NativeDisposable;
}

interface NativePtySpawnOptions {
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

interface NativePtyApi {
  spawn(file: string, args: string[] | string, options: NativePtySpawnOptions): NativePtyHandle;
}

const NATIVE_MODULE_ID = '@homebridge/node-pty-prebuilt-multiarch';

/* ------------------------------------------------------------------ config */

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MAX_DIM = 1000;

/** Scrollback kept per PTY for late subscribers (`since: 0` replays it). */
const MAX_BUF_BYTES = 512 * 1024;
/** Split big writes into bounded event payloads. */
const MAX_EVENT_BYTES = 64 * 1024;
/** Keep a dead PTY (with its scrollback) around briefly for `since` replay. */
const LINGER_MS = 60_000;

/** A lone LF is the "Enter" the old piped-shell clients send; ConPTY needs CR. */
function conptyInput(data: string): string {
  return data.replace(/(?<!\r)\n/g, '\r');
}

/** Env every shell gets: predictable terminal identity, inherited PATH etc. */
function ptyEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}

interface ShellSpec {
  /** Executable to spawn (absolute path for the default shell). */
  file: string;
  args: string[];
}

/** Only cmd.exe understands /Q; other configured shells get no forced args. */
function shellArgs(file: string): string[] {
  if (process.platform !== 'win32') return [];
  return /(^|[\\/])cmd(\.exe)?$/i.test(file) ? ['/Q'] : [];
}

function resolveShell(requested?: string): ShellSpec {
  const shell = (requested ?? '').trim();
  if (shell) return { file: shell, args: shellArgs(shell) };
  const file = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh';
  return { file, args: shellArgs(file) };
}

/* ------------------------------------------------------------- native load */

interface NativeLoadResult {
  api: NativePtyApi | null;
  error: string | null;
}

let nativeLoad: NativeLoadResult | null = null;

/**
 * require() the native addon once. node-pty is CommonJS wrapping a prebuilt
 * N-API addon; `require` keeps the failure mode catchable so we can fall back
 * instead of taking the agent down at startup.
 */
function loadNativePty(): NativeLoadResult {
  if (nativeLoad) return nativeLoad;
  try {
    const requireNative = createRequire(import.meta.url);
    const mod = requireNative(NATIVE_MODULE_ID) as Partial<NativePtyApi> | null | undefined;
    if (!mod || typeof mod.spawn !== 'function') throw new Error('module does not export spawn()');
    nativeLoad = { api: { spawn: mod.spawn.bind(mod) }, error: null };
  } catch (e) {
    nativeLoad = { api: null, error: (e as Error).message || String(e) };
  }
  return nativeLoad;
}

/* --------------------------------------------------------------- backends */

interface BackendHooks {
  data(chunk: Buffer): void;
  exit(code: number | null): void;
}

interface PtyBackend {
  readonly kind: PtyBackendKind;
  readonly resizeSupported: boolean;
  pid(): number | null;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  dispose(): void;
}

/** Real PTY backed by node-pty (ConPTY on Windows, forkpty elsewhere). */
class NativeBackend implements PtyBackend {
  readonly kind = 'pty' as const;
  readonly resizeSupported = true;
  private handle: NativePtyHandle | null;
  private readonly subs: NativeDisposable[];

  constructor(handle: NativePtyHandle, hooks: BackendHooks) {
    this.handle = handle;
    // node-pty decodes pty output to a UTF-8 string (Windows: ConPTY's fixed
    // UTF-8 pipe; POSIX: the default `encoding: 'utf8'`), so re-encode it. The
    // base64 on the wire is therefore always intact UTF-8 bytes, never GBK
    // mojibake. Splitting happens at Buffer boundaries later, safely.
    this.subs = [
      handle.onData((data) => hooks.data(typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data))),
      handle.onExit((event) => hooks.exit(typeof event?.exitCode === 'number' ? event.exitCode : null)),
    ];
  }

  pid(): number | null {
    const pid = this.handle?.pid;
    return typeof pid === 'number' && pid > 0 ? pid : null;
  }

  write(data: string): void {
    // Existing clients (apps/web) send a bare '\n' for Enter because the old
    // piped shell consumed LF; ConPTY's input path wants CR. Translate a lone
    // LF so the terminal keeps working until the UI sends '\r'; explicit CR /
    // CRLF pass through untouched. POSIX ttys accept LF directly (line
    // discipline), so no rewrite there.
    this.handle?.write(process.platform === 'win32' ? conptyInput(data) : data);
  }

  resize(cols: number, rows: number): void {
    this.handle?.resize(cols, rows);
  }

  kill(): void {
    try {
      // No signal argument: node-pty throws if you pass one on Windows.
      this.handle?.kill();
    } catch (e) {
      console.error(`[agent] pty: kill failed: ${(e as Error).message}`);
    }
    // The real exit is reported asynchronously through onExit, so nothing else
    // to force here — ConPTY tears the process tree down on ClosePseudoConsole.
  }

  dispose(): void {
    for (const sub of this.subs) {
      try {
        sub.dispose();
      } catch {
        /* already disposed */
      }
    }
    this.subs.length = 0;
    this.handle = null;
  }
}

/** Legacy fallback: persistent shell child process with piped stdio. */
class PipedBackend implements PtyBackend {
  readonly kind = 'pipe' as const;
  readonly resizeSupported = false;
  private child: ChildProcessWithoutNullStreams | null;

  constructor(shell: ShellSpec, cwd: string, hooks: BackendHooks) {
    const child = spawn(shell.file, shell.args, {
      cwd,
      env: ptyEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout.on('data', (chunk: Buffer) => hooks.data(Buffer.from(chunk)));
    child.stderr.on('data', (chunk: Buffer) => hooks.data(Buffer.from(chunk)));
    child.on('error', (err) => {
      console.error(`[agent] pty (piped fallback) process error: ${err.message}`);
      hooks.exit(null);
    });
    child.on('close', (code) => hooks.exit(typeof code === 'number' ? code : null));
    child.stdin.on('error', () => {
      /* shell went away; the close handler reports the exit */
    });
  }

  pid(): number | null {
    return this.child?.pid ?? null;
  }

  write(data: string): void {
    this.child?.stdin.write(data);
  }

  resize(): void {
    /* piped stdio has no tty window size */
  }

  kill(): void {
    const child = this.child;
    if (!child) return;
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    // Windows shells occasionally ignore the graceful kill; be sure.
    const force = setTimeout(() => {
      if (!this.child || child.exitCode !== null) return;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, 2000);
    force.unref();
  }

  dispose(): void {
    this.child = null;
  }
}

/* ----------------------------------------------------------------- manager */

interface PtyEntry {
  id: string;
  owner?: string;
  shell: string;
  cwd: string;
  /** Last known pid (Windows ConPTY fills it in a moment after create). */
  pid: number | null;
  backend: PtyBackend;
  cols: number;
  rows: number;
  alive: boolean;
  /** Per-PTY monotonic chunk/exit sequence (starts at 1). */
  seq: number;
  buf: PtyChunk[];
  bufBytes: number;
  dataListeners: Set<(e: PtyDataEvent) => void>;
  exitListeners: Set<(e: PtyExitEvent) => void>;
  exit: PtyExitEvent | null;
}

export class PtyManager {
  private readonly entries = new Map<string, PtyEntry>();
  private readonly native: NativePtyApi | null;
  private readonly nativeError: string | null;

  constructor(options: PtyManagerOptions = {}) {
    if (options.loadNative) {
      this.native = options.loadNative();
      this.nativeError = this.native ? null : 'native PTY loader returned no module';
    } else {
      const loaded = loadNativePty();
      this.native = loaded.api;
      this.nativeError = loaded.error;
    }
    if (!this.native) {
      // Capability stays `pty: 1` — the op/topic contract is unchanged, only
      // true-tty semantics degrade.
      console.warn(
        `[agent] pty: real PTY unavailable (${this.nativeError ?? 'unknown error'}) — falling back to piped shell; pty.resize will report supported:false`,
      );
    }
  }

  /** Which backend is live and whether resize is real. */
  backend(): PtyBackendInfo {
    if (this.native) {
      return {
        kind: 'pty',
        name: process.platform === 'win32' ? 'conpty' : 'forkpty',
        resizeSupported: true,
        nativeError: null,
      };
    }
    return { kind: 'pipe', name: 'piped-shell', resizeSupported: false, nativeError: this.nativeError };
  }

  create(options: PtyCreateOptions = {}, owner?: string): PtyInfo {
    const shell = resolveShell(options.shell);
    const cwd = options.cwd ? expandPath(options.cwd) : os.homedir();
    const cols = dimension(options.cols, DEFAULT_COLS, 'cols');
    const rows = dimension(options.rows, DEFAULT_ROWS, 'rows');

    let entry: PtyEntry | null = null;
    const pendingData: Buffer[] = [];
    let pendingExit: number | null | undefined;
    const hooks: BackendHooks = {
      data: (chunk) => {
        if (entry) this.feed(entry, chunk);
        else pendingData.push(chunk);
      },
      exit: (code) => {
        if (entry) this.finish(entry, code);
        else pendingExit = code;
      },
    };

    let backend: PtyBackend;
    try {
      backend = this.native
        ? startNative(this.native, shell, cwd, cols, rows, hooks)
        : new PipedBackend(shell, cwd, hooks);
    } catch (e) {
      throw new AgentError('INTERNAL', `pty.create: failed to spawn ${shell.file}: ${(e as Error).message}`);
    }

    entry = {
      id: randomUUID(),
      owner,
      shell: shell.file,
      cwd,
      pid: backend.pid(),
      backend,
      cols,
      rows,
      alive: true,
      seq: 0,
      buf: [],
      bufBytes: 0,
      dataListeners: new Set(),
      exitListeners: new Set(),
      exit: null,
    };
    this.entries.set(entry.id, entry);
    // Events can only fire on a later tick, but flush defensively anyway.
    for (const chunk of pendingData) this.feed(entry, chunk);
    if (pendingExit !== undefined) this.finish(entry, pendingExit);
    return this.info(entry);
  }

  write(id: string, data: string): { id: string; bytes: number } {
    const entry = this.requireAlive(id, 'pty.write');
    try {
      entry.backend.write(data);
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === 'EPIPE' || err.code === 'EBADF' || /closed|not open|after end/i.test(err.message ?? '')) {
        throw new AgentError('NOT_FOUND', `pty.write: pty ${id} is no longer accepting input`);
      }
      throw e;
    }
    return { id, bytes: Buffer.byteLength(data) };
  }

  resize(id: string, cols: number, rows: number): { id: string; cols: number; rows: number; supported: boolean } {
    const entry = this.entries.get(id);
    if (!entry) throw new AgentError('NOT_FOUND', `pty.resize: no such pty: ${id}`);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0) {
      throw new AgentError('BAD_REQUEST', 'pty.resize: cols and rows must be positive integers');
    }
    const nextCols = clamp(cols, 1, MAX_DIM);
    const nextRows = clamp(rows, 1, MAX_DIM);
    // A dead pty keeps its last dimensions for display but has no tty to size.
    if (entry.alive && entry.backend.resizeSupported) entry.backend.resize(nextCols, nextRows);
    entry.cols = nextCols;
    entry.rows = nextRows;
    return { id, cols: entry.cols, rows: entry.rows, supported: entry.backend.resizeSupported };
  }

  kill(id: string): { id: string; killed: boolean } {
    const entry = this.entries.get(id);
    if (!entry) throw new AgentError('NOT_FOUND', `pty.kill: no such pty: ${id}`);
    const wasAlive = entry.alive;
    if (wasAlive) {
      try {
        entry.backend.kill();
      } catch (e) {
        console.error(`[agent] pty: kill ${id.slice(0, 8)} failed: ${(e as Error).message}`);
      }
    }
    return { id, killed: wasAlive };
  }

  get(id: string): PtyInfo | null {
    const entry = this.entries.get(id);
    return entry ? this.info(entry) : null;
  }

  ownedBy(id: string, deviceId: string): boolean {
    return !!deviceId && this.entries.get(id)?.owner === deviceId;
  }

  list(): PtyInfo[] {
    return [...this.entries.values()].map((entry) => this.info(entry));
  }

  /** Buffered output/exit with seq greater than `since` (0 replays everything). */
  bufferSince(id: string, since = 0): { chunks: PtyChunk[]; exit: PtyExitEvent | null } {
    const entry = this.entries.get(id);
    if (!entry) return { chunks: [], exit: null };
    return {
      chunks: entry.buf.filter((c) => c.seq > since),
      exit: entry.exit && entry.exit.seq > since ? entry.exit : null,
    };
  }

  onData(id: string, fn: (e: PtyDataEvent) => void): () => void {
    const entry = this.entries.get(id);
    if (!entry) throw new AgentError('NOT_FOUND', `no such pty: ${id}`);
    entry.dataListeners.add(fn);
    return () => {
      entry.dataListeners.delete(fn);
    };
  }

  onExit(id: string, fn: (e: PtyExitEvent) => void): () => void {
    const entry = this.entries.get(id);
    if (!entry) throw new AgentError('NOT_FOUND', `no such pty: ${id}`);
    entry.exitListeners.add(fn);
    return () => {
      entry.exitListeners.delete(fn);
    };
  }

  disposeAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.alive) {
        try {
          entry.backend.kill();
        } catch {
          /* ignore */
        }
      }
      try {
        entry.backend.dispose();
      } catch {
        /* ignore */
      }
    }
    this.entries.clear();
  }

  private info(entry: PtyEntry): PtyInfo {
    const livePid = entry.backend.pid();
    if (livePid !== null) entry.pid = livePid;
    return {
      id: entry.id,
      shell: entry.shell,
      cwd: entry.cwd,
      pid: entry.pid,
      alive: entry.alive,
      cols: entry.cols,
      rows: entry.rows,
      exitCode: entry.exit ? entry.exit.code : null,
    };
  }

  private requireAlive(id: string, op: string): PtyEntry {
    const entry = this.entries.get(id);
    if (!entry) throw new AgentError('NOT_FOUND', `${op}: no such pty: ${id}`);
    if (!entry.alive) throw new AgentError('NOT_FOUND', `${op}: pty ${id} has exited (code ${entry.exit?.code ?? '?'})`);
    return entry;
  }

  private feed(entry: PtyEntry, chunk: Buffer): void {
    if (!entry.alive || !chunk || chunk.length === 0) return;
    for (let off = 0; off < chunk.length; off += MAX_EVENT_BYTES) {
      const piece = Buffer.from(chunk.subarray(off, off + MAX_EVENT_BYTES));
      entry.seq += 1;
      entry.buf.push({ seq: entry.seq, data: piece });
      entry.bufBytes += piece.length;
      while (entry.bufBytes > MAX_BUF_BYTES && entry.buf.length > 1) {
        const dropped = entry.buf.shift();
        if (dropped) entry.bufBytes -= dropped.data.length;
      }
      const event: PtyDataEvent = { id: entry.id, seq: entry.seq, data: piece };
      for (const fn of entry.dataListeners) {
        try {
          fn(event);
        } catch {
          /* a broken subscriber must not break the shell */
        }
      }
    }
  }

  private finish(entry: PtyEntry, code: number | null): void {
    if (!entry.alive) return;
    entry.alive = false;
    entry.seq += 1;
    const event: PtyExitEvent = { id: entry.id, seq: entry.seq, code };
    entry.exit = event;
    for (const fn of entry.exitListeners) {
      try {
        fn(event);
      } catch {
        /* ignore */
      }
    }
    // The tty is gone: drop node-pty's listeners/handle now, keep our scrollback.
    try {
      entry.backend.dispose();
    } catch {
      /* ignore */
    }
    const linger = setTimeout(() => {
      this.entries.delete(entry.id);
    }, LINGER_MS);
    linger.unref();
  }
}

/* ---------------------------------------------------------------- helpers */

function dimension(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined || value === null) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new AgentError('BAD_REQUEST', `pty.create: ${label} must be a positive number`);
  }
  return clamp(Math.trunc(value), 1, MAX_DIM);
}

function startNative(
  api: NativePtyApi,
  shell: ShellSpec,
  cwd: string,
  cols: number,
  rows: number,
  hooks: BackendHooks,
): PtyBackend {
  const handle = api.spawn(shell.file, shell.args, {
    // TERM for the child. On Windows output is already UTF-8 (ConPTY); we do
    // NOT pass node-pty's `encoding` option because Windows logs a warning for
    // it and POSIX already defaults to utf8.
    name: 'xterm-256color',
    cols,
    rows,
    cwd,
    env: ptyEnv(),
  });
  return new NativeBackend(handle, hooks);
}
