import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { AiControlPlane } from '../src/ai/control.js';
import { createCodexAdapter } from '../src/ai/codex.js';
import type { CodexAppServer } from '../src/ai/codex-appserver.js';

const id = '00000000-0000-4000-a000-000000000001';
const cmd = { id, provider: 'codex', expectedTurnId: 'initial', includeSubagents: true };

function fixture(end?: string) {
  const agent = createCodexAdapter();
  const requests: string[] = [];
  const notify = (method: string, turnId: string, status: string, threadId = id) =>
    agent['handleAppServerNotification'](method, { threadId, turn: { id: turnId, status } });
  const channel = {
    generation: 3, ready: true, dispose() {},
    async request(method: string, params: { threadId: string; turnId: string }) {
      if (method === 'turn/interrupt') {
        requests.push(params.threadId + '/' + params.turnId);
        return {}; // deliberately acknowledge without cancelling the run
      }
      if (method === 'thread/turns/list') return { data: [{ id: 'initial', status: end || 'inProgress' }] };
      if (method === 'thread/read') return { thread: { status: { type: 'notLoaded' } } };
      if (method === 'thread/loaded/list') return { data: [] };
      throw new Error('unexpected ' + method);
    },
  };
  agent['appServer'] = channel as unknown as CodexAppServer;
  agent['appServerState'] = 'ready';
  agent['appServerResumedGeneration'] = channel.generation;
  agent['appServerResumed'].add(id);
  // Keep these unit tests independent of real local files and native queues.
  agent['nativeQueueCount'] = () => 0;
  notify('turn/started', 'initial', 'inProgress');
  return { agent, requests, notify };
}

test('RPC acknowledgement and unrelated completion must not finish the requested turn', async t => {
  const { agent, requests, notify } = fixture();
  t.after(() => agent.dispose());
  const stop = agent.interrupt(cmd);
  await wait(10);
  assert.equal(agent['activeTurns'].get(id), 'initial');
  notify('turn/completed', 'previous', 'interrupted');
  assert.equal(agent['activeTurns'].get(id), 'initial');
  await assert.rejects(agent.interrupt(cmd), { code: 'BUSY' });
  notify('turn/completed', 'initial', 'interrupted');
  const result = await stop;
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.writerStatus, 'released');
  assert.deepEqual(requests, [id + '/initial']);
});

test('a missed notification is confirmed from the exact runtime turn', async t => {
  const { agent } = fixture('interrupted');
  t.after(() => agent.dispose());
  const result = await agent.interrupt(cmd);
  assert.equal(result.outcome, 'interrupted');
  assert.equal(agent['activeTurns'].has(id), false);
});

test('a raced natural finish does not interrupt the replacement or report cancellation', async t => {
  const { agent, notify, requests } = fixture();
  t.after(() => agent.dispose());
  const stop = agent.interrupt(cmd);
  await wait(10);
  notify('turn/started', 'next', 'inProgress');
  notify('turn/completed', 'initial', 'completed');
  const result = await stop;
  assert.equal(result.interrupted, false);
  assert.equal(result.outcome, 'completed');
  await assert.rejects(agent.interrupt(cmd), { code: 'BUSY' });
  assert.equal(agent['activeTurns'].get(id), 'next');
  assert.deepEqual(requests, [id + '/initial']);
});

test('a child started in another turn and an unrelated thread remain untouched', async t => {
  const { agent, notify, requests } = fixture();
  t.after(() => agent.dispose());
  agent['handleAppServerNotification']('item/completed', { threadId: id, turnId: 'initial',
    item: { type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'] } });
  notify('turn/started', 'child-old', 'inProgress', 'child');
  notify('turn/started', 'sibling', 'inProgress', 'other');
  const stop = agent.interrupt(cmd);
  await wait(10);
  notify('turn/started', 'child-next', 'inProgress', 'child');
  notify('turn/completed', 'initial', 'interrupted');
  await stop;
  assert.deepEqual(requests, [id + '/initial']);
  assert.equal(agent['activeTurns'].get('child'), 'child-next');
  assert.equal(agent['activeTurns'].get('other'), 'sibling');
});

test('Codex ACK without an end signal times out, retains the turn and permits a retry', async t => {
  const { agent, notify, requests } = fixture();
  t.after(() => agent.dispose());
  await assert.rejects(agent.interrupt(cmd), { code: 'TIMEOUT' });
  assert.equal(agent['activeTurns'].get(id), 'initial');
  const retry = agent.interrupt(cmd);
  await wait(10);
  notify('turn/completed', 'initial', 'interrupted');
  assert.equal((await retry).interrupted, true);
  assert.equal(requests.length, 2);
});

test('a failed CLI kill does not report success or drop pending messages', async () => {
  const control = new AiControlPlane();
  const child = Object.assign(new EventEmitter(), { kill: () => false });
  control['interruptWaitMs'] = 10;
  const run = control.startRun({ id, provider: 'codex', via: 'test', child: child as unknown as ChildProcess,
    emit() {}, kind: 'send' });
  run.pending.push({ id: 'queued', text: 'next', time: 1 });
  const pending = control.interrupt('codex', id);
  await Promise.all([assert.rejects(pending, { code: 'TIMEOUT' }), wait(20)]);
  assert.equal(run.interrupted, false);
  assert.equal(run.pending.length, 1);
  const retry = control.interrupt('codex', id);
  child.emit('close', null, 'SIGTERM');
  assert.equal((await retry).interrupted, true);
});
