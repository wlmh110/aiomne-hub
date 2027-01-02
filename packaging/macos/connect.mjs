import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const input = readFileSync(0, 'utf8').trim();
if (!input) process.exit(0);

const message = (en, simplified, traditional) => process.argv[2] === 'zh-CN' ? simplified :
  process.argv[2] === 'zh-TW' ? traditional : en;

let failure = message('Paste the complete one-time computer invitation. Old connection codes are no longer accepted.',
  '请粘贴完整的一次性电脑邀请。旧连接码已停用。', '請貼上完整的一次性電腦邀請。舊連線碼已停用。');
try {
  if (!/^(?:aiomne|wss?):\/\/[^\s/?#@\\]+(?:\/[^\s?#\\]*)?\?room=aiomne-join-v1&token=join1\.[\w-]{22}\.[\w-]{43}$/.test(input)) throw Error();
  const code = new URL(input.replace(/^aiomne:\/\//, 'wss://'));
  if (code.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(code.hostname)) throw Error();
  const token = code.searchParams.get('token');
  const id = 'joined-' + token.split('.')[1];
  const hub = code.origin + code.pathname.replace(/\/+$/, '');
  failure = message('Start the AIOmne agent with your original script, then reopen Connect.command.',
    '请先用 Mac 上原来的脚本启动 AIOmne 后台程序，再重新打开 Connect.command。',
    '請先用 Mac 上原來的指令稿啟動 AIOmne 背景程式，再重新開啟 Connect.command。');
  const local = JSON.parse(readFileSync(join(homedir(), '.aiomne', 'local-token.json'), 'utf8'));
  if (!Number.isInteger(local.port) || local.port < 1 || local.port > 65535 || !local.token) throw Error();
  async function call(path, body) {
    const res = await fetch('http://127.0.0.1:' + local.port + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(body ? 20000 : 5000),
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
  failure = message('Update and restart your local client to use computer invitations.',
    '请先更新并重启本机客户端再使用电脑邀请。', '請先更新並重新啟動本機用戶端，再使用電腦邀請。');
  if (before.caps?.['agent.invite'] !== 1) throw Error();
  const warning = message('This replaces any current connection. Even in read-only mode, paired browsers can view files and conversations on this Mac.',
    '接受后将替换现有连接。即使本机只读，已配对的浏览器也能查看本机文件和会话。',
    '接受後會取代現有連線。即使本機唯讀，已配對的瀏覽器也能查看本機檔案及對話。');
  const confirmation = spawnSync('/usr/bin/osascript', ['-e', 'on run argv',
    '-e', 'display dialog (item 1 of argv) with title "AIOmne" buttons {item 2 of argv, item 3 of argv} default button 1 cancel button 1 with icon caution',
    '-e', 'end run', code.host + '\n\n' + warning, message('Cancel', '取消', '取消'), message('Accept', '接受', '接受')],
    { stdio: 'ignore', windowsHide: true });
  if (confirmation.status !== 0) process.exit(0);
  failure = message('Could not redeem the invitation. Check the connection. If used or expired, create a new invitation.',
    '未能兑换邀请，请检查网络。若邀请已使用或过期，请重新生成。', '未能兌換邀請，請檢查網路。若邀請已使用或過期，請重新產生。');
  const result = await call('/config', { hub, room: 'aiomne-join-v1', token });
  if (result.config?.id !== id || !result.config.room) throw Error();
  failure = message('Settings submitted. Check your network and original startup script to confirm the connection.',
    '已提交配置，但尚未确认上线。请检查网络与原启动脚本中的连接设置。',
    '已送出設定，但尚未確認上線。請檢查網路和原啟動指令稿中的連線設定。');
  for (let i = 0; i < 12; i++) {
    await wait(1000);
    const state = await call('/status');
    if (state.connected && state.id === id && state.hub === hub && state.room === result.config.room) {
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
