import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { deriveE2eKey, open, seal } from '@aiomne/protocol/crypto';
import type { DeviceGrant } from '@aiomne/protocol';
import { DeviceSession, openDeviceRequest } from '../src/devices.js';
import { decodePayload, encodePayload, initE2e } from '../src/e2e.js';
import { startLocalApi, type LocalApiRuntime } from '../src/localapi.js';
import { LogBus } from '../src/logbus.js';
import type { OpContext } from '../src/ops.js';
import { SubscriptionManager, type SubscriptionDeps } from '../src/subscriptions.js';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'aiomne-devices-'));
process.env.HOME = process.env.USERPROFILE = home;
assert.equal(os.homedir(), home);
const random = (n = 32) => randomBytes(n).toString('base64url');
const room = random(16), master = random();
await initE2e(master);
after(async () => {
  await initE2e();
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  assert.match(path.basename(home), /^aiomne-devices-/);
  fs.rmSync(home, { recursive: true });
});

const denied = { code: 'MODE_DENIED' };

test('large conversation frames round trip using standard Base64 in Node and the browser fallback', async () => {
  const key = await deriveE2eKey(random());
  const content = { text: '会话 😊'.repeat(100_000) };
  const native = await seal(key, content);
  const original = globalThis.Buffer;
  let portable;
  try {
    // Match browsers without either Buffer or Uint8Array.toBase64.
    Object.defineProperty(globalThis, 'Buffer', { configurable: true, writable: true, value: undefined });
    portable = await seal(key, content);
    assert.deepEqual(await open(key, native), content);
  } finally {
    globalThis.Buffer = original;
  }
  for (const frame of [native, portable]) {
    assert.equal(Buffer.from(frame.enc.ct, 'base64').toString('base64'), frame.enc.ct);
    assert.deepEqual(await open(key, frame), content);
  }
});

test('invitation wraps one device key, changing its mode preserves that key', async () => {
  const sent: any[] = [];
  const expiresAt = Date.now() + 10 * 60000;
  let row: any;
  const session = new DeviceSession('wss://hub.example.org/proxy/', room, frame => {
    sent.push(frame);
    assert.equal(frame.type, 'device.manage');
    if (frame.action === 'create') row = { ...frame, createdAt: Date.now(), expiresAt, online: false };
    if (frame.action === 'update') row = { ...row, grant: frame.grant, mode: frame.mode };
    if (frame.action === 'revoke') row = undefined;
    session.receive({ type: 'device.result', requestId: String(frame.requestId), ok: true, devices: row ? [row] : [], expiresAt });
  });
  const desktop = await session.manage({ action: 'create', webUrl: 'https://web.example.org/app/', name: ' Phone ' });
  assert.equal(desktop.expiresAt, expiresAt);
  assert.match(desktop.qr!, /^data:image\/png;base64,iVBOR/);
  const { id, proof, box, grant, mode } = sent[0];
  assert.equal(mode, 'plan');
  assert.equal(desktop.devices[0].name, 'Phone');
  const url = new URL(desktop.url!);
  assert.equal(url.origin + url.pathname, 'https://web.example.org/app/');
  assert.equal(url.search, '');
  const [route, pair, externalHub] = url.hash.split('/');
  const [linkId, invite] = pair.split('.');
  assert.equal(route, '#connect');
  assert.equal(linkId, id);
  assert.equal(decodeURIComponent(externalHub), 'wss://hub.example.org/proxy');
  assert.equal(proof, createHash('sha256').update('aiomne.claim.v1/' + id + '/' + invite).digest('base64url'));
  const wrapped = await decodePayload(grant);
  const { secret } = wrapped;
  assert.deepEqual(wrapped, { kind: 'device.grant.v1', id, room, mode: 'plan', secret });
  assert.deepEqual(await open(await deriveE2eKey(invite), box), { kind: 'device.v2', linkId: id, secret });
  assert.notEqual(secret, invite);
  assert.notEqual(secret, master);
  const changed = await session.manage({ action: 'update', id, mode: 'bypass' });
  assert.equal(changed.devices[0].mode, 'bypass');
  assert.deepEqual(await decodePayload(row.grant), { ...wrapped, mode: 'bypass' });
  assert.deepEqual(await session.manage({ action: 'revoke', id }), { devices: [] });
  for (const value of [secret, invite, room, master]) assert.ok(!JSON.stringify(sent).includes(value));
  for (const value of ['grant', 'box', 'proof', secret, master]) assert.ok(!JSON.stringify(desktop.devices).includes(value));
});

test('the room-key grant caps permissions and its device key authenticates operation and target', async () => {
  const session = new DeviceSession('wss://example.org', room, () => {});
  const secret = random(), id = random(16);
  const scope = { kind: 'device.grant.v1', id, room, mode: 'edit' as const, secret };
  const device = { id, mode: scope.mode, grant: await encodePayload(scope) } as DeviceGrant;
  const access = await session.authorize(device, 'bypass');
  assert.equal(access.mode, 'edit');
  assert.equal((await session.authorize(device, 'plan')).mode, 'plan');
  const browser = await deriveE2eKey(secret);
  const args = { x: 1 };
  const frame = { type: 'cmd' as const, id: 'test', to: 'A', op: 'sys.info',
    args: { ...await seal(browser, { kind: 'cmd', to: 'A', op: 'sys.info', args }) } };
  assert.deepEqual(await openDeviceRequest(frame, access.key, 'A'), args);
  const sub = { type: 'sub' as const, id: 'test', to: 'A', topic: 'logs',
    args: { ...await seal(browser, { kind: 'sub', to: 'A', op: 'logs', args }) } };
  assert.deepEqual(await openDeviceRequest(sub, access.key, 'A'), args);
  for (const request of [
    { ...frame, args }, { ...frame, op: 'exec' }, { ...frame, to: 'B' },
    { ...sub, topic: 'sys.info', args: frame.args }, { ...sub, topic: 'metrics' },
  ]) await assert.rejects(openDeviceRequest(request, access.key, 'A'), denied);
  await assert.rejects(openDeviceRequest(frame, await deriveE2eKey(random()), 'A'), denied);
  await assert.rejects(session.authorize({ ...device, mode: 'bypass' }, 'bypass'), denied);
  await assert.rejects(session.authorize({ ...device, id: random(16) }, 'bypass'), denied);
  for (const patch of [{ kind: 'session.v1' }, { room: random() }, { secret: 'bad' }]) {
    const grant = await encodePayload({ ...scope, ...patch });
    await assert.rejects(session.authorize({ ...device, grant } as DeviceGrant, 'edit'), denied);
  }
  session.close();
  await assert.rejects(session.authorize(device, 'bypass'), denied);
});

test('refuses transient, insecure, stale or unencrypted authorization', async () => {
  let count = 0;
  const session = new DeviceSession('wss://hub.example.org', room, () => { count++; });
  for (const fields of [{ expiresAt: 1 }, { mode: 'invalid' }, { name: 'z'.repeat(81) },
    { webUrl: 'http://example.org' }, { webUrl: 'https://host/?x' }, { webUrl: 'https://user:pass@host' },
    { webUrl: 'ftp://host' }, { webUrl: 'https://host/#link' }]) {
    await assert.rejects(session.manage({ action: 'create', ...fields }), { code: 'BAD_REQUEST' });
  }
  await initE2e();
  try {
    await assert.rejects(session.manage({ action: 'create' }), { code: 'BUSY' });
  } finally { await initE2e(master); }
  assert.equal(count, 0);
  const pending = session.manage({ action: 'list' });
  session.close();
  await assert.rejects(pending, { code: 'BUSY' });
  assert.equal(count, 1);
});

test('writes accept parallel requests once, and bind to the current Agent connection', async () => {
  const channel = random(16), id = random(16), key = await deriveE2eKey(random());
  const session = new DeviceSession('wss://example.org', room, () => {}, channel);
  const stream = crypto.randomUUID();
  const request = async (seq: number, tag = channel) => ({
    type: 'cmd' as const, id: 'routing-id', op: 'ai.send', to: 'A', device: { id } as DeviceGrant,
    args: { ...await seal(key, { kind: 'cmd', to: 'A', op: 'ai.send', args: { text: 'test' },
      write: { channel: tag, stream, seq } }) },
  });
  const frame = await request(2);
  assert.deepEqual(await openDeviceRequest(frame, key, 'A', session), { text: 'test' });
  await openDeviceRequest(await request(1), key, 'A', session);
  await assert.rejects(openDeviceRequest({ ...frame, id: 'other' }, key, 'A', session), denied);
  await assert.rejects(openDeviceRequest(await request(3, random(16)), key, 'A', session), denied);
  await openDeviceRequest(await request(300), key, 'A', session);
  await assert.rejects(openDeviceRequest(frame, key, 'A', session), denied);
  const next = new DeviceSession('wss://example.org', room, () => {});
  await assert.rejects(openDeviceRequest(frame, key, 'A', next), denied);
});

test('two subscribers use independent keys and an unsubscribed event cannot be delivered later', async () => {
  const logs = new LogBus();
  const events: Array<{ id: string; key?: CryptoKey; active?: () => boolean }> = [];
  const subscriptions = new SubscriptionManager((frame, key, active) => {
    if (frame.type === 'event') events.push({ id: frame.subId, key, active });
  }, { logs } as SubscriptionDeps);
  const [keyA, keyB] = await Promise.all([deriveE2eKey(random()), deriveE2eKey(random())]);
  const first = { type: 'sub' as const, topic: 'logs', id: 'route-a', to: 'A' };
  subscriptions.handleSub(first, keyA);
  subscriptions.handleSub({ ...first, id: 'route-b' }, keyB);
  logs.push('info', 'event');
  assert.equal(events.length, 2);
  assert.equal(events[0].key, keyA);
  assert.equal(events[1].key, keyB);
  subscriptions.handleUnsub({ type: 'unsub', subId: first.id });
  assert.equal(events[0].active?.(), false);
  assert.equal(events[1].active?.(), true);
  subscriptions.closeAll();
  assert.equal(events[1].active?.(), false);
});

test('only authenticated native POSTs can manage devices', async t => {
  const devices = async () => ({ devices: [] });
  const api = await startLocalApi({ devices } as unknown as LocalApiRuntime, { port: 0 });
  t.after(() => api.close());
  const address = api.server.address();
  assert.ok(address && typeof address !== 'string');
  const request = (headers: Record<string, string>, method = 'POST') =>
    fetch('http://127.0.0.1:' + address.port + '/devices', { headers, method });
  const auth = { 'x-aiomne-token': api.token };
  assert.equal((await request({})).status, 401);
  assert.equal((await request(auth, 'GET')).status, 404);
  for (const method of ['POST', 'OPTIONS']) {
    for (const origin of ['null', 'https://example.org']) {
      const reply = await request({ ...auth, origin }, method);
      assert.equal(reply.status, 403);
      assert.equal(reply.headers.get('access-control-allow-origin'), null);
    }
  }
  const response = await request(auth);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { ok: true, devices: [] });
});

test('device file operations keep local credential files private, including directory links', async () => {
  const { handleOp } = await import('../src/ops.js');
  const device = { id: random(16), mode: 'edit' } as DeviceGrant;
  const call = (op: string, args: Record<string, unknown>) =>
    handleOp({ type: 'cmd', id: 'test', to: 'A', device, op, args }, { mode: 'edit' } as OpContext);
  const hidden = path.join(home, '.aiomne');
  fs.mkdirSync(hidden, { recursive: true });
  const config = path.join(hidden, 'agent.json');
  fs.writeFileSync(config, '{}');
  const link = path.join(home, 'linked');
  fs.symlinkSync(hidden, link, 'junction');
  const hardlink = path.join(home, 'linked-file');
  fs.linkSync(config, hardlink);
  for (const file of [config, '~/.aiomne/local-token.json', hardlink, path.join(link, 'agent.json'),
    '~/.codex/auth.json', '~/.ssh/config', '~/.aws/credentials', '~/.claude/.credentials.json',
    '~/.config/gh/hosts.yml', '~/data/token.txt', '~/data/links-v1.json', '~/hub-config/token.txt',
    '~/project/.env.production', '~/project/.git/config', '~/.kube/config', '~/test.pem',
    '~/AppData/Local/Google/Chrome/User Data/Default/Cookies', '~/Library/Safari/db', '~/.config/gcloud/config']) {
    await assert.rejects(call('fs.read', { path: file }), denied);
    await assert.rejects(call('fs.write', { path: file, content: 'no' }), denied);
  }
  await assert.rejects(call('fs.write', { path: path.join(link, 'new.json') }), denied);
  await assert.rejects(call('fs.mv', { from: hidden, to: path.join(home, 'public') }), denied);
  const file = path.join(home, 'documents', 'file.txt');
  await call('fs.write', { path: file, content: 'yes' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'yes');
  assert.equal(fs.readFileSync(config, 'utf8'), '{}');
});

test('terminal output, terminal controls and watcher handles are confined to the originating device', async () => {
  const { handleOp } = await import('../src/ops.js');
  const { FsWatcher } = await import('../src/watcher.js');
  const a = { id: random(16), mode: 'bypass' } as DeviceGrant;
  const b = { id: random(16), mode: 'bypass' } as DeviceGrant;
  const watchers = new FsWatcher();
  const ptys = {
    list: () => [{ id: 'first' }, { id: 'native' }],
    ownedBy: (id: string, owner: string) => id === 'first' && owner === a.id,
    get: () => ({ alive: true }),
    bufferSince: () => ({ chunks: [], exit: null }),
    onData: () => () => {},
    onExit: () => () => {},
  };
  const frames: any[] = [];
  const manager = new SubscriptionManager(frame => frames.push(frame), { ptys, watchers } as unknown as SubscriptionDeps);
  const call = (device: DeviceGrant, op: string, args = {}, mode = 'bypass') =>
    handleOp({ type: 'cmd', id: 'cmd', to: 'A', op, device, args }, { ptys, watchers, mode } as unknown as OpContext);
  const subscribe = (device: DeviceGrant, topic: string, mode: 'bypass' | 'edit' | 'plan') => {
    manager.handleSub({ type: 'sub', id: random(16), to: 'A', device, topic }, undefined, undefined, mode);
    return frames.shift();
  };
  try {
    assert.deepEqual(await call(a, 'pty.list'), { ptys: [{ id: 'first' }] });
    assert.deepEqual(await call(b, 'pty.list'), { ptys: [] });
    await assert.rejects(call(a, 'pty.list', {}, 'edit'), denied);
    for (const op of ['pty.write', 'pty.kill', 'pty.resize']) await assert.rejects(call(b, op, { id: 'first' }), denied);
    for (const mode of ['edit', 'plan'] as const) assert.equal(subscribe(a, 'pty.first', mode).code, 'MODE_DENIED');
    assert.equal(subscribe(b, 'pty.first', 'bypass').code, 'MODE_DENIED');
    assert.equal(subscribe(a, 'pty.first', 'bypass').type, 'sub_ok');
    const dir = path.join(home, 'watched');
    fs.mkdirSync(dir);
    await assert.rejects(call(a, 'fs.watch.start', { path: '  ~/.aiomne ' }), denied);
    const { id } = await call(a, 'fs.watch.start', { path: dir }) as { id: string };
    assert.equal(subscribe(b, 'watch.' + id, 'plan').code, 'MODE_DENIED');
    assert.equal(subscribe(a, 'watch.' + id, 'plan').type, 'sub_ok');
    await assert.rejects(call(b, 'fs.watch.stop', { id }), denied);
    await call(a, 'fs.watch.stop', { id });
  } finally {
    manager.closeAll();
    watchers.disposeAll();
  }
});
