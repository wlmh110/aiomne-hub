// Optional, ~80s. Set AIO_TEST_NATIVE_CLI, then run this file with node --import tsx and --offline.
// All processes use the same temporary Codex home. No real accounts, models or threads.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { offlineHome } from './fixtures/ai-test-home.mjs';

test('native thread ownership survives idle and is released after the last unsubscribe or exit', {
  skip: !offlineHome, timeout: 145_000,
}, async t => {
  assert(offlineHome && os.homedir() === offlineHome);
  const cwd = offlineHome;
  const root = path.join(cwd, '.codex');
  const exe = process.env.AIO_TEST_NATIVE_CLI;
  assert(exe && path.isAbsolute(exe) && fs.statSync(exe).isFile(), 'Set AIO_TEST_NATIVE_CLI');
  assert.equal(process.env.CODEX_HOME, root);
  const tmp = fs.realpathSync(os.tmpdir());
  assert.equal(path.dirname(fs.realpathSync(cwd)), tmp);
  assert.match(path.basename(cwd), /^aiomne-offline-/);
  for (const key of Object.keys(process.env)) {
    if (!/^(HOME|USERPROFILE|CODEX_HOME|SYSTEMROOT|WINDIR|PATH|PATHEXT|COMSPEC|OS|SYSTEMDRIVE)$/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    APPDATA: cwd, LOCALAPPDATA: cwd, TMP: cwd, TEMP: cwd, TMPDIR: cwd,
    NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
  });
  const { CodexAppServer } = await import('../src/ai/codex-appserver.js');
  const cli = { path: exe, via: 'AIO_TEST_NATIVE_CLI' };
  const ended = new Set<string>();
  const onNotification = (method: string, params: Record<string, unknown>) => {
    if (method === 'turn/completed' && (params.turn as { status?: string }).status === 'completed') ended.add(String(params.threadId));
  };
  const owner = new CodexAppServer({ cli, cwd, onNotification });
  const fast = new CodexAppServer({ cli, cwd, onNotification, releaseIdleThreads: true });
  const peer = new CodexAppServer({ cli, cwd, releaseIdleThreads: true });
  let calls = 0;
  let finishActive!: () => void;
  const pending = new Promise<void>(resolve => { finishActive = resolve; });
  let heldAt = 0;
  const server = http.createServer(async (req, res) => {
    req.resume();
    if (req.url !== '/v1/responses') return void res.writeHead(404).end();
    const id = 'resp_' + ++calls;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type: string, payload: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n');
    send('response.created', { response: { id } });
    if (id === 'resp_5') {
      heldAt = performance.now();
      await pending;
    }
    send('response.output_item.done', { output_index: 0, item: {
      type: 'message', id: 'msg_' + id, role: 'assistant', content: [{ type: 'output_text', text: id }], status: 'completed', phase: 'final_answer',
    } });
    send('response.completed', { response: { id, status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
  });
  t.after(async () => {
    finishActive();
    const closed = [owner, fast, peer].map(client => {
      const child = client['child'];
      const done = child && child.exitCode === null ? once(child, 'close') : undefined;
      client.dispose();
      return done;
    });
    await Promise.all(closed);
    server.closeAllConnections();
    server.close();
    assert.equal(path.dirname(fs.realpathSync(cwd)), tmp);
    assert.match(path.basename(cwd), /^aiomne-offline-/);
    await fs.promises.rm(cwd, { recursive: true, maxRetries: 8, retryDelay: 250 });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  fs.writeFileSync(path.join(root, 'config.toml'), [
    'model = "gpt-5"', 'model_provider = "loopback"', '[model_providers.loopback]', 'name = "Test"',
    'base_url = "http://127.0.0.1:' + addr.port + '/v1"', 'wire_api = "responses"', 'requires_openai_auth = false',
    'request_max_retries = 0', 'stream_max_retries = 0', '[analytics]', 'enabled = false', '',
  ].join('\n'), { flag: 'wx' });
  for (const client of [owner, fast, peer]) {
    const init = await client.start();
    assert.equal(fs.realpathSync.native(init.codexHome!), fs.realpathSync.native(root));
    if (client === owner) t.diagnostic(init.userAgent);
  }
  type ThreadResult = { thread: { id: string } };
  const resume = (threadId: string, client = peer) => client.request<ThreadResult>('thread/resume', { threadId, excludeTurns: true });
  const conflict = /already has an active writer/i;
  async function makeThread(client: typeof owner) {
    const { thread } = await client.request<ThreadResult>('thread/start', { cwd, approvalPolicy: 'never', sandbox: 'read-only' });
    const threadId = thread.id;
    await client.request('turn/start', { threadId, input: [{ type: 'text', text: 'Timed test', text_elements: [] }] });
    const end = performance.now() + 10_000;
    while (!ended.has(threadId)) {
      assert(performance.now() < end, 'turn did not finish');
      await delay(20);
    }
    await assert.rejects(resume(threadId), conflict);
    return threadId;
  }
  async function drop(client: typeof owner, threadId: string) {
    const start = performance.now();
    const { status } = await client.request<{ status: string }>('thread/unsubscribe', { threadId });
    assert.equal(status, 'unsubscribed');
    return start;
  }
  async function measure(threadId: string, start: number, label: string, timeout: number) {
    let prev = 0;
    while (true) {
      const elapsed = Math.round(performance.now() - start);
      assert(elapsed < timeout, label + ' timed out');
      try {
        assert.equal((await resume(threadId)).thread.id, threadId);
        t.diagnostic(label + ' last refusal at ' + prev + 'ms, first success at ' + Math.round(performance.now() - start) + 'ms');
        return elapsed;
      } catch (err) {
        assert(err instanceof Error && conflict.test(err.message));
        prev = elapsed;
        await delay(elapsed < 1_000 || elapsed > 58_000 ? 120 : 2_000);
      }
    }
  }
  const subscribed = await makeThread(owner);
  const renewed = await makeThread(owner);
  const normal = await makeThread(owner);
  const immediate = await makeThread(fast);
  const foreignDrop = await peer.request<{ status: string }>('thread/unsubscribe', { threadId: subscribed });
  assert(['notLoaded', 'notSubscribed'].includes(foreignDrop.status));
  await assert.rejects(resume(subscribed), conflict);
  t.diagnostic('foreign unsubscribe returned ' + foreignDrop.status + ' and left the owner in place');
  await assert.rejects(peer.request('thread/archive', { threadId: subscribed }), conflict);
  await assert.rejects(resume(subscribed), conflict);
  t.diagnostic('a foreign client cannot archive an idle thread to release its writer');
  const { thread: { id: active } } = await owner.request<ThreadResult>('thread/start', {
    cwd, approvalPolicy: 'never', sandbox: 'read-only',
  });
  await owner.request('turn/start', { threadId: active, input: [{ type: 'text', text: 'Hold the response', text_elements: [] }] });
  const deadline = performance.now() + 10_000;
  while (!heldAt) {
    assert(performance.now() < deadline, 'turn did not reach the isolated model');
    await delay(20);
  }
  const droppedActive = await drop(owner, active);
  await assert.rejects(resume(active), conflict);
  const first = await drop(owner, normal);
  await drop(owner, renewed);
  await assert.rejects(resume(normal), conflict);
  const zero = await measure(immediate, await drop(fast, immediate), 'zero delay', 5_000);
  assert(zero < 5_000);
  // The peer did nothing beyond thread/resume. It still owns the thread.
  await assert.rejects(resume(immediate, fast), conflict);
  await drop(peer, immediate);
  await delay(350);
  await peer.request('thread/read', { threadId: immediate, includeTurns: false });
  await peer.request('thread/queue/list', { threadId: immediate, limit: 1 });
  await peer.request('thread/turns/list', { threadId: immediate, limit: 1, itemsView: 'notLoaded' });
  assert.equal((await resume(immediate, fast)).thread.id, immediate);
  await assert.rejects(resume(immediate), conflict);
  t.diagnostic('history and queue reads leave writer free, resume without a new prompt holds it');
  const [elapsed, afterActivity, afterRenewal] = await Promise.all([
    measure(normal, first, 'default unload', 95_000),
    (async () => {
      // The last subscription can disappear before a turn completes. The
      // post-idle grace period must not start counting down during that turn.
      await delay(9_000);
      await assert.rejects(resume(active), conflict);
      const released = performance.now();
      t.diagnostic('model response held for ' + Math.round(released - droppedActive) + 'ms after unsubscribe');
      finishActive();
      return measure(active, released, 'unsubscribed while active, since response', 95_000);
    })(),
    (async () => {
      await delay(12_000);
      assert.equal((await resume(renewed, owner)).thread.id, renewed);
      await assert.rejects(resume(renewed), conflict);
      return measure(renewed, await drop(owner, renewed), 'renewed then released', 95_000);
    })(),
  ]);
  for (const ms of [elapsed, afterActivity, afterRenewal]) assert(ms >= 55_000);
  await assert.rejects(resume(subscribed), conflict);
  t.diagnostic('still subscribed and idle after ' + Math.round(performance.now() - first) + 'ms, peer still rejected');
  const end = performance.now();
  owner.dispose();
  await measure(subscribed, end, 'owner exit', 8_000);
  assert.equal(calls, 5);
});
