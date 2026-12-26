// node --import tsx --test packages/client/test/devices.test.mts
import assert from 'node:assert/strict';
import { randomBytes, verify, createPublicKey } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { deriveE2eKey, open, seal } from '@aiomne/protocol/crypto';
import { FleetClient } from '../src/index.js';

async function fixture(t: TestContext, earlyHello = false) {
  const id = randomBytes(16).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const key = await deriveE2eKey(randomBytes(32).toString('base64url'));
  const frames: any[] = [];
  const next = Promise.withResolvers<any>();
  const sub = Promise.withResolvers<any>();
  let socket!: LocalSocket;
  class LocalSocket {
    static OPEN = 1;
    readyState = 1;
    onopen!: () => void;
    onmessage!: (ev: { data: string }) => void;
    onclose!: (ev: { reason: string; code: number }) => void;
    constructor() { socket = this; queueMicrotask(() => this.onopen()); }
    receive(frame: unknown) { this.onmessage({ data: JSON.stringify(frame) }); }
    send(json: string) {
      const frame = JSON.parse(json);
      frames.push(frame);
      if (frame.type === 'device.hello' && !earlyHello) this.receive({ type: 'device.challenge', nonce });
      else if (frame.type === 'device.auth' || earlyHello) this.receive({
        type: 'hello_ok', self: 'browser', peers: [{ id: 'agent', deviceChannel: id }],
      });
      else if (frame.type === 'cmd') {
        if (frame.to === 'hub') this.receive({ type: 'result', id: frame.id, ok: true, data: 123 });
        else if (frame.op === 'sys.info') this.receive({ type: 'result', id: frame.id, ok: true, data: 'plaintext' });
        else next.resolve(frame);
      } else if (frame.type === 'sub') {
        this.receive({ type: 'sub_ok', id: frame.id, subId: 'route', seq: 1 });
        sub.resolve(frame);
      }
    }
    close() { this.readyState = 3; }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')!;
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: LocalSocket });
  t.after(() => Object.defineProperty(globalThis, 'WebSocket', original));
  const onClose = t.mock.fn();
  const client = new FleetClient({ url: 'wss://test.invalid', device: { id, privateKey, key }, onClose });
  t.after(() => client.close());
  const connect = client.connect();
  return { key, id, nonce, publicKey, client, connect, frames, socket, next, sub, onClose };
}

test('device handshake signs the Hub nonce, with no shared credentials or fallback', async t => {
  const { id, nonce, publicKey, client, connect, frames, socket, onClose } = await fixture(t);
  await connect;
  assert.equal(client.encrypted, true);
  assert.deepEqual(frames[0], { type: 'device.hello', id });
  const { signature } = frames[1];
  assert.deepEqual(frames[1], { type: 'device.auth', signature });
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', publicKey));
  assert.equal(verify('sha256', Buffer.from('aiomne.device.v1/' + id + '/' + nonce),
    { key: createPublicKey({ key: spki, format: 'der', type: 'spki' }), dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url')), true);
  socket.onclose({ reason: 'revoked', code: 4003 });
  assert.deepEqual(onClose.mock.calls[0]?.arguments, ['revoked', 4003]);
});

test('a server cannot skip the signing challenge', async t => {
  const { connect, frames, socket } = await fixture(t, true);
  await assert.rejects(connect, /authentication failed/);
  assert.equal(socket.readyState, 3);
  assert.deepEqual(frames.map(f => f.type), ['device.hello']);
});

test('device commands and streams bind encrypted requests to a target and reject plaintext responses', async t => {
  const { key, client, connect, socket, next, sub } = await fixture(t);
  await connect;
  assert.equal(await client.call('hub', 'hub.ping'), 123);
  await assert.rejects(client.call('agent', 'sys.info'), /encrypted device response/);
  const args = { text: 'example' };
  const result = client.call('agent', 'ai.send', args, 1000);
  const cmd = await next.promise;
  const request = await open(key, cmd.args) as any;
  assert.equal(request.write.channel, client.peers[0].deviceChannel);
  assert.match(request.write.stream, /^[a-f\d-]{36}$/i);
  assert.equal(request.write.seq, Number(cmd.id.slice(1)));
  assert.deepEqual(request, { kind: 'cmd', op: 'ai.send', to: 'agent', args, write: request.write });
  socket.receive({ type: 'result', id: cmd.id, ok: true,
    data: await seal(key, { kind: 'result', requestIv: cmd.args.enc.iv, data: 'done' }) });
  assert.equal(await result, 'done');
  const data = Promise.withResolvers<unknown>(), gap = Promise.withResolvers<number>();
  client.subscribe('agent', 'ai.session', args, { onEvent: value => data.resolve(value), onGap: seq => gap.resolve(seq) });
  const stream = await sub.promise;
  assert.deepEqual(await open(key, stream.args), { kind: 'sub', op: 'ai.session', to: 'agent', args });
  socket.receive({ type: 'event', subId: 'route', seq: 1, data: 'plaintext' });
  assert.equal(await gap.promise, 1);
  socket.receive({ type: 'event', subId: 'route', seq: 2,
    data: await seal(key, { kind: 'event', requestIv: stream.args.enc.iv, data: 'next' }) });
  assert.equal(await data.promise, 'next');
});

test('encrypted replies from an earlier request are discarded even on the same device', async t => {
  const { key, client, connect, socket, next } = await fixture(t);
  await connect;
  const read = client.call('agent', 'fs.read', { path: 'fixture' }, 2000);
  const cmd = await next.promise;
  socket.receive({ type: 'result', id: cmd.id, ok: true,
    data: await seal(key, { kind: 'result', requestIv: 'different', data: 'other document' }) });
  await assert.rejects(read, /mismatched/);
});

for (const code of [4003, 4102, 1006]) {
  test(`a disconnected device fails pending operations promptly and cannot auto-retry writes (${code})`, async t => {
    const { client, connect, socket, next, frames } = await fixture(t);
    await connect;
    const expected = { code: code === 1006 ? 'INTERNAL' : 'MODE_DENIED', retriable: false };
    const write = assert.rejects(client.call('agent', 'ai.send', { text: 'single send' }, 1000), expected);
    await next.promise;
    const read = assert.rejects(client.call('agent', 'fs.read', {}, 1000), expected);
    socket.onclose({ code, reason: '' });
    await Promise.all([write, read]);
    assert.equal(frames.filter(f => f.op === 'ai.send').length, 1);
  });
}

test('a timeout does not mark a device write as retriable', async t => {
  const { client, connect } = await fixture(t);
  await connect;
  await assert.rejects(client.call('agent', 'ai.send', {}, 25), { code: 'TIMEOUT', retriable: false });
});
