// Entry point bundled separately for the explicit "连接桌面审批" launch.
// The bridged stdio server can unload a thread after the last unsubscribe.
// Other commands, explicit config overrides and user files stay untouched.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { desktopServerArgs, linkDesktopStreams } from './codex-desktop-stream.js';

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
const rpc = desktopServerArgs(args);
const child = spawn(cli, rpc ?? args, { windowsHide: true, env, stdio: rpc ? ['pipe', 'pipe', 'inherit'] : 'inherit' });
const dismiss = rpc && child.stdin && child.stdout ? linkDesktopStreams({
  fromDesktop: process.stdin, toDesktop: process.stdout, fromServer: child.stdout, toServer: child.stdin,
}) : undefined;
child.on('error', () => { process.exitCode = 1; });
child.on('close', code => {
  dismiss?.();
  if (rpc) process.stdin.destroy();
  process.exitCode = code ?? 1;
});
