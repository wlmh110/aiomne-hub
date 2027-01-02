// node --import tsx --test packages/agent/test/ai-codex-native-send.test.mts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { AiEvent } from '@aiomne/protocol';
import type { CodexAppServer } from '../src/ai/codex-appserver.js';

// No real Codex profile, desktop bridge or CLI participates in these tests.
process.env.CODEX_HOME = path.join(os.tmpdir(), 'aiomne-native-send-' + randomUUID());
process.env.AIOMNE_CODEX_DISABLE = '1';
const { createCodexAdapter } = await import('../src/ai/codex.js');
const { CodexAppServerError } = await import('../src/ai/codex-appserver.js');
const id = 'original-thread';
const send = { provider: 'codex', id, text: 'new message' };
const emit = (_event: AiEvent) => {};

type Input = { type: string; text?: string; url?: string };
type Request = { threadId: string; input?: Input[]; model?: string; effort?: string };

function setup(t: TestContext) {
  const adapter = createCodexAdapter();
  t.after(() => adapter.dispose());
  const rows: Array<{ id: string; input: Input[] }> = [];
  const older = () => rows.push({ id: 'old', input: [{ type: 'text', text: 'older message' }] });
  const starts: Request[] = [];
  const adds: Request[] = [];
  const resumes: string[] = [];
  const actions: string[] = [];
  const state = {
    conflicts: 0,
    conflictMessage: 'thread already has an active writer',
    timeoutAt: 0,
    failureAt: 0,
    lastInterrupted: false,
    startLost: false,
    queueFull: false,
    wrongReceipt: false,
    startPriorOnResume: false,
    beforeList: async () => {},
  };
  const ref = { id, file: path.join(process.env.CODEX_HOME!, id + '.jsonl'), updatedAt: 1,
    catalog: { id, threadSource: 'user', archived: false, open: false, headless: false, pinned: false,
      updatedAt: 1, createdAt: 1, activityAt: 1, lastTurnStatus: 'completed' as const } };
  adapter['discover'] = async () => [ref];
  adapter['confirmUserMessage'] = async () => true;
  // The native index includes entries from other clients even when this
  // adapter has never viewed, submitted to, or resumed the conversation.
  adapter['nativeQueueCount'] = thread => thread === id ? rows.length : 0;
  adapter['appServer'] = {
    ready: true, generation: 1, dispose() {},
    async request(method: string, params: Request) {
      const threadId = params.threadId;
      if (['thread/resume', 'turn/start', 'thread/queue/add'].includes(method)) actions.push(method);
      if (method === 'thread/queue/list') {
        if (threadId === id) await state.beforeList();
        return { data: threadId === id ? rows.slice() : [] };
      }
      if (method === 'thread/queue/add') {
        assert.equal(threadId, id);
        adds.push(params);
        if (state.queueFull) throw new CodexAppServerError('queue cannot contain more than 100 submissions', { method, code: -32600 });
        if (state.wrongReceipt) return { queuedSubmission: { id: 'foreign', clientUserMessageId: 'other' } };
        const queuedSubmission = { id: 'web-' + adds.length, input: params.input! };
        rows.push(queuedSubmission);
        return { queuedSubmission };
      }
      if (method === 'thread/turns/list') return { data: [{ id: 'prev', status: state.lastInterrupted ? 'interrupted' : 'completed' }] };
      if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
      if (method === 'thread/queue/start') {
        actions.push(method);
        assert.deepEqual(params, { threadId: id, queuedSubmissionId: rows[0]?.id });
        if (state.startLost) throw new CodexAppServerError('lost start', { method, timeout: true });
        rows.shift();
        return { turn: { id: 'continued' } };
      }
      if (method === 'thread/resume') {
        resumes.push(threadId);
        if (resumes.length === state.failureAt) throw new CodexAppServerError('connection lost', { method });
        if (threadId === id && resumes.length === state.timeoutAt) {
          // A previous diagnostic may still mention the writer on timeout.
          throw new CodexAppServerError('resume timed out (thread already has an active writer)', { timeout: true, method });
        }
        if (threadId === id && state.conflicts > 0) {
          state.conflicts--;
          throw new CodexAppServerError(state.conflictMessage, { method, code: -32600 });
        }
        if (threadId === id && state.startPriorOnResume) {
          // A competing submission appeared and was consumed after the
          // initial empty-queue check, before the resume response arrived.
          adapter['handleAppServerNotification']('turn/started', {
            threadId, turn: { id: 'prior-turn', status: 'inProgress' },
          });
        }
      } else if (method === 'turn/start') {
        starts.push(params);
        return { turn: { id: 'new-' + threadId, status: 'inProgress' } };
      } else assert.equal(method, 'thread/read');
      const type = adapter['activeTurns'].has(threadId) ? 'active' : 'idle';
      return { thread: { id: threadId, status: { type } } };
    },
  } as unknown as CodexAppServer;
  adapter['appServerState'] = 'ready';
  adapter['appServerResumedGeneration'] = 1;
  const flush = () => adapter['drainPendingWrites']();
  const submit = (op: 'send' | 'queue', args = send) =>
    op === 'send' ? adapter.send(args, emit, true) : adapter.queue(args, emit);
  return { adapter, rows, starts, adds, resumes, actions, state, flush, ref, older, submit };
}

test('an unavailable queue index falls back to a single native head lookup and refuses an unverified order', async t => {
  const { adapter, state, submit, older, actions } = setup(t);
  adapter['nativeQueueCount'] = (_id, unknown = 0) => unknown;
  state.beforeList = async () => { throw new CodexAppServerError('timeout', { timeout: true }); };
  await assert.rejects(submit('send'), { code: 'BUSY' });
  assert.deepEqual(actions, []);
  state.beforeList = async () => {};
  older();
  assert((await submit('send')).nativeQueued);
  assert.deepEqual(actions, ['thread/resume', 'thread/queue/add']);
});

test('a failed retry after confirmed contention is not passed to a CLI or a different queue', async t => {
  const { adapter, state, actions } = setup(t);
  state.failureAt = 2;
  state.conflicts = 1;
  adapter['requireCli'] = () => { assert.fail('ambiguous retry must not invoke CLI'); };
  await assert.rejects(adapter.send(send, emit), { code: 'INTERNAL' });
  assert.deepEqual(actions, ['thread/resume', 'thread/resume']);
});

for (const op of ['send', 'queue'] as const) {
  test(op + ' never treats a different thread’s writer conflict as a delivery path', async t => {
    const { state, actions, submit, adapter } = setup(t);
    state.conflicts = 1;
    state.conflictMessage = 'thread other-thread already has an active writer';
    await assert.rejects(submit(op), { code: 'BUSY' });
    assert.deepEqual(actions, ['thread/resume']);
    assert.deepEqual(adapter['queueItems'](id), []);
  });
}

for (const failure of ['queueFull', 'wrongReceipt'] as const) {
  test(failure + ' never creates a second queue entry, fallback or false delivery receipt', async t => {
    const { adapter, state, actions, older } = setup(t);
    state[failure] = true;
    older();
    await assert.rejects(adapter.send(send, emit), { code: failure === 'queueFull' ? 'BUSY' : 'TIMEOUT' });
    assert.deepEqual(actions, ['thread/resume', 'thread/queue/add']);
    assert.equal(adapter['pendingWrites'].size + adapter['nativeQueues'].size, 0);
  });
}

test('continuation requires the same paused native head before and after ownership and never replays a lost result', async t => {
  const { adapter, state, actions, rows, older } = setup(t);
  older();
  adapter['rememberRpcQueue'](id, rows as any);
  const head = adapter['queueItems'](id)[0]!;
  const resume = () => adapter.resumeCodexQueue(id, head.id!, head.queueVersion!, emit);
  await assert.rejects(resume(), { code: 'BUSY' });
  assert.deepEqual(actions, []);
  state.lastInterrupted = true;
  let checks = 0;
  state.beforeList = async () => { if (++checks === 2) rows[0]!.input[0]!.text = 'edited'; };
  await assert.rejects(resume(), { code: 'BUSY' });
  assert.deepEqual(actions, ['thread/resume']);
  rows[0]!.input[0]!.text = 'older message';
  state.startLost = true;
  await assert.rejects(resume(), { code: 'TIMEOUT' });
  assert.deepEqual(actions, ['thread/resume', 'thread/queue/start']);
  assert.equal(rows.length, 1);
});

test('a paused native queue releases the idle writer even with a waiting per-message override', async t => {
  const { adapter, state, actions, older, flush } = setup(t);
  older();
  state.lastInterrupted = true;
  const result = await adapter.send({ ...send, model: 'test-model' }, emit);
  assert(result.pendingId && adapter['appServerResumed'].has(id));
  await adapter['releaseWriter'](adapter['appServer']!, id);
  assert(!adapter['appServerResumed'].has(id));
  await flush();
  assert.deepEqual(actions, ['thread/resume']);
  assert.equal(adapter['queueItems'](id).at(-1)?.model, 'test-model');
});

test('continuing a paused queue requires edit access and the paired encrypted device, and accepts no message or mode override', async t => {
  const { initE2e } = await import('../src/e2e.js');
  const { aiRegistry } = await import('../src/ai/index.js');
  const { handleOp } = await import('../src/ops.js');
  await initE2e(randomUUID());
  const { adapter, actions, state, older, rows } = setup(t);
  t.mock.method(aiRegistry, 'getAdapter', () => adapter);
  state.lastInterrupted = true;
  older();
  adapter['rememberRpcQueue'](id, rows as any);
  const row = adapter['queueItems'](id)[0]!;
  const args = { id, queueId: row.id!, queueVersion: row.queueVersion! };
  const call = (mode: string, device?: string, extra = {}) => handleOp({
    type: 'cmd', id: 'resume-test', to: 'local', op: 'ai.resumeCodexQueue',
    device: { id: 'paired' }, args: { ...args, ...extra },
  } as any, { mode, authenticatedDeviceId: device } as any);
  for (const [mode, device] of [['plan', 'paired'], ['edit', 'other'], ['edit']] as const) {
    await assert.rejects(call(mode, device), { code: 'MODE_DENIED' });
  }
  await assert.rejects(call('edit', 'paired', { text: 'foreign' }), { code: 'BAD_REQUEST' });
  assert.deepEqual(actions, []);
  assert.deepEqual(await call('edit', 'paired'), { id, turnId: 'continued' });
  assert.deepEqual(actions, ['thread/resume', 'thread/queue/start']);
  await assert.rejects(call('edit', 'paired'), { code: 'BUSY' });
  assert.equal(rows.length, 0);
});

for (const op of ['send', 'queue'] as const) {
  test(op + ' first resumes the original thread but stays behind another client’s submission', async t => {
    const { older, rows, actions, submit } = setup(t);
    older();
    const message = { ...send, attachments: [{ name: 'test.png', mime: 'image/png', dataBase64: 'YWJj' }] };
    const result = await submit(op, message);
    assert(result.queued && result.nativeQueued && !result.pendingId);
    assert.deepEqual(actions, ['thread/resume', 'thread/queue/add']);
    assert.deepEqual(rows.map(row => row.input[0]?.text), ['older message', send.text]);
    assert.equal(rows[1]?.input[1]?.url, 'data:image/png;base64,YWJj');
  });

  test(op + ' starts directly after a briefly held idle conversation is released', async t => {
    const { submit, state, actions, starts } = setup(t);
    state.conflicts = 1;
    const result = await submit(op);
    assert('started' in result ? result.started : result.dispatched);
    assert(!result.queued && !result.pendingId);
    assert.equal(result.activeTurnId, 'new-' + id);
    assert.deepEqual(actions, ['thread/resume', 'thread/resume', 'turn/start']);
    assert.equal(starts[0]?.input?.[0]?.text, send.text);
  });

  for (const reason of ['open turn', 'existing queue']) {
    test(op + ' tries a busy original writer just once with ' + reason, async t => {
      const { adapter, ref, state, actions, older, submit } = setup(t);
      state.conflicts = Infinity;
      if (reason === 'existing queue') older();
      else (await adapter['stateFor'](ref)).openTurn = true;
      const result = await submit(op);
      assert(result.queued && result.nativeQueued && !result.pendingId);
      assert.deepEqual(actions, ['thread/resume', 'thread/queue/add']);
    });
  }
}

test('a persistently held idle conversation retries briefly and queues exactly once', { timeout: 4_000 }, async t => {
  const { adapter, state, actions, resumes, rows } = setup(t);
  state.conflicts = Infinity;
  const result = await adapter.send(send, emit, true);
  assert(result.queued && result.nativeQueued && !result.started && !result.pendingId);
  assert(resumes.length > 1 && resumes.length <= 4, 'only bounded attempts on a confirmed conflict');
  assert.deepEqual(actions, [...resumes.map(() => 'thread/resume'), 'thread/queue/add']);
  assert.deepEqual(rows.map(row => row.input[0]?.text), [send.text]);
});

for (const attempt of [1, 2]) {
  test('a timeout on resume attempt ' + attempt + ' never triggers another resume, start or enqueue', async t => {
    const { adapter, state, actions } = setup(t);
    state.conflicts = attempt - 1;
    state.timeoutAt = attempt;
    await assert.rejects(adapter.send(send, emit, true), { code: 'TIMEOUT' });
    assert.deepEqual(actions, Array(attempt).fill('thread/resume'));
    assert.deepEqual(adapter['queueItems'](id), []);
  });
}

test('an older turn starting during resume cannot be reported as the new send', async t => {
  const { adapter, starts, resumes, state } = setup(t);
  state.startPriorOnResume = true;
  const result = await adapter.send(send, emit, true);
  assert.equal(result.started, false);
  assert.equal(result.queued, true);
  assert.deepEqual(resumes, [id]);
  assert.deepEqual(starts, []);
  assert.equal(adapter['activeTurns'].get(id), 'prior-turn');
  assert.deepEqual(adapter['queueItems'](id).map(row => row.text), [send.text]);
});

test('a model override waits for the external queue and reaches the next direct turn intact', async t => {
  const { adapter, rows, starts, adds, flush, older } = setup(t);
  older();
  const choice = { model: 'chosen-model', effort: 'high' };
  const result = await adapter.send({ ...send, ...choice }, emit, true);
  assert(result.queued && result.pendingId && !result.started && !result.nativeQueued);
  await flush();
  assert.equal(starts.length, 0);
  assert.equal(adds.length, 0);
  const held = adapter['queueItems'](id).find(row => row.id === result.pendingId);
  assert.deepEqual([held?.text, held?.model, held?.effort], [send.text, choice.model, choice.effort]);
  rows.length = 0;
  await flush();
  await flush();
  assert.deepEqual(starts.map(req => [req.input?.[0]?.text, req.model, req.effort]),
    [[send.text, choice.model, choice.effort]]);
  assert.deepEqual(adds, []);
  assert.deepEqual(adapter['queueItems'](id), []);
});

for (const op of ['send', 'queue'] as const) {
  test(op + ' waits for its own background poll while other conversations remain writable', async t => {
    const { adapter, rows, starts, adds, state, flush, submit, ref } = setup(t);
    state.conflicts = Infinity;
    const desktop = await adapter['stateFor'](ref);
    desktop.openTurn = true;
    const first = await adapter.queue({ ...send, text: 'previous' }, emit);
    assert(first.nativeQueued);
    desktop.openTurn = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reading = false;
    state.beforeList = async () => { reading = true; await gate; };
    const poll = flush();
    await nextTick();
    assert(reading, 'the background read must already be in flight');
    const request = submit(op);
    let settled = false;
    void request.then(() => { settled = true; }, () => { settled = true; });
    const other = adapter.send({ ...send, id: 'independent' }, emit, true);
    try {
      assert.equal((await Promise.race([other, nextTick().then(() => undefined)]))?.started, true);
      assert.equal(settled, false, 'a read in progress is not a running turn or a send refusal');
      assert.equal(adds.length, 1);
      if (op === 'send') {
        // The pending message was consumed while the queue read was in flight.
        rows.length = 0;
        state.conflicts = 0;
      }
    } finally {
      release();
      await poll;
    }
    const result = await request;
    assert.deepEqual(starts.map(req => req.threadId), op === 'send' ? ['independent', id] : ['independent']);
    assert.deepEqual(adds.map(req => req.input?.[0]?.text), op === 'send' ? ['previous'] : ['previous', send.text]);
    if (op === 'send') assert('started' in result && result.started);
    else assert(result.queued && result.nativeQueued);
  });
}
