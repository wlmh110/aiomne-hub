import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(os.tmpdir());
const base = fs.mkdtempSync(path.join(tmp, 'aio-approval-'));
process.env.HOME = process.env.USERPROFILE = base;
process.env.CODEX_HOME = path.join(base, '.codex');
assert.equal(os.homedir(), base);
fs.mkdirSync(process.env.CODEX_HOME);
const { linkDesktopStreams, desktopServerArgs } = await import('../src/ai/codex-desktop-stream.js');
const { DesktopApprovals, defaultDirectory, listenDesktopApprovals } = await import('../src/ai/codex-desktop-channel.js');
const { DesktopApprovalBroker } = await import('../src/ai/codex-desktop-broker.js');
const { desktopApprovals } = await import('../src/ai/codex-desktop-link.js');
const { createCodexAdapter } = await import('../src/ai/codex.js');
const { handleOp } = await import('../src/ops.js');
const { initE2e } = await import('../src/e2e.js');
const { aiRegistry } = await import('../src/ai/index.js');

after(() => {
  assert.equal(path.dirname(fs.realpathSync(base)), tmp);
  assert.ok(path.basename(base).startsWith('aio-approval-'));
  fs.rmSync(base, { recursive: true, force: true });
});

function link(t: TestContext, dir = defaultDirectory()) {
  const fromDesktop = new PassThrough(), toDesktop = new PassThrough();
  const fromServer = new PassThrough(), toServer = new PassThrough();
  const up: Buffer[] = [], down: Buffer[] = [];
  toServer.on('data', b => up.push(b));
  toDesktop.on('data', b => down.push(b));
  const close = linkDesktopStreams({ fromDesktop, toDesktop, fromServer, toServer }, dir);
  t.after(close);
  const send = (stream: PassThrough, value: object) => stream.write(JSON.stringify(value) + '\r\n');
  const desktop = (value: object) => send(fromDesktop, value);
  const server = (value: object) => send(fromServer, value);
  const init = () => {
    desktop({ method: 'initialize', id: 0, params: {} });
    server({ id: 0, result: { userAgent: 'test' } });
  };
  const ask = (threadId: string, id: number) => server({
    id, method: 'item/commandExecution/requestApproval',
    params: { command: 'echo test', turnId: 'turn', threadId, itemId: 'demo', kind: 'humanCommand' },
  });
  return { close, init, fromServer, fromDesktop, desktop, server, up, down, ask };
}

async function waitForChannel(client: InstanceType<typeof DesktopApprovals>) {
  for (let i = 0; i < 40; i++) {
    await client.refresh(true);
    if (client.connected) return;
    await sleep(20);
  }
  assert.fail('local approval IPC did not connect');
}

test('only the bridged stdio app-server gets the process-scoped idle unload override', () => {
  for (const args of [['app-server'], ['app-server', '--listen=stdio://'], ['-c', 'other=true', 'app-server', '--listen', 'stdio://']]) {
    assert.deepEqual(desktopServerArgs(args), [...args, '-c', 'thread_unload_delay_secs=0']);
  }
  for (const args of [['app-server', '-c', 'thread_unload_delay_secs=100'],
    ['--config', 'thread_unload_delay_secs = 100', 'app-server'],
    ['app-server', '--config=thread_unload_delay_secs=5'], ['-cthread_unload_delay_secs=6', 'app-server']]) {
    assert.deepEqual(desktopServerArgs(args), args);
  }
  for (const args of [[], ['exec', 'app-server'], ['--config', 'app-server'], ['app-server', '--listen', 'ws://127.0.0.1:0'],
    ['app-server', '--listen=ws://127.0.0.1:0'], ['app-server', 'daemon'], ['app-server', 'generate-json-schema'],
    ['app-server', '--help'], ['app-server', '--print-startup-config'], ['app-server', '--startup-oauth']]) {
    assert.equal(desktopServerArgs(args), undefined);
  }
});

test('only a successful handshake advertises the channel, traffic and desktop decisions remain intact', async t => {
  const dir = path.join(base, 'wire');
  const { init, close, fromServer, down, server, desktop, ask, up } = link(t, dir);
  const client = new DesktopApprovals(() => true, dir);
  server({ id: 8, result: {} });
  await client.refresh(true);
  assert.equal(client.connected, false);
  init();
  await waitForChannel(client);
  const line = Buffer.from(JSON.stringify({ method: 'unknown', params: { text: '中文🌍' } }) + '\r\n');
  for (const b of line) fromServer.write(Buffer.of(b));
  assert.ok(down.at(-1)?.equals(line));
  const large = Buffer.from(JSON.stringify({ id: 3, result: 'x'.repeat(3 * 1024 * 1024) }) + '\n');
  fromServer.write(large);
  await sleep(10);
  assert.ok(down.at(-1)?.equals(large));
  const id = randomUUID();
  ask(id, 8);
  await client.refresh(true);
  assert.equal(client.list(id).length, 1);
  desktop({ id: 8, result: { decision: 'decline' } });
  await client.refresh(true);
  assert.equal(client.list().length, 0);
  assert.equal(up.length, 2);
  close();
  await client.refresh(true);
  assert.equal(client.connected, false);
});

test('a new Agent can reconnect to a pending approval without creating another writer', async t => {
  const dir = path.join(base, 'rejoin');
  const { init, ask, desktop, server, up } = link(t, dir);
  init();
  const id = randomUUID();
  ask(id, 0);
  const client = new DesktopApprovals(() => true, dir);
  await waitForChannel(client);
  const first = client.list(id)[0]!;
  assert.equal(first.canAllowSession, false);
  const second = new DesktopApprovals(() => true, dir);
  await waitForChannel(second);
  assert.deepEqual(second.list(id), [first]);
  const args = { provider: 'codex', id, requestId: first.requestId, decision: 'deny' as const };
  await assert.rejects(second.approve({ ...args, id: randomUUID() }), { code: 'NOT_FOUND' });
  await assert.rejects(second.approve({ ...args, decision: 'allow', scope: 'session' }));
  assert.equal(up.length, 1);
  const result = await Promise.allSettled([client.approve(args), second.approve(args)]);
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
  desktop({ id: 0, result: { decision: 'accept' } });
  assert.equal(up.length, 2);
  assert.deepEqual(JSON.parse(up[1]!.toString()), { id: 0, result: { decision: 'decline' } });
  ask(id, 0);
  server({ method: 'serverRequest/resolved', params: { threadId: id, requestId: 0 } });
  await client.refresh(true);
  assert.equal(client.list().length, 0);
  await assert.rejects(client.approve(args), { code: 'NOT_FOUND' });
});

test('registration is private and an invalid discovery key cannot read or answer a request', async t => {
  const dir = path.join(base, 'auth');
  const { init, ask, up } = link(t, dir);
  init();
  ask(randomUUID(), 1);
  const client = new DesktopApprovals(() => true, dir);
  await waitForChannel(client);
  const file = path.join(dir, fs.readdirSync(dir).find(n => n.endsWith('.json'))!);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(record).sort(), ['home', 'id', 'key', 'pid']);
  record.key = '0'.repeat(64);
  fs.writeFileSync(file, JSON.stringify(record));
  await client.refresh(true);
  assert.equal(client.connected, false);
  assert.equal(client.list().length, 0);
  assert.equal(up.length, 1);
});

test('connection requires encrypted write mode and refuses client-supplied launch arguments', async () => {
  const run = (mode: string, args = {}) => handleOp(
    { op: 'ai.connectCodexDesktop', id: 'op', to: 'agent', type: 'cmd', args },
    { mode } as Parameters<typeof handleOp>[1],
  );
  await assert.rejects(run('plan'), { code: 'MODE_DENIED' });
  await assert.rejects(run('edit'), { code: 'MODE_DENIED' });
  await assert.rejects(run('edit', { cli: 'invalid' }), { code: 'BAD_REQUEST' });
});

test('real ai.sessions / ai.session / ai.approve round trip on simulated desktop streams', { skip: process.platform !== 'win32' }, async t => {
  await initE2e(randomUUID());
  const { init, ask, up, close } = link(t);
  const id = randomUUID();
  init();
  ask(id, 22);
  await waitForChannel(desktopApprovals);
  const adapter = createCodexAdapter();
  adapter.describe = async () => ({ id: adapter.id, label: adapter.label, kind: adapter.kind, status: 'available', capabilities: adapter.capabilities });
  adapter.cli = () => null;
  aiRegistry.register(adapter);
  const listing = await adapter.listSessions();
  const summary = listing.find(s => s.id === id);
  assert.equal(summary?.pendingApprovals, 1);
  assert.equal(summary?.desktopApprovalsConnected, true);
  const detail = await aiRegistry.getSession('codex', id);
  const request = detail.pendingApprovals![0]!;
  assert.equal(request.source, 'desktop');
  const args = { provider: 'codex', id, requestId: request.requestId, decision: 'deny' };
  const op = { type: 'cmd' as const, id: 'test', to: 'test', op: 'ai.approve', args };
  await assert.rejects(handleOp(op, { mode: 'plan' } as Parameters<typeof handleOp>[1]), { code: 'MODE_DENIED' });
  const answer = await handleOp(op, { mode: 'edit' } as Parameters<typeof handleOp>[1]);
  assert.equal((answer as { answered: boolean }).answered, true);
  assert.equal(up.length, 2);
  assert.equal(adapter.pendingApprovals(id).length, 0);
  close();
  await desktopApprovals.refresh(true);
  assert.equal(desktopApprovals.connected, false);
  adapter.dispose();
  await initE2e();
});

test('desktop settings and read-only waits cross authenticated IPC without exposing private RPCs or changing active approvals', async t => {
  const dir = path.join(base, 'settings');
  const { init, server, desktop, ask, up, down } = link(t, dir);
  const id = randomUUID();
  const client = new DesktopApprovals(() => true, dir);
  init();
  desktop({ method: 'thread/resume', id: 4, params: { threadId: id } });
  server({ id: 4, result: { thread: { id, status: { type: 'active', activeFlags: [] } },
    approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite' }, cwd: 'local-only' } });
  server({ method: 'thread/status/changed', params: { threadId: id, status: { type: 'active', activeFlags: ['waitingOnApproval'] } } });
  await waitForChannel(client);
  assert.equal(client.settings(id)?.approvalsReviewer, 'user');
  assert.equal(client.settings(id)?.sandboxMode, 'workspace-write');
  assert.doesNotMatch(JSON.stringify(client.settings(id)), /local-only/);
  assert.equal(client.hasWaitingApproval(id), true);
  assert.deepEqual(client.waitingIds(), [id]);
  assert.deepEqual(client.list(), []);
  assert.equal(await client.updateSettings(randomUUID(), 'manual', {}), undefined);
  await assert.rejects(client.updateSettings(id, 'turn/start' as 'auto', {}), { code: 'BAD_REQUEST' });
  assert.equal(up.length, 2);
  ask(id, 7);
  const changed = client.updateSettings(id, 'auto', {});
  for (let i = 0; i < 60 && up.length === 2; i++) await sleep(15);
  assert.equal(up.length, 3);
  const request = JSON.parse(up[2]!.toString());
  assert.equal(request.method, 'thread/settings/update');
  assert.deepEqual(request.params, { threadId: id, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' });
  const before = down.length;
  server({ id: request.id, result: {} });
  assert.equal(down.length, before);
  const notification = { method: 'thread/settings/updated', params: { threadId: id, threadSettings: {
    approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: { type: 'workspaceWrite' },
  } } };
  server(notification);
  const result = await changed;
  assert.equal(result?.approvalsReviewer, 'auto_review');
  assert.deepEqual(client.settings(id), result);
  assert.equal(client.list(id).length, 1);
  assert.equal(up.length, 3);
  assert.equal(down.length, before + 1);
  assert.equal(down.at(-1)?.toString(), JSON.stringify(notification) + '\r\n');
  server({ method: 'thread/closed', params: { threadId: id } });
  await client.refresh(true);
  assert.equal(client.settings(id), undefined);
  assert.equal(client.hasWaitingApproval(id), false);
  assert.equal(await client.updateSettings(id, 'full', {}), undefined);
  assert.equal(up.length, 3);
});

test('model changes over IPC use only the owner and return normalized settings without changing approvals', async t => {
  const dir = path.join(base, 'model');
  const { init, server, ask, up, down } = link(t, dir);
  const id = randomUUID();
  const client = new DesktopApprovals(() => true, dir);
  init();
  ask(id, 7);
  server({ method: 'thread/settings/updated', params: { threadId: id,
    threadSettings: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly' } } } });
  await waitForChannel(client);
  const before = client.settings(id);
  assert.equal(await client.updateModel(randomUUID(), 'model'), undefined);
  assert.equal(await new DesktopApprovals(() => false, dir).updateModel(id, 'model'), undefined);
  await assert.rejects(client.updateModel(id, 'model', 'bad'), { code: 'BAD_REQUEST' });
  assert.equal(up.length, 1);
  const change = client.updateModel(id, 'next', 'medium');
  for (let i = 0; i < 60 && up.length === 1; i++) await sleep(15);
  const request = JSON.parse(up[1]!.toString());
  assert.equal(request.method, 'thread/settings/update');
  assert.deepEqual(request.params, { threadId: id, model: 'next', effort: 'medium' });
  const length = down.length;
  server({ method: 'thread/settings/updated', params: { threadId: id,
    threadSettings: { model: 'next', effort: 'medium', cwd: 'private' } } });
  server({ id: request.id, result: {} });
  assert.deepEqual(await change, { model: 'next', effort: 'medium' });
  assert.equal(down.length, length + 1);
  assert.deepEqual(client.settings(id), before);
  assert.equal(client.list(id).length, 1);
  const denied = assert.rejects(client.updateModel(id, 'other'), { code: 'MODE_DENIED' });
  for (let i = 0; i < 60 && up.length === 2; i++) await sleep(15);
  server({ id: JSON.parse(up[2]!.toString()).id, result: {} });
  server({ method: 'thread/settings/updated', params: { threadId: id, threadSettings: { model: 'next' } } });
  await denied;
  assert.equal(up.length, 3);
});

test('a connected owner without model support remains discoverable and never triggers a fallback writer', async t => {
  const dir = path.join(base, 'legacy');
  const id = randomUUID();
  const broker = new DesktopApprovalBroker(async () => assert.fail('unexpected reply'));
  broker.server({ method: 'thread/started', params: { thread: { id } } });
  const listener = await listenDesktopApprovals(broker, dir);
  t.after(listener.close);
  const client = new DesktopApprovals(() => true, dir);
  await assert.rejects(client.updateModel(id, 'other'), { code: 'UNSUPPORTED' });
  assert.equal(client.writerState(id), 'held');
  assert.equal(await client.releaseIdle(id), false);
  assert.deepEqual(client.settings(id), {});
  assert.equal(await client.updateModel(randomUUID(), 'other'), undefined);
});

test('do not elect a writer when two desktop connections claim the same thread', async t => {
  const dir = path.join(base, 'duplicate');
  const a = link(t, dir), b = link(t, dir);
  const client = new DesktopApprovals(() => true, dir);
  const id = randomUUID();
  for (const side of [a, b]) {
    side.init();
    side.server({ method: 'thread/started', params: { thread: { id, status: { type: 'idle' } } } });
    side.server({ method: 'turn/started', params: { threadId: id, turn: { id: 'same', status: 'inProgress' } } });
  }
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).filter(n => n.endsWith('.json')).length === 2) break;
    await sleep(15);
  }
  await client.refresh(true);
  assert.equal(client.settings(id), undefined);
  await assert.rejects(client.updateSettings(id, 'full', {}), { code: 'BUSY' });
  await assert.rejects(client.updateModel(id, 'model'), { code: 'BUSY' });
  assert.equal(await client.interrupt(id, 'same'), 'notActive');
  for (const side of [a, b]) side.server({ method: 'thread/status/changed', params: { threadId: id, status: { type: 'idle' } } });
  assert.equal(await client.releaseIdle(id), false);
  assert.equal(client.writerState(id), 'held');
  assert.equal(a.up.length, 1);
  assert.equal(b.up.length, 1);
});

test('only the original observed desktop turn receives an interrupt and the client sees the real terminal outcome', async t => {
  const dir = path.join(base, 'interrupt');
  const { init, server, close, up, down } = link(t, dir);
  const id = randomUUID(), turnId = randomUUID();
  const client = new DesktopApprovals(() => true, dir);
  assert.equal(await client.interrupt(id, turnId), 'notActive');
  init();
  server({ method: 'turn/started', params: { threadId: id, turn: { id: turnId, status: 'inProgress' } } });
  await waitForChannel(client);
  assert.equal(client.activeTurnId(id), turnId);
  assert.equal(await client.interrupt(id, 'stale'), 'notActive');
  assert.equal(await new DesktopApprovals(() => false, dir).interrupt(id, turnId), 'notActive');
  assert.equal(up.length, 1);
  const interrupted = client.interrupt(id, turnId);
  for (let i = 0; i < 60 && up.length === 1; i++) await sleep(15);
  const request = JSON.parse(up[1]!.toString());
  assert.equal(request.method, 'turn/interrupt');
  assert.deepEqual(request.params, { threadId: id, turnId });
  const before = down.length;
  server({ id: request.id, result: {} });
  assert.equal(down.length, before);
  server({ method: 'turn/completed', params: { threadId: id, turn: { id: turnId, status: 'failed' } } });
  assert.equal(await interrupted, 'failed');
  assert.equal(client.activeTurnId(id), undefined);
  assert.equal(down.length, before + 1);
  close();
  assert.equal(await client.interrupt(id, turnId), 'notActive');
  assert.equal(up.length, 2);
});

async function privateRpc(up: Buffer[], offset: number) {
  for (let i = 0; i < 100 && up.length <= offset; i++) await sleep(10);
  assert(up[offset]);
  return JSON.parse(up[offset].toString());
}

test('an authenticated handoff touches only the idle thread and hides every private RPC', async t => {
  const dir = path.join(base, 'idle');
  const { init, server, fromServer, up, down } = link(t, dir);
  const client = new DesktopApprovals(() => true, dir);
  const id = randomUUID(), other = randomUUID();
  init();
  server({ method: 'thread/started', params: { thread: { id, status: { type: 'idle' } } } });
  server({ method: 'turn/started', params: { threadId: other, turn: { id: 'keep' } } });
  await waitForChannel(client);
  assert.equal(client.writerState(id), 'idle');
  assert.equal(client.writerState(other), 'held');
  assert.equal(client.writerState(randomUUID()), undefined);
  assert.equal(await new DesktopApprovals(() => false, dir).releaseIdle(id), false);
  assert.equal(await client.releaseIdle(other), false);
  assert.equal(up.length, 1);
  const before = down.length;
  const handoff = client.releaseIdle(id);
  const read = await privateRpc(up, 1);
  assert.equal(read.method, 'thread/read');
  server({ id: read.id, result: { thread: { id, status: { type: 'idle' } } } });
  const queue = await privateRpc(up, 2);
  assert.equal(queue.method, 'thread/queue/list');
  const reply = Buffer.from(JSON.stringify({ result: { data: [], padding: 'q'.repeat(3 * 1024 * 1024) }, id: queue.id }) + '\r\n');
  const next = Buffer.from(JSON.stringify({ id: 8, result: { note: queue.id } }) + '\r\n');
  fromServer.write(reply.subarray(0, -10));
  fromServer.write(Buffer.concat([reply.subarray(-10), next]));
  const release = await privateRpc(up, 3);
  assert.equal(release.method, 'thread/unsubscribe');
  assert.deepEqual(release.params, { threadId: id });
  server({ id: release.id, result: { status: 'unsubscribed' } });
  assert.equal(await handoff, true);
  assert.equal(client.writerState(id), undefined);
  assert.equal(client.activeTurnId(other), 'keep');
  assert.equal(await client.releaseIdle(id), false);
  assert.equal(up.length, 4);
  assert.ok(Buffer.concat(down.slice(before)).equals(next));
});

test('an image send in progress blocks private unsubscribe and remains byte-exact', async t => {
  const dir = path.join(base, 'image-start');
  const { init, server, fromDesktop, up } = link(t, dir);
  const client = new DesktopApprovals(() => true, dir);
  const id = randomUUID();
  init();
  server({ method: 'thread/started', params: { thread: { id, status: { type: 'idle' } } } });
  await waitForChannel(client);
  const handoff = client.releaseIdle(id);
  const read = await privateRpc(up, 1);
  const frame = Buffer.from(JSON.stringify({ id: 4, method: 'turn/start', params: { threadId: id,
    input: [{ type: 'image', url: 'x'.repeat(3 * 1024 * 1024) }] } }) + '\r\n');
  fromDesktop.write(frame.subarray(0, -4));
  server({ id: read.id, result: { thread: { id, status: { type: 'idle' } } } });
  assert.equal(await handoff, false);
  fromDesktop.write(frame.subarray(-4));
  await client.refresh(true);
  assert.equal(client.writerState(id), 'held');
  assert.equal(up.length, 3);
  assert.ok(up.at(-1)?.equals(frame));
});

test('a large desktop resume before a handoff is observed without losing its original response', async t => {
  const dir = path.join(base, 'large-resume');
  const { init, fromServer, down, desktop } = link(t, dir);
  const client = new DesktopApprovals(() => true, dir);
  const id = randomUUID();
  init();
  await waitForChannel(client);
  desktop({ id: 7, method: 'thread/resume', params: { threadId: id } });
  const resumed = Buffer.from(JSON.stringify({ id: 7, result: { thread: {
    id, status: { type: 'idle' }, turns: [{ text: 'x'.repeat(3 * 1024 * 1024) }],
  } } }) + '\r\n');
  fromServer.write(resumed);
  await client.refresh(true);
  assert.equal(client.writerState(id), 'idle');
  assert.ok(down.at(-1)?.equals(resumed));
});

test('large history, byte-split private errors and neighboring desktop responses retain their exact boundaries', async t => {
  const dir = path.join(base, 'oversize');
  const { init, server, fromServer, up, down } = link(t, dir);
  const client = new DesktopApprovals(() => true, dir);
  const id = randomUUID();
  init();
  server({ method: 'thread/started', params: { thread: { id } } });
  await waitForChannel(client);
  const rejected = assert.rejects(client.updateSettings(id, 'auto', {}), { code: 'BUSY' });
  for (let i = 0; i < 60 && up.length === 1; i++) await sleep(15);
  const key = JSON.parse(up[1]!.toString()).id;
  const marker = down.length;
  const large = Buffer.from(JSON.stringify({ id: 31, result: 'x'.repeat(3 * 1024 * 1024) }) + '\n');
  const error = Buffer.from(JSON.stringify({ error: { code: -4, data: 'y'.repeat(3 * 1024 * 1024) }, id: key }) + '\r\n');
  // Merely mentioning the private ID in a desktop payload cannot consume it.
  const after = Buffer.from(JSON.stringify({ id: 32, result: { text: key } }) + '\r\n');
  fromServer.write(Buffer.concat([large, error.subarray(0, error.length - 20)]));
  fromServer.write(Buffer.concat([error.subarray(error.length - 20), after]));
  await rejected;
  assert.ok(Buffer.concat(down.slice(marker)).equals(Buffer.concat([large, after])));
  assert.equal(up.length, 2);
});
