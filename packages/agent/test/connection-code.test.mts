// node --import tsx --test packages/agent/test/connection-code.test.mts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { createComputerInvite, JOIN_ROOM } from '../src/connection-code.js';
import { initE2e } from '../src/e2e.js';
import { startupAccess } from '../src/config.js';

const secret = () => randomBytes(24).toString('base64url');

test('startup overrides keep credentials and elevated modes scoped to their saved Hub endpoint', () => {
  const hub = 'wss://example.org/one/';
  const old = { token: secret(), e2e: secret(), mode: 'bypass' as const };
  const saved = { ...old, hub };
  assert.deepEqual(startupAccess(saved, 'https://EXAMPLE.org:443/one', {}), old);
  for (const target of ['ws://example.org/one', 'wss://example.org/two', 'wss://different.invalid/one']) {
    assert.deepEqual(startupAccess(saved, target, {}), { token: '', mode: 'plan', e2e: undefined });
    const token = secret(), e2e = secret();
    assert.deepEqual(startupAccess(saved, target, { token }), { token, mode: 'plan', e2e: undefined });
    const explicit = { token, e2e, mode: 'edit' as const };
    assert.deepEqual(startupAccess(saved, target, explicit), explicit);
  }
});

test('desktop invitations carry only an endpoint and a one-use ticket', async () => {
  const room = '房间 #1', e2e = secret();
  await initE2e(e2e);
  for (const [source, target] of [
    ['wss://[::1]:9000/tools/a%20b/', 'aiomne://[::1]:9000/tools/a%20b'],
    ['https://example.org/', 'aiomne://example.org'],
    ['ws://localhost:1234', 'ws://localhost:1234'],
    ['http://localhost:1234/sub/', 'ws://localhost:1234/sub'],
  ]) {
    const { code, request } = await createComputerInvite(source!, room);
    assert.equal(code.split('?')[0], target);
    const fields = Object.fromEntries(new URL(code).searchParams);
    assert.equal(fields.room, JOIN_ROOM);
    assert.match(fields.token, /^join1\.[\w-]{22}\.[\w-]{43}$/);
    assert.deepEqual(Object.keys(fields), ['room', 'token']);
    assert.equal(fields.token.split('.')[1], request.id);
    assert.ok(!JSON.stringify(request).includes(fields.token.split('.')[2]));
    for (const value of [room, e2e]) assert.ok(!JSON.stringify({ code, request }).includes(value));
  }
  await initE2e();
  await assert.rejects(createComputerInvite('wss://example.org', room));
});

test('invalid settings produce a generic error without credentials', async () => {
  const token = secret();
  for (const hub of ['file:///tmp', 'http://', 'https://example.org?token=' + token, 'wss://example.org#x',
    'wss://name:' + token + '@example.org', 'https://[bad-address', 'ws://example.org']) {
    await assert.rejects(createComputerInvite(hub, 'main'), (e: Error) => !e.message.includes(token));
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
    ws.on('message', data => {
      const frame = JSON.parse(String(data));
      if (frame.type !== 'device.manage') return;
      assert.equal(frame.action, 'agent.create');
      assert.ok(![token, e2e, next].some(value => String(data).includes(value)));
      ws.send(JSON.stringify({ type: 'device.result', requestId: frame.requestId, ok: true,
        expiresAt: Date.now() + 600000, devices: [], agents: [{ id: frame.id, missing: [] }] }));
    });
    ws.send(JSON.stringify({ type: 'hello_ok', self: hello.agent.id, protocolVersion: 2, peers: [] }));
    ws.send(JSON.stringify({ type: 'ping', at: 1 }));
    await once(ws, 'message'); // Pong means the agent has processed the preceding hello_ok.
  };

  // Run the real client with a disposable home. Bind its local API to an OS-assigned
  // loopback port so the test can run alongside a live desktop installation.
  const bootstrap = [
    "import http from 'node:http'; import os from 'node:os';",
    "if (os.homedir() !== process.env.HOME) throw Error('test home not isolated');",
    // The manual update check sees no published releases. Never access an external host.
    "globalThis.fetch = async () => new Response(null, { status: 404 });",
    'const listen = http.Server.prototype.listen;',
    'http.Server.prototype.listen = function(port, host, done) {',
    "  if (host !== '127.0.0.1') throw Error('expected loopback');",
    '  return listen.call(this, Number(process.env.TEST_BIND_PORT), host, () => {',
    '    done(); process.send(this.address().port);',
    '  });',
    '};',
    'await import(' + JSON.stringify(new URL('../src/index.ts', import.meta.url).href) + ');',
  ].join('\n');
  const startAgent = (port = 0) => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', bootstrap], {
    cwd: new URL('../../../', import.meta.url),
    env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: home, USERPROFILE: home,
      LOCALAPPDATA: home, APPDATA: home, AIOMNE_TRAY: '0', AIOMNE_CODEX_DISABLE: '1',
      TEST_BIND_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, timeout: port ? 10000 : 0,
  });
  let child = startAgent();
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { log += chunk; });
  const stopAgent = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  };
  t.after(async () => {
    await stopAgent();
    for (const socket of server.clients) socket.terminate();
    server.close();
    rmSync(home, { recursive: true, force: true });
    for (const value of [token, e2e, next]) assert.ok(!log.includes(value));
  });

  let [port] = await once(child, 'message');
  const tokenFile = join(home, '.aiomne', 'local-token.json');
  const localToken = JSON.parse(readFileSync(tokenFile, 'utf8')).token;
  const request = (method: string, path = '/connection-code', headers = {}, body?: unknown) => fetch('http://127.0.0.1:' + port + path, {
    method, headers: { 'x-aiomne-token': localToken, ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  const state = async () => (await request('GET', '/status')).json();
  assert.equal((await state()).pid, child.pid);
  const initial = await state();
  await t.test('updates default on and require a native, authenticated, single-action request', async () => {
    assert.deepEqual(initial.updates, { enabled: true, state: 'idle' });
    assert.equal((await request('GET', '/updates')).status, 404);
    for (const wrong of ['', 'wrong']) {
      assert.equal((await request('POST', '/updates', { 'x-aiomne-token': wrong }, { enabled: false })).status, 401);
    }
    for (const origin of ['null', 'https://example.org']) {
      for (const method of ['POST', 'OPTIONS']) {
        const denied = await request(method, '/updates', { origin }, method === 'POST' ? { enabled: false } : undefined);
        assert.equal(denied.status, 403);
        assert.equal(denied.headers.has('access-control-allow-origin'), false);
        assert.equal((await denied.json()).code, 'LOCAL_ONLY');
      }
    }
    for (const body of [undefined, null, true, [], {}, { enabled: 'false' }, { enabled: 0 }, { check: false },
      { check: 1 }, { enabled: false, check: true }, { enabled: false, mode: 'bypass' }, { check: true, url: 'ignored' }]) {
      const rejected = await request('POST', '/updates', {}, body);
      assert.equal(rejected.status, 400, JSON.stringify(body));
      assert.equal((await rejected.json()).code, 'BAD_REQUEST');
    }
    const unchanged = await state();
    assert.deepEqual(unchanged.updates, initial.updates);
    assert.equal(unchanged.mode, 'plan');
  });
  await t.test('an empty profile waits for setup and never connects with missing credentials', async () => {
    assert.equal(initial.configured, false);
    assert.equal(initial.connected, false);
    assert.equal(initial.mode, 'plan');
    assert.equal((await request('POST')).status, 409);
    assert.equal((await request('POST', '/config', { 'x-aiomne-token': '' }, { hub, token })).status, 401);
    const config = (await (await request('GET', '/config')).json()).config;
    assert.equal(config.hasToken, false);
    assert.equal(config.token, '');
    const partial = await request('POST', '/config', {}, { hub, room: 'initial', token: '********' });
    assert.equal((await partial.json()).reconnecting, false);
    await wait(150);
    assert.equal(server.clients.size, 0);
    assert.equal((await state()).configured, false);
  });
  const firstHello = nextHello();
  const paired = await request('POST', '/config', {}, { hub, token, e2e, room: 'initial' });
  assert.equal((await paired.json()).reconnecting, true);
  const first = await firstHello;
  assert.equal(first.hello.token, token);
  assert.equal((await state()).configured, true);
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
  const firstCode = (await response.json()).code;
  assert.match(firstCode, /\?room=aiomne-join-v1&token=join1\.[\w-]{22}\.[\w-]{43}$/);
  assert.ok(![token, e2e, 'initial'].some(value => firstCode.includes(value)));
  await t.test('changing servers requires explicit credentials and setup never overwrites an existing key', async () => {
    const bootstrap = { action: 'enableEncryption', hub, room: 'initial' };
    assert.equal((await request('POST', '/devices', {}, bootstrap)).status, 409);
    for (const change of [
      { hub: 'wss://example.org' }, { hub: 'wss://example.org', token: '********' },
      { hub: 'wss://example.org', token: next },
      { hub: hub + '?token=ignored', token }, { hub: 'wss://name:ignored@example.org', token },
    ]) assert.equal((await request('POST', '/config', {}, change)).status, 400);
    const secondCode = (await (await request('POST')).json()).code;
    assert.ok(secondCode && secondCode !== firstCode);
  });
  for (const path of ['/status', '/config']) {
    const data = await (await request('GET', path)).text();
    assert.ok(!data.includes(token) && !data.includes('aiomne://'));
  }
  await t.test('disabling updates retains the active connection and permissions', async () => {
    const reply = await request('POST', '/updates', {}, { enabled: false });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    assert.equal(reply.headers.has('access-control-allow-origin'), false);
    const disabled = { enabled: false, state: 'idle' };
    assert.deepEqual(await reply.json(), { ok: true, updates: disabled });
    const status = await state();
    assert.deepEqual(status.updates, disabled);
    assert.equal(status.mode, 'plan');
    assert.equal(status.connected, true);
    assert.equal(first.ws.readyState, WebSocket.OPEN);
    assert.equal(server.clients.size, 1);
  });
  await t.test('a local mode change survives restart and can be reverted without losing the connection settings', async (modeTest) => {
    assert.equal((await request('POST', '/mode', { 'x-aiomne-token': '' }, { mode: 'edit' })).status, 401);
    assert.equal((await request('POST', '/mode', {}, { mode: 'invalid' })).status, 400);
    assert.equal((await state()).mode, 'plan');

    const changeMode = async (mode: 'edit' | 'plan') => {
      const reconnect = nextHello();
      const reply = await request('POST', '/mode', {}, { mode });
      assert.deepEqual(await reply.json(), { ok: true, mode });
      const connection = await reconnect;
      assert.equal(connection.hello.agent.mode, mode);
      assert.equal(connection.hello.agent.caps['mode.editRestricted'], 1);
      assert.equal(connection.hello.agent.id, initial.id);
      await accept(connection);
      const status = await state();
      assert.equal(status.connected, true);
      assert.equal(status.mode, mode);
      assert.equal(status.caps['mode.editRestricted'], 1);
      assert.equal(status.caps.e2e, 1);
    };
    await changeMode('edit');
    await stopAgent();
    const nextConnection = nextHello();
    child = startAgent();
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { log += chunk; });
    [port] = await once(child, 'message');
    const restored = await nextConnection;
    assert.equal(restored.hello.agent.id, initial.id);
    assert.equal(restored.hello.agent.mode, 'edit');
    assert.equal(restored.hello.room, 'initial');
    assert.equal(restored.hello.token, token);
    await accept(restored);
    assert.equal((await state()).connected, true);
    assert.equal((await state()).mode, 'edit');
    await modeTest.test('the update preference survives restart and a manual check does not re-enable it', async () => {
      assert.deepEqual((await state()).updates, { enabled: false, state: 'idle' });
      const check = await request('POST', '/updates', {}, { check: true });
      assert.deepEqual(await check.json(), { ok: true, updates: { enabled: false, state: 'checking' } });
      // The child uses a synthetic 404 response for the release feed.
      const checked = (await state()).updates;
      assert.equal(checked.state, 'current');
      assert.equal(checked.enabled, false);
      assert.ok(Number.isFinite(checked.checkedAt));
      const enabled = await request('POST', '/updates', {}, { enabled: true });
      assert.equal((await enabled.json()).updates.enabled, true);
      const status = await state();
      assert.equal(status.updates.enabled, true);
      assert.equal(status.mode, 'edit');
      assert.equal(status.connected, true);
      assert.equal(restored.ws.readyState, WebSocket.OPEN);
      assert.equal(server.clients.size, 1);
    });
    await changeMode('plan');
    assert.match((await (await request('POST')).json()).code, /token=join1\./);
  });
  const secondHello = nextHello();
  const update = await request('POST', '/config', {}, { room: 'changed', token: next, e2e: '' });
  assert.equal(update.status, 200);
  const second = await secondHello;
  assert.equal(second.hello.room, 'changed');
  assert.equal((await request('POST')).status, 409);
  await accept(second);
  assert.equal((await request('POST')).status, 422); // no E2E, no export fallback
  await t.test('first pairing enables encryption locally and returns no key to the pairing screen', async () => {
    const setup = { action: 'enableEncryption', hub, room: 'changed' };
    assert.equal((await request('POST', '/devices', {}, { ...setup, room: 'stale' })).status, 409);
    const reconnect = nextHello();
    const enabled = await request('POST', '/devices', {}, setup);
    assert.deepEqual(await enabled.json(), { ok: true, devices: [] });
    const restarted = await reconnect;
    assert.equal(restarted.hello.agent.caps.e2e, 1);
    assert.equal(restarted.hello.agent.caps['device.pair'], 1);
    const saved = JSON.parse(readFileSync(join(home, '.aiomne', 'agent.json'), 'utf8'));
    assert.match(saved.e2e, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(restarted.hello).includes(saved.e2e) && !log.includes(saved.e2e));
    await accept(restarted);
    assert.equal((await request('POST', '/devices', {}, setup)).status, 409);
  });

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
