// node --import tsx --test packages/client/test/subscriptions.test.mts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { FleetClient } from '../src/index.js';

async function fixture(t: TestContext, e2e?: string) {
  const sockets: LocalSocket[] = [];
  class LocalSocket {
    static OPEN = 1;
    readyState = 1;
    sent: Array<{ type: string; id?: string; subId?: string; op?: string }> = [];
    onopen!: () => void;
    onclose!: (event: { code: number; reason: string }) => void;
    onmessage!: (event: { data: string }) => void;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => this.onopen());
    }
    send(payload: string) {
      const frame = JSON.parse(payload);
      if (frame.type === 'hello') this.receive({ type: 'hello_ok', self: 'test', peers: [] });
      else this.sent.push(frame);
    }
    receive(frame: unknown) { this.onmessage({ data: JSON.stringify(frame) }); }
    ack(id: string, subId: string) { this.receive({ type: 'sub_ok', id, subId, seq: 1 }); }
    close() { this.readyState = 3; }
    disconnect() { this.close(); this.onclose({ code: 1006, reason: '' }); }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')!;
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: LocalSocket });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', original));
  const onClose = t.mock.fn();
  const client = new FleetClient({ url: 'ws://test.invalid', room: 'test', token: 'test', e2e, onClose });
  await client.connect();
  t.after(() => client.close());
  return { client, socket: sockets[0]!, sockets, onClose };
}

test('a dropped socket immediately releases detail and list reads without replaying a write', async t => {
  const { client, socket, sockets, onClose } = await fixture(t);
  const reads = ['ai.session', 'ai.sessions'].map(op =>
    assert.rejects(client.call('agent', op, {}, 1000), { message: 'connection closed while reading AI page', retriable: true }));
  const write = assert.rejects(client.call('agent', 'ai.send', {}, 100), { code: 'TIMEOUT' });
  socket.disconnect();
  await Promise.all(reads);
  assert.equal(onClose.mock.callCount(), 1);
  await client.connect();
  const next = sockets[1]!;
  const retry = client.call('agent', 'ai.session', {}, 1000);
  const id = next.sent[0]!.id;
  socket.disconnect();
  socket.receive({ type: 'result', id, ok: true, data: 'old' });
  next.receive({ type: 'result', id, ok: true, data: 'new' });
  assert.equal(await retry, 'new');
  assert.equal(onClose.mock.callCount(), 1);
  assert.deepEqual(next.sent.map(frame => frame.op), ['ai.session']);
  await write;
});

test('explicit close cancels an AI page during encryption and skips its stale send', async t => {
  const { client, socket } = await fixture(t, 'local test secret');
  const pending = Promise.withResolvers<ArrayBuffer>();
  t.mock.method(crypto.subtle, 'encrypt', () => pending.promise);
  const progress = t.mock.fn();
  const read = assert.rejects(client.call('agent', 'ai.session', {}, 1000, progress), { message: /connection closed/ });
  client.close();
  await read;
  pending.resolve(new ArrayBuffer(10));
  await setImmediate();
  assert.deepEqual(socket.sent, []);
  assert.equal(progress.mock.callCount(), 0);
});

test('page progress only reports stages and a broken observer does not break delivery', async t => {
  const { client, socket } = await fixture(t);
  const stages: unknown[][] = [];
  const read = client.call('agent', 'ai.session', {}, 1000, (...args) => {
    stages.push(args);
    if (args[0] === 'received') throw new Error('observer failure');
  });
  const id = socket.sent[0]!.id;
  socket.receive({ type: 'result', id, ok: true, data: 'answer' });
  socket.receive({ type: 'result', id, ok: true, data: 'duplicate' });
  assert.equal(await read, 'answer');
  assert.deepEqual(stages, [['sent'], ['received'], ['decoded']]);
});

test('a disconnect during decryption cannot report progress to a new conversation', async t => {
  const { client, socket } = await fixture(t, 'local test secret');
  const pending = Promise.withResolvers<ArrayBuffer>();
  const started = Promise.withResolvers<void>();
  t.mock.method(crypto.subtle, 'decrypt', () => pending.promise);
  const stages: string[] = [];
  const read = assert.rejects(client.call('agent', 'ai.session', {}, 1000, stage => {
    stages.push(stage);
    if (stage === 'sent') started.resolve();
  }), { message: /connection closed/ });
  await started.promise;
  socket.receive({ type: 'result', id: socket.sent[0]!.id, ok: true, data: { enc: { iv: 'AA==', ct: 'AA==' } } });
  await setImmediate();
  socket.disconnect();
  await read;
  pending.resolve(new TextEncoder().encode('"old"').buffer);
  await setImmediate();
  assert.deepEqual(stages, ['sent', 'received']);
});

test('the page deadline continues while the browser decompresses a response', async t => {
  const { client, socket } = await fixture(t);
  // A gzip implementation stuck before its first chunk must not leave the UI waiting.
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'DecompressionStream')!;
  const pending = Promise.withResolvers<void>();
  class StalledStream extends TransformStream {
    constructor() { super({ transform: () => pending.promise }); }
  }
  Object.defineProperty(globalThis, 'DecompressionStream', { configurable: true, value: StalledStream });
  t.after(() => Object.defineProperty(globalThis, 'DecompressionStream', previous));
  const stages: string[] = [];
  const read = client.call('agent', 'ai.session', {}, 50, stage => stages.push(stage));
  socket.receive({ type: 'result', id: socket.sent[0]!.id, ok: true,
    data: { encoding: 'gzip-json-v1', payload: 'AA==', size: 8 } });
  try {
    await assert.rejects(read, { code: 'TIMEOUT' });
    assert.deepEqual(stages, ['sent', 'received', 'decoded']);
  } finally {
    pending.resolve();
  }
});

test('closing while the UI is encrypting a subscription skips the send entirely', async t => {
  const { client, socket } = await fixture(t, 'local test secret');
  const pending = Promise.withResolvers<ArrayBuffer>();
  t.mock.method(crypto.subtle, 'encrypt', () => pending.promise);
  const sub = client.subscribe('agent', 'ai.session', { id: 'first' });
  sub.close();
  pending.resolve(new ArrayBuffer(10));
  await setImmediate();
  assert.deepEqual(socket.sent, []);
});

test('a late ack releases the old route without cancelling the new session or a duplicate ack', async t => {
  const { client, socket } = await fixture(t);
  const events: unknown[] = [];
  const old = client.subscribe('agent', 'ai.session', { id: 'old' }, { onEvent: () => assert.fail() });
  old.close();
  const next = client.subscribe('agent', 'ai.session', { id: 'new' }, { since: 18, onEvent: data => events.push(data) });
  const uiId = next.subId;
  socket.ack(uiId, 'route-new');
  socket.ack(old.subId, 'route-old');
  socket.ack(uiId, 'route-new');
  socket.receive({ type: 'event', subId: 'route-old', data: 'old' });
  socket.receive({ type: 'event', subId: 'route-new', data: 'new' });
  await setImmediate();
  assert.deepEqual(events, ['new']);
  assert.equal(next.subId, 'route-new');
  assert.deepEqual(socket.sent.map(f => f.type), ['sub', 'sub', 'unsub']);
  assert.deepEqual(socket.sent[2], { type: 'unsub', subId: 'route-old' });
  next.close();
  next.close();
  assert.deepEqual(socket.sent.slice(3), [{ type: 'unsub', subId: 'route-new' }]);
});

test('an in-flight event and an old socket cannot affect a replacement subscription', async t => {
  const { client, socket, sockets } = await fixture(t);
  const events: unknown[] = [];
  const old = client.subscribe('agent', 'ai.session', {}, { onEvent: data => events.push(data) });
  socket.ack(old.subId, 'route');
  socket.receive({ type: 'event', subId: 'route', data: 'already decoding' });
  old.close();
  client.close();
  await client.connect();
  const replacement = sockets[1]!;
  const next = client.subscribe('agent', 'ai.session', {}, {
    onEvent: data => events.push(data), onGap: () => assert.fail(),
  });
  replacement.ack(next.subId, 'route');
  old.close();
  socket.receive({ type: 'event', subId: 'route', data: 'stale' });
  socket.receive({ type: 'gap', subId: 'route', from: 1, to: 2 });
  replacement.receive({ type: 'event', subId: 'route', data: 'current' });
  await setImmediate();
  assert.deepEqual(events, ['current']);
  assert.deepEqual(replacement.sent.map(f => f.type), ['sub']);
});
