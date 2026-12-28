// One shared metrics sampler per agent process:
// concurrent callers (snapshot op, metrics subscription, local API /metrics)
// share an in-flight sample so the CPU/net deltas stay meaningful.
import childProcess from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
// Must be evaluated before systeminformation (it captures child_process.exec at load).
import './hide-child-windows.js';
import si from 'systeminformation';
import type { MetricsSample } from '@aiomne/protocol';
import { round } from './util.js';

/* ------------------------------------------------------------------ helpers */

async function safe<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

/**
 * Minimal structural views of the systeminformation payloads we consume. SI's
 * own d.ts is a namespace with some imprecise fields (e.g. `battery()` is typed
 * as a single object, windows-only props are null at runtime), so narrowing here
 * keeps the metric mapping defensive and version-tolerant.
 */
interface LoadLike {
  currentLoad?: number;
  avgLoad?: number;
  cpus?: { load?: number }[];
}
interface MemLike {
  total?: number;
  used?: number;
  free?: number;
  available?: number;
  swaptotal?: number;
  swapused?: number;
}
interface FsLike {
  fs?: string;
  mount?: string;
  size?: number;
  used?: number;
  use?: number;
}
interface NetLike {
  iface?: string;
  rx_bytes?: number;
  tx_bytes?: number;
  operstate?: string;
}
interface BatteryLike {
  hasBattery?: boolean;
  percent?: number;
  isCharging?: boolean;
}
interface TempLike {
  main?: number | null;
}

function numOr(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function strOr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Static fields for `sys.info` (v2 extras). Cached for the process lifetime. */
export interface StaticSystemInfo {
  cpuModel?: string;
  cpuCount?: number;
  memTotal?: number;
  osRelease?: string;
}

let staticInfoPromise: Promise<StaticSystemInfo> | null = null;

export function getStaticInfo(): Promise<StaticSystemInfo> {
  if (!staticInfoPromise) {
    staticInfoPromise = (async (): Promise<StaticSystemInfo> => {
      if (os.platform() === 'win32') {
        const cpus = os.cpus();
        return {
          cpuModel: cpus[0]?.model.trim(),
          cpuCount: cpus.length || undefined,
          memTotal: os.totalmem(),
          osRelease: [os.version(), os.release()].filter(Boolean).join(' '),
        };
      }
      const [cpu, osInfo, mem] = await Promise.all([safe(si.cpu()), safe(si.osInfo()), safe(si.mem())]);
      const out: StaticSystemInfo = {};
      if (cpu) {
        const model = [strOr(cpu.manufacturer), strOr(cpu.brand)].filter(Boolean).join(' ').trim();
        if (model) out.cpuModel = model;
        if (Number.isFinite(cpu.cores) && cpu.cores > 0) out.cpuCount = cpu.cores;
      }
      if (mem && Number.isFinite(mem.total) && mem.total > 0) out.memTotal = mem.total;
      if (osInfo) {
        const release = [strOr(osInfo.distro), strOr(osInfo.release)].filter(Boolean).join(' ').trim();
        if (release) out.osRelease = release;
        else if (strOr(osInfo.kernel)) out.osRelease = strOr(osInfo.kernel);
      }
      return out;
    })().catch(() => ({}));
  }
  return staticInfoPromise;
}

/* ----------------------------------------------------------- Windows metrics */

// SI's Windows networkStats() calls execSync('netstat -r') on the agent's
// event loop. Keep the live CPU/memory path entirely in Node. Fetch optional
// counters in one hidden process, only while there's demand for samples.
const WINDOWS_REFRESH_MS = 15_000;
const WINDOWS_MAX_AGE_MS = 60_000;
const WINDOWS_COUNTERS = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$data = @{}
$data.disks = @(foreach ($d in [IO.DriveInfo]::GetDrives()) {
    if ($d.DriveType -eq 'Fixed' -and $d.IsReady -and $d.TotalSize -gt 0) {
        @{ mount = $d.Name.Substring(0,2); size = $d.TotalSize; used = $d.TotalSize - $d.TotalFreeSpace }
    }
})
$net = Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface -Property BytesReceivedPersec,BytesSentPersec
if ($net) {
    $data.rx = ($net | Measure-Object BytesReceivedPersec -Sum).Sum
    $data.tx = ($net | Measure-Object BytesSentPersec -Sum).Sum
}
$swap = Get-CimInstance Win32_PageFileUsage -Property AllocatedBaseSize,CurrentUsage
if ($swap) {
    $data.swaptotal = 1MB * ($swap | Measure-Object AllocatedBaseSize -Sum).Sum
    $data.swapused = 1MB * ($swap | Measure-Object CurrentUsage -Sum).Sum
}
$bat = Get-CimInstance Win32_Battery -Property EstimatedChargeRemaining,BatteryStatus | Select-Object -First 1
if ($bat) {
    $data.percent = $bat.EstimatedChargeRemaining
    $data.charging = $bat.BatteryStatus -in 6,7,8,9,11 -or ($bat.BatteryStatus -eq 2 -and $bat.EstimatedChargeRemaining -lt 100)
}
$temp = Get-CimInstance MSAcpi_ThermalZoneTemperature -Namespace root/wmi -Property CurrentTemperature
if ($temp) { $data.tempC = ($temp | Measure-Object CurrentTemperature -Average).Average / 10 - 273.15 }
ConvertTo-Json -InputObject $data -Compress
`;

interface WindowsExtras {
  disks: FsLike[];
  rx?: number;
  tx?: number;
  swaptotal?: number;
  swapused?: number;
  percent?: number;
  charging?: boolean;
  tempC?: number;
}

async function windowsExtras(): Promise<WindowsExtras> {
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stdout = await new Promise<string>((resolve, reject) => {
    childProcess.execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_COUNTERS],
      { windowsHide: true, timeout: 12_000, maxBuffer: 64 * 1024, encoding: 'utf8' },
      (error, output) => error ? reject(error) : resolve(output));
  });
  const result = JSON.parse(stdout) as WindowsExtras;
  if (!Array.isArray(result?.disks) || result.disks.some(d => !d || typeof d !== 'object')) {
    throw new Error('Invalid Windows metrics');
  }
  return result;
}

class WindowsSampler {
  private previous = os.cpus();
  private refreshing = false;
  private finishedAt = -Infinity;
  private updatedAt = -Infinity;
  private cached?: WindowsExtras;

  sample(now: number) {
    if (!this.refreshing && (now < this.finishedAt || now - this.finishedAt >= WINDOWS_REFRESH_MS)) {
      this.refreshing = true;
      // Defer the process launch itself until the first sample has been returned.
      setImmediate(async () => {
        const next = await safe(windowsExtras());
        this.finishedAt = Date.now();
        if (next) {
          this.cached = next;
          this.updatedAt = this.finishedAt;
        }
        this.refreshing = false;
      });
    }
    const extras = now >= this.updatedAt && now - this.updatedAt < WINDOWS_MAX_AGE_MS ? this.cached : undefined;
    const current = os.cpus();
    let total = 0;
    let busy = 0;
    const cpus = current.map(({ times }, index) => {
      const old = this.previous[index]?.times;
      if (!old) return { load: 0 };
      // Windows kernel time already includes interrupt time.
      const active = Math.max(0, times.user - old.user + times.sys - old.sys);
      const elapsed = active + Math.max(0, times.idle - old.idle);
      total += elapsed;
      busy += active;
      return { load: elapsed ? 100 * active / elapsed : 0 };
    });
    this.previous = current;
    return {
      load: { currentLoad: total ? 100 * busy / total : 0, cpus } as LoadLike,
      mem: { swaptotal: extras?.swaptotal, swapused: extras?.swapused } as MemLike,
      fsSize: extras?.disks ?? [],
      net: { rxBps: Math.max(0, numOr(extras?.rx)), txBps: Math.max(0, numOr(extras?.tx)) },
      battery: { hasBattery: typeof extras?.percent === 'number', percent: extras?.percent, isCharging: extras?.charging },
      temp: { main: extras?.tempC === undefined ? null : round(extras.tempC) },
    };
  }
}

/* ------------------------------------------------------------------ sampler */

export class MetricsSampler {
  private readonly windows = os.platform() === 'win32' ? new WindowsSampler() : null;
  private inflight: Promise<MetricsSample> | null = null;
  private latestSample: MetricsSample | null = null;
  private lastNet: { rx: number; tx: number; at: number } | null = null;

  /** Latest completed sample (used by GET /metrics when a sample is cached). */
  latest(): MetricsSample | null {
    return this.latestSample;
  }

  sample(): Promise<MetricsSample> {
    if (this.windows && this.latestSample) {
      const age = Date.now() - this.latestSample.ts;
      if (age >= 0 && age < 250) return Promise.resolve(this.latestSample);
    }
    if (!this.inflight) {
      this.inflight = this.collect()
        .then((sample) => {
          this.latestSample = sample;
          return sample;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }

  private async portableCounters(now: number) {
    const [rawLoad, rawMem, rawFs, rawNet, rawBattery, rawTemp] = await Promise.all([
      safe(si.currentLoad()),
      safe(si.mem()),
      safe(si.fsSize()),
      safe(si.networkStats()),
      safe(si.battery()),
      safe(si.cpuTemperature()),
    ]);
    const load = rawLoad as unknown as LoadLike | null;
    const mem = rawMem as unknown as MemLike | null;
    const fsSize = (rawFs ?? []) as unknown as FsLike[];
    const netStats = (rawNet ?? []) as unknown as NetLike[];
    const battery = rawBattery as unknown as BatteryLike | null;
    const temp = rawTemp as unknown as TempLike | null;
    return { load, mem, fsSize, net: this.computeNet(netStats, now), battery, temp };
  }

  private async collect(): Promise<MetricsSample> {
    const now = Date.now();
    const { load, mem, fsSize, net, battery, temp } = this.windows
      ? this.windows.sample(now)
      : await this.portableCounters(now);
    const memTotal = Math.max(0, numOr(mem?.total, os.totalmem()));
    const memFree = Math.max(0, numOr(mem?.free, os.freemem()));
    const memUsed = Math.max(0, numOr(mem?.used, Math.max(0, memTotal - memFree)));

    const disks: MetricsSample['disks'] = [];
    for (const d of fsSize) {
      const mount = strOr(d.mount) || strOr(d.fs);
      const total = numOr(d.size);
      // Windows reports mapped/network drives as 2^63-shaped sizes; skip those.
      if (!mount || total <= 0 || total >= Number.MAX_SAFE_INTEGER) continue;
      const used = Math.max(0, numOr(d.used));
      const reportedUse = numOr(d.use);
      disks.push({
        mount,
        total,
        used,
        usage: reportedUse > 0 ? round(reportedUse, 1) : round((used / total) * 100, 1),
      });
    }

    let loadArr: number[] | undefined;
    const avgLoad = load?.avgLoad;
    if (typeof avgLoad === 'number' && Number.isFinite(avgLoad) && avgLoad > 0) {
      loadArr = [round(avgLoad, 2)];
    } else {
      const la = os.loadavg();
      if (la.some((v) => v > 0)) loadArr = la.map((v) => round(v, 2));
    }

    let batteryOut: MetricsSample['battery'];
    if (battery && battery.hasBattery) {
      batteryOut = {
        percent: Math.round(Math.min(100, Math.max(0, numOr(battery.percent)))),
        charging: Boolean(battery.isCharging),
      };
    } else {
      batteryOut = null;
    }

    let tempC: number | null = null;
    if (temp && typeof temp.main === 'number' && Number.isFinite(temp.main) && temp.main > 0) {
      tempC = round(temp.main, 1);
    }

    let uptimeSec = Math.round(os.uptime());
    try {
      const t = this.windows ? null : si.time();
      if (t && Number.isFinite(t.uptime) && t.uptime > 0) uptimeSec = Math.round(t.uptime);
    } catch {
      /* keep os.uptime() */
    }

    const swapTotal = numOr(mem?.swaptotal);
    const sample: MetricsSample = {
      ts: now,
      cpu: {
        usage: round(numOr(load?.currentLoad), 1),
        perCore: (load?.cpus ?? []).map((c) => round(numOr(c.load), 1)),
      },
      mem: {
        total: memTotal,
        used: memUsed,
        free: memFree,
        usage: memTotal > 0 ? round((memUsed / memTotal) * 100, 1) : 0,
      },
      disks,
      net,
      uptimeSec,
      battery: batteryOut,
      tempC,
    };
    if (swapTotal > 0) sample.swap = { total: swapTotal, used: Math.max(0, numOr(mem?.swapused)) };
    if (loadArr) sample.load = loadArr;
    return sample;
  }

  /** Network throughput from cumulative byte counters (SI's *_sec fields are null on Windows). */
  private computeNet(stats: NetLike[], now: number): MetricsSample['net'] {
    let rx = 0;
    let tx = 0;
    for (const s of stats) {
      rx += Math.max(0, numOr(s.rx_bytes));
      tx += Math.max(0, numOr(s.tx_bytes));
    }
    const prev = this.lastNet;
    this.lastNet = { rx, tx, at: now };
    if (!prev || now <= prev.at) return { rxBps: 0, txBps: 0 };
    const sec = (now - prev.at) / 1000;
    return {
      rxBps: Math.max(0, Math.round((rx - prev.rx) / sec)),
      txBps: Math.max(0, Math.round((tx - prev.tx) / sec)),
    };
  }
}
