// Pure mock frames. No Codex process, desktop files or sockets.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DesktopApprovalBroker } from '../src/ai/codex-desktop-broker.js';
import type { AiApproveArgs, AiPendingApproval } from '@aiomne/protocol';

type Wire = string | number;
type Reply = { id: Wire; result: Record<string, unknown> };
const method = 'item/commandExecution/requestApproval';

function command(id: Wire, extra: Record<string, unknown> = {}) {
  return { id, method, params: { threadId: 'thread', turnId: 'turn', itemId: 'cmd', cwd: '/test',
    command: 'echo test', reason: 'test', startedAtMs: 1000, ...extra } };
}

function args(row: AiPendingApproval, extra: Partial<AiApproveArgs> = {}): AiApproveArgs {
  return { provider: 'codex', id: row.id, requestId: row.requestId, decision: 'deny', ...extra };
}

function fixture(write?: () => Promise<void>) {
  const sent: Reply[] = [];
  const broker = new DesktopApprovalBroker(async reply => {
    sent.push(reply);
    await write?.();
  });
  return { broker, sent };
}

test('desktop approval exposes a detached view and replies once on the original typed wire ID', async () => {
  const { broker, sent } = fixture();
  broker.server(command(0));
  broker.server(command('0', { threadId: 'different' }));
  const [one, two] = broker.list();
  assert.equal(one?.source, 'desktop');
  assert.equal(one?.kind, 'command');
  assert.equal(one?.time, 1000);
  assert.equal(one?.command, 'echo test');
  assert.equal(one?.cwd, '/test');
  assert.equal(one?.itemId, 'cmd');
  assert.equal(one?.turnId, 'turn');
  assert.match(one!.requestId, /^desktop:[a-f0-9-]{36}$/);
  assert.notEqual(one?.requestId, two?.requestId);
  one!.command = 'different';
  assert.equal(broker.list()[0]?.command, 'echo test');
  for (const extra of [{ id: 'different' }, { requestId: '0' }, { provider: 'dsh' }]) {
    await assert.rejects(broker.decide(args(one!, extra)), { code: 'NOT_FOUND' });
  }
  assert.deepEqual(sent, []);
  const result = await broker.decide(args(one!));
  assert.equal(result.requestId, one!.requestId);
  assert.equal(result.answered, true);
  await assert.rejects(broker.decide(args(one!)), { code: 'NOT_FOUND' });
  assert.deepEqual(broker.list(), [two]);
  await broker.decide(args(two!, { decision: 'allow', scope: 'session' }));
  assert.deepEqual(sent, [
    { id: 0, result: { decision: 'decline' } },
    { id: '0', result: { decision: 'acceptForSession' } },
  ]);
});

test('desktop wins a race first, and new wire ID owners invalidate all old UI handles', async () => {
  const { broker, sent } = fixture();
  broker.server(command(0));
  const first = broker.list()[0]!;
  assert.equal(broker.desktop({ id: 0, method: 'thread/list', params: {} }), true);
  broker.server({ id: 0, result: { data: [] } });
  assert.deepEqual(broker.list(), [first]);
  assert.equal(broker.desktop({ id: 0, result: { decision: 'accept' } }), true);
  broker.server(command(0));
  const second = broker.list()[0]!;
  assert.notEqual(second.requestId, first.requestId);
  await assert.rejects(broker.decide(args(first)), { code: 'NOT_FOUND' });
  assert.equal(broker.desktop({ id: 0, error: { code: -1 } }), true);
  await assert.rejects(broker.decide(args(second)), { code: 'NOT_FOUND' });
  assert.deepEqual(sent, []);
});

test('a completed web response suppresses exactly one late desktop response and no requests', async () => {
  const { broker, sent } = fixture();
  broker.server(command(1));
  await broker.decide(args(broker.list()[0]!));
  broker.server({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 1 } });
  assert.equal(broker.desktop({ id: 1, method: 'thread/read', params: {} }), true);
  assert.equal(broker.desktop({ id: 1 }), true);
  assert.equal(broker.desktop({ id: '1', result: { decision: 'accept' } }), true);
  assert.equal(broker.desktop({ id: 1, result: { decision: 'accept' } }), false);
  assert.equal(broker.desktop({ id: 1, result: { decision: 'accept' } }), true);
  assert.equal(sent.length, 1);
});

test('late receipts expire and do not suppress unrelated desktop traffic', async t => {
  const { broker } = fixture();
  const now = Date.now();
  broker.server(command(1));
  await broker.decide(args(broker.list()[0]!));
  t.mock.method(Date, 'now', () => now + 120_000);
  assert.equal(broker.desktop({ id: 1, result: { decision: 'decline' } }), true);
});

test('desktop-only choices and native forms are visible without exposing verification data', async () => {
  const { broker, sent } = fixture();
  for (const message of [
    command(9, { availableDecisions: ['cancel', { applyNetworkPolicyAmendment: {} }] }),
    { id: 9, method: 'mcpServer/elicitation/request', params: { threadId: 'thread', serverName: 'native',
      mode: 'openai/userVerification', challenge: 'sensitive', description: 'sensitive' } },
  ]) {
    broker.server(message);
    const [row] = broker.list();
    assert.equal(row?.canRespond, false);
    assert.doesNotMatch(JSON.stringify(row), /sensitive/);
    await assert.rejects(broker.decide(args(row!)), { code: 'BAD_REQUEST' });
    assert.equal(broker.desktop({ id: 9, result: {} }), true);
    assert.deepEqual(broker.list(), []);
  }
  assert.equal(sent.length, 0);
});

test('unknown messages always remain with the desktop', async () => {
  const { broker, sent } = fixture();
  for (const message of [
    { id: 9, method: 'item/tool/requestUserInput', params: { threadId: 't' } },
    { id: 9, method: 'mcpServer/elicitation/request', params: { threadId: 't' } },
    { id: 9, method: 'future/requestApproval', params: { threadId: 't' } },
    command(9, { kind: 'futureOperation' }),
    command(9, { threadId: ' ' }),
    command(9, { conversationId: 'mismatch' }),
    { method, params: { threadId: 't' } },
    { id: 9, method, params: null },
  ]) {
    broker.server(message);
    assert.deepEqual(broker.list(), []);
    assert.equal(broker.desktop({ id: 9, result: {} }), true);
  }
  broker.server(command(9));
  await broker.decide(args(broker.list()[0]!));
  broker.server({ id: 9, method: 'item/tool/call', params: { threadId: 'thread' } });
  assert.equal(broker.desktop({ id: 9, result: { output: 'tool' } }), true);
  assert.equal(sent.length, 1);
});

test('human review and permissions always use the original approved details and only supported scopes', async () => {
  const { broker, sent } = fixture();
  broker.server(command(2, { kind: 'humanCommand', availableDecisions: ['accept', 'acceptForSession', 'decline'] }));
  const manual = broker.list()[0]!;
  assert.equal(manual.canAllowSession, false);
  for (const extra of [{ decision: 'allow', scope: 'session' }, { decision: 'unknown' }, { scope: 'permanent' }]) {
    await assert.rejects(broker.decide(args(manual, extra as Partial<AiApproveArgs>)), { code: 'BAD_REQUEST' });
  }
  const source = { threadId: 'thread', permissions: { fileSystem: null, network: { enabled: true } } };
  broker.server({ id: 'permissions', method: 'item/permissions/requestApproval', params: source });
  const permissions = broker.list()[1]!;
  assert.match(permissions.details!, /true/);
  source.permissions.network.enabled = false;
  assert.deepEqual(sent, []);
  await broker.decide(args(manual, { decision: 'allow' }));
  await broker.decide(args(permissions, { decision: 'allow' }));
  assert.deepEqual(sent, [
    { id: 2, result: { decision: 'accept' } },
    { id: 'permissions', result: { permissions: { network: { enabled: true } }, scope: 'turn' } },
  ]);
});

test('completed turns and closed threads release only their matching pending requests', async () => {
  const { broker, sent } = fixture();
  broker.server(command(5));
  broker.server(command(6, { turnId: 'later' }));
  broker.server({ id: 7, method: 'execCommandApproval', params: {
    conversationId: 'other-thread', callId: 'call', command: ['echo', 'old'],
  } });
  const [first, later, other] = broker.list();
  assert.equal(other?.kind, 'exec-command');
  assert.equal(other?.itemId, 'call');
  assert.equal(other?.command, 'echo old');
  broker.server({ method: 'serverRequest/resolved', params: { threadId: 'wrong', requestId: 5 } });
  broker.server({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'inProgress' } } });
  assert.equal(broker.list().length, 3);
  broker.server({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'failed' } } });
  assert.deepEqual(broker.list(), [later, other]);
  await assert.rejects(broker.decide(args(first!)), { code: 'NOT_FOUND' });
  broker.server({ method: 'thread/closed', params: { threadId: 'thread' } });
  assert.deepEqual(broker.list(), [other]);
  broker.server({ method: 'serverRequest/resolved', params: { threadId: 'other-thread', requestId: 7 } });
  assert.deepEqual(broker.list(), []);
  assert.deepEqual(sent, []);
});

test('a concurrent Web double tap is claimed before awaiting write, and a failed write never resends itself', async () => {
  let fail!: () => void;
  const deferred = new Promise<void>((_, reject) => { fail = () => reject(new Error('mock disconnect')); });
  const { broker, sent } = fixture(() => deferred);
  broker.server(command(0));
  const approval = broker.list()[0]!;
  const deciding = broker.decide(args(approval));
  assert.deepEqual(broker.list(), []);
  await assert.rejects(broker.decide(args(approval)), { code: 'NOT_FOUND' });
  fail();
  await assert.rejects(deciding, { code: 'INTERNAL' });
  assert.equal(sent.length, 1);
  assert.deepEqual(broker.list(), [approval]);
  assert.equal(broker.desktop({ id: 0, result: { decision: 'accept' } }), true);
  assert.deepEqual(broker.list(), []);
});

test('a late write or clear cannot revive a withdrawn approval or suppress the next wire owner', async () => {
  let complete!: () => void;
  const deferred = new Promise<void>(resolve => { complete = resolve; });
  const { broker, sent } = fixture(() => deferred);
  broker.server(command(7));
  const first = broker.list()[0]!;
  const deciding = broker.decide(args(first));
  assert.equal(broker.desktop({ id: 7, result: { decision: 'accept' } }), false);
  broker.clear();
  broker.server(command(7));
  const second = broker.list()[0]!;
  complete();
  await deciding;
  assert.deepEqual(broker.list(), [second]);
  assert.equal(broker.desktop({ id: 7, result: {} }), true);
  assert.deepEqual(sent, [{ id: 7, result: { decision: 'decline' } }]);
  await assert.rejects(broker.decide(args(first)), { code: 'NOT_FOUND' });
});

function settingsFixture(timeout = 500) {
  const requests: { id: string; method: string; params: Record<string, unknown> }[] = [];
  const answers: Reply[] = [];
  const broker = new DesktopApprovalBroker(async row => { answers.push(row); }, async request => { requests.push(request); }, timeout);
  const status = (threadId: string, type: string, ...activeFlags: string[]) =>
    broker.server({ method: 'thread/status/changed', params: { threadId, status: { type, activeFlags } } });
  const change = (threadId: string, approvalsReviewer = 'user') =>
    broker.server({ method: 'thread/settings/updated', params: { threadId, threadSettings: {
      approvalPolicy: 'on-request', approvalsReviewer, sandboxPolicy: { type: 'readOnly' }, model: 'ignored',
    } } });
  return { broker, answers, requests, status, change };
}

function idleFixture(timeout = 500) {
  const f = settingsFixture(timeout);
  f.status('thread', 'idle');
  const ticket = f.broker.threads()[0]?.releaseTicket;
  assert(ticket);
  const attempt = () => f.broker.releaseIdle('thread', ticket);
  const reply = (result: object) => {
    const request = f.requests.at(-1)!;
    assert.equal(f.broker.server({ id: request.id, result }), false);
  };
  const read = () => reply({ thread: { id: 'thread', status: { type: 'idle' } } });
  return { ...f, attempt, reply, read, ticket };
}

test('only explicitly idle writers without outstanding operations or questions advertise release', async () => {
  for (const trigger of [
    (b: DesktopApprovalBroker) => b.server(command(7)),
    (b: DesktopApprovalBroker) => b.server({ id: 2, method: 'item/tool/requestUserInput', params: {
      threadId: 'thread', turnId: 'turn', itemId: 'i', questions: [{ id: 'q', header: 'Choice', question: 'Continue?' }],
    } }),
    (b: DesktopApprovalBroker) => b.server({ id: 3, method: 'future/requestApproval', params: { threadId: 'thread' } }),
    (b: DesktopApprovalBroker) => b.server({ method: 'turn/started', params: { threadId: 'thread', turnId: 'turn' } }),
    (b: DesktopApprovalBroker) => b.desktop({ id: 4, method: 'turn/start', params: { threadId: 'thread' } }),
    (b: DesktopApprovalBroker) => b.desktop({ id: 5, method: 'thread/resume', params: { path: 'unknown' } }),
  ]) {
    const { broker, requests, attempt } = idleFixture();
    trigger(broker);
    assert.equal(broker.threads()[0]?.releaseTicket, undefined);
    assert.equal(await attempt(), false);
    assert.deepEqual(requests, []);
  }
  const { broker, status, attempt } = idleFixture();
  for (const flag of ['waitingOnApproval', 'waitingOnUserInput']) {
    status('thread', 'active', flag);
    assert.equal(broker.threads()[0]?.releaseTicket, undefined);
  }
  status('thread', 'idle');
  assert.equal(await attempt(), false, 'a new idle period does not accept a stale ticket');
});

test('idle handoff checks fresh thread, status, queue and positive unsubscribe receipt in order', async () => {
  const { broker, requests, attempt, read, reply } = idleFixture();
  const pending = attempt();
  assert.equal(await attempt(), false);
  await assert.rejects(broker.updateModel('thread', 'model'), { code: 'BUSY' });
  read();
  await Promise.resolve();
  reply({ data: [], nextCursor: null });
  await Promise.resolve();
  assert.deepEqual(requests.map(({ method, params }) => ({ method, params })), [
    { method: 'thread/read', params: { threadId: 'thread', includeTurns: false } },
    { method: 'thread/queue/list', params: { threadId: 'thread', limit: 1 } },
    { method: 'thread/unsubscribe', params: { threadId: 'thread' } },
  ]);
  assert.equal(new Set(requests.map(r => r.id)).size, 3);
  broker.server({ method: 'thread/closed', params: { threadId: 'thread' } });
  reply({ status: 'unsubscribed' });
  assert.equal(await pending, true);
  assert.deepEqual(broker.threads(), []);
});

test('missing, malformed or stale private replies do not permit delivery', async () => {
  for (const thread of [{ id: 'other', status: { type: 'idle' } }, { id: 'thread' },
    { id: 'thread', status: { type: 'idle', activeFlags: ['waitingOnApproval'] } },
    { id: 'thread', status: { type: 'active' } }, { id: 'thread', status: { type: 'notLoaded' } }]) {
    const { attempt, requests, reply } = idleFixture();
    const pending = attempt();
    reply({ thread });
    assert.equal(await pending, false);
    assert.equal(requests.length, 1);
  }
  for (const queue of [{ data: [{ id: 'pending' }] }, { data: [], nextCursor: 'next' }, { items: [] }]) {
    const { attempt, requests, read, reply } = idleFixture();
    const pending = attempt();
    read();
    await Promise.resolve();
    reply(queue);
    assert.equal(await pending, false);
    assert.equal(requests.length, 2);
  }
  for (const receipt of [{ status: 'notLoaded' }, { status: 'notSubscribed' }, {}]) {
    const { attempt, read, reply } = idleFixture();
    const pending = attempt();
    read();
    await Promise.resolve();
    reply({ data: [] });
    await Promise.resolve();
    reply(receipt);
    assert.equal(await pending, false);
  }
});

test('intervening activity or a desktop reload invalidates an idle handoff even if idle again', async () => {
  for (const event of ['turn', 'reload', 'queue', 'approval', 'status']) {
    const { attempt, read, reply, broker, requests, status } = idleFixture();
    const pending = attempt();
    read();
    await Promise.resolve();
    reply({ data: [] });
    if (event === 'turn') broker.server({ method: 'turn/started', params: { threadId: 'thread', turnId: 't' } });
    if (event === 'reload') broker.desktop({ id: 'r', method: 'thread/resume', params: { threadId: 'thread' } });
    if (event === 'queue') broker.server({ method: 'thread/queue/changed', params: { threadId: 'thread' } });
    if (event === 'approval') broker.server(command(1));
    if (event === 'status') status('thread', 'active');
    status('thread', 'idle');
    assert.equal(await pending, false);
    assert.equal(requests.length, 2);
  }
});

test('an unsubscribe write alone, a late ACK or a new desktop subscription never implies release', async () => {
  for (const event of ['timeout', 'disconnect', 'reload']) {
    const { attempt, read, reply, broker } = idleFixture(50);
    const pending = attempt();
    read();
    await Promise.resolve();
    reply({ data: [] });
    await Promise.resolve();
    if (event === 'disconnect') broker.clear(true);
    if (event === 'reload') {
      broker.desktop({ id: 'load', method: 'thread/resume', params: { threadId: 'thread' } });
      broker.server({ id: 'load', result: { thread: { id: 'thread', status: { type: 'idle' } } } });
      assert.equal(await pending, false);
    } else await assert.rejects(pending, { code: event === 'timeout' ? 'TIMEOUT' : 'BUSY' });
    reply({ status: 'unsubscribed' });
    if (event === 'reload') assert.equal(broker.threads().length, 1);
  }
});

test('desktop interrupts require a live matching turn, an ACK and its terminal notification', async () => {
  const { broker, requests, status } = settingsFixture();
  const turn = (method: string, threadId: string, id: string, status: string) =>
    broker.server({ method, params: { threadId, turn: { id, status } } });
  status('thread', 'active');
  assert.equal(await broker.interrupt('thread', 'a'), 'notActive');
  turn('turn/started', 'thread', 'a', 'inProgress');
  assert.equal(await broker.interrupt('thread', 'b'), 'notActive');
  assert.equal(await broker.interrupt('wrong', 'a'), 'notActive');
  assert.equal(requests.length, 0);
  const result = broker.interrupt('thread', 'a');
  const req = requests[0]!;
  assert.equal(req.method, 'turn/interrupt');
  assert.deepEqual(req.params, { threadId: 'thread', turnId: 'a' });
  assert.equal(broker.server({ id: req.id, result: {} }), false);
  turn('turn/completed', 'wrong', 'a', 'interrupted');
  turn('turn/completed', 'thread', 'b', 'interrupted');
  turn('turn/completed', 'thread', 'a', 'inProgress');
  await assert.rejects(broker.interrupt('thread', 'a'), { code: 'BUSY' });
  turn('turn/started', 'thread', 'b', 'inProgress');
  turn('turn/completed', 'thread', 'a', 'interrupted');
  assert.equal(await result, 'interrupted');
  assert.equal(await broker.interrupt('thread', 'a'), 'notActive');
  assert.equal(broker.threads()[0]!.activeTurnId, 'b');
  const next = broker.interrupt('thread', 'b');
  turn('turn/completed', 'thread', 'b', 'completed');
  assert.equal(broker.server({ id: requests[1]!.id, result: {} }), false);
  assert.equal(await next, 'completed');
  assert.equal(await broker.interrupt('thread', 'b'), 'notActive');
  assert.equal(requests.length, 2);
});

test('an ACK without turn/completed times out, private replies never reach the desktop', async () => {
  const { broker, requests } = settingsFixture(20);
  broker.server({ method: 'turn/started', params: { threadId: 'thread', turnId: 'a' } });
  const pending = broker.interrupt('thread', 'a');
  assert.equal(broker.server({ id: requests[0]!.id, result: {} }), false);
  await assert.rejects(pending, { code: 'TIMEOUT' });
  assert.equal(broker.threads()[0]!.activeTurnId, 'a');
  const rejected = broker.interrupt('thread', 'a');
  assert.equal(broker.server({ id: requests[1]!.id, error: { code: -1 } }), false);
  await assert.rejects(rejected, { code: 'BUSY' });
  const disconnected = broker.interrupt('thread', 'a');
  broker.clear(true);
  await assert.rejects(disconnected, { code: 'BUSY' });
  assert.equal(broker.server({ id: requests[2]!.id, result: {} }), false);
  assert.equal(await broker.interrupt('thread', 'a'), 'notActive');
});

test('only a matching loaded thread can receive a settings change, and desktop replies remain untouched', async () => {
  const { broker, requests } = settingsFixture();
  const result = { thread: { id: 'thread', status: { type: 'idle' } }, approvalPolicy: 'never',
    approvalsReviewer: 'user', sandbox: { type: 'dangerFullAccess' }, model: 'private' };
  broker.desktop({ id: 1, method: 'thread/read', params: { threadId: 'thread' } });
  assert.equal(broker.server({ id: 1, result }), true);
  broker.desktop({ id: 2, method: 'thread/resume', params: { threadId: 'wrong' } });
  assert.equal(broker.server({ id: 2, result }), true);
  assert.deepEqual(broker.threads(), []);
  await assert.rejects(broker.updateSettings('thread', 'full', {}), { code: 'NOT_FOUND' });
  broker.desktop({ id: 'start', method: 'thread/start', params: {} });
  assert.equal(broker.server({ id: 'start', result }), true);
  const [row] = broker.threads();
  assert.equal(row?.settings.approvalPolicy, 'never');
  assert.equal(row?.settings.sandboxMode, 'danger-full-access');
  assert.doesNotMatch(JSON.stringify(row), /private/);
  await assert.rejects(broker.updateSettings('thread', 'thread/start' as 'manual', {}), { code: 'BAD_REQUEST' });
  broker.desktop({ id: 'release', method: 'thread/unsubscribe', params: { threadId: 'thread' } });
  assert.deepEqual(broker.threads(), []);
  await assert.rejects(broker.updateSettings('thread', 'auto', {}), { code: 'NOT_FOUND' });
  assert.deepEqual(requests, []);
});

test('waiting flag is a read-only status with no synthetic request or decision', async () => {
  const { broker, answers, status } = settingsFixture();
  status('thread', 'active', 'waitingOnApproval');
  status('other', 'active', 'waitingOnUserInput');
  status('unknown', 'idle', 'waitingOnApproval');
  assert.deepEqual(broker.waitingIds(), ['thread']);
  assert.deepEqual(broker.list(), []);
  status('thread', 'active');
  assert.deepEqual(broker.waitingIds(), []);
  status('thread', 'active', 'waitingOnApproval');
  status('other', 'active', 'waitingOnApproval');
  broker.server({ method: 'turn/completed', params: { threadId: 'thread', turn: { status: 'completed' } } });
  assert.deepEqual(broker.waitingIds(), ['other']);
  status('other', 'notLoaded');
  assert.deepEqual(broker.waitingIds(), []);
  assert.equal(broker.threads().some(row => row.id === 'other'), false);
  status('thread', 'active', 'waitingOnApproval');
  broker.server({ method: 'thread/closed', params: { threadId: 'thread' } });
  assert.deepEqual(broker.waitingIds(), []);
  assert.deepEqual(answers, []);
});

test('desktop settings require both acknowledgment and fresh matching feedback on the target thread in either order', async () => {
  const { broker, requests, answers, change } = settingsFixture();
  broker.server(command('cmd'));
  const [approval] = broker.list();
  change('thread');
  const updated = broker.updateSettings('thread', 'auto', { sandboxMode: 'danger-full-access' });
  const first = requests[0]!;
  assert.equal(first.method, 'thread/settings/update');
  // The observed read-only state wins over a stale caller hint.
  assert.deepEqual(first.params, { threadId: 'thread', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' });
  assert.equal(broker.server({ id: 'foreign', result: {} }), true);
  assert.equal(broker.server({ id: first.id, result: {} }), false);
  change('wrong', 'auto_review');
  await assert.rejects(broker.updateSettings('thread', 'auto', {}), { code: 'BUSY' });
  change('thread', 'auto_review');
  const settings = await updated;
  assert.equal(settings.approvalsReviewer, 'auto_review');
  const reverted = broker.updateSettings('thread', 'manual', settings);
  change('thread');
  const second = requests[1]!;
  assert.notEqual(first.id, second.id);
  assert.equal(broker.server({ id: second.id, result: {} }), false);
  assert.equal((await reverted).approvalsReviewer, 'user');
  assert.deepEqual(broker.list(), [approval]);
  assert.deepEqual(answers, []);
});

test('an unchanged stale snapshot or unrelated settings event cannot confirm an update, and late replies are isolated', async () => {
  const { broker, requests, change } = settingsFixture(40);
  change('thread');
  const unconfirmed = broker.updateSettings('thread', 'manual', {});
  broker.server({ id: requests[0]!.id, result: {} });
  change('wrong', 'user');
  await assert.rejects(unconfirmed, { code: 'TIMEOUT' });
  const noAck = broker.updateSettings('thread', 'auto', {});
  change('thread', 'auto_review');
  await assert.rejects(noAck, { code: 'TIMEOUT' });
  assert.equal(broker.server({ id: requests[1]!.id, result: {} }), false);
  assert.equal(requests.length, 2);
});

test('a desktop model change sends only model fields, shares the settings lock and preserves pending approvals', async () => {
  const { broker, requests, answers, change } = settingsFixture();
  change('thread');
  broker.server(command('approval'));
  const approvals = broker.list(), before = broker.threads()[0]!.settings;
  const changed = broker.updateModel('thread', 'custom/model:1', 'high');
  const request = requests[0]!;
  assert.equal(request.method, 'thread/settings/update');
  assert.deepEqual(request.params, { threadId: 'thread', model: 'custom/model:1', effort: 'high' });
  assert.equal(broker.server({ id: request.id, result: {} }), false);
  const notify = (threadId: string, threadSettings: object) => broker.server({
    method: 'thread/settings/updated', params: { threadId, threadSettings },
  });
  notify('wrong', { model: 'custom/model:1', effort: 'high' });
  notify('thread', { approvalPolicy: 'on-request' });
  await assert.rejects(broker.updateSettings('thread', 'full', {}), { code: 'BUSY' });
  notify('thread', { model: 'custom/model:1', effort: 'high', private: 'not exported' });
  assert.deepEqual(await changed, { model: 'custom/model:1', effort: 'high' });
  const second = broker.updateModel('thread', 'other');
  assert.deepEqual(requests[1]!.params, { threadId: 'thread', model: 'other' });
  notify('thread', { model: 'other', effort: 'medium' });
  await assert.rejects(broker.updateModel('thread', 'different'), { code: 'BUSY' });
  assert.equal(broker.server({ id: requests[1]!.id, result: {} }), false);
  assert.deepEqual(await second, { model: 'other', effort: 'medium' });
  assert.deepEqual(broker.threads()[0]!.settings, before);
  assert.deepEqual(broker.list(), approvals);
  assert.deepEqual(answers, []);
  assert.equal(requests.length, 2);
});

test('desktop model validation rejects arbitrary fields, malformed requests and unsupported effort without sending', async () => {
  const { broker, change, requests } = settingsFixture();
  change('thread');
  for (const value of ['', ' ', 'bad name', '--config', 'a'.repeat(129), { approvalPolicy: 'never' }, ['x'], 4]) {
    await assert.rejects(broker.updateModel('thread', value as string), { code: 'BAD_REQUEST' });
  }
  for (const value of ['', 'future', 'high ', { sandboxPolicy: { type: 'dangerFullAccess' } }, null]) {
    await assert.rejects(broker.updateModel('thread', 'model', value as string), { code: 'BAD_REQUEST' });
  }
  await assert.rejects(broker.updateModel('unknown', 'model'), { code: 'NOT_FOUND' });
  assert.equal(requests.length, 0);
});

test('desktop model updates require fresh target feedback and an ACK, never retry mismatches or disconnects', async () => {
  const { broker, change, requests } = settingsFixture(50);
  change('thread');
  const notify = (model: string, effort?: string) => broker.server({ method: 'thread/settings/updated',
    params: { threadId: 'thread', threadSettings: { model, effort } } });
  const stale = broker.updateModel('thread', 'ignored');
  broker.server({ id: requests.at(-1)!.id, result: {} });
  await assert.rejects(stale, { code: 'TIMEOUT' });
  const noAck = broker.updateModel('thread', 'model');
  notify('model');
  await assert.rejects(noAck, { code: 'TIMEOUT' });
  assert.equal(broker.server({ id: requests.at(-1)!.id, result: {} }), false);
  for (const [model, effort] of [['different', 'high'], ['model', 'low'], ['model']] as const) {
    const denied = broker.updateModel('thread', 'model', 'high');
    notify(model, effort);
    broker.server({ id: requests.at(-1)!.id, result: {} });
    await assert.rejects(denied, { code: 'MODE_DENIED' });
  }
  const failed = broker.updateModel('thread', 'model');
  notify('model');
  assert.equal(broker.server({ id: requests.at(-1)!.id, error: { message: 'private' } }), false);
  await assert.rejects(failed, { code: 'BUSY' });
  const disconnected = broker.updateModel('thread', 'model');
  broker.clear();
  await assert.rejects(disconnected, { code: 'BUSY' });
  assert.equal(requests.length, 7);
});

test('native failure, simultaneous desktop changes and disconnects never become success or auto retries', async () => {
  const { broker, requests, change } = settingsFixture();
  change('thread');
  const rejected = broker.updateSettings('thread', 'auto', {});
  change('thread', 'auto_review');
  assert.equal(broker.server({ id: requests[0]!.id, error: { code: -1, message: 'private' } }), false);
  await assert.rejects(rejected, { code: 'BUSY' });
  const race = broker.updateSettings('thread', 'manual', {});
  assert.equal(broker.desktop({ method: 'thread/settings/update', id: 'desk', params: { threadId: 'thread' } }), true);
  await assert.rejects(race, { code: 'BUSY' });
  await assert.rejects(broker.updateSettings('thread', 'never', {}), { code: 'BUSY' });
  assert.equal(broker.server({ id: 'desk', result: {} }), true);
  assert.equal(broker.server({ id: requests[1]!.id, result: {} }), false);
  const disconnected = broker.updateSettings('thread', 'never', {});
  broker.clear();
  await assert.rejects(disconnected, { code: 'BUSY' });
  assert.equal(requests.length, 3);
  assert.deepEqual(broker.threads(), []);
});

test('native policy overrides are reflected even when they differ from the requested preset', async () => {
  const { broker, requests, change } = settingsFixture();
  change('thread', 'auto_review');
  const updated = broker.updateSettings('thread', 'full', {});
  const request = requests[0]!;
  assert.deepEqual(request.params, { threadId: 'thread', approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
  change('thread', 'user');
  assert.equal(broker.server({ id: request.id, result: {} }), false);
  await assert.rejects(updated, { code: 'MODE_DENIED' });
  assert.equal(broker.threads()[0]?.settings.approvalsReviewer, 'user');
  assert.equal(requests.length, 1);
});

test('closing a thread cancels its own pending update, and delayed acknowledgments cannot reacquire it', async () => {
  const { broker, requests, change } = settingsFixture();
  change('thread');
  const update = broker.updateSettings('thread', 'auto', {});
  broker.server({ method: 'thread/closed', params: { threadId: 'thread' } });
  await assert.rejects(update, { code: 'BUSY' });
  change('thread', 'auto_review');
  assert.equal(broker.server({ id: requests[0]!.id, result: {} }), false);
  await assert.rejects(broker.updateSettings('thread', 'full', {}), { code: 'NOT_FOUND' });
  assert.equal(requests.length, 1);
  assert.deepEqual(broker.threads(), []);
});

test('resolved approval cards never reappear as stale status-only notices', async () => {
  const { broker, status, answers } = settingsFixture();
  for (const source of ['web', 'desktop', 'resolved']) {
    status('thread', 'active', 'waitingOnApproval');
    assert.deepEqual(broker.waitingIds(), ['thread']);
    broker.server(command(8));
    assert.equal(broker.list().length, 1);
    assert.deepEqual(broker.waitingIds(), []);
    if (source === 'web') await broker.decide(args(broker.list()[0]!));
    if (source === 'desktop') broker.desktop({ id: 8, result: { decision: 'decline' } });
    if (source === 'resolved') broker.server({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 8 } });
    assert.deepEqual(broker.list(), []);
    assert.deepEqual(broker.waitingIds(), []);
  }
  assert.equal(answers.length, 1);
});

test('status-only native request clears only for the matching typed request ID and thread', () => {
  const { broker, status } = settingsFixture();
  broker.server({ id: 3, method: 'future/requestApproval', params: { threadId: 'thread', form: 'private' } });
  status('thread', 'active', 'waitingOnApproval');
  broker.server(command(6));
  assert.deepEqual(broker.waitingIds(), []);
  broker.desktop({ id: 6, result: { decision: 'decline' } });
  const resolve = (threadId: string, requestId: Wire) =>
    broker.server({ method: 'serverRequest/resolved', params: { threadId, requestId } });
  resolve('other', 3);
  resolve('thread', '3');
  resolve('thread', 6);
  assert.deepEqual(broker.waitingIds(), ['thread']);
  resolve('thread', 3);
  assert.deepEqual(broker.waitingIds(), []);
});
