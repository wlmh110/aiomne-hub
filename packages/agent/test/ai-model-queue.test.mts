// node --import tsx --test packages/agent/test/ai-model-queue.test.mts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AiQueueData, AiQueuedItem } from '@aiomne/protocol';

process.env.CODEX_HOME = path.join(os.tmpdir(), 'aiomne-model-queue-' + randomUUID());
process.env.AIOMNE_CODEX_DISABLE = process.env.AIOMNE_CODEX_APP_SERVER_DISABLE = '1';
const { createCodexAdapter } = await import('../src/ai/codex.js');
const { CodexAppServerError } = await import('../src/ai/codex-appserver.js');
const { aiRegistry } = await import('../src/ai/index.js');
const { handleOp } = await import('../src/ops.js');
const thread = { provider: 'codex', id: 'model-queue' };
const call = (op: string, args: Record<string, unknown>, mode: 'plan' | 'edit' = 'edit') =>
  handleOp({ type: 'cmd', id: 'model-test', to: 'agent', op, args }, {
    mode, metrics: null as never, ptys: null as never, logs: null as never, watchers: null as never,
  });
const key = (row: AiQueuedItem) => ({ ...thread, queueId: row.id, queueGroup: row.queueGroup, queueVersion: row.queueVersion });

function setup(t: TestContext) {
  const adapter = createCodexAdapter();
  aiRegistry.register(adapter);
  t.after(() => adapter.dispose());
  const turns: any[] = [];
  const server = {
    ready: true, generation: 1, locked: false, dispose() {},
    async request(method: string, params: any) {
      if (method === 'thread/queue/list') return { data: [] };
      if (method === 'thread/start') {
        assert.equal(params.model, 'model-a');
        return { thread: { id: thread.id } };
      }
      if (method === 'thread/resume') {
        if (this.locked) throw new CodexAppServerError('thread already has an active writer');
        return {};
      }
      assert.equal(method, 'turn/start');
      turns.push(params);
      return { turn: { id: 'turn-' + turns.length } };
    },
  };
  adapter['appServer'] = server as any;
  adapter['appServerState'] = 'ready';
  adapter['appServerResumedGeneration'] = 1;
  const complete = async () => {
    const id = adapter['activeTurns'].get(thread.id);
    assert.ok(id);
    adapter['handleAppServerNotification']('turn/completed', { threadId: thread.id, turn: { id, status: 'completed' } });
    for (let i = 0; i < 100 && adapter['sending'].size; i++) await new Promise(resolve => setTimeout(resolve, 5));
  };
  return { adapter, server, turns, complete, rows: () => adapter['queueItems'](thread.id) };
}

test('new sessions carry the chosen model into the thread and the first turn', async t => {
  const { turns } = setup(t);
  await call('ai.new', { provider: 'codex', text: 'first', model: 'model-a', effort: 'high' });
  assert.deepEqual(turns.map(p => [p.threadId, p.model, p.effort]), [[thread.id, 'model-a', 'high']]);
});

test('queue validates before accepting and preserves each turn choice through editing, movement and drain', async t => {
  const { adapter, turns, complete, rows } = setup(t);
  assert.equal(adapter.capabilities.queueModelSwitch, true);
  const args = { ...thread, text: 'custom', model: 'provider/model-a', effort: 'high' };
  await assert.rejects(call('ai.queue', args, 'plan'), { code: 'MODE_DENIED' });
  for (const bad of [{ model: 1 }, { model: 'bad name' }, { model: 'x'.repeat(129) }, { effort: 'fast' }]) {
    await assert.rejects(call('ai.queue', { ...args, ...bad }), { code: 'BAD_REQUEST' });
  }
  assert.equal(turns.length, 0);
  assert.deepEqual(rows(), []);
  const idle = await call('ai.queue', args) as AiQueueData;
  assert.equal(idle.dispatched, true);
  await call('ai.queue', { ...thread, text: 'default' });
  const queued = await call('ai.queue', { ...args, model: 'model-b', effort: 'low',
    attachments: [{ name: 'test.png', dataBase64: 'YWJj' }] }) as AiQueueData;
  assert.equal(queued.queueId, undefined);
  const custom = rows()[1]!;
  assert.equal(custom.canSteer, false);
  assert.equal(custom.model, 'model-b');
  assert.equal(custom.effort, 'low');
  await assert.rejects(call('ai.steer', { ...thread, text: custom.text, queueId: custom.id }), { code: 'UNSUPPORTED' });
  await call('ai.updateQueue', { ...key(custom), text: 'edited' });
  await call('ai.updateQueue', { ...key(rows()[1]!), move: 'top' });
  await complete();
  await complete();
  assert.deepEqual(turns.map(p => [p.input[0].text, p.model, p.effort]), [
    ['custom', 'provider/model-a', 'high'], ['edited', 'model-b', 'low'], ['default', undefined, undefined],
  ]);
  assert.equal(turns[1].input[1].url, 'data:image/png;base64,YWJj');
});

test('desktop writer wait retains overrides instead of submitting to a settings-blind native queue', async t => {
  const { adapter, server, turns, rows } = setup(t);
  server.locked = true;
  const result = await call('ai.queue', { ...thread, text: 'wait', model: 'model-c', effort: 'medium' }) as AiQueueData;
  assert.equal(result.waitingForWriter, true);
  assert.equal(rows()[0]!.model, 'model-c');
  assert.equal(turns.length, 0);
  server.locked = false;
  await adapter['drainPendingWrites']();
  assert.deepEqual(turns.map(p => [p.model, p.effort]), [['model-c', 'medium']]);
  assert.deepEqual(rows(), []);
});

test('CLI fallback rejects choices it cannot carry, preserving model-only new sessions', async t => {
  const { adapter, server } = setup(t);
  server.ready = false;
  adapter['cli'] = () => ({ path: 'unused', via: 'test' } as any);
  assert.equal(adapter.capabilities.queueModelSwitch, false);
  adapter['startStreamingRun'] = async () => assert.fail('unexpected CLI send');
  const args = { ...thread, text: 'hello' };
  for (const options of [{ model: 'model-a' }, { effort: 'high' }]) {
    await assert.rejects(call('ai.send', { ...args, ...options }), { code: 'UNSUPPORTED', message: /消息未发送/ });
    await assert.rejects(call('ai.queue', { ...args, ...options }), { code: 'UNSUPPORTED' });
  }
  const created: string[][] = [];
  adapter['startNewThreadRun'] = async (_cli, argv) => {
    created.push(argv);
    return { ...thread, started: true };
  };
  const start = { provider: 'codex', text: 'first', model: 'model-a' };
  await assert.rejects(call('ai.new', { ...start, effort: 'high' }), { code: 'UNSUPPORTED', message: /未创建会话/ });
  await call('ai.new', start);
  assert.deepEqual(created, [['exec', '--json', '--skip-git-repo-check', '-m', 'model-a', 'first']]);
});
