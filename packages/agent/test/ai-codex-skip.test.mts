// node --import tsx --test packages/agent/test/ai-codex-skip.test.mts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { CAPS, opNeedsWrite, type AiAnswerArgs } from '@aiomne/protocol';

const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'aio-skip-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.CODEX_HOME = path.join(home, '.codex');
process.env.AIOMNE_CODEX_DISABLE = process.env.AIOMNE_CODEX_APP_SERVER_DISABLE = '1';
assert.equal(os.homedir(), home);
const sessions = path.join(process.env.CODEX_HOME, 'sessions');
fs.mkdirSync(sessions, { recursive: true });
const { createCodexAdapter } = await import('../src/ai/codex.js');
const { DesktopApprovalBroker } = await import('../src/ai/codex-desktop-broker.js');
const { listenDesktopApprovals } = await import('../src/ai/codex-desktop-channel.js');
const { desktopApprovals } = await import('../src/ai/codex-desktop-link.js');
const { aiRegistry } = await import('../src/ai/index.js');
const { handleOp } = await import('../src/ops.js');
after(() => {
  aiRegistry.disposeAll();
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  assert.ok(path.basename(home).startsWith('aio-skip-'));
  fs.rmSync(home, { recursive: true, maxRetries: 4, retryDelay: 100 });
});

const direct = (threadId: string, id: number | string = 0) => ({
  method: 'item/tool/requestUserInput', id, receivedAt: Date.now(),
  params: { threadId, turnId: 'turn', itemId: 'call-input', questions: [
    { id: 'q1', question: 'Choice?', options: [{ label: 'Yes' }, { label: 'No' }] },
    { id: 'q2', question: 'Local notes?' },
  ] },
});
function skip(id: string, requestId: string, mode: AiAnswerArgs['mode'] = 'direct'): AiAnswerArgs {
  return { provider: 'codex', id, requestId, mode, skip: true, answers: [] };
}
function op(args: unknown, mode: 'edit' | 'plan' = 'edit') {
  return handleOp({ type: 'cmd', id: 'skip', to: 'agent', op: 'ai.answer', args }, {
    mode, logs: null as never, metrics: null as never, watchers: null as never, ptys: null as never,
  });
}
function writeTranscript(id: string, records: unknown[]) {
  const file = path.join(sessions, 'rollout-' + id + '.jsonl');
  const entries = [
    { type: 'session_meta', payload: { id, cwd: home } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
    ...records,
  ];
  fs.writeFileSync(file, entries.map(row => JSON.stringify({ timestamp: new Date().toISOString(), ...row })).join('\n') + '\n');
  return file;
}

test('an explicit writable skip resolves just the live RPC with an empty map, once', async () => {
  assert.equal(CAPS.aiSkipQuestion, 'ai.skipQuestion');
  assert.equal(opNeedsWrite('ai.answer'), true);
  const adapter = aiRegistry.getAdapter('codex') as ReturnType<typeof createCodexAdapter>;
  const id = randomUUID(), rpc = direct(id), sent: unknown[] = [];
  adapter['appServer'] = { ready: true, dispose() {}, getServerRequest: () => rpc,
    respond: (...args: unknown[]) => { sent.push(args); return true; } } as any;
  adapter['appServerState'] = 'ready';
  adapter['handleAppServerServerRequest'](rpc);
  const request = (await adapter.getSession(id)).pendingQuestions![0]!;
  assert.equal(request.canSkip, true);
  const args = skip(id, request.requestId);
  await assert.rejects(op(args, 'plan'), { code: 'MODE_DENIED' });
  await assert.rejects(op({ ...args, id: 'wrong' }), { code: 'NOT_FOUND' });
  for (const invalid of [{ skip: false }, { skip: undefined }, { skip: 'true' }, { answers: undefined },
    { answers: [{ questionId: 'q1', answer: 'Yes' }] }, { decision: 'allow' }, { provider: 'claude' }]) {
    await assert.rejects(op({ ...args, ...invalid }), { code: 'BAD_REQUEST' });
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(await op(args), { requestId: request.requestId, skipped: true, answered: false });
  await assert.rejects(op(args), { code: 'NOT_FOUND' });
  assert.deepEqual(sent, [[0, { answers: {} }]]);
});

test('asynchronous dismissal is durable, machine/session scoped and never sends a prompt or acquires a writer', async () => {
  const prompt = (item: string) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn',
    item: { type: 'AgentMessage', id: item, delivery: 'async', content: [{ type: 'Text', text: 'Pick' }],
      questions: [{ title: 'Choose', options: ['A', 'B'] }, { title: 'Notes' }] } } });
  for (const mode of ['steer', 'queue'] as const) {
    const id = randomUUID(), other = randomUUID();
    const file = writeTranscript(id, [prompt('first'), prompt('second')]);
    const before = fs.readFileSync(file);
    writeTranscript(other, [prompt('first')]);
    const a = createCodexAdapter();
    if (mode === 'steer') a['activeTurns'].set(id, 'turn');
    a['ensureAppServer'] = async () => assert.fail('unexpected helper');
    const args = skip(id, 'async:first', mode);
    const events: unknown[] = [];
    try {
      const detail = await a.getSession(id);
      assert.equal(detail.pendingQuestions?.[0]?.canSkip, true);
      await assert.rejects(a.answer({ ...args, mode: mode === 'steer' ? 'queue' : 'steer' }, () => {}));
      const reply = await a.answer(args, e => events.push(e));
      assert.deepEqual(reply, { requestId: args.requestId, skipped: true, answered: false });
      await assert.rejects(a.answer(args, () => {}), { code: 'NOT_FOUND' });
      assert.deepEqual(events.map((e: any) => [e.kind, e.text, e.control.pending]), [['user.input', undefined, false]]);
      assert.deepEqual(fs.readFileSync(file), before);
    } finally { a.dispose(); }
    const next = createCodexAdapter();
    try {
      assert.deepEqual((await next.getSession(id)).pendingQuestions?.map(q => q.requestId), ['async:second']);
      assert.equal((await next.getSession(other)).pendingQuestions?.[0]?.requestId, 'async:first');
    } finally { next.dispose(); }
  }
  const dir = path.join(home, '.aiomne', 'codex-skipped-questions');
  const markers = fs.readdirSync(dir);
  assert.equal(markers.length, 2);
  for (const file of markers) {
    assert.match(file, /^[a-f0-9]{64}$/);
    assert.equal(fs.statSync(path.join(dir, file)).size, 0);
  }
});

test('the linked desktop owns the response, even with approval wire ids, replay and matching history', async t => {
  const id = randomUUID(), rpc = direct(id);
  writeTranscript(id, [{ type: 'response_item', payload: { type: 'function_call', call_id: rpc.params.itemId,
    name: 'request_user_input', arguments: JSON.stringify({ questions: rpc.params.questions }) } }]);
  const sent: unknown[] = [];
  const broker = new DesktopApprovalBroker(async frame => {
    sent.push(frame);
    broker.server({ method: 'serverRequest/resolved', params: { threadId: id, requestId: frame.id } });
  });
  const listener = await listenDesktopApprovals(broker);
  t.after(listener.close);
  t.mock.method(desktopApprovals as any, 'enabled', () => true);
  const adapter = createCodexAdapter();
  t.after(() => adapter.dispose());
  const emit = () => {};
  const read = async () => {
    await desktopApprovals.refresh(true);
    return (await adapter.getSession(id)).pendingQuestions ?? [];
  };
  const observed = (await read())[0]!;
  assert.equal(observed.mode, 'desktop');
  assert.ok(!observed.canSkip);
  await assert.rejects(adapter.answer(skip(id, observed.requestId), emit));
  broker.server(rpc);
  broker.server({ method: 'item/commandExecution/requestApproval', id: '0',
    params: { threadId: id, turnId: 'turn', command: 'demo', itemId: 'approve' } });
  const prompts = await read();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.mode, 'direct');
  assert.equal(prompts[0]?.canSkip, true);
  const args = skip(id, prompts[0]!.requestId);
  await assert.rejects(adapter.answer(skip('other', args.requestId), emit));
  await assert.rejects(adapter.answer(skip(id, broker.list()[0]!.requestId), emit));
  await assert.rejects(broker.decide({ provider: 'codex', id, requestId: args.requestId, decision: 'allow' }));
  assert.equal(sent.length, 0);
  assert.deepEqual(await adapter.answer(args, emit), { requestId: args.requestId, answered: false, skipped: true });
  assert.deepEqual(await read(), []);
  assert.equal(broker.list().length, 1);
  assert.equal(broker.desktop({ id: 0, result: { answers: {} } }), false);
  assert.deepEqual(sent, [{ id: 0, result: { answers: {} } }]);
  broker.server(rpc);
  const replacement = (await read())[0]!;
  await assert.rejects(adapter.answer(args, emit));
  await adapter.answer({ ...skip(id, replacement.requestId), skip: false, answers: [
    { questionId: 'q1', answer: 'No' }, { questionId: 'q2', answer: 'Reply' },
  ] }, emit);
  assert.deepEqual(sent[1], { id: 0, result: { answers: { q1: { answers: ['No'] }, q2: { answers: ['Reply'] } } } });
  broker.server(rpc);
  const stale = (await read())[0]!;
  broker.server({ method: 'serverRequest/resolved', params: { threadId: id, requestId: 0 } });
  await assert.rejects(adapter.answer(skip(id, stale.requestId), emit));
  assert.equal(sent.length, 2);
});

test('a desktop write alone is insufficient; wrong-thread, stale, and unconfirmed receipts never succeed', async () => {
  const id = randomUUID(), sent: unknown[] = [];
  const broker = new DesktopApprovalBroker(async frame => { sent.push(frame); }, undefined, 40);
  const resolve = (threadId: string, requestId: string | number) =>
    broker.server({ method: 'serverRequest/resolved', params: { threadId, requestId } });
  const args = () => skip(id, broker.questions()[0]!.request.requestId);
  broker.server(direct(id));
  const first = args();
  const reply = broker.answer(first);
  resolve('other', 0);
  resolve(id, '0');
  assert.equal(broker.questions()[0]?.request.canSkip, false);
  await assert.rejects(broker.answer(first), { code: 'NOT_FOUND' });
  await assert.rejects(reply, { code: 'TIMEOUT' });
  await assert.rejects(broker.answer(first), { code: 'NOT_FOUND' });
  assert.equal(broker.desktop({ id: 0, result: { answers: {} } }), true);
  broker.server(direct(id));
  const superseded = broker.answer(args());
  broker.server(direct(id));
  await assert.rejects(superseded, { code: 'NOT_FOUND' });
  const latest = broker.answer(args());
  resolve(id, 0);
  assert.equal((await latest).skipped, true);
  assert.equal(sent.length, 3);
});
