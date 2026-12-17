// Entry point bundled separately for the explicit "连接桌面审批" launch.
// Forward the installed CLI's exact argv. The launcher leaves all startup
// settings untouched. Only explicit per-thread choices use the live channel.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { linkDesktopStreams } from './codex-desktop-stream.js';

const cli = process.env.AIOMNE_DESKTOP_CLI;
if (process.platform !== 'win32' || !cli ||
    !/^[a-z]:\\(?:Program Files\\)?WindowsApps\\OpenAI\.Codex_[\w.]+\\app\\resources\\codex\.exe$/i.test(path.normalize(cli))) {
  throw new Error('Missing packaged Codex CLI');
}
const args = process.argv.slice(2);
const env = { ...process.env };
if (env.CODEX_APP_RUNTIME_CLI_PATH?.toLowerCase() === env.AIOMNE_DESKTOP_LAUNCHER?.toLowerCase() &&
    env.CODEX_APP_RUNTIME_CLI_PATH) env.CODEX_APP_RUNTIME_CLI_PATH = cli;
for (const key of Object.keys(env)) {
  if (/^(AIOMNE_DESKTOP_.+|ELECTRON_RUN_AS_NODE|CODEX_CLI_PATH)$/i.test(key)) delete env[key];
}
const rpc = args.includes('app-server') && !args.some(a =>
  ['--help', '--version', '--startup-oauth', '--print-startup-config', 'generate-json-schema', 'generate-ts', 'daemon', 'proxy'].includes(a) ||
  a.startsWith('--listen') && a !== '--listen=stdio://');
const child = spawn(cli, args, { windowsHide: true, env, stdio: rpc ? ['pipe', 'pipe', 'inherit'] : 'inherit' });
const dismiss = rpc && child.stdin && child.stdout ? linkDesktopStreams({
  fromDesktop: process.stdin, toDesktop: process.stdout, fromServer: child.stdout, toServer: child.stdin,
}) : undefined;
child.on('error', () => { process.exitCode = 1; });
child.on('close', code => {
  dismiss?.();
  if (rpc) process.stdin.destroy();
  process.exitCode = code ?? 1;
});
