// node --import tsx --test packages/agent/test/ai-page.test.mts
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { AI_PAGE_ENCODING, AI_PAGE_MAX_BYTES, AI_TOOL_OUTPUT_ENCODING, type CmdFrame } from '@aiomne/protocol';
import { deriveE2eKey, isSealed, open, seal } from '@aiomne/protocol/crypto';
import { packAiPage } from '../src/ai/pack.js';
import { unpackAiPage } from '../../client/src/ai-page.js';
import { FleetClient } from '../../client/src/index.js';

const page = {
  offset: 77, total: 78, hasMore: false,
  events: [{ seq: 123, kind: 'message.assistant', text: '你好，世界！👩🏽‍💻 e\u0301\n'.repeat(2400) }],
};
const secret = 'local test fixture only';
type Packed = { encoding: string; size: number; payload: string };

async function packed(): Promise<Packed> {
  const result = await packAiPage(page) as Packed;
  assert.equal(result.encoding, AI_PAGE_ENCODING);
  return result;
}

test('gzip page uses the UTF-8 byte count and preserves Unicode, sequence numbers and pagination', async () => {
  const result = await packed();
  const json = JSON.stringify(page);
  assert.equal(result.size, Buffer.byteLength(json));
  assert.ok(result.size > json.length);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < result.size);
  assert.equal(gunzipSync(Buffer.from(result.payload, 'base64')).toString('utf8'), json);
  assert.deepEqual(await unpackAiPage(JSON.parse(JSON.stringify(result))), page);
});

test('small responses, legacy uncompressed pages and unknown encodings pass through unchanged', async () => {
  const small = { sessions: [], total: 0 };
  assert.equal(await packAiPage(small), small);
  for (const original of [null, false, '', small, page, { encoding: 'future', payload: 'opaque' }]) {
    assert.equal(await unpackAiPage(original), original);
  }
});

const refs = { toolOutputRefs: true };
const toolPage = (output: string) => {
  const tool = Object.freeze({ name: 'shell', output });
  return Object.freeze({
    total: 101, offset: 95, hasMore: false,
    events: Object.freeze([
      Object.freeze({ kind: 'tool.result', seq: 97, tool, text: output }),
      Object.freeze({ kind: 'tool.result', seq: 99, tool }),
      Object.freeze({ kind: 'tool.result', seq: 101, tool, text: output + '!' }),
      Object.freeze({ kind: 'tool.error', seq: 105, tool, text: output }),
      Object.freeze({ kind: 'message.assistant', seq: 107, text: output }),
      Object.freeze({ kind: 'tool.result', seq: 108, text: '', tool: { name: 'test', output: '' } }),
    ]),
  });
};

test('tool output references work on small uncompressed pages without changing originals, missing or unequal fields', async () => {
  const original = toolPage('工具👩🏽‍💻' + 'x'.repeat(100));
  assert.equal(await packAiPage(original), original);
  const tiny = toolPage('ok');
  assert.equal(await packAiPage(tiny, refs), tiny);
  const packed = await packAiPage(original, refs) as { encoding: string; refs: number[]; page: typeof original };
  assert.equal(packed.encoding, AI_TOOL_OUTPUT_ENCODING);
  assert.deepEqual(packed.refs, [0, 3]);
  assert.ok(JSON.stringify(packed).length < JSON.stringify(original).length);
  assert.equal(packed.page.events[0]?.text, undefined);
  assert.equal(packed.page.events[1], original.events[1]);
  assert.equal(await unpackAiPage(packed), packed);
  const wire = JSON.stringify(packed);
  assert.deepEqual(await unpackAiPage(packed, refs), original);
  assert.equal(JSON.stringify(packed), wire);
  assert.deepEqual(await unpackAiPage(JSON.parse(wire), { ...refs, gzip: false }), original);
});

test('large high-entropy results keep only one copy even when gzip is skipped', async () => {
  const text = randomBytes(128 * 1024).toString('base64');
  const original = { events: [{ seq: 1, kind: 'tool.result', text, tool: { output: text } }] };
  const packed = await packAiPage(original, refs);
  const json = JSON.stringify(packed);
  assert.equal(JSON.parse(json).encoding, AI_TOOL_OUTPUT_ENCODING);
  assert.ok(json.length < JSON.stringify(original).length * 0.51);
  assert.deepEqual(await unpackAiPage(JSON.parse(json), refs), original);
});

test('gzip runs after deduplication, validates the compact UTF-8 size and preserves the legacy page format', async () => {
  const original = toolPage('中文\n"👩🏽‍💻'.repeat(400));
  const legacy = await packAiPage(original) as Packed;
  const compressed = await packAiPage(original, refs) as Packed;
  const compact = await packAiPage(original, { ...refs, gzip: false });
  assert.equal(compressed.encoding, AI_PAGE_ENCODING);
  assert.equal(compressed.size, Buffer.byteLength(JSON.stringify(compact)));
  assert.ok(compressed.size < legacy.size);
  assert.deepEqual(await unpackAiPage(legacy), original);
  assert.deepEqual(await unpackAiPage(legacy, refs), original);
  assert.deepEqual(await unpackAiPage(compressed, refs), original);
  await assert.rejects(unpackAiPage({ ...compressed, size: AI_PAGE_MAX_BYTES + 1 }, refs));
  await assert.rejects(unpackAiPage({ ...compressed, size: compressed.size - 1 }, refs));
});

test('references cannot overwrite text or point outside the page, to non-strings, or to another reference', async () => {
  const packed = await packAiPage(toolPage('x'.repeat(160)), refs) as object;
  for (const indexes of [null, [], [0, 0], [3, 0], [2], [4], [-1], [99], [0.1], ['0']]) {
    await assert.rejects(unpackAiPage({ ...packed, refs: indexes }, refs), /Invalid AI tool output/);
  }
  for (const events of [null, [], [null], [{ tool: { output: 9 } }], [{ tool: { output: { ref: 1 } } }]]) {
    await assert.rejects(unpackAiPage({ ...packed, page: { events }, refs: [0] }, refs), /Invalid AI tool output/);
  }
});

test('Chinese pages cross the compression threshold at 4096 UTF-8 bytes', async () => {
  const body = '中'.repeat(1350);
  const padding = 4096 - Buffer.byteLength(JSON.stringify({ body }));
  const below = { body: body + 'a'.repeat(padding - 1) };
  const atThreshold = { body: below.body + 'a' };
  assert.equal(await packAiPage(below), below);
  const result = await packAiPage(atThreshold) as Packed;
  assert.equal(result.encoding, AI_PAGE_ENCODING);
  assert.equal(result.size, 4096);
  assert.deepEqual(await unpackAiPage(result), atThreshold);
});

test('decoder rejects invalid sizes, excessive expansion, truncation and corrupt payloads', async () => {
  const result = await packed();
  for (const size of [0, -1, 0.5, NaN, '12', AI_PAGE_MAX_BYTES + 1, result.size - 1, result.size + 1]) {
    await assert.rejects(unpackAiPage({ ...result, size }));
  }
  for (const payload of [null, '!!!', 'A'.repeat(result.size + 1), result.payload.slice(0, -12)]) {
    await assert.rejects(unpackAiPage({ ...result, payload }));
  }
  const corrupt = Buffer.from(result.payload, 'base64');
  corrupt[corrupt.length - 8] = corrupt[corrupt.length - 8]! ^ 1; // gzip CRC32
  await assert.rejects(unpackAiPage({ ...result, payload: corrupt.toString('base64') }));
  for (const bytes of [
    Buffer.from('not-json'.repeat(1000)),
    Buffer.concat([Buffer.from('{"text":"' + 'x'.repeat(5000)), Buffer.from([0xff]), Buffer.from('"}')]),
  ]) {
    await assert.rejects(unpackAiPage({ encoding: AI_PAGE_ENCODING, size: bytes.length, payload: gzipSync(bytes).toString('base64') }));
  }
});

test('seal and open remain compatible with v1 AES-GCM framing across base64 chunks', async () => {
  const key = await deriveE2eKey(secret);
  const raw = pbkdf2Sync(secret, 'fleetkit.e2e.v1', 200_000, 32, 'sha256');
  const json = JSON.stringify(page);
  const { enc } = await seal(key, page);
  assert.equal(enc.v, 1);
  const iv = Buffer.from(enc.iv, 'base64');
  assert.equal(iv.length, 12);
  const ciphertext = Buffer.from(enc.ct, 'base64');
  assert.equal(ciphertext.length, Buffer.byteLength(json) + 16);
  const decipher = createDecipheriv('aes-256-gcm', raw, iv);
  decipher.setAuthTag(ciphertext.subarray(-16));
  assert.equal(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString('utf8'), json);

  const legacyIv = Buffer.alloc(12, 7);
  const cipher = createCipheriv('aes-256-gcm', raw, legacyIv);
  const legacy = Buffer.concat([cipher.update(json), cipher.final(), cipher.getAuthTag()]);
  const envelope = () => ({ enc: { v: 1, iv: legacyIv.toString('base64'), ct: legacy.toString('base64') } });
  assert.deepEqual(await open(key, envelope()), page);
  legacy[0] = legacy[0]! ^ 1;
  await assert.rejects(open(key, envelope()));
});

function replaceGlobal(t: TestContext, name: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else Reflect.deleteProperty(globalThis, name);
  });
}

// Exercise the real SDK request/response path without connecting to a hub.
async function localClient(t: TestContext, e2e?: string) {
  const requests: CmdFrame[] = [];
  const replies: unknown[] = [];
  class LocalSocket {
    static OPEN = 1;
    readyState = 1;
    onopen!: () => void;
    onmessage!: (e: { data: string }) => void;
    constructor() { queueMicrotask(() => this.onopen()); }
    send(wire: string) {
      const frame = JSON.parse(wire);
      if (frame.type === 'cmd') requests.push(frame);
      const response = frame.type === 'hello'
        ? { type: 'hello_ok', self: 'test', peers: [] }
        : { type: 'result', id: frame.id, ok: true, data: replies.shift() };
      this.onmessage({ data: JSON.stringify(response) });
    }
    close() {}
  }
  replaceGlobal(t, 'WebSocket', LocalSocket);
  const client = new FleetClient({ url: 'ws://test.invalid', room: 'test', token: 'test', e2e });
  await client.connect();
  t.after(() => client.close());
  return { client, requests, replies };
}

test('SDK negotiates gzip only for AI pages and still accepts older agents', async (t) => {
  const { client, requests, replies } = await localClient(t);
  const compressed = await packed();
  const args = Object.freeze({ tail: true });
  replies.push(compressed, page, compressed, { ...compressed, payload: '!' }, page);
  assert.deepEqual(await client.call('test', 'ai.session', args), page);
  assert.deepEqual(await client.call('test', 'ai.sessions'), page);
  assert.deepEqual(await client.call('test', 'ai.meta'), compressed);
  await assert.rejects(client.call('test', 'ai.session'));
  replaceGlobal(t, 'DecompressionStream', undefined);
  assert.deepEqual(await client.call('test', 'ai.session', args), page);
  assert.deepEqual(requests.map((r) => r.args?.acceptEncoding), [AI_PAGE_ENCODING, AI_PAGE_ENCODING, undefined, AI_PAGE_ENCODING, undefined]);
  assert.deepEqual(requests.map(r => r.args?.acceptToolOutput), [
    AI_TOOL_OUTPUT_ENCODING, undefined, undefined, AI_TOOL_OUTPUT_ENCODING, AI_TOOL_OUTPUT_ENCODING,
  ]);
  assert.deepEqual(requests.at(-1)?.args, { ...args, acceptToolOutput: AI_TOOL_OUTPUT_ENCODING });
});

test('SDK advertises gzip inside encrypted arguments and opens before decompressing', async (t) => {
  const { client, requests, replies } = await localClient(t, secret);
  const key = await deriveE2eKey(secret);
  replies.push(await seal(key, await packed()), await seal(key, page));
  for (const op of ['ai.session', 'ai.sessions']) {
    assert.deepEqual(await client.call('test', op, { provider: 'codex' }), page);
    const args = requests.at(-1)?.args;
    assert.ok(isSealed(args));
    assert.deepEqual(await open(key, args), {
      provider: 'codex', acceptEncoding: AI_PAGE_ENCODING,
      ...(op === 'ai.session' ? { acceptToolOutput: AI_TOOL_OUTPUT_ENCODING } : {}),
    });
  }
});

test('SDK restores encrypted tool pages only for ai.session, including browsers without gzip support', async (t) => {
  const { client, requests, replies } = await localClient(t, secret);
  const key = await deriveE2eKey(secret);
  const original = toolPage('large'.repeat(1500));
  const compressed = await packAiPage(original, refs);
  const compact = await packAiPage(original, { ...refs, gzip: false });
  for (const value of [compressed, compact, compact]) replies.push(await seal(key, value));
  assert.deepEqual(await client.call('test', 'ai.session'), original);
  assert.deepEqual(await client.call('test', 'ai.sessions'), compact);
  replaceGlobal(t, 'DecompressionStream', undefined);
  assert.deepEqual(await client.call('test', 'ai.session'), original);
  const args = requests.at(-1)?.args;
  assert.ok(isSealed(args));
  assert.deepEqual(await open(key, args), { acceptToolOutput: AI_TOOL_OUTPUT_ENCODING });
});
