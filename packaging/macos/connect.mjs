import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const input = readFileSync(0, 'utf8').trim();
if (!input) process.exit(0);

let failure = '连接码格式不正确。请粘贴完整的 aiomne:// 连接码。';
try {
  const code = new URL(input);
  const room = code.searchParams.get('room');
  const token = code.searchParams.get('token');
  const e2e = code.searchParams.get('e2e');
  if (code.protocol !== 'aiomne:' || code.username || code.password || code.hash ||
      !code.hostname || !['', '/'].includes(code.pathname) || !room || !token || !e2e || e2e.length < 8) throw Error();
  const hub = new URL('wss://' + code.host).href.replace(/\/$/, '');
  failure = '请先用 Mac 上原来的脚本启动 AIOmne 后台程序，再重新打开 Connect.command。';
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
  failure = '本机客户端未确认新设置，请检查客户端状态。';
  await call('/config', { hub, room, token, e2e });
  failure = '已提交配置，但尚未确认上线。请检查网络与原启动脚本中的连接设置。';
  for (let i = 0; i < 12; i++) {
    await wait(1000);
    const state = await call('/status');
    if (state.connected && state.id === before.id && state.hub === hub && state.room === room) {
      console.log('Mac 已连接到 ' + new URL(hub).host + '，可在 WebUI 的设备列表中查看。');
      process.exit(0);
    }
  }
  throw Error();
} catch {
  console.error(failure);
  process.exitCode = 1;
}
