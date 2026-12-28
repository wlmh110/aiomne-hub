// Request/response ops handled by the agent (v1 ops + v2 additions).
//
// `handleOp` is transport-agnostic: it throws `AgentError` for structured
// failures and returns the op payload on success. The connection layer wraps it
// into protocol result frames; the local control API does not call it directly
// (it only exposes status/config/mode/metrics).
import { exec as execCb, spawn as spawnCb, type ExecException, type ExecOptions } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { opNeedsFullAccess, opNeedsWrite, type AgentMode, type AiAttachment, type AiEventKind, type CmdFrame, type SysInfo } from '@aiomne/protocol';
import { AI_DEFAULT_LIST, AI_DEFAULT_PAGE, AI_MAX_LIST, AI_MAX_PAGE, dshModelRoute, isAiEventKind } from '@aiomne/protocol';
import { AgentError } from './errors.js';
import type { LogBus } from './logbus.js';
import { getStaticInfo, type MetricsSampler } from './metrics.js';
import { controlService, killProcess, listProcesses, listServices, type ServiceAction } from './procs.js';
import { getSession, listSessions, searchSessions } from './sessions.js';
import { aiRegistry } from './ai/index.js';
import { parseProject } from './ai/projects.js';
import { connectCodexDesktop } from './ai/codex-desktop-link.js';
import { transcribe } from './ai/transcribe.js';
import { e2eEnabled } from './e2e.js';
import type { PtyManager } from './pty.js';
import type { FsWatcher } from './watcher.js';
import { clamp, expandPath } from './util.js';

const MAX_READ = 4 * 1024 * 1024;
const MAX_PTYS = 32;

export interface OpContext {
  mode: AgentMode;
  metrics: MetricsSampler;
  ptys: PtyManager;
  logs: LogBus;
  watchers: FsWatcher;
  /** Set by the connection layer so a hub `cancel` frame can stop a child process. */
  signal?: AbortSignal;
}

/* -------------------------------------------------------------- arg helpers */

function argsOf(cmd: CmdFrame): Record<string, unknown> {
  const a = cmd.args;
  return a && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
}

function optString(args: Record<string, unknown>, key: string, max = 32 * 1024): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new AgentError('BAD_REQUEST', `${key} must be a string`);
  if (v.length > max) throw new AgentError('BAD_REQUEST', `${key} is too long`);
  return v;
}

function reqString(args: Record<string, unknown>, key: string, max = 32 * 1024): string {
  const v = optString(args, key, max);
  if (v === undefined) throw new AgentError('BAD_REQUEST', `${key} is required`);
  return v;
}

function optNumber(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new AgentError('BAD_REQUEST', `${key} must be a number`);
  return n;
}

function reqNumber(args: Record<string, unknown>, key: string): number {
  const n = optNumber(args, key);
  if (n === undefined) throw new AgentError('BAD_REQUEST', `${key} is required`);
  return n;
}

function optBool(args: Record<string, unknown>, key: string, fallback = false): boolean {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new AgentError('BAD_REQUEST', `${key} must be a boolean`);
}

function optStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new AgentError('BAD_REQUEST', `${key} must be an array of strings`);
  }
  return (v as string[]).filter(Boolean);
}

/**
 * Inline attachments for `ai.send` / `ai.new` / `ai.queue`.
 * The wire caps the encoded payload (the agent caps the decoded size per file).
 */
function optAttachments(args: Record<string, unknown>): AiAttachment[] | undefined {
  const v = args.attachments;
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new AgentError('BAD_REQUEST', 'attachments must be an array');
  if (v.length > 8) throw new AgentError('BAD_REQUEST', 'too many attachments (max 8)');
  const out: AiAttachment[] = [];
  let total = 0;
  for (const item of v) {
    if (!item || typeof item !== 'object') throw new AgentError('BAD_REQUEST', 'each attachment must be an object');
    const record = item as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.slice(0, 200) : '';
    const dataBase64 = typeof record.dataBase64 === 'string' ? record.dataBase64 : '';
    if (!name || !dataBase64) throw new AgentError('BAD_REQUEST', 'attachment needs name and dataBase64');
    if (dataBase64.length > 12 * 1024 * 1024) throw new AgentError('BAD_REQUEST', `attachment ${name} is too large`);
    const bytes = Buffer.byteLength(dataBase64, 'base64');
    if (!bytes || bytes > 8 * 1024 * 1024) throw new AgentError('BAD_REQUEST', '图片为空或超过 8 MiB');
    total += bytes;
    if (total > 20 * 1024 * 1024) throw new AgentError('BAD_REQUEST', '图片总大小超过 20 MiB');
    out.push({ name, dataBase64, ...(typeof record.mime === 'string' ? { mime: record.mime } : {}) });
  }
  return out.length ? out : undefined;
}

/* -------------------------------------------------------------------- exec */

/**
 * Best-effort whole-tree kill for a cancelled exec: `exec` runs the command via
 * a shell, so killing only the shell would leave the workload holding the stdio
 * pipes (and the result would only arrive when it exits). Windows: taskkill /T.
 * POSIX: the child was spawned detached, so kill its process group.
 */
function abortExec(child: { pid?: number; kill: (signal?: NodeJS.Signals) => boolean }): void {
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
      const killer = spawnCb('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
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
      process.kill(-pid, 'SIGKILL'); // negative pid = process group (detached)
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

async function runExec(
  command: string,
  cwd?: string,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; code: number | null; durationMs: number; timedOut: boolean }> {
  const started = Date.now();
  return new Promise((resolve) => {
    let cancelled = false;
    // `detached` is passed through to spawn() by exec() at runtime but missing
    // from @types/node's ExecOptions; keep it here so POSIX cancel can kill the
    // whole process group.
    const execOptions: ExecOptions & { detached: boolean } = {
      cwd: cwd ? expandPath(cwd) : undefined,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      detached: process.platform !== 'win32',
    };
    const child = execCb(command, execOptions, (err: ExecException | null, stdout: string | Buffer, stderr: string | Buffer) => {
      // A hub `cancel` kills the child; that is a partial result, not a timeout.
      const timedOut = !cancelled && Boolean(err && (err as { killed?: boolean }).killed);
      resolve({
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        code: err ? ((err as { code?: number }).code ?? 1) : 0,
        durationMs: Date.now() - started,
        timedOut,
      });
    });
    const onAbort = (): void => {
      cancelled = true;
      abortExec(child);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/* --------------------------------------------------------------- dispatcher */

// Device pairing does not entitle the browser to the desktop's master keys,
// local API token or update state via the file browser. Check both the path
// supplied and its resolved location (including a parent of a new file).
// This is not an OS sandbox: full access can still run arbitrary commands.
async function checkDevicePath(input: string, recursive: boolean): Promise<void> {
  const deny = () => { throw new AgentError('MODE_DENIED', '无法通过设备配对访问本机认证或配置文件。'); };
  const check = (target: string) => {
    const parts = target.split(path.sep).map(part => part.split(':')[0]!.replace(/[ .]+$/g, '').toLowerCase());
    if (parts.some(part => /^\.(aiomne|aideskhive|fleetkit|ssh|aws|gnupg|azure|kube)$/.test(part))) deny();
    const file = parts.at(-1) ?? '';
    if (/^(?:\.netrc|\.npmrc|\.git-credentials|\.claude\.json|\.credentials\.json|auth\.json|links-v1\.json(?:\.tmp)?)$/.test(file))
      deny();
    // A custom Hub data directory need not be named "data". Also keep
    // common developer credentials and browser profiles out of file APIs.
    if (/^(?:token\.txt|local-token\.json|e2e-secret\.txt|\.env(?:\..*)?|\.bash_history|\.zsh_history|.*\.(?:pem|key|p12|pfx))$/.test(file) ||
        (file === 'config' && parts.at(-2) === '.git') ||
        (file === 'hosts.yml' && parts.at(-2) === 'gh') ||
        (file === 'config.json' && parts.at(-2) === '.docker')) deny();
    const normalized = parts.join('/');
    if (/\/(?:\.config\/(?:gcloud|google-chrome|chromium|microsoft-edge)|\.mozilla\/firefox|(?:chrome|msedge|edge|brave-browser|chromium)\/user data|mozilla\/firefox\/profiles|library\/(?:safari|keychains|application support\/(?:google\/chrome|firefox|microsoft edge)))(?:\/|$)/.test(normalized))
      deny();
    if (process.platform === 'win32' && target.startsWith('\\\\')) deny();
    if (process.platform !== 'win32' && /^\/(proc|dev\/fd)(\/|$)/.test(target)) deny();
    if (recursive) {
      const relative = path.relative(target, os.homedir());
      if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) deny();
    }
  };
  const target = expandPath(input);
  check(target);
  let file = target;
  while (true) {
    try {
      const resolved = await fsp.realpath(file);
      check(path.resolve(resolved, path.relative(file, target)));
      if (file === target) {
        const stat = await fsp.stat(resolved, { bigint: true });
        if (stat.isFile() && stat.nlink > 1n) {
          for (const dir of ['.aiomne', '.aideskhive', '.fleetkit']) {
            for (const name of ['agent.json', 'local-token.json', 'e2e-secret.txt']) {
              const secret = await fsp.stat(path.join(os.homedir(), dir, name), { bigint: true }).catch(() => null);
              if (secret?.dev === stat.dev && secret.ino === stat.ino) deny();
            }
          }
        }
      }
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(file) === file) throw e;
      // Do not follow a dangling link into an as-yet nonexistent secret.
      if ((await fsp.lstat(file).catch(() => null))?.isSymbolicLink()) deny();
      file = path.dirname(file);
    }
  }
}

export async function handleOp(cmd: CmdFrame, ctx: OpContext): Promise<unknown> {
  const op = String(cmd.op || '');
  const args = argsOf(cmd);

  // Check the live mode on every call, even for shells started before a downgrade.
  if (ctx.mode !== 'bypass' && opNeedsFullAccess(op)) {
    throw new AgentError('MODE_DENIED', `${op} requires full access (bypass) on this agent`);
  }
  if (opNeedsWrite(op) && ctx.mode === 'plan') {
    throw new AgentError('MODE_DENIED', `mode is "plan" (read-only) on this agent — switch to edit to allow ${op}`);
  }

  if (cmd.device && op.startsWith('fs.')) {
    const paths = op === 'fs.mv' ? [reqString(args, 'from'), reqString(args, 'to')] : [optString(args, 'path')];
    for (const file of paths) {
      if (file !== undefined) await checkDevicePath(op === 'fs.watch.start' ? file.trim() : file,
        op === 'fs.mv' || op === 'fs.rm' || op === 'fs.watch.start');
    }
    ctx.signal?.throwIfAborted();
  }
  if (cmd.device && (op === 'pty.write' || op === 'pty.resize' || op === 'pty.kill' || op === 'fs.watch.stop')) {
    const owner = op === 'fs.watch.stop' ? ctx.watchers : ctx.ptys;
    if (!owner.ownedBy(reqString(args, 'id', 128), cmd.device.id))
      throw new AgentError('MODE_DENIED', '当前设备无权操作此资源。');
  }

  switch (op) {
    /* ---------------------------------------------------------------- system */
    case 'sys.info': {
      const extra = await getStaticInfo();
      const info: SysInfo = {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        home: os.homedir(),
        cwd: process.cwd(),
        nodeVersion: process.version,
        uptimeSec: Math.round(process.uptime()),
        mode: ctx.mode,
        ...extra,
      };
      return info;
    }

    case 'exec': {
      const command = optString(args, 'command') ?? '';
      const cwd = optString(args, 'cwd');
      const timeoutMs = clamp(Math.trunc(optNumber(args, 'timeoutMs') ?? 30_000), 500, 600_000);
      return runExec(command, cwd, timeoutMs, ctx.signal);
    }

    /** Agent log ring (same source as the `logs` stream topic). */
    case 'log.tail': {
      const limit = clamp(Math.trunc(optNumber(args, 'limit') ?? 100), 1, 500);
      return { lines: ctx.logs.tail(0, limit).map((e) => ({ level: e.level, msg: e.msg, ts: e.ts })) };
    }

    /* --------------------------------------------------------------- metrics */
    case 'metrics.snapshot':
      return ctx.metrics.sample();

    /* ------------------------------------------------------------- processes */
    case 'proc.list': {
      const sort = args.sort === 'mem' ? 'mem' : 'cpu';
      const limit = clamp(Math.trunc(optNumber(args, 'limit') ?? 100), 1, 1000);
      const list = await listProcesses(sort, limit);
      if (cmd.device) {
        // Process arguments can include command-line credentials.
        for (const proc of list.processes) proc.command = proc.name;
      }
      return list;
    }
    case 'proc.kill':
      return killProcess(Math.trunc(reqNumber(args, 'pid')), optBool(args, 'force', false));

    /* -------------------------------------------------------------- services */
    case 'svc.list':
      return listServices(optString(args, 'filter'));
    case 'svc.control': {
      const action = reqString(args, 'action', 16) as ServiceAction;
      return controlService(reqString(args, 'name', 256), action);
    }

    /* ------------------------------------------------------------- filesystem */
    case 'fs.list': {
      const dir = expandPath(optString(args, 'path') ?? '~');
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const out = [];
      for (const e of entries) {
        const full = path.join(dir, e.name);
        const st = await fsp.stat(full).catch(() => null);
        out.push({
          name: e.name,
          path: full,
          isDir: e.isDirectory(),
          size: st ? st.size : 0,
          mtimeMs: st ? st.mtimeMs : 0,
        });
      }
      out.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
      return { path: dir, entries: out };
    }

    case 'fs.stat': {
      const file = expandPath(reqString(args, 'path'));
      const st = await fsp.stat(file);
      return { path: file, size: st.size, isDir: st.isDirectory(), isFile: st.isFile(), mtimeMs: st.mtimeMs, mode: st.mode };
    }

    case 'fs.read': {
      const file = expandPath(reqString(args, 'path'));
      const offset = Math.max(0, Number(optNumber(args, 'offset')) || 0);
      const len = Math.min(Number(optNumber(args, 'len')) || 256 * 1024, MAX_READ);
      const st = await fsp.stat(file);
      const fh = await fsp.open(file, 'r');
      try {
        const buf = Buffer.alloc(Math.max(0, Math.min(len, Math.max(0, st.size - offset))));
        const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
        return {
          path: file,
          data: buf.subarray(0, bytesRead).toString('base64'),
          size: st.size,
          eof: offset + bytesRead >= st.size,
        };
      } finally {
        await fh.close();
      }
    }

    case 'fs.write': {
      const file = expandPath(reqString(args, 'path'));
      const content = typeof args.content === 'string' ? args.content : String(args.content ?? '');
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, content, 'utf8');
      return { path: file, bytes: Buffer.byteLength(content) };
    }

    case 'fs.mkdir': {
      const dir = expandPath(reqString(args, 'path'));
      await fsp.mkdir(dir, { recursive: true });
      return { path: dir };
    }

    case 'fs.rm': {
      const file = expandPath(reqString(args, 'path'));
      const recursive = optBool(args, 'recursive', false);
      if (file === path.parse(file).root) throw new AgentError('BAD_REQUEST', 'fs.rm: refusing to remove the filesystem root');
      if (file === os.homedir()) throw new AgentError('BAD_REQUEST', 'fs.rm: refusing to remove the home directory');
      const st = await fsp.stat(file).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') throw new AgentError('NOT_FOUND', `fs.rm: no such path: ${file}`);
        throw e;
      });
      if (st.isDirectory() && !recursive) {
        throw new AgentError('BAD_REQUEST', 'fs.rm: path is a directory — pass recursive:true');
      }
      await fsp.rm(file, { recursive });
      return { path: file, removed: true };
    }

    case 'fs.mv': {
      const from = expandPath(reqString(args, 'from'));
      const to = expandPath(reqString(args, 'to'));
      try {
        await fsp.rename(from, to);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
        // Different volume: copy + delete instead of failing.
        await fsp.cp(from, to, { recursive: true });
        await fsp.rm(from, { recursive: true, force: true });
      }
      return { from, to };
    }

    /* ------------------------------------------------------------ file watch */
    case 'fs.watch.start': {
      const started = ctx.watchers.start(reqString(args, 'path'), cmd.device?.id);
      // `note` (non-recursive fallback) is logged in the agent log; the op
      // payload stays exactly {id} as documented.
      return { id: started.id };
    }
    case 'fs.watch.stop':
      return ctx.watchers.stop(reqString(args, 'id', 128));

    /* --------------------------------------------------------------- sessions */
    case 'sessions.list': {
      const providers = optStringArray(args, 'providers');
      const limit = clamp(Math.trunc(optNumber(args, 'limit') ?? 400), 1, 2000);
      return listSessions(providers, limit);
    }

    case 'sessions.get':
      return getSession(reqString(args, 'provider', 64), reqString(args, 'id', 512), clamp(Math.trunc(optNumber(args, 'limit') ?? 200), 1, 2000));

    case 'sessions.search': {
      const q = reqString(args, 'q', 512).trim();
      if (!q) throw new AgentError('BAD_REQUEST', 'sessions.search: q must not be empty');
      const providers = optStringArray(args, 'providers');
      const limit = clamp(Math.trunc(optNumber(args, 'limit') ?? 30), 1, 100);
      return { hits: await searchSessions(q, providers, limit) };
    }

    /* ------------------------------------------------------------------- ai */
    case 'ai.codexDictation':
      if (!e2eEnabled()) throw new AgentError('MODE_DENIED', 'Codex 听写需要端到端加密。');
      return transcribe(args, ctx.signal);
    case 'ai.providers':
      return { providers: await aiRegistry.providers() };

    case 'ai.models': {
      const provider = reqString(args, 'provider', 64).trim();
      const id = optString(args, 'id', 200);
      if (!provider || (id !== undefined && !id.trim()) || Object.keys(args).some(key => key !== 'provider' && !(provider === 'dsh' && key === 'id'))) {
        throw new AgentError('BAD_REQUEST', 'ai.models: invalid model catalog request');
      }
      const adapter = aiRegistry.getAdapter(provider);
      if (!adapter?.listModels) throw new AgentError('UNSUPPORTED', '此客户端暂不支持获取可用模型。');
      return { models: await adapter.listModels(id) };
    }

    case 'ai.setModel': {
      if (!e2eEnabled()) throw new AgentError('MODE_DENIED', '修改模型需要端到端加密。');
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 200);
      const model = reqString(args, 'model', provider === 'dsh' ? 512 : 128).trim();
      const effort = optString(args, 'effort', provider === 'dsh' ? 80 : 16)?.trim();
      if (!id.trim() || !model || (provider !== 'codex' && provider !== 'dsh') ||
          Object.keys(args).some(key => !['provider', 'id', 'model', 'effort'].includes(key))) {
        throw new AgentError('BAD_REQUEST', '请选择有效的会话和模型。');
      }
      const adapter = aiRegistry.getAdapter(provider);
      if (!adapter?.setModel) throw new AgentError('UNSUPPORTED', '当前客户端不支持修改会话模型。');
      return adapter.setModel({ provider, id, model, effort });
    }

    case 'ai.connectCodexDesktop': {
      if (Object.keys(args).length) throw new AgentError('BAD_REQUEST', '桌面审批连接不接受启动参数。');
      return connectCodexDesktop();
    }

    case 'ai.codexApprovalAlerts': {
      if (!e2eEnabled()) throw new AgentError('MODE_DENIED', '审批提醒需要端到端加密。');
      if (Object.keys(args).length) throw new AgentError('BAD_REQUEST', '审批提醒不接受启动参数。');
      return { alerts: await aiRegistry.getAdapter('codex')?.codexApprovalAlerts?.() ?? [] };
    }

    case 'ai.setCodexApproval': {
      if (!e2eEnabled()) throw new AgentError('MODE_DENIED', '修改审批设置需要端到端加密。');
      const id = reqString(args, 'id', 200);
      const mode = reqString(args, 'mode', 12);
      if (args.provider !== 'codex' || !id.trim() || Object.keys(args).some(k => !['provider', 'id', 'mode'].includes(k)) ||
          (mode !== 'manual' && mode !== 'auto' && mode !== 'never' && mode !== 'full')) {
        throw new AgentError('BAD_REQUEST', '请指定一个 Codex 会话和有效的审批模式。');
      }
      const adapter = aiRegistry.getAdapter('codex');
      if (!adapter?.setCodexApproval) throw new AgentError('UNSUPPORTED', '此设备不支持修改 Codex 审批设置。');
      return adapter.setCodexApproval({ provider: 'codex', id, mode });
    }

    case 'ai.sessions': {
      const provider = optString(args, 'provider', 64);
      const query = optString(args, 'query', 512);
      const limit = clamp(Math.trunc(optNumber(args, 'limit') ?? AI_DEFAULT_LIST), 1, AI_MAX_LIST);
      const includeHidden = args.includeHidden === true;
      return aiRegistry.listSessions({ provider, query, limit, includeHidden, deferProviders: args.deferProviders === true });
    }

    case 'ai.search': {
      const q = reqString(args, 'q', 512);
      const provider = optString(args, 'provider', 64);
      const limit = clamp(Math.trunc(optNumber(args, 'limit') ?? 50), 1, 200);
      return aiRegistry.search({ q, ...(provider ? { provider } : {}), limit });
    }

    case 'ai.meta': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const flag = (key: string): boolean | undefined => {
        const value = args[key];
        if (value === undefined) return undefined;
        if (typeof value !== 'boolean') throw new AgentError('BAD_REQUEST', `ai.meta: ${key} must be a boolean`);
        return value;
      };
      const syncCodexProject = flag('syncCodexProject');
      if (args.cwd !== undefined || args.projectName !== undefined || syncCodexProject !== undefined) {
        if (['title', 'pinned', 'archived', 'hidden'].some(key => args[key] !== undefined)) {
          throw new AgentError('BAD_REQUEST', 'ai.meta: project and session updates must be separate');
        }
        return aiRegistry.setMeta({
          provider, id, cwd: reqString(args, 'cwd'), projectName: reqString(args, 'projectName'), syncCodexProject,
        });
      }
      const title = optString(args, 'title', 200);
      const pinned = flag('pinned');
      const archived = flag('archived');
      const hidden = flag('hidden');
      return aiRegistry.setMeta({
        provider,
        id,
        ...(title !== undefined ? { title } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(hidden !== undefined ? { hidden } : {}),
      });
    }

    case 'ai.delete': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      return aiRegistry.deleteSession({ provider, id, deleteFiles: args.deleteFiles === true });
    }

    case 'ai.fork': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const text = optString(args, 'text', 256 * 1024);
      const name = optString(args, 'name', 200);
      const pendingId = optString(args, 'pendingId', 128);
      return aiRegistry.fork({ provider, id, ...(text ? { text } : {}), ...(name ? { name } : {}), ...(pendingId ? { pendingId } : {}) });
    }

    case 'ai.export': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const format = optString(args, 'format', 16) ?? 'markdown';
      if (format !== 'markdown' && format !== 'jsonl') throw new AgentError('BAD_REQUEST', 'ai.export: format must be "markdown" or "jsonl"');
      const limit = clamp(Math.trunc(optNumber(args, 'limit') ?? 20000), 1, 50000);
      return aiRegistry.exportSession({ provider, id, format, limit });
    }

    case 'ai.usage': {
      const provider = optString(args, 'provider', 64);
      if (args.sessionIds === undefined) return aiRegistry.usage({ provider });
      if (!Array.isArray(args.sessionIds) || args.sessionIds.length > AI_MAX_LIST) {
        throw new AgentError('BAD_REQUEST', `ai.usage: expected up to ${AI_MAX_LIST} sessions`);
      }
      const sessionIds = args.sessionIds.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new AgentError('BAD_REQUEST', 'ai.usage: invalid session');
        const source = reqString(item, 'provider', 64);
        const id = reqString(item, 'id', 512);
        if (!source || !id || (provider && source !== provider)) throw new AgentError('BAD_REQUEST', 'ai.usage: invalid provider or session id');
        return { provider: source, id };
      });
      return aiRegistry.usage({ provider, sessionIds });
    }

    case 'ai.session': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const offset = Math.max(0, Math.trunc(optNumber(args, 'offset') ?? 0));
      const limit = clamp(Math.trunc(optNumber(args, 'limit') ?? AI_DEFAULT_PAGE), 1, AI_MAX_PAGE);
      const rawKinds = optStringArray(args, 'kinds');
      let kinds: AiEventKind[] | undefined;
      if (rawKinds) {
        const invalid = rawKinds.filter((k) => !isAiEventKind(k));
        if (invalid.length) {
          throw new AgentError('BAD_REQUEST', `ai.session: unknown event kinds: ${invalid.join(', ')}`);
        }
        kinds = rawKinds as AiEventKind[];
      }
      return aiRegistry.getSession(provider, id, {
        ...(provider === 'codex' && args.acceptPreview === true && { acceptPreview: true }),
        offset, limit, tail: args.tail === true, ...(kinds ? { kinds } : {}), withRaw: args.withRaw !== false,
      });
    }

    case 'ai.new': {
      const provider = reqString(args, 'provider', 64);
      const text = optString(args, 'text', 256 * 1024);
      if (text !== undefined && !text.trim()) throw new AgentError('BAD_REQUEST', 'ai.new: text must not be empty when provided');
      const cwd = optString(args, 'cwd', 4096);
      const createProject = parseProject(args.createProject, args.cwd);
      if (provider === 'dsh' && !createProject && !cwd?.trim()) {
        throw new AgentError('BAD_REQUEST', '请刷新网页后新建独立项目，或明确选择已有目录。');
      }
      const model = optString(args, 'model', provider === 'dsh' ? 512 : 128);
      const effort = optString(args, 'effort', provider === 'dsh' ? 80 : 16);
      if (provider === 'dsh' && (model !== undefined || effort !== undefined) &&
          (!dshModelRoute(model) || (effort !== undefined && (!effort.trim() || effort.trim() !== effort)))) {
        throw new AgentError('BAD_REQUEST', '请先从 DSH 的模型列表选择有效的模型和推理强度。');
      }
      const permissionMode = optString(args, 'permissionMode', 64);
      const approvalPolicy = optString(args, 'approvalPolicy', 16);
      const attachments = optAttachments(args);
      return aiRegistry.newSession({
        provider,
        ...(createProject ? { createProject } : {}),
        ...(text ? { text } : {}),
        ...(cwd ? { cwd } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(approvalPolicy ? { approvalPolicy } : {}),
        ...(attachments ? { attachments } : {}),
      });
    }

    case 'ai.send': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const text = reqString(args, 'text', 256 * 1024);
      const attachments = optAttachments(args);
      if (!text.trim() && !attachments) throw new AgentError('BAD_REQUEST', 'ai.send: text or images required');
      const permissionMode = optString(args, 'permissionMode', 64);
      const approvalPolicy = optString(args, 'approvalPolicy', 16);
      const model = optString(args, 'model', 128);
      const effort = optString(args, 'effort', 16);
      return aiRegistry.send({
        provider,
        id,
        text,
        ...(permissionMode ? { permissionMode } : {}),
        ...(approvalPolicy ? { approvalPolicy } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(attachments ? { attachments } : {}),
      });
    }

    case 'ai.updateQueue': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const queueId = reqString(args, 'queueId', 512);
      const queueVersion = reqString(args, 'queueVersion', 128);
      const queueGroup = reqString(args, 'queueGroup', 16);
      if (!id.trim() || !queueId.trim() || !queueVersion.trim() ||
          (queueGroup !== 'native' && queueGroup !== 'local' && queueGroup !== 'waiting' && queueGroup !== 'acp' && queueGroup !== 'cli') ||
          (args.move === undefined) === (args.text === undefined) ||
          Object.keys(args).some(key => !['provider', 'id', 'queueId', 'queueVersion', 'queueGroup', 'move', 'text'].includes(key))) {
        throw new AgentError('BAD_REQUEST', 'ai.updateQueue: invalid queue or action');
      }
      if (args.text !== undefined) {
        const text = reqString(args, 'text', 256 * 1024);
        return aiRegistry.updateQueue({ provider, id, queueId, queueVersion, queueGroup, text });
      }
      const move = reqString(args, 'move', 8);
      if (move !== 'up' && move !== 'down' && move !== 'top' && move !== 'bottom') {
        throw new AgentError('BAD_REQUEST', 'ai.updateQueue: invalid move');
      }
      return aiRegistry.updateQueue({ provider, id, queueId, queueVersion, queueGroup, move });
    }

    case 'ai.cancelQueued': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const pendingId = reqString(args, 'pendingId', 128);
      return aiRegistry.cancelQueued({ provider, id, pendingId });
    }

    case 'ai.queue': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const text = reqString(args, 'text', 256 * 1024);
      const attachments = optAttachments(args);
      if (!text.trim() && !attachments) throw new AgentError('BAD_REQUEST', 'ai.queue: text or images required');
      const model = optString(args, 'model', 128)?.trim();
      const effort = optString(args, 'effort', 16)?.trim();
      return aiRegistry.queue({
        provider, id, text,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(attachments ? { attachments } : {}),
      });
    }

    case 'ai.steer': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const text = reqString(args, 'text', 256 * 1024);
      const expectedTurnId = optString(args, 'expectedTurnId', 512);
      const queueId = optString(args, 'queueId', 512);
      if (!text.trim() && !queueId) throw new AgentError('BAD_REQUEST', 'ai.steer: text must not be empty');
      if (args.queueId !== undefined && (!queueId || provider !== 'codex')) {
        throw new AgentError('BAD_REQUEST', 'ai.steer: invalid queueId');
      }
      return aiRegistry.steer({ provider, id, text, expectedTurnId, queueId });
    }

    case 'ai.answer': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const requestId = reqString(args, 'requestId', 1024);
      const mode = reqString(args, 'mode', 16);
      if (mode !== 'direct' && mode !== 'steer' && mode !== 'queue') {
        throw new AgentError('BAD_REQUEST', '此问题无法通过指定方式回答');
      }
      if (args.skip !== undefined && typeof args.skip !== 'boolean') throw new AgentError('BAD_REQUEST', '跳过标记必须为布尔值');
      if (args.skip === true) {
        if (provider !== 'codex' || !Array.isArray(args.answers) || args.answers.length ||
            Object.keys(args).some(key => !['provider', 'id', 'requestId', 'mode', 'skip', 'answers'].includes(key))) {
          throw new AgentError('BAD_REQUEST', '跳过问题不能同时提交答案或其他操作');
        }
        return aiRegistry.answer({ provider, id, requestId, mode, answers: [], skip: true });
      }
      if (!Array.isArray(args.answers) || !args.answers.length || args.answers.length > 64) {
        throw new AgentError('BAD_REQUEST', '请填写此请求中的所有问题');
      }
      let size = 0;
      const answers = args.answers.map((row: unknown) => {
        if (!row || typeof row !== 'object') throw new AgentError('BAD_REQUEST', '回答格式错误');
        const questionId = reqString(row as Record<string, unknown>, 'questionId', 2048);
        const answer = reqString(row as Record<string, unknown>, 'answer', 65536);
        size += answer.length;
        if (!questionId || !answer.trim() || size > 256 * 1024) throw new AgentError('BAD_REQUEST', '回答为空或总长度超过限制');
        return { questionId, answer };
      });
      return aiRegistry.answer({ provider, id, requestId, mode, answers });
    }

    case 'ai.approve': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const requestId = reqString(args, 'requestId', 128);
      const decision = reqString(args, 'decision', 16);
      if (decision !== 'allow' && decision !== 'deny') {
        throw new AgentError('BAD_REQUEST', 'ai.approve: decision must be "allow" or "deny"');
      }
      const scope = optString(args, 'scope', 16);
      if (scope !== undefined && scope !== 'once' && scope !== 'session') {
        throw new AgentError('BAD_REQUEST', 'ai.approve: scope must be "once" or "session"');
      }
      return aiRegistry.approve({
        provider,
        id,
        requestId,
        decision,
        ...(scope !== undefined ? { scope } : {}),
      });
    }

    case 'ai.interrupt': {
      const provider = reqString(args, 'provider', 64);
      const id = reqString(args, 'id', 512);
      const expectedTurnId = args.expectedTurnId == null ? undefined : reqString(args, 'expectedTurnId', 512);
      return aiRegistry.interrupt({ provider, id, expectedTurnId, includeSubagents: args.includeSubagents === true });
    }

    /* -------------------------------------------------------------------- pty */
    case 'pty.create': {
      if (ctx.ptys.list().length >= MAX_PTYS) throw new AgentError('BUSY', `pty.create: too many shells (max ${MAX_PTYS})`, true);
      const shell = optString(args, 'shell', 1024);
      const cwd = optString(args, 'cwd', 4096);
      const cols = optNumber(args, 'cols');
      const rows = optNumber(args, 'rows');
      return ctx.ptys.create({ shell, cwd, cols, rows }, cmd.device?.id);
    }
    case 'pty.write':
      return ctx.ptys.write(reqString(args, 'id', 128), optString(args, 'data', 256 * 1024) ?? '');
    case 'pty.resize':
      return ctx.ptys.resize(reqString(args, 'id', 128), Math.trunc(reqNumber(args, 'cols')), Math.trunc(reqNumber(args, 'rows')));
    case 'pty.kill':
      return ctx.ptys.kill(reqString(args, 'id', 128));
    case 'pty.list': {
      const ptys = ctx.ptys.list();
      const device = cmd.device;
      return { ptys: device ? ptys.filter(pty => ctx.ptys.ownedBy(pty.id, device.id)) : ptys };
    }

    default:
      throw new AgentError('UNKNOWN_OP', `unknown op: ${op}`);
  }
}
