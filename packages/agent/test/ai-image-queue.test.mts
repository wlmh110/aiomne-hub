// node --import tsx --test packages/agent/test/ai-image-queue.test.mts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { AiEvent } from '@aiomne/protocol';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'aiomne-images-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.CODEX_HOME = path.join(home, '.codex');
process.env.DSH_HOME = path.join(home, '.dsh');
assert.equal(os.homedir(), home);
const { createCodexAdapter } = await import('../src/ai/codex.js');
const { createDshAdapter } = await import('../src/ai/dsh.js');
const { CodexAppServer } = await import('../src/ai/codex-appserver.js');
const { aiRegistry } = await import('../src/ai/index.js');
const { handleOp } = await import('../src/ops.js');
const call = (op: string, args: Record<string, unknown>, mode: 'plan' | 'edit' = 'edit') =>
  handleOp({ type: 'cmd', id: 'image-test', to: 'agent', op, args }, {
    mode, metrics: null as never, ptys: null as never, logs: null as never, watchers: null as never,
  });
const img = (dataBase64: string) => ({ name: 'image.png', mime: 'image/png', dataBase64 });

after(() => {
  aiRegistry.disposeAll();
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  assert.match(path.basename(home), /^aiomne-images-/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('real op validation, active FIFO, same-name images and image-only queue promotion', async () => {
  const a = createCodexAdapter();
  aiRegistry.register(a);
  const id = 'image-queue';
  const calls: any[] = [];
  const events: AiEvent[] = [];
  const raw = [img('YWJj'), img('ZGVm')];
  const params = { provider: 'codex', id, text: '', attachments: raw };
  const server = { ready: true, generation: 1, dispose: () => {}, request: async (method: string, params: unknown) => {
    if (method === 'thread/queue/list') return { data: [] };
    calls.push({ method, params });
    return { turn: { id: 'next' }, turnId: 'active' };
  } };
  a['appServer'] = server as any;
  a['appServerResumedGeneration'] = server.generation;
  a['appServerState'] = 'ready';
  a['appServerResumed'].add(id);
  a['activeTurns'].set(id, 'active');
  assert(a.capabilities.queueAttachments);
  await assert.rejects(call('ai.queue', params, 'plan'), { code: 'MODE_DENIED' });
  for (const attachments of [[], [img('???')], [img('')], Array(9).fill(raw[0]),
    [img(Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64'))],
    Array(3).fill(img(Buffer.alloc(7 * 1024 * 1024).toString('base64')))]) {
    await assert.rejects(call('ai.queue', { ...params, attachments }), { code: 'BAD_REQUEST' });
  }
  await assert.rejects(call('ai.queue', { ...params, attachments: [{ ...raw[0], mime: 'text/plain' }] }), { code: 'UNSUPPORTED' });
  assert.equal(a['queueItems'](id).length, 0);
  await a.queue({ ...params, text: 'caption' }, (e) => events.push(e));
  const q = await call('ai.queue', params) as { queueId: string };
  const snapshot = a['queueItems'](id);
  assert.equal(calls.length, 0);
  assert.deepEqual(snapshot.map((row) => [row.text, row.images]), [['caption', 2], ['', 2]]);
  assert(!JSON.stringify([snapshot, events, q]).includes('YWJj'));
  const target = { provider: 'codex', id, text: '', queueId: q.queueId, expectedTurnId: 'active' };
  await call('ai.steer', target);
  await assert.rejects(call('ai.steer', target), { code: 'NOT_FOUND' });
  const images = raw.map(({ dataBase64 }) => ({ type: 'image', url: 'data:image/png;base64,' + dataBase64 }));
  assert.deepEqual(calls[0].params.input, images);
  assert.equal(calls[0].method, 'turn/steer');
  a['handleAppServerNotification']('turn/completed', { threadId: id, turn: { id: 'active', status: 'completed' } });
  for (let i = 0; i < 100 && a['sending'].size; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'turn/start');
  assert.equal(calls[1].params.input[0].text, 'caption');
  assert.deepEqual(calls[1].params.input.slice(1), images);
  assert.equal(a['queueItems'](id).length, 0);
  a['activeTurns'].clear();
  await call('ai.send', params);
  assert.deepEqual(calls[2].params.input, images);
  assert(!JSON.stringify(events).includes('YWJj'));
});

test('large image RPC preserves adjacent notifications across arbitrary chunks', () => {
  const a = new CodexAppServer({ cli: { path: 'unused', via: 'test' } as any, log: () => {} });
  const got: number[] = [];
  a['onLine'] = (line: string) => { got.push(JSON.parse(line).value.length); };
  const line = JSON.stringify({ value: 'a'.repeat(Math.ceil(20 * 1024 * 1024 * 4 / 3)) }) + '\n{"value":"ok"}\n';
  for (let at = 0; at < line.length; at += 8192) a['onStdout'](line.slice(at, at + 8192));
  assert.deepEqual(got, [Math.ceil(20 * 1024 * 1024 * 4 / 3), 2]);
  a.dispose();
});

test('DSH plugin receives the full queue input over 1 MB, including split UTF-8, and refuses without text fallback', async (t) => {
  const dsh = createDshAdapter();
  dsh['cli'] = () => ({ kind: 'cmd', via: 'fixture', cmd: 'unused' });
  aiRegistry.register(dsh);
  const pluginPath = '../../../packaging/dsh-bridge/index.js';
  const bridge = await import(pluginPath);
  let handler: any;
  const prompts: any[] = [];
  let fail = false;
  const seen: number[] = [];
  bridge.apply({
    effect: (fn: () => unknown) => fn(),
    webServer: { port: 12345, register: (route: any) => { handler = route.handler; return () => {}; } },
    agents: { get: () => ({ followup: (message: unknown) => prompts.push(message) }) },
    get: () => ({ saveImages: (images: {data: Buffer}[]) => {
      if (fail) throw new Error('refused');
      return images.map(({ data }) => { seen.push(data.length); return { id: 'stored' }; });
    } }),
  });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: any) => {
    const data = Buffer.from(init.body);
    const at = data.indexOf(Buffer.from('猫')) + 1;
    const req = { ...init, socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield data.subarray(0, at); yield data.subarray(at); } };
    let status = 0;
    let body = '';
    await handler(req, { writeHead: (code: number) => { status = code; }, end: (json: string) => { body = json; } });
    return new Response(body, { status });
  });
  const args = { id: 'session-fixture', provider: 'dsh', text: '猫', attachments: [img(Buffer.alloc(1024 * 1024).toString('base64'))] };
  assert(dsh.capabilities.queueAttachments);
  await call('ai.queue', args);
  await call('ai.queue', { ...args, text: '' });
  assert.deepEqual(seen, [1024 * 1024, 1024 * 1024]);
  assert.equal(prompts[0].content[0].text, '猫');
  assert.deepEqual(prompts[1].content, [{ type: 'image', attachment: { id: 'stored' } }]);
  fail = true;
  await assert.rejects(call('ai.queue', args), { code: 'UNSUPPORTED', message: /拒绝接收图片（HTTP 422）/ });
  await assert.rejects(call('ai.send', args), { code: 'UNSUPPORTED', message: /拒绝接收图片（HTTP 422）/ });
  assert.equal(prompts.length, 2);
});
