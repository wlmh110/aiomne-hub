// Process + service inventory and control.
//
// Processes come from systeminformation (cross-platform); services are listed by
// SI and controlled via native tooling (PowerShell / systemctl). Control needs
// edit mode — the op layer enforces that via protocol WRITE_OPS.
import { execFile } from 'node:child_process';
import si from 'systeminformation';
import type { ProcInfo, ServiceInfo } from '@aiomne/protocol';
import { AgentError } from './errors.js';
import { clamp, round, sleep } from './util.js';

/* --------------------------------------------------------------- processes */

interface RawProcessLike {
  pid?: number;
  parentPid?: number;
  name?: string;
  cpu?: number;
  mem?: number;
  started?: string | number;
  state?: string;
  user?: string;
  command?: string;
}

/** SI reports `started` as "yyyy-MM-dd HH:mm:ss" (local time); normalise to ms. */
function parseStarted(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v > 1e12 ? v : v * 1000);
  if (typeof v !== 'string' || !v.trim()) return 0;
  const t = Date.parse(v.includes('T') ? v : v.replace(' ', 'T'));
  if (Number.isFinite(t)) return t;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n > 1e12 ? n : n * 1000) : 0;
}

export async function listProcesses(
  sort: 'cpu' | 'mem' = 'cpu',
  limit = 100,
): Promise<{ processes: ProcInfo[]; total: number }> {
  const data = await si.processes();
  const raw = (data.list ?? []) as unknown as RawProcessLike[];
  const processes: ProcInfo[] = [];
  for (const p of raw) {
    const pid = Number(p.pid);
    if (!Number.isFinite(pid)) continue;
    const name = String(p.name || '');
    const user = p.user ? String(p.user) : undefined;
    processes.push({
      pid,
      ppid: Number.isFinite(Number(p.parentPid)) ? Number(p.parentPid) : 0,
      name,
      cpu: round(Number(p.cpu) || 0, 1),
      mem: round(Number(p.mem) || 0, 1),
      started: parseStarted(p.started),
      command: String(p.command || name),
      ...(user ? { user } : {}),
    });
  }
  processes.sort(sort === 'mem' ? (a, b) => b.mem - a.mem : (a, b) => b.cpu - a.cpu);
  const n = clamp(Math.trunc(limit) || 100, 1, 1000);
  return { processes: processes.slice(0, n), total: Math.max(processes.length, Number(data.all) || 0) };
}

export async function killProcess(pid: number, force = false): Promise<{ pid: number; killed: boolean }> {
  if (!Number.isInteger(pid) || pid <= 0) throw new AgentError('BAD_REQUEST', 'proc.kill: pid must be a positive integer');
  if (pid === process.pid) throw new AgentError('BAD_REQUEST', 'proc.kill: refusing to kill the agent process itself');
  try {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
    return { pid, killed: true };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') throw new AgentError('NOT_FOUND', `proc.kill: no such process: ${pid}`);
    if (code === 'EPERM') throw new AgentError('MODE_DENIED', `proc.kill: not permitted to kill pid ${pid}`);
    throw e;
  }
}

/* ---------------------------------------------------------------- services */

interface RawServiceLike {
  name?: string;
  running?: boolean;
  startmode?: string;
}

let serviceCache: { at: number; data: ServiceInfo[] } | null = null;
const SERVICE_CACHE_MS = 5000;

/** `filter` is a case-insensitive substring match on the service name. */
export async function listServices(filter?: string): Promise<{ services: ServiceInfo[] }> {
  const now = Date.now();
  let all: ServiceInfo[];
  if (serviceCache && now - serviceCache.at < SERVICE_CACHE_MS) {
    all = serviceCache.data;
  } else {
    const data = (await si.services('*').catch(() => [])) as unknown as RawServiceLike[];
    all = data
      .map((s): ServiceInfo => {
        const name = String(s.name || '');
        const out: ServiceInfo = { name, state: s.running ? 'running' : 'stopped' };
        if (s.startmode) out.startup = String(s.startmode);
        return out;
      })
      .filter((s) => Boolean(s.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    serviceCache = { at: now, data: all };
  }
  const needle = (filter || '').trim().toLowerCase();
  const services = needle
    ? all.filter((s) => s.name.toLowerCase().includes(needle) || (s.startup || '').toLowerCase().includes(needle))
    : all;
  return { services };
}

export type ServiceAction = 'start' | 'stop' | 'restart';

const SERVICE_ACTION_RE = /^[A-Za-z0-9_.@\- ]{1,256}$/;

function run(file: string, args: string[], timeoutMs = 30_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' },
      (err, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''));
        const errBuf = Buffer.isBuffer(stderr) ? stderr : Buffer.from(String(stderr ?? ''));
        if (err) {
          // Keep raw bytes: PowerShell 5.1 writes localized error text in the OEM
          // codepage when captured, so UTF-8 decoding alone may be mojibake.
          const tagged = err as NodeJS.ErrnoException & { stderr?: string; stderrRaw?: Buffer };
          tagged.stderr = errBuf.toString('utf8');
          tagged.stderrRaw = errBuf;
          reject(tagged);
          return;
        }
        resolve({ stdout: outBuf.toString('utf8'), stderr: errBuf.toString('utf8') });
      },
    );
  });
}

function serviceCommand(name: string, action: ServiceAction): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    const verb = action === 'start' ? 'Start-Service' : action === 'stop' ? 'Stop-Service' : 'Restart-Service';
    // Force English error text (localized errors otherwise come back OEM-encoded).
    const prelude = "[Threading.Thread]::CurrentThread.CurrentUICulture = [Globalization.CultureInfo]::GetCultureInfo('en-US'); $ErrorActionPreference='Stop'; ";
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${prelude}${verb} -Name '${name}'`],
    };
  }
  if (process.platform === 'linux') {
    return { file: 'systemctl', args: [action, '--', name] };
  }
  throw new AgentError('UNSUPPORTED', `svc.control is not implemented on ${process.platform} (only win32/linux)`);
}

/** OEM/GBK decode is best effort: Node may be built without that decoder. */
function decodeOem(buf: Buffer): string {
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return '';
  }
}

function mapServiceError(e: unknown): AgentError {
  const err = e as NodeJS.ErrnoException & { stderr?: string; stderrRaw?: Buffer; killed?: boolean };
  const detail = [err.message, err.stderr, err.stderrRaw ? decodeOem(err.stderrRaw) : '']
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (err.killed || /timed? ?out/i.test(detail)) return new AgentError('TIMEOUT', `svc.control timed out: ${detail}`, true);
  if (
    /NoServiceFoundForGivenName|cannot find (any )?service|service .*not found|no such service|unit .* not found|does not exist|找不到任何服务/i.test(
      detail,
    )
  ) {
    return new AgentError('NOT_FOUND', `svc.control: service not found: ${detail}`);
  }
  if (
    /CouldNot(Start|Stop|Restart)Service|access is denied|permission denied|must be root|are you root|拒绝访问|权限/i.test(detail)
  ) {
    return new AgentError('MODE_DENIED', `svc.control requires elevated privileges: ${detail}`);
  }
  if (err.code === 'ENOENT') return new AgentError('UNSUPPORTED', `svc.control: service manager not found: ${detail}`);
  return new AgentError('INTERNAL', `svc.control failed: ${detail}`);
}

async function serviceState(name: string): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = (await si.services(name).catch(() => [])) as unknown as RawServiceLike[];
    if (rows.length > 0) {
      const match = rows.find((r) => String(r.name || '').toLowerCase() === name.toLowerCase()) ?? rows[0];
      if (match && typeof match.running === 'boolean') return match.running ? 'running' : 'stopped';
    }
    if (attempt < 2) await sleep(300);
  }
  return 'unknown';
}

export async function controlService(name: string, action: ServiceAction): Promise<{ name: string; state: string }> {
  const svc = String(name || '').trim();
  if (!svc) throw new AgentError('BAD_REQUEST', 'svc.control: name is required');
  if (!SERVICE_ACTION_RE.test(svc)) throw new AgentError('BAD_REQUEST', 'svc.control: invalid service name');
  if (action !== 'start' && action !== 'stop' && action !== 'restart') {
    throw new AgentError('BAD_REQUEST', `svc.control: action must be start|stop|restart`);
  }
  const cmd = serviceCommand(svc, action);
  try {
    await run(cmd.file, cmd.args);
  } catch (e) {
    throw mapServiceError(e);
  }
  serviceCache = null; // state changed — don't serve stale list
  return { name: svc, state: await serviceState(svc) };
}
