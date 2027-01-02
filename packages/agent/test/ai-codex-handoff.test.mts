// node --import tsx --test packages/agent/test/ai-codex-handoff.test.mts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AiEvent, AiSessionSummary } from '@aiomne/protocol';

process.env.CODEX_HOME = path.join(os.tmpdir(), 'aiomne-handoff-' + randomUUID());
process.env.AIOMNE_CODEX_DISABLE = '1';
const { createCodexAdapter } = await import('../src/ai/codex.js');
const { desktopApprovals } = await import('../src/ai/codex-desktop-link.js');
const { CodexAppServerError } = await import('../src/ai/codex-appserver.js');
const { aiRegistry } = await import('../src/ai/index.js');
const { handleOp } = await import('../src/ops.js');
const { initE2e } = await import('../src/e2e.js');
const thread = { provider: 'codex', id: 'idle-owner' };
const send = { ...thread, text: 'once' };

function setup(t: TestContext) {
  const a = createCodexAdapter();
  t.after(() => a.dispose());
  const events: AiEvent[] = [];
  const emit = (event: AiEvent) => { events.push(event); };
  const stats = { release: 0, resume: 0, queue: 0, starts: [] as any[], locked: true,
    owner: 'idle' as 'idle' | 'held' | undefined, native: false, queuedDuringResume: false,
    active: false, mismatch: false, uncertain: false, releaseError: false, refuse: false };
  const catalog = { id: thread.id, archived: false, threadSource: 'user' };
  a['discover'] = async () => [{ id: thread.id, file: '', updatedAt: 1, catalog }] as any;
  a['confirmUserMessage'] = async () => true;
  t.mock.method(desktopApprovals, 'refresh', async () => {});
  t.mock.method(desktopApprovals, 'writerState', () => stats.owner);
  t.mock.method(desktopApprovals, 'releaseIdle', async (id: string) => {
    assert.equal(id, thread.id);
    stats.release++;
    if (stats.releaseError) throw Error('lost');
    if (stats.refuse) return false;
    stats.owner = undefined;
    return true;
  });
  const server = {
    ready: true, generation: 1, dispose() {},
    async request(method: string, params: any) {
      assert.equal(params.threadId, thread.id);
      if (method === 'thread/resume') {
        stats.resume++;
        if (stats.locked) throw new CodexAppServerError('thread already has an active writer');
        if (stats.queuedDuringResume) stats.native = true;
        return {};
      }
      if (method === 'thread/queue/add') {
        stats.queue++;
        return { queuedSubmission: { id: 'native' } };
      }
      if (method === 'thread/queue/list') return { data: stats.native ? [{ id: 'other' }] : [] };
      if (method === 'thread/read') return { thread: { id: stats.mismatch ? 'other' : thread.id,
        status: { type: stats.active ? 'active' : 'idle' } } };
      assert.equal(method, 'turn/start');
      stats.starts.push(params);
      if (stats.uncertain) throw new Error('lost receipt');
      return { turn: { id: 'web-turn' } };
    },
  };
  a['appServer'] = server as any;
  a['appServerState'] = 'ready';
  a['appServerResumedGeneration'] = 1;
  const summary = () => a['withQueue']({ ...thread, status: 'idle' } as AiSessionSummary);
  const flush = () => a['drainPendingWrites']();
  return { a, stats, catalog, emit, events, summary, flush };
}

test('only a paired explicit writable send can request release, never a guest or forged flag', async t => {
  await initE2e(randomUUID());
  const seen: boolean[] = [];
  t.mock.method(aiRegistry, 'send', async (_args: any, permitted = false) => {
    seen.push(permitted);
    return { ...thread, started: true };
  });
  const cmd = { type: 'cmd', id: 'test', to: 'local', op: 'ai.send', device: { id: 'one' },
    args: { ...send, allowIdleHandoff: true } } as Parameters<typeof handleOp>[0];
  for (const authenticatedDeviceId of [undefined, 'two', 'one']) {
    await handleOp(cmd, { mode: 'edit', authenticatedDeviceId } as any);
  }
  await assert.rejects(handleOp(cmd, { mode: 'plan', authenticatedDeviceId: 'one' } as any), { code: 'MODE_DENIED' });
  assert.deepEqual(seen, [false, false, true]);
});

test('reading only reports the owner, receipt parks one editable message, and the real writer starts once', async t => {
  const { a, stats, summary, emit, flush, events } = setup(t);
  assert.equal(summary().codexWriter, 'desktop');
  assert.equal(summary().canReleaseDesktop, true);
  assert.equal(stats.release, 0);
  const result = await a.send({ ...send, model: 'model-a', effort: 'high',
    attachments: [{ name: 'one.png', mime: 'image/png', dataBase64: 'YWJj' }] }, emit, true);
  assert(result.handoffPending && result.pendingId && result.queued && !result.started && !result.nativeQueued);
  assert.equal(summary().codexWriter, 'releasing');
  assert.equal(summary().waitingForWriter, true);
  assert.equal(stats.starts.length, 0);
  await assert.rejects(a.send(send, emit, true), { code: 'BUSY' });
  await flush();
  assert.equal(stats.release, 1);
  assert.equal(stats.queue, 0);
  assert.equal(stats.starts.length, 0);
  const item = a['queueItems'](thread.id)[0]!;
  await a.updateQueue({ ...thread, queueGroup: 'waiting', queueId: result.pendingId,
    queueVersion: item.queueVersion!, text: 'edited' });
  stats.locked = false;
  await Promise.all([flush(), flush()]);
  assert.equal(stats.starts.length, 1);
  const turn = stats.starts[0];
  assert.deepEqual([turn.input[0].text, turn.input[1].url, turn.model, turn.effort],
    ['edited', 'data:image/png;base64,YWJj', 'model-a', 'high']);
  assert.equal(summary().codexWriter, 'agent');
  assert.equal(summary().queued, 0);
  assert.deepEqual(events.map(event => event.kind), ['queue.enqueue', 'queue.dequeue']);
});

for (const mode of ['guest', 'queue', 'unlinked', 'held', 'approval', 'question', 'subagent', 'archived', 'refused']) {
  test('no transfer for ' + mode + ', original queue path is preserved', async t => {
    const { a, stats, emit, catalog } = setup(t);
    if (mode === 'unlinked') stats.owner = undefined;
    if (mode === 'held') stats.owner = 'held';
    if (mode === 'approval') a['waitingApproval'].add(thread.id);
    if (mode === 'question') a['inputs'].set('ask', { id: thread.id, request: { time: 1 } } as any);
    if (mode === 'subagent') catalog.threadSource = 'subagent';
    if (mode === 'archived') catalog.archived = true;
    if (mode === 'refused') stats.refuse = true;
    const result = mode === 'queue' ? await a.queue(send, emit) :
      mode === 'guest' ? await a.send(send, emit) : await a.send(send, emit, true);
    assert.equal(result.nativeQueued, true);
    assert.equal(stats.release, mode === 'refused' ? 1 : 0);
    assert.equal(stats.queue, 1);
    assert.equal(stats.starts.length, 0);
  });
}

test('new activity, a competing queue and a wrong thread never trigger a start, cancellation wins', async t => {
  const { a, stats, emit, flush, summary } = setup(t);
  const result = await a.send(send, emit, true);
  stats.locked = false;
  stats.owner = 'held';
  await flush();
  stats.owner = undefined;
  stats.native = true;
  await flush();
  assert.equal(stats.resume, 1);
  stats.native = false;
  stats.queuedDuringResume = true;
  await flush();
  assert.equal(stats.resume, 2);
  stats.native = stats.queuedDuringResume = false;
  stats.active = true;
  await flush();
  stats.active = false;
  stats.mismatch = true;
  await flush();
  stats.mismatch = false;
  assert.equal(summary().pendingId, result.pendingId);
  await a.cancelQueued({ ...thread, pendingId: result.pendingId! });
  await flush();
  assert.equal(summary().queued, 0);
  assert.equal(stats.starts.length, 0);
  assert.equal(stats.queue, 0);
});

test('ambiguous release keeps the draft on the caller, ambiguous turn/start is never replayed', async t => {
  const { a, stats, emit, flush, events } = setup(t);
  stats.releaseError = true;
  await assert.rejects(a.send(send, emit, true), { code: 'TIMEOUT' });
  assert.equal(a['queueItems'](thread.id).length, 0);
  assert.equal(events.length, 0);
  stats.releaseError = false;
  await a.send(send, emit, true);
  stats.locked = false;
  stats.uncertain = true;
  await flush();
  await flush();
  assert.equal(stats.starts.length, 1);
  assert.equal(stats.queue, 0);
  assert.equal(events.at(-1)?.kind, 'error');
  assert.equal(a['queueItems'](thread.id).length, 0);
});
