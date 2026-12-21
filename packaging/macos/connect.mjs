import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const input = readFileSync(0, 'utf8').trim();
if (!input) process.exit(0);

const message = (en, simplified, traditional) => process.argv[2] === 'zh-CN' ? simplified :
  process.argv[2] === 'zh-TW' ? traditional : en;
function confirmUnencrypted(plain, missingKey) {
  const warnings = [];
  if (plain) warnings.push(message('The server uses ws://. Network traffic can expose your credentials.',
    '服务器使用 ws:// 明文传输，网络中的其他人可能获得连接凭据。',
    '伺服器使用 ws:// 明文傳輸，網路中的其他人可能取得連線憑證。'));
  if (missingKey) warnings.push(message('This code has no encryption key. Continuing clears any saved key and disables end-to-end encryption.',
    '连接码不含加密密钥。继续将清除已保存的密钥并关闭端到端加密。',
    '連線碼沒有加密金鑰。繼續將清除已儲存的金鑰並關閉端對端加密。'));
  if (!warnings.length) return true;
  // Only static messages cross the process boundary. Dismissing this dialog cancels the change.
  const result = spawnSync('/usr/bin/osascript', ['-e', 'on run argv',
    '-e', 'display dialog (item 1 of argv) with title "AIOmne" buttons {item 2 of argv, item 3 of argv} default button 1 cancel button 1 with icon caution',
    '-e', 'end run', warnings.join('\n\n'), message('Cancel', '取消', '取消'), message('Continue', '继续', '繼續')],
    { stdio: 'ignore', windowsHide: true });
  return result.status === 0;
}

let failure = message('Paste the complete aiomne://, wss:// or ws:// connection code.',
  '连接码格式不正确。请粘贴完整的 aiomne://、wss:// 或 ws:// 连接码。', '連線碼格式不正確。請貼上完整的 aiomne://、wss:// 或 ws:// 連線碼。');
try {
  if (!/^(?:aiomne|wss?):\/\/[^/?#]/i.test(input) || /[\s\\#]/.test(input)) throw Error();
  const code = new URL(input.replace(/^aiomne:\/\//i, 'wss://'));
  for (const key of ['room', 'token', 'e2e']) {
    if (code.searchParams.getAll(key).length > 1) throw Error();
  }
  const room = code.searchParams.get('room');
  const token = code.searchParams.get('token');
  const e2e = code.searchParams.get('e2e') ?? '';
  if (code.username || code.password || !code.hostname || !room || !token || /^\*+$/.test(token) ||
      (e2e && e2e.length < 8) || e2e.length > 512 || token.length > 4096 || room.length > 256 ||
      [room, token, e2e].some(value => value.trim() !== value || /[\r\n\0]/.test(value))) throw Error();
  const hub = code.origin + code.pathname.replace(/\/+$/, '');
  failure = message('Start the AIOmne agent with your original script, then reopen Connect.command.',
    '请先用 Mac 上原来的脚本启动 AIOmne 后台程序，再重新打开 Connect.command。',
    '請先用 Mac 上原來的指令稿啟動 AIOmne 背景程式，再重新開啟 Connect.command。');
  const local = JSON.parse(readFileSync(join(homedir(), '.aiomne', 'local-token.json'), 'utf8'));
  if (!Number.isInteger(local.port) || local.port < 1 || local.port > 65535 || !local.token) throw Error();
  async function call(path, body) {
    const res = await fetch('http://127.0.0.1:' + local.port + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'x-aiomne-token': local.token, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw Error();
    const result = await res.json();
    if (!result.ok) throw Error();
    return result;
  }
  const before = await call('/status');
  if (!before.id || typeof before.connected !== 'boolean') throw Error();
  if (!confirmUnencrypted(code.protocol === 'ws:', !e2e)) process.exit(0);
  failure = message('The local client did not confirm the new settings. Check its status.',
    '本机客户端未确认新设置，请检查客户端状态。', '本機用戶端未確認新設定，請檢查用戶端狀態。');
  await call('/config', { hub, room, token, e2e });
  failure = message('Settings submitted. Check your network and original startup script to confirm the connection.',
    '已提交配置，但尚未确认上线。请检查网络与原启动脚本中的连接设置。',
    '已送出設定，但尚未確認上線。請檢查網路和原啟動指令稿中的連線設定。');
  for (let i = 0; i < 12; i++) {
    await wait(1000);
    const state = await call('/status');
    if (state.connected && state.id === before.id && state.hub === hub && state.room === room) {
      const host = new URL(hub).host;
      console.log(message('Mac connected to ' + host + '. Check the device list in WebUI.',
        'Mac 已连接到 ' + host + '，可在 WebUI 的设备列表中查看。', 'Mac 已連線至 ' + host + '，可在 WebUI 的裝置列表中查看。'));
      process.exit(0);
    }
  }
  throw Error();
} catch {
  if (process.argv[3] === '--menu') {
    // Only localized, static failure text leaves the helper. Never echo input.
    spawnSync('/usr/bin/osascript', ['-e', 'on run argv',
      '-e', 'display dialog (item 1 of argv) with title "AIOmne" buttons {"OK"} default button 1 with icon caution',
      '-e', 'end run', failure], { stdio: 'ignore' });
  } else console.error(failure);
  process.exitCode = 1;
}
