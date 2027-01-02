import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { Hub } from '../src/hub.js';
import { createHttpHandler } from '../src/http.js';

function fixture(t: TestContext) {
  const parent = fs.realpathSync(tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'aiomne-access-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), parent);
    assert.match(path.basename(root), /^aiomne-access-/);
    fs.rmSync(root, { recursive: true });
  });
  return root;
}

test('native bootstrap does not log tokens or place private data under the static site', t => {
  const root = fixture(t);
  const start = (...options: string[]) => spawnSync(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('../src/index.ts', import.meta.url)), '--host', '127.0.0.1', '--port', '0', '--data', root, ...options,
  ], {
    cwd: new URL('../../../', import.meta.url), windowsHide: true, timeout: 8000, encoding: 'utf8',
    env: { HOME: root, USERPROFILE: root, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  const unsafe = start('--static', root);
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /outside the WebUI/);
  assert.equal(fs.existsSync(path.join(root, 'token.txt')), false);
  const first = start('--show-connection');
  assert.equal(first.status, 0);
  const token = fs.readFileSync(path.join(root, 'token.txt'), 'utf8').trim();
  assert.ok(token.length >= 32 && !(first.stderr + first.stdout).includes(token));
  assert.deepEqual(JSON.parse(first.stdout), { ok: true, url: 'http://127.0.0.1:0', wsUrl: 'ws://127.0.0.1:0/ws', room: 'main' });
  const second = start('--print-connection');
  assert.ok(first.stdout === second.stdout && !second.stderr.includes(token));
  assert.equal(fs.readFileSync(path.join(root, 'token.txt'), 'utf8').trim(), token);
  const supplied = randomBytes(32).toString('base64url');
  const third = start('--show-connection', '--room', 'office', '--token', supplied);
  assert.equal(JSON.parse(third.stdout).room, 'office');
  assert.ok(!(third.stderr + third.stdout).includes(supplied));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'token.txt')).mode & 0o077, 0);
});

test('Hub REST credentials are header-only, setup metadata omits secrets and static content stays inside its own root', async t => {
  const root = fixture(t);
  const staticDir = path.join(root, 'web');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(staticDir);
  fs.mkdirSync(dataDir);
  const token = randomBytes(32).toString('base64url');
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>test</title>');
  fs.writeFileSync(path.join(dataDir, 'token.txt'), token);
  fs.symlinkSync(dataDir, path.join(staticDir, 'not-an-asset'), 'junction');
  const hub = new Hub({ token, log() {} });
  const server = createServer(createHttpHandler(hub, { token, room: 'main', staticDir }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const get = (pathname: string, headers: Record<string, string> = {}) =>
    fetch('http://127.0.0.1:' + address.port + pathname, { headers });
  const auth = { Authorization: 'Bearer ' + token };
  for (const endpoint of ['/api/peers?room=main', '/api/v1/agents?room=main', '/api/v1/connection']) {
    assert.equal((await get(endpoint)).status, 401);
    assert.equal((await get(endpoint, { Authorization: 'Bearer fixture' })).status, 401);
    const good = await get(endpoint, auth);
    assert.equal(good.status, 200);
    assert.equal(good.headers.get('cache-control'), 'no-store');
    if (endpoint.endsWith('connection')) {
      const body = await good.json();
      assert.deepEqual(Object.keys(body).sort(), ['ok', 'room', 'url', 'wsUrl']);
      assert.equal(JSON.stringify(body).includes(token), false);
    }
  }
  const meta = await get('/api/v1/connection?room=office', { ...auth, 'x-forwarded-proto': 'https',
    'x-forwarded-host': 'example.org', 'x-forwarded-prefix': '/hub/' });
  assert.deepEqual(await meta.json(), { ok: true, url: 'https://example.org/hub', wsUrl: 'wss://example.org/hub/ws', room: 'office' });
  const schema = (await (await get('/openapi.json')).json()).components.schemas.Connection;
  assert.deepEqual(Object.keys(schema.properties).sort(), ['ok', 'room', 'url', 'wsUrl']);
  assert.deepEqual(schema.required.sort(), ['ok', 'room', 'url', 'wsUrl']);
  assert.equal((await get('/api/peers?room=main&token=disabled')).status, 400);
  assert.equal((await get('/api/v1/connection?e2e=disabled', auth)).status, 400);
  assert.equal((await get('/api/v1/connection', { ...auth, origin: 'https://test.invalid' })).status, 403);
  assert.equal((await get('/api/v1/connection', { ...auth, 'sec-fetch-site': 'same-origin' })).status, 403);
  const html = await get('/');
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(html.headers.get('x-frame-options'), 'DENY');
  assert.match(html.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.equal((await get('/not-an-asset/token.txt')).status, 403);
  assert.equal((await get('/%ZZ')).status, 400);
  assert.equal((await get('/api/health')).status, 200);
});

test('browser connections must use signed device authentication or a scoped share', async t => {
  const token = randomBytes(32).toString('base64url');
  const hub = new Hub({ token, log() {} });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', (ws, req) => hub.onConnection(ws, req.headers.origin !== undefined));
  await once(server, 'listening');
  t.after(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  for (const frame of [
    ...['ui', 'agent'].map(role => ({ type: 'hello', token, room: 'example', role, agent: { caps: {} } })),
    { type: 'agent.claim', id: randomBytes(16).toString('base64url') },
    { type: 'agent.hello', id: randomBytes(16).toString('base64url') },
    { type: 'share.bridge', token, room: 'example', agentId: 'machine' },
  ]) {
    const ws = new WebSocket('ws://127.0.0.1:' + address.port, { origin: 'https://example.org' });
    await once(ws, 'open');
    ws.send(JSON.stringify(frame));
    assert.equal((await once(ws, 'close', { signal: AbortSignal.timeout(2000) }))[0], 4003);
  }
  assert.equal(hub.stats().rooms, 0);
});
