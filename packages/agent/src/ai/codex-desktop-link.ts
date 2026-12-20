import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { e2eEnabled } from '../e2e.js';
import { AgentError } from '../errors.js';
import { DesktopApprovals } from './codex-desktop-channel.js';

export const desktopApprovals = new DesktopApprovals(() =>
  process.platform === 'win32' && e2eEnabled() && process.env.AIOMNE_CODEX_DISABLE !== '1');

function installation() {
  const entry = process.argv[1];
  if (!entry || process.platform !== 'win32' || !/^(?:node|aiomne)\.exe$/i.test(path.basename(process.execPath))) return;
  const base = path.dirname(path.resolve(entry));
  const dir = /[\\/]packages[\\/]agent[\\/]src$/i.test(base)
    ? path.resolve(base, '../../../packaging/windows/stage/agent/codex-approvals')
    : path.join(base, 'codex-approvals');
  const launcher = path.join(dir, 'AIOmne.Codex.exe');
  if (fs.existsSync(launcher) && fs.existsSync(path.join(dir, 'bridge.cjs'))) return launcher;
}

export function canConnectCodexDesktop(): boolean {
  return e2eEnabled() && process.env.AIOMNE_CODEX_DISABLE !== '1' && !!installation();
}

type State = { connected: boolean; message: string };
let connecting: Promise<State> | undefined;

export async function connectCodexDesktop(): Promise<State> {
  if (!e2eEnabled()) throw new AgentError('MODE_DENIED', '桌面审批需要端到端加密。');
  if (!canConnectCodexDesktop()) throw new AgentError('UNSUPPORTED', '此电脑未安装 Codex 桌面审批组件。');
  return connecting ??= launch().finally(() => { connecting = undefined; });
}

const connected = { connected: true, message: 'Codex 桌面审批已连接。' };

async function launch(): Promise<State> {
  await desktopApprovals.refresh(true);
  if (desktopApprovals.connected) return connected;
  const launcher = installation();
  if (!launcher) throw new AgentError('UNSUPPORTED', '找不到桌面审批组件。');
  if (process.env.CODEX_CLI_PATH || process.env.CODEX_APP_SERVER_WS_URL || process.env.AIOMNE_CODEX_BIN) {
    throw new AgentError('UNSUPPORTED', '电脑已有自定义 Codex 启动配置，已保留原设置。');
  }

  // Only the locally registered Store application is eligible. No executable,
  // options, working directory, or environment are supplied by the WebUI.
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference='Stop'",
    "$pkg=Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1",
    "if(!$pkg){Write-Output 'missing';exit 0}",
    "$desktop=Join-Path $pkg.InstallLocation 'app\\Codex.exe'",
    // Current Store builds start ChatGPT.exe from the package's app directory.
    // Only consider that package, never unrelated ChatGPT installations.
    "$main=Join-Path $pkg.InstallLocation 'app\\ChatGPT.exe'",
    "$running=Get-CimInstance Win32_Process -Filter \"Name='Codex.exe' OR Name='ChatGPT.exe'\" | Where-Object { $_.ExecutablePath -eq $desktop -or $_.ExecutablePath -eq $main }",
    "if($running){Write-Output 'running'}else{Write-Output $desktop}",
  ].join('; ');
  const { stdout } = await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 10000, encoding: 'utf8' }).catch(() => {
    throw new AgentError('INTERNAL', '无法核实本机 Codex 运行状态，未启动新进程。');
  });
  const app = stdout.trim();
  if (app === 'running') return {
    connected: false,
    message: 'Codex 已在运行。请先在电脑上处理当前审批，任务结束并正常退出 Codex 后，再点连接。现有会话未中断。',
  };
  const cli = path.join(path.dirname(app), 'resources', 'codex.exe');
  if (!/^[a-z]:\\(?:Program Files\\)?WindowsApps\\OpenAI\.Codex_[\w.]+\\app\\Codex\.exe$/i.test(app) ||
      !fs.existsSync(app) || !fs.existsSync(cli)) {
    throw new AgentError('UNSUPPORTED', '未找到可连接的 Windows 商店版 Codex。');
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(AIOMNE_|AIDESKHIV_|FLEETKIT_|ELECTRON_RUN_AS_NODE$|CODEX_THREAD_ID$|CODEX_APP_RUNTIME_CLI_PATH$)/i.test(key)) delete env[key];
  }
  // This explicit interactive launch is the sole place that selects the
  // bridge. Never replace an installed binary or a persistent user setting.
  const child = spawn(app, [], {
    cwd: path.dirname(app), detached: true, stdio: 'ignore',
    env: { ...env, CODEX_CLI_PATH: launcher, AIOMNE_DESKTOP_LAUNCHER: launcher,
      AIOMNE_DESKTOP_NODE: process.execPath, AIOMNE_DESKTOP_CLI: cli },
  });
  let failed = false;
  child.on('error', () => { failed = true; });
  child.unref();
  for (let i = 0; i < 45 && !failed; i++) {
    await delay(400);
    await desktopApprovals.refresh(true);
    if (desktopApprovals.connected) return connected;
  }
  return { connected: false, message: '尚未确认桌面审批连接。请检查电脑上的 Codex，当前审批仍需在原窗口处理。' };
}
