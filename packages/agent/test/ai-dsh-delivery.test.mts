// Run with node --import tsx --test packages/agent/test/ai-dsh-delivery.test.mts
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'aiomne-dsh-delivery-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.DSH_HOME = path.join(home, '.dsh');
delete process.env.AIOMNE_DSH_CONTROL;
assert.equal(os.homedir(), home);
const { DshAdapter } = await import('../src/ai/dsh.js');
const { aiControl } = await import('../src/ai/control.js');
const discovery = path.join(home, '.aiomne', 'dsh-bridge.json');
fs.mkdirSync(path.dirname(discovery));
after(() => {
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  assert.match(path.basename(home), /^aiomne-dsh-delivery-/);
  fs.rmSync(home, { recursive: true });
});

const args = { provider: 'dsh', id: 'session-test', text: 'test message' };
const emit = () => {};
function setup() {
  fs.writeFileSync(discovery, JSON.stringify({ port: 12345, path: '/aiomne/prompt', token: 'x'.repeat(48), workspaceApi: 1 }));
  const adapter = new DshAdapter();
  const fallbacks: string[] = [];
  const blocked = () => { fallbacks.push('unexpected retry'); assert.fail('must not replay the message'); };
  adapter['cli'] = () => ({ kind: 'cmd', cmd: 'unused', via: 'test' });
  adapter['acp'] = adapter['startRun'] = adapter['startCreateRun'] = blocked;
  return { adapter, fallbacks };
}

test('both legacy and DSH 0.3 inboxes show messages queued by the desktop', async () => {
  const { adapter } = setup();
  const root = process.env.DSH_HOME!;
  const cache = path.join(root, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(cache, { recursive: true });
  const queues = { 'next-turn': [{ role: 'user', id: 'queued', content: [{ type: 'text', text: 'fixture' }] }] };
  for (const [id, val] of Object.entries({ 'session-old': queues, 'session-current': { queues, claim: {} } })) {
    const dir = path.join(root, 'sessions', 'workspace', id);
    fs.mkdirSync(dir, { recursive: true });
    const header = { type: 'session', id, cwd: home, createdAt: Date.now() };
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n')));
    fs.writeFileSync(path.join(cache, id + '.json'), JSON.stringify({ record: { rows: { inbox: { seq: 2, val } } } }));
  }
  for (const id of ['session-old', 'session-current']) {
    const detail = await adapter.getSession(id, { withRaw: false });
    assert.equal(detail.summary.queued, 1, id);
    assert.equal(detail.queue?.[0]?.text, 'fixture');
  }
});

test('401 and 403 stop all four operations before JSON parsing or another channel', async t => {
  const { adapter, fallbacks } = setup();
  let status = 401;
  const call = t.mock.method(globalThis, 'fetch', async () => new Response('unauthorized: private', { status }));
  for (status of [401, 403]) {
    for (const op of ['send', 'queue', 'steer', 'create'] as const) {
      const request = op === 'create' ? adapter.create({ ...args, cwd: home }, emit) : adapter[op](args, emit);
      await assert.rejects(request, { message: /更新 AIOmne DSH 桥接插件并重启 DSH/, retriable: false });
    }
  }
  assert.equal(call.mock.callCount(), 8);
  for (const { arguments: [url, init] } of call.mock.calls) {
    assert.equal(url, 'http://127.0.0.1:12345/aiomne/prompt');
    assert.equal(init.redirect, 'error');
  }
  assert.deepEqual(fallbacks, []);
});

test('refusals and unconfirmed deliveries are sanitized and cannot replay a prompt', async t => {
  const { adapter, fallbacks } = setup();
  const replies = [
    new Response('private', { status: 409 }),
    Response.json({ error: 'private' }, { status: 500 }),
    new Response('private'),
    Response.json({ ok: true, sessionId: 'wrong', delivered: true }),
    Response.json({ ok: true, sessionId: args.id, delivered: false }),
    new Error('private', { cause: { code: 'ECONNRESET' } }),
    new DOMException('private', 'TimeoutError'),
  ];
  const count = replies.length;
  const call = t.mock.method(globalThis, 'fetch', async () => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  for (let i = 0; i < count; i++) {
    await assert.rejects(adapter.send(args, emit), (error: Error) => {
      assert.doesNotMatch(error.message, /private/);
      assert.match(error.message, i ? /核对原会话/ : /无法恢复/);
      return true;
    });
  }
  assert.equal(call.mock.callCount(), count);
  assert.deepEqual(fallbacks, []);
});

test('a running ACP or CLI session keeps its own FIFO even when the desktop bridge is present', async t => {
  const { adapter } = setup();
  const call = t.mock.method(globalThis, 'fetch', () => assert.fail('wrong queue'));
  adapter['acpRuns'].set(args.id, Promise.resolve('end_turn'));
  assert.equal((await adapter.queue(args, emit)).via, 'dsh ACP fifo');
  assert.equal(adapter['acpPending'].get(args.id)?.[0]?.text, args.text);
  adapter['acpRuns'].delete(args.id);
  const run = aiControl.startRun({ ...args, kind: 'send', child: new ChildProcess(), via: 'fixture', emit });
  try {
    await adapter.queue(args, emit);
    assert.equal(run.pending[0]?.text, args.text);
  } finally {
    aiControl.finish(run);
  }
  assert.equal(call.mock.callCount(), 0);
});

test('only a missing or unreachable bridge falls back to local text delivery', async t => {
  const { adapter } = setup();
  adapter['sendViaAcp'] = async () => ({ provider: 'dsh', id: args.id, started: true, via: 'mock ACP' });
  const call = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('offline', { cause: { code: 'ECONNREFUSED' } });
  });
  assert.equal((await adapter.send(args, emit)).via, 'mock ACP');
  fs.unlinkSync(discovery);
  assert.equal((await adapter.send(args, emit)).via, 'mock ACP');
  assert.equal(call.mock.callCount(), 1);
});
