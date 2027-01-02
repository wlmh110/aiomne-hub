// Run explicitly with node --import tsx packages/agent/test/ai-codex-shared-queue.test.mts --offline
// Two real Codex app-servers, a read-only observer, a fresh home and a loopback Responses API mock.
// Pause the desktop and recovered turns to test steering on each side of the writer handoff.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';
import type { AiEvent, AiSessionDetail } from '@aiomne/protocol';
import { offlineHome } from './fixtures/ai-test-home.mjs';

assert(offlineHome && process.env.CODEX_HOME === path.join(offlineHome, '.codex'), 'Pass --offline to isolate the Codex home');
// Keep attachment staging files inside the test's cleanup boundary.
process.env.TMPDIR = process.env.TMP = process.env.TEMP = offlineHome;
for (const key of Object.keys(process.env)) {
  if (/OPENAI|AUTH|TOKEN|API_KEY|PASSWORD|^CODEX_(?!HOME$)/i.test(key)) delete process.env[key];
}
const { CodexAppServer } = await import('../src/ai/codex-appserver.js');
const { createCodexAdapter } = await import('../src/ai/codex.js');
const adapter = createCodexAdapter();
const observer = createCodexAdapter();
await adapter.ensureCapabilities();
const cli = adapter.cli();
assert(cli, 'Codex CLI required');
const turnEnds: string[] = [];
const desktop = new CodexAppServer({
  cli,
  cwd: offlineHome,
  onNotification(method, params) {
    if (method === 'turn/completed') turnEnds.push(String((params.turn as { status?: string }).status));
  },
});

// Distinct one-pixel PNGs let us check bytes and ordering at the model boundary.
const red = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const blue = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC';
const green = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC';
const imageMessages = [
  { text: 'with image', attachments: [{ name: 'red.png', mime: 'image/png', dataBase64: red }] },
  { text: '', attachments: [{ name: 'blue.png', mime: 'image/png', dataBase64: blue }] },
];
function checkQueue({ queue, summary }: AiSessionDetail, ids: string[], consumed = 0) {
  const expected = [['while busy', 0], ['from desktop', 0], ['with image', 1], ['', 1]];
  assert.equal(summary.nativeQueued, ids.length - consumed);
  assert.equal(summary.queued, ids.length - consumed);
  assert.deepEqual(queue.map((item) => item.id), ids.slice(consumed));
  assert.deepEqual(queue.map((item) => [item.text, item.images ?? 0]), expected.slice(consumed));
  assert(!JSON.stringify(queue).includes('base64,'), 'queue details expose counts without copying image data');
}
async function checkSidebar(client: typeof adapter, id: string, expected: number) {
  const summary = (await client.listSessions()).find((session) => session.id === id);
  assert(summary);
  assert.equal(summary.nativeQueued ?? 0, expected);
  assert.equal(summary.queued, expected);
}
type ModelMessage = { role?: string; content?: { type: string; text?: string; image_url?: string }[] };
const received: { text: string[]; images: string[] }[] = [];
const modelArrivals: number[] = [];
let requests = 0;
let pausedReply: { at: number; wait: Promise<void> } | undefined;
function pauseReply(at = requests + 1) {
  let release!: () => void;
  pausedReply = { at, wait: new Promise<void>((resolve) => { release = resolve; }) };
  return release;
}
let release = pauseReply();
const mock = http.createServer(async (req, res) => {
  if (req.url !== '/v1/responses') return void res.writeHead(404).end();
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  const body = req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw;
  const { input } = JSON.parse(body.toString()) as { input: ModelMessage[] };
  // Requests may include the entire conversation. Only count the newest user input.
  const parts = input.filter((item) => item.role === 'user').at(-1)?.content ?? [];
  const images = parts.filter((part) => part.type === 'input_image').map((part) => part.image_url ?? '');
  if (images.length) received.push({ text: parts.filter((p) => p.type === 'input_text').map((p) => p.text ?? ''), images });
  const id = 'resp_' + ++requests;
  modelArrivals.push(performance.now());
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type: string, payload: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
  send('response.created', { response: { id } });
  if (pausedReply?.at === requests) await pausedReply.wait;
  send('response.output_item.done', {
    output_index: 0,
    item: { type: 'message', id: 'msg_' + id, role: 'assistant', content: [{ type: 'output_text', text: id }], status: 'completed', phase: 'final_answer' },
  });
  send('response.completed', { response: { id, status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
  res.end();
});

async function waitUntil(done: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 30_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}, requests=${requests}, turns=${turnEnds}`);
    await delay(100);
  }
}

function userInputs(events: AiEvent[]) {
  return events.filter((event) => event.kind === 'message.user').map((event) => [event.turn, event.text]);
}

try {
  await new Promise<void>((resolve, reject) => {
    mock.once('error', reject);
    mock.listen(0, '127.0.0.1', resolve);
  });
  const address = mock.address();
  assert(address && typeof address === 'object');
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), `
model = "gpt-5"
model_provider = "loopback"
[model_providers.loopback]
name = "Test"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
`);
  const init = await desktop.start();
  assert.equal(fs.realpathSync.native(init.codexHome!), fs.realpathSync.native(process.env.CODEX_HOME));
  const started = await desktop.request<{ thread: { id: string }; modelProvider: string }>(
    'thread/start', { cwd: offlineHome, approvalPolicy: 'never', sandbox: 'read-only' },
  );
  assert.equal(started.modelProvider, 'loopback');
  const id = started.thread.id;
  const { turn } = await desktop.request<{ turn: { id: string } }>('turn/start', {
    threadId: id, input: [{ type: 'text', text: 'initial', text_elements: [] }],
  });
  assert(turn.id);
  await waitUntil(() => requests === 1, 'first local model request');
  const busy = await adapter.send({ provider: 'codex', id, text: 'while busy' }, () => {});
  assert(busy.nativeQueued && !busy.started && !busy.pendingId);
  // The desktop appends its own submission while the agent is tracking an
  // earlier one. Its position must survive merging with later agent writes.
  assert.equal((await adapter.getSession(id)).summary.queued, 1);
  const external = await desktop.request<{ queuedSubmission: { id: string } }>('thread/queue/add', {
    threadId: id, clientUserMessageId: randomUUID(), input: [{ type: 'text', text: 'from desktop', text_elements: [] }],
  });
  for (const message of imageMessages) {
    const result = await adapter.queue({ provider: 'codex', id, ...message }, () => {});
    assert(result.queued && result.nativeQueued && !result.dispatched && !result.pendingId);
  }
  type Submission = { id: string; input: { type: string; text?: string; url?: string }[] };
  const nativeQueue = async () =>
    (await desktop.request<{ data: Submission[] }>('thread/queue/list', { threadId: id })).data;
  const pending = await nativeQueue();
  assert.equal(pending.length, 4);
  assert.equal(pending[1]?.id, external.queuedSubmission.id);
  const ids = pending.map((item) => item.id);
  await assert.rejects(adapter.setCodexApproval({ provider: 'codex', id, mode: 'manual' }), { code: 'BUSY' });
  assert.deepEqual((await nativeQueue()).map(item => item.id), ids);
  assert.equal(requests, 1);
  console.log('PASS a settings edit cannot acquire a busy desktop writer or dispatch its queue');

  // A separate cold start where the sidebar loads before any conversation.
  const sidebar = createCodexAdapter();
  try {
    await checkSidebar(sidebar, id, 4);
    checkQueue(await sidebar.getSession(id, { limit: 1 }), ids);
  } finally {
    sidebar.dispose();
  }

  // Opening a session is the first adapter call after an agent restart.
  // There is no prior describe(), send() or listSessions() to warm the helper.
  checkQueue(await observer.getSession(id, { tail: true }), ids);
  await checkSidebar(observer, id, 4);
  assert.equal(requests, 1);
  console.log('PASS a cold observer sees the whole persisted queue on its first session read');
  // The sidebar also needs to count desktop submissions before reopening the thread.
  await checkSidebar(adapter, id, 4);
  const running = await adapter.getSession(id);
  checkQueue(running, ids);
  assert.equal(running.summary.steerTarget, 'desktop');
  assert.equal(running.summary.activeTurnId, turn.id);
  const queued = running.queue[0];
  assert(queued?.id && !queued.canSteer);
  console.log('PASS agent and desktop submissions have the same IDs and order on both clients');

  // The owner is paused. Add a caption to the image-only entry without
  // uploading it again, move it past another client's item, then undo both.
  const image = pending[3]!;
  assert.equal(image.input[0]?.url, 'data:image/png;base64,' + blue);
  const handle = (queue: AiSessionDetail['queue']) => {
    const row = queue.find(item => item.id === image.id);
    assert(row?.queueGroup === 'native' && row.queueVersion && row.canEditText !== false);
    assert.equal(row.images, 1);
    assert(!JSON.stringify(queue).includes('base64,'));
    return { provider: 'codex', id, queueGroup: row.queueGroup, queueId: image.id, queueVersion: row.queueVersion };
  };
  const original = handle(running.queue);
  const caption = 'temporary blue caption';
  const edited = await adapter.updateQueue({ ...original, text: caption });
  const afterEdit = handle(edited.queue);
  assert.notEqual(afterEdit.queueVersion, original.queueVersion);
  assert.equal(edited.queue[3]?.text, caption);
  await assert.rejects(adapter.updateQueue({ ...original, move: 'top' }), { code: 'BUSY' });
  const captioned = { ...image, input: [{ type: 'text', text: caption, text_elements: [] }, ...image.input] };
  assert.deepEqual(await nativeQueue(), [...pending.slice(0, 3), captioned]);
  const moved = await adapter.updateQueue({ ...afterEdit, move: 'top' });
  const afterMove = handle(moved.queue);
  assert.notEqual(afterMove.queueVersion, afterEdit.queueVersion);
  await assert.rejects(adapter.updateQueue({ ...afterEdit, text: 'stale edit' }), { code: 'BUSY' });
  assert.deepEqual(await nativeQueue(), [captioned, ...pending.slice(0, 3)]);
  const observed = await observer.getSession(id, { tail: true });
  assert.deepEqual(observed.queue.map(item => item.id), [image.id, ...ids.slice(0, 3)]);
  assert.equal(observed.queue[0]?.text, caption);
  assert.deepEqual(handle(observed.queue), afterMove);

  const restored = await adapter.updateQueue({ ...afterMove, move: 'bottom' });
  const cleared = await adapter.updateQueue({ ...handle(restored.queue), text: '' });
  assert.deepEqual(cleared.queue.map(item => item.id), ids);
  assert.deepEqual(await nativeQueue(), pending);
  checkQueue(await observer.getSession(id), ids);
  checkQueue(await adapter.getSession(id), ids);
  assert.equal(requests, 1);
  console.log('PASS both clients saw the caption and order changes, stale writes failed and original image bytes survived');

  // Even a correct turn ID does not grant the other app-server access to the
  // active turn. A rejected steer must neither enqueue nor replay the input.
  const rejectedEvents: string[] = [];
  for (const input of [{ text: 'foreign steer' }, { text: queued.text, queueId: queued.id }]) {
    await assert.rejects(
      adapter.steer({ provider: 'codex', id, ...input, expectedTurnId: turn.id }, (event) => rejectedEvents.push(event.kind)),
      { code: 'BUSY', message: /桌面端|排队/ },
    );
    assert.deepEqual(await nativeQueue(), pending);
  }
  assert.deepEqual(rejectedEvents, []);
  assert.equal(requests, 1);
  const steered = await desktop.request<{ turnId: string }>('turn/steer', {
    threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'desktop steer', text_elements: [] }],
  });
  assert.equal(steered.turnId, turn.id);
  assert.deepEqual(await nativeQueue(), pending);
  const busyEndAt = performance.now();
  release();
  // The second model call handles the steer. Hold the first queued turn
  // open to catch stale entries even before the agent's next background poll.
  release = pauseReply(3);
  await waitUntil(() => requests === 3, 'the first queued turn starts');
  console.log('TIMING busy owner, allow final response and one steer to first queued model input (ms):',
    Math.round(modelArrivals[2]! - busyEndAt));
  assert.deepEqual((await nativeQueue()).map((item) => item.id), ids.slice(1));
  await checkSidebar(adapter, id, 3);
  checkQueue(await adapter.getSession(id, { limit: 1 }), ids, 1);
  checkQueue(await observer.getSession(id, { tail: true }), ids, 1);
  console.log('PASS both clients remove only the consumed entry while the next turn runs');
  release();
  release = pauseReply(5);
  await waitUntil(() => requests === 5, 'only the image-only item is left');
  assert.deepEqual((await nativeQueue()).map((item) => item.id), ids.slice(3));
  await checkSidebar(observer, id, 1);
  checkQueue(await adapter.getSession(id, { tail: true, limit: 1 }), ids, 3);
  checkQueue(await observer.getSession(id, { offset: 1, limit: 1 }), ids, 3);
  console.log('PASS the last image-only item stays visible on both recent and older history pages');
  release();
  await waitUntil(() => turnEnds.length >= 5, 'busy writer picks up the text and image turns');
  assert.deepEqual(received, [
    { text: ['with image'], images: ['data:image/png;base64,' + red] },
    { text: [], images: ['data:image/png;base64,' + blue] },
  ]);
  console.log('PASS queued image with text and image-only submissions reached the model in order with their original bytes');
  const sentAt = performance.now();
  const idle = await adapter.queue({ provider: 'codex', id, text: 'while idle' }, () => {});
  const savedAt = performance.now();
  assert(idle.nativeQueued && !idle.dispatched && !idle.pendingId);
  await waitUntil(() => turnEnds.length >= 6, 'idle writer picks up queued turn');
  console.log('TIMING idle owner, queue call to native receipt, receipt to model input (ms):',
    Math.round(savedAt - sentAt), Math.round(modelArrivals[6]! - savedAt));
  const empty = async () => (await adapter.getSession(id)).summary.queued === 0;
  await waitUntil(empty, 'queue tracker catches up');
  assert.deepEqual(await nativeQueue(), []);
  for (const client of [adapter, observer]) {
    const cleared = await client.getSession(id, { tail: true });
    assert.deepEqual(cleared.queue, []);
    assert.equal(cleared.summary.queued, 0);
    assert.equal(cleared.summary.nativeQueued ?? 0, 0);
    await checkSidebar(client, id, 0);
  }
  console.log('PASS the drained queue clears on both the sending and observing clients');
  const detail = await adapter.getSession(id);
  const messages = userInputs(detail.events);
  assert.deepEqual(messages, [
    [1, 'initial'], [1, 'desktop steer'], [2, 'while busy'], [3, 'from desktop'],
    [4, 'with image\n[image]'], [5, '[image]'], [6, 'while idle'],
  ]);
  assert.deepEqual(detail.events.filter((event) => event.kind === 'message.user' && event.control?.images)
    .map((event) => [event.turn, event.control?.images]), [[4, 1], [5, 1]]);
  assert.equal(detail.summary.queued, 0);
  assert.equal(requests, 7); // Two requests on the steered turn, one for each queued turn.
  assert.deepEqual(turnEnds, Array(6).fill('completed'));
  assert(desktop.ready);
  console.log('PASS only the owner steered the running turn and the original queue stayed intact');
  console.log('PASS busy and idle writers picked up each submission exactly once in the original conversation');

  // Simulate the owner exiting before its next poll. The agent should only
  // resume the thread, leaving Codex to consume the persisted submission.
  release = pauseReply();
  const events: AiEvent[] = [];
  const emit = (event: AiEvent) => { events.push(event); };
  const last = await adapter.send({ provider: 'codex', id, text: 'owner left' }, emit);
  assert(last.nativeQueued);
  desktop.dispose();
  await waitUntil(() => requests === 8 && events.some((event) => event.kind === 'turn.start'), 'agent takes over the queued turn');
  const expectedTurnId = events.find((event) => event.kind === 'turn.start')?.control?.turnId;
  assert(typeof expectedTurnId === 'string' && expectedTurnId);
  const input = { provider: 'codex', id, text: 'agent steer' } as const;
  // Promote the saved entry using only its handle and text. The client does
  // not upload the image again when choosing to steer the running turn.
  const { queueId, activeTurnId } = await adapter.queue({
    ...input, attachments: [{ name: 'green.png', mime: 'image/png', dataBase64: green }],
  }, emit);
  assert(queueId && activeTurnId === expectedTurnId);
  const owned = await adapter.getSession(id);
  assert.equal(owned.summary.steerTarget, 'agent');
  assert.equal(owned.summary.activeTurnId, expectedTurnId);
  assert(owned.queue.some((item) => item.id === queueId && item.canSteer && item.images === 1));
  await assert.rejects(adapter.steer({ ...input, queueId, expectedTurnId: turn.id }, emit), { code: 'BUSY' });
  assert((await adapter.getSession(id)).queue.some((item) => item.id === queueId && item.images === 1));
  const local = await adapter.steer({ ...input, queueId, expectedTurnId }, emit);
  assert(local.steered && local.turnId === expectedTurnId);
  assert.deepEqual(events.filter((event) => event.control?.queueId === queueId)
    .map((event) => [event.kind, event.control?.images]), [['queue.enqueue', 1], ['queue.dequeue', 1], ['steer', 1]]);
  assert(!(await adapter.getSession(id)).queue.some((item) => item.id === queueId));
  await assert.rejects(adapter.steer({ ...input, queueId, expectedTurnId }, emit), { code: 'NOT_FOUND' });
  release();
  await waitUntil(() => events.some((event) => event.kind === 'turn.end'), 'resumed thread completes the queued turn');
  await waitUntil(empty, 'recovered queue drains');
  const recovered = await adapter.getSession(id);
  assert.deepEqual(userInputs(recovered.events), [...messages, [7, 'owner left'], [7, 'agent steer\n[image]']]);
  assert.deepEqual(received.slice(2), [{ text: ['agent steer'], images: ['data:image/png;base64,' + green] }]);
  assert.equal(events.filter((event) => event.kind === 'turn.start').length, 1);
  assert.equal(requests, 9);
  console.log('PASS the agent recovered the shared queue and promoted a local image to a steer exactly once');

  // Keep a separate turn on the same helper while a fresh desktop reopens
  // the original conversation. A process-wide idle timeout cannot pass.
  const helper = adapter['appServer'];
  assert(helper);
  let ownerClosed = false;
  const nextDesktop = new CodexAppServer({ cli, cwd: offlineHome, onClose: () => { ownerClosed = true; } });
  release = pauseReply();
  try {
    const concurrent = await adapter.create({ provider: 'codex', cwd: offlineHome, text: 'keep working' }, () => {});
    assert(concurrent.started);
    await waitUntil(() => requests === 10, 'independent turn starts');
    await nextDesktop.start();
    await waitUntil(() => !adapter['appServerResumed'].has(id), 'the inactive writer is released');
    const resumed = await nextDesktop.request<{ thread: { id: string } }>('thread/resume', { threadId: id, excludeTurns: true });
    assert.equal(resumed.thread.id, id);
    assert.equal(adapter['appServer'], helper);
    assert(adapter['activeTurns'].has(concurrent.id));
    release();
    await waitUntil(() => !adapter['activeTurns'].has(concurrent.id), 'independent turn finishes normally');
    assert.equal(requests, 10);
    console.log('PASS desktop resumed the finished writer while another agent turn kept running');

    // Observe the real writer conflict on the wire. The test controls only
    // its own isolated owner and never fabricates an error or a resume reply.
    await waitUntil(() => !adapter['nativeQueues'].has(id), 'the previous native receipt has been reconciled');
    const originalRequest = helper.request;
    const request = originalRequest.bind(helper);
    const calls: string[] = [];
    let conflicts = 0;
    helper.request = async <T,>(method: string, params?: unknown, timeout?: number): Promise<T> => {
      const sameThread = (params as { threadId?: string } | undefined)?.threadId === id;
      if (sameThread && ['thread/resume', 'thread/queue/add', 'turn/start', 'turn/steer'].includes(method)) {
        calls.push(method);
      }
      try {
        return await request<T>(method, params, timeout);
      } catch (error) {
        if (sameThread && method === 'thread/resume' && error instanceof Error && /already has an active writer/i.test(error.message)) {
          conflicts++;
          nextDesktop.dispose();
          await waitUntil(() => ownerClosed, 'the original test owner exits');
        }
        throw error;
      }
    };
    release = pauseReply();
    try {
      const live: AiEvent[] = [];
      const sink = (event: AiEvent) => { live.push(event); };
      const sent = await adapter.send({ provider: 'codex', id, text: 'direct retry' }, sink, true);
      assert.equal(conflicts, 1);
      assert.equal(sent.id, id);
      assert(sent.started && sent.activeTurnId && !sent.queued && !sent.pendingId && !sent.nativeQueued);
      assert.deepEqual(calls, ['thread/resume', 'thread/resume', 'turn/start']);
      await waitUntil(() => requests === 11, 'directly resumed turn starts');
      const detail = await adapter.getSession(id);
      assert.equal(detail.summary.steerTarget, 'agent');
      assert.equal(detail.summary.activeTurnId, sent.activeTurnId);
      assert.deepEqual(detail.queue, []);
      const follow = await adapter.steer({
        provider: 'codex', id, text: 'direct steer', expectedTurnId: sent.activeTurnId,
      }, sink);
      assert(follow.steered && follow.turnId === sent.activeTurnId);
      release();
      await waitUntil(() => live.some(event => event.kind === 'turn.end'), 'directly resumed turn finishes');
      assert.deepEqual(calls, ['thread/resume', 'thread/resume', 'turn/start', 'turn/steer']);
      assert.equal(requests, 12);
      assert.equal(live.filter(event => event.kind === 'turn.start').length, 1);
      assert.deepEqual(userInputs((await adapter.getSession(id)).events), [
        ...userInputs(recovered.events), [8, 'direct retry'], [8, 'direct steer'],
      ]);
      console.log('PASS a real writer conflict followed by owner exit resumes and steers the original thread without queueing or replay');
    } finally {
      helper.request = originalRequest;
    }
  } finally { nextDesktop.dispose(); }

  // A different client can leave a persisted message behind without the
  // agent tracking it. Do not let the first web send race ahead on resume.
  await waitUntil(() => !adapter['appServerResumed'].has(id), 'the directly resumed writer is released');
  const externalSender = new CodexAppServer({ cli, cwd: offlineHome });
  try {
    await externalSender.start();
    await externalSender.request('thread/queue/add', {
      threadId: id, clientUserMessageId: randomUUID(),
      input: [{ type: 'text', text: 'older external message', text_elements: [] }],
    });
  } finally { externalSender.dispose(); }
  release = pauseReply();
  const behind = await adapter.send({ provider: 'codex', id, text: 'newer web message' }, emit, true);
  assert(behind.nativeQueued && !behind.started && !behind.pendingId);
  await waitUntil(() => requests === 13, 'the persisted message starts first');
  const earlier = await adapter.getSession(id);
  assert.deepEqual(userInputs(earlier.events).at(-1), [9, 'older external message']);
  assert.deepEqual(earlier.queue.map(item => item.text), ['newer web message']);
  release();
  await waitUntil(() => requests === 14 && !adapter['activeTurns'].has(id), 'both messages finish in order');
  await waitUntil(empty, 'the recovered external queue drains');
  assert.deepEqual(userInputs((await adapter.getSession(id)).events), [
    ...userInputs(recovered.events), [8, 'direct retry'], [8, 'direct steer'],
    [9, 'older external message'], [10, 'newer web message'],
  ]);
  assert.equal(requests, 14);
  console.log('PASS the first web send after an external sender leaves preserves native queue order exactly once');

  // A human interrupt pauses automatic queue dispatch, even after a second
  // server has successfully resumed the conversation. Do not bypass that stop.
  await waitUntil(() => !adapter['appServerResumed'].has(id) && !adapter['nativeQueues'].has(id), 'prior writer drains');
  let interrupted = false;
  const pausingDesktop = new CodexAppServer({ cli, cwd: offlineHome, onNotification(method, params) {
    if (method === 'turn/completed' && (params.turn as { status?: string }).status === 'interrupted') interrupted = true;
  } });
  try {
    await pausingDesktop.start();
    await pausingDesktop.request('thread/resume', { threadId: id, excludeTurns: true });
    release = pauseReply();
    const { turn } = await pausingDesktop.request<{ turn: { id: string } }>('turn/start', {
      threadId: id, input: [{ type: 'text', text: 'stop this turn', text_elements: [] }],
    });
    await waitUntil(() => requests === 15, 'owner receives the turn to stop');
    const parked = await adapter.queue({ provider: 'codex', id, text: 'first paused', attachments: imageMessages[0]!.attachments }, emit);
    assert(parked.nativeQueued);
    await pausingDesktop.request('turn/interrupt', { threadId: id, turnId: turn.id });
    await waitUntil(() => interrupted, 'owner confirms interrupt');
    release();
    await waitUntil(async () => (await adapter.getSession(id)).summary.lastTurnStatus === 'interrupted', 'interrupt reaches history');
    const paused = (await adapter.getSession(id)).queue[0]!;
    assert(paused.id && paused.queueVersion && paused.images === 1);
    await assert.rejects(adapter.resumeCodexQueue(id, paused.id, paused.queueVersion, emit), { code: 'BUSY', message: /原客户端仍占用/ });
    assert.equal(requests, 15);
    console.log('PASS a remote interrupt really pauses the native queue, and a foreign start leaves the image untouched');
  } finally { pausingDesktop.dispose(); }
  await delay(500);
  const afterStop = await adapter.send({ provider: 'codex', id, text: 'second paused' }, emit, true);
  assert(afterStop.queued && afterStop.nativeQueued);
  await waitUntil(() => !adapter['appServerResumed'].has(id), 'paused queue does not pin our writer');
  await adapter['drainPendingWrites']();
  assert(!adapter['appServerResumed'].has(id));
  const paused = (await adapter.getSession(id)).queue;
  assert.deepEqual(paused.map(row => row.text), ['first paused', 'second paused']);
  const head = paused[0]!;
  assert(head.id && head.queueVersion);
  await assert.rejects(adapter.resumeCodexQueue(id, paused[1]!.id!, head.queueVersion, emit), { code: 'BUSY' });
  assert.equal(requests, 15);
  release = pauseReply();
  const resumed = await adapter.resumeCodexQueue(id, head.id, head.queueVersion, emit);
  await waitUntil(() => requests === 16, 'native head starts on explicit resume');
  assert.equal(resumed.id, id);
  assert.equal(adapter['activeTurns'].get(id), resumed.turnId);
  assert.equal(received.at(-1)?.images[0], 'data:image/png;base64,' + red);
  await assert.rejects(adapter.resumeCodexQueue(id, head.id, head.queueVersion, emit), { code: 'BUSY' });
  release();
  await waitUntil(() => requests === 17 && !adapter['activeTurns'].has(id), 'paused messages complete');
  await waitUntil(empty, 'continued native queue drains');
  assert.deepEqual(userInputs((await adapter.getSession(id)).events).slice(-2).map(row => row[1]),
    ['first paused\n[image]', 'second paused']);
  assert.equal(requests, 17);
  console.log('PASS explicit continue starts the original paused head and preserves images, order and identity without replay');
} finally {
  release();
  observer.dispose();
  adapter.dispose();
  desktop.dispose();
  mock.close();
  mock.closeAllConnections();
  await fs.promises.rm(offlineHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
