// node --import tsx --test packages/agent/test/connection-code.test.mts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { buildConnectionCode } from '../src/connection-code.js';

const secret = () => randomBytes(24).toString('base64url');

test('desktop connection codes preserve paths, ports, Unicode and reserved characters', () => {
  const config = { room: '房间 #1', token: secret() + '+&?%', e2e: secret() + '=& ' + '#' };
  for (const [source, target] of [
    ['wss://[::1]:9000/tools/a%20b/', 'aiomne://[::1]:9000/tools/a%20b'],
    ['https://example.org/', 'aiomne://example.org'],
    ['ws://localhost:1234', 'ws://localhost:1234'],
    ['http://localhost:1234/sub/', 'ws://localhost:1234/sub'],
  ]) {
    const code = buildConnectionCode({ ...config, hub: source });
    assert.equal(code.split('?')[0], target);
    assert.deepEqual(Object.fromEntries(new URL(code).searchParams), config);
  }
  const unsealed = buildConnectionCode({ ...config, hub: 'ws://localhost', e2e: undefined });
  assert.equal(new URL(unsealed).searchParams.has('e2e'), false);
});

test('invalid settings produce a generic error without credentials', () => {
  const token = secret();
  for (const hub of ['file:///tmp', 'http://', 'https://example.org?token=' + token, 'wss://example.org#x',
    'wss://name:' + token + '@example.org', 'https://[bad-address']) {
    assert.throws(() => buildConnectionCode({ hub, room: 'main', token }), { message: 'Invalid connection settings' });
  }
  for (const masked of ['', '********']) {
    assert.throws(() => buildConnectionCode({ hub: 'wss://example.org', room: 'main', token: masked }));
  }
});

test('native export requires local auth and a hello_ok for the active socket', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'aiomne-code-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const hub = 'ws://127.0.0.1:' + address.port;
  const token = secret(), e2e = secret(), next = secret();
  const nextHello = async () => {
    const [ws] = await once(server, 'connection') as [WebSocket];
    const [message] = await once(ws, 'message');
    const hello = JSON.parse(String(message));
    assert.equal(hello.type, 'hello');
    return { ws, hello };
  };
  const accept = async ({ ws, hello }: Awaited<ReturnType<typeof nextHello>>) => {
    ws.send(JSON.stringify({ type: 'hello_ok', self: hello.agent.id, protocolVersion: 2, peers: [] }));
    ws.send(JSON.stringify({ type: 'ping', at: 1 }));
    await once(ws, 'message'); // Pong means the agent has processed the preceding hello_ok.
  };

  // Run the real client with a disposable home. Bind its local API to an OS-assigned
  // loopback port so the test can run alongside a live desktop installation.
  const bootstrap = [
    "import http from 'node:http'; import os from 'node:os';",
    "if (os.homedir() !== process.env.HOME) throw Error('test home not isolated');",
    'const listen = http.Server.prototype.listen;',
    'http.Server.prototype.listen = function(port, host, done) {',
    "  if (host !== '127.0.0.1') throw Error('expected loopback');",
    "  this.once('listening', () => process.send(this.address().port));",
    '  return listen.call(this, Number(process.env.TEST_BIND_PORT), host, done);',
    '};',
    'await import(' + JSON.stringify(new URL('../src/index.ts', import.meta.url).href) + ');',
  ].join('\n');
  const startAgent = (port = 0) => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', bootstrap], {
    cwd: new URL('../../../', import.meta.url),
    env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: home, USERPROFILE: home,
      LOCALAPPDATA: home, APPDATA: home, AIOMNE_TRAY: '0', AIOMNE_CODEX_DISABLE: '1',
      TEST_BIND_PORT: String(port), AIOMNE_MODE: 'plan', AIOMNE_HUB: hub, AIOMNE_TOKEN: token,
      AIOMNE_ROOM: 'initial', AIOMNE_E2E: port ? '' : e2e, // Duplicate must also be safe with no async key derivation.
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, timeout: port ? 10000 : 0,
  });
  const firstHello = nextHello();
  const child = startAgent();
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { log += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    for (const socket of server.clients) socket.terminate();
    server.close();
    rmSync(home, { recursive: true, force: true });
    for (const value of [token, e2e, next]) assert.ok(!log.includes(value));
  });

  const [[port], first] = await Promise.all([once(child, 'message'), firstHello]);
  const tokenFile = join(home, '.aiomne', 'local-token.json');
  const localToken = JSON.parse(readFileSync(tokenFile, 'utf8')).token;
  const endpoint = 'http://127.0.0.1:' + port;
  const request = (method: string, path = '/connection-code', headers = {}, body?: object) => fetch(endpoint + path, {
    method, headers: { 'x-aiomne-token': localToken, ...headers }, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(4000),
  });
  const state = async () => (await request('GET', '/status')).json();
  assert.equal((await state()).pid, child.pid);
  assert.equal((await state()).connected, false);
  assert.equal((await request('POST')).status, 409);
  await accept(first);
  assert.equal((await state()).connected, true);
  assert.equal((await request('GET')).status, 404);
  assert.equal((await request('POST', undefined, { 'x-aiomne-token': 'wrong' })).status, 401);
  for (const method of ['POST', 'OPTIONS']) {
    const denied = await request(method, undefined, { origin: 'null' });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.has('access-control-allow-origin'), false);
  }
  const response = await request('POST');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.has('access-control-allow-origin'), false);
  assert.deepEqual(await response.json(), { ok: true, code: buildConnectionCode({ hub, room: 'initial', token, e2e }) });
  for (const path of ['/status', '/config']) {
    const data = await (await request('GET', path)).text();
    assert.ok(!data.includes(token) && !data.includes('aiomne://'));
  }
  const secondHello = nextHello();
  const update = await request('POST', '/config', {}, { room: 'changed', token: next, e2e: '' });
  assert.equal(update.status, 200);
  const second = await secondHello;
  assert.equal(second.hello.room, 'changed');
  assert.equal((await request('POST')).status, 409);
  await accept(second);
  assert.deepEqual(await (await request('POST')).json(),
    { ok: true, code: buildConnectionCode({ hub, room: 'changed', token: next }) });

  await t.test('a second Agent exits on a busy port without joining the Hub or rewriting the local token', async () => {
    // Whitespace detects a rewrite even if the existing token value is reused.
    appendFileSync(tokenFile, '\n');
    const before = readFileSync(tokenFile);
    let joined = false;
    server.once('connection', () => { joined = true; });
    const duplicate = startAgent(port);
    for (const stream of [duplicate.stdout, duplicate.stderr]) stream?.on('data', chunk => { log += chunk; });
    const [code, signal] = await once(duplicate, 'close');
    assert.deepEqual({ code, signal, joined, tokenUnchanged: readFileSync(tokenFile).equals(before) },
      { code: 2, signal: null, joined: false, tokenUnchanged: true });
    assert.equal((await state()).connected, true);
    assert.equal((await request('POST')).status, 200);
  });
});
