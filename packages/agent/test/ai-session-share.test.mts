// node --import tsx --test packages/agent/test/ai-session-share.test.mts
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { deriveE2eKey, isSealed, open, seal } from '@aiomne/protocol/crypto';
import type { AiEvent, AiSendArgs } from '@aiomne/protocol';
import type { AiRegistry } from '../src/ai/index.js';
import type { AiSessionQuery } from '../src/ai/types.js';
import { SessionShares } from '../src/ai/session-share.js';
import { decodePayload, encodePayload, initE2e } from '../src/e2e.js';

const token = (size = 16) => randomBytes(size).toString('base64url');
const room = token(32);
const linkId = token();
const secret = token(32);
const guest = await deriveE2eKey(secret);
const scope = { kind: 'session.v1', agentId: 'agent-A', linkId, provider: 'codex', sessionId: 'shared', secret };
const ctx = { agentId: scope.agentId, mode: 'edit' as const, isCurrent: () => true };
const expiry = Date.now() + 20 * 60_000;
await initE2e(room);
after(async () => { await initE2e(); });

async function command(op: 'share.read' | 'share.send', permission = 'read',
  request: Record<string, unknown> = {}, grant: Record<string, unknown> = {}, expiresAt = expiry) {
  return {
    linkId, permission, expiresAt,
    grant: await encodePayload({ ...scope, permission, expiresAt, ...grant }),
    body: await seal(guest, { linkId, op, nonce: token(), ...request }),
  };
}

function fixture(events: AiEvent[] = []) {
  const writes: AiSendArgs[] = [];
  const queries: AiSessionQuery[] = [];
  const capabilities = { read: true, send: true };
  const summary = { id: 'shared', provider: 'codex', status: 'active', cwd: 'private', hidden: false };
  const registry = {
    getAdapter(provider: string) {
      assert.equal(provider, 'codex');
      return { capabilities, send: () => {} };
    },
    async getSession(provider: string, id: string, query: AiSessionQuery) {
      assert.equal(provider, 'codex');
      assert.equal(id, 'shared');
      queries.push(query);
      assert.deepEqual(query.kinds, ['message.user', 'message.assistant']);
      assert.equal(query.withRaw, false);
      const offset = query.tail ? Math.max(0, events.length - query.limit!) : query.offset!;
      return {
        summary, offset, events: events.slice(offset, offset + query.limit!),
        controls: { token: 'private' }, pendingApprovals: [{ command: 'private' }], queue: [{ text: 'private' }],
      };
    },
    async send(args: AiSendArgs) {
      writes.push(args);
      return { provider: args.provider, id: args.id, started: true, pid: 4521, via: 'private' };
    },
  };
  return { writes, queries, capabilities, summary, shares: new SessionShares(registry as unknown as AiRegistry) };
}

test('reads only the shared user and assistant messages, encrypted for this guest', async () => {
  const { shares } = fixture([
    { kind: 'message.user', seq: 0, time: 123, text: 'first', rawRef: { file: 'private', line: 1 } },
    { kind: 'message.system', seq: 1, time: 1, text: 'private' },
    { kind: 'message.developer', seq: 2, time: 1, text: 'private' },
    { kind: 'tool.result', seq: 3, time: 1, text: 'private' },
    { kind: 'reasoning', seq: 4, time: 1, text: 'private' },
    { kind: 'message.assistant', role: 'tool', seq: 5, time: 1, text: 'private' },
    { kind: 'message.assistant', role: 'assistant', seq: 6, time: 0, text: 'reply', raw: 'private', control: { id: 'private' } },
  ]);
  const nonce = token();
  const sealed = await shares.execute('share.read', await command('share.read', 'read', { nonce }), ctx);
  assert.ok(isSealed(sealed));
  await assert.rejects(decodePayload(sealed));
  assert.deepEqual(await open(guest, sealed), {
    linkId, nonce, running: true, canSend: false,
    messages: [{ role: 'user', text: 'first', ts: 123, key: '0' }, { role: 'assistant', text: 'reply', key: '6' }],
  });
});

test('device-issued shares use the issuer key and cannot write after a downgrade', async () => {
  const { shares, writes } = fixture();
  const ownerKey = await deriveE2eKey(token(32));
  const wrongKey = await deriveE2eKey(token(32));
  const grant = await seal(ownerKey, { ...scope, permission: 'write', expiresAt: expiry });
  const read = { ...await command('share.read', 'write'), grant };
  await assert.rejects(shares.execute('share.read', read, ctx));
  await assert.rejects(shares.execute('share.read', read, { ...ctx, ownerKey: wrongKey }));
  await assert.rejects(shares.execute('share.read', await command('share.read'), { ...ctx, ownerKey }));
  const limited = { ...ctx, ownerKey, mode: 'plan' as const };
  const page = await open(guest, await shares.execute('share.read', read, limited)) as { canSend: boolean };
  assert.equal(page.canSend, false);
  const send = { ...await command('share.send', 'write', { text: 'hi' }), grant };
  await assert.rejects(shares.execute('share.send', send, limited));
  assert.equal(writes.length, 0);
  await shares.execute('share.send', send, { ...ctx, ownerKey });
  assert.equal(writes.length, 1);
});

test('pages backwards with a stable offset and key while new messages arrive', async () => {
  const messages = Array.from({ length: 64 }, (_, seq): AiEvent => ({
    kind: 'message.assistant', time: seq, text: 'reply', seq,
  }));
  const { shares, queries } = fixture(messages);
  const page = async (before?: number) => {
    const result = await shares.execute('share.read', await command('share.read', 'write', { before }), ctx);
    return await open(guest, result) as { before?: number; messages: { key: string }[]; canSend: boolean };
  };
  const newest = await page();
  assert.equal(newest.canSend, true);
  assert.equal(newest.before, 4);
  assert.equal(newest.messages[0]?.key, '4');
  messages.push({ kind: 'message.user', time: 64, text: 'new', seq: 64 });
  const older = await page(newest.before);
  assert.equal(queries[1]?.limit, 4);
  assert.deepEqual(older.messages.map(m => m.key), ['0', '1', '2', '3']);
  assert.equal(older.before, undefined);
  assert.equal((await page()).messages.at(-1)?.key, '64');
});

test('large pages preserve a cursor and truncate a single oversized message', async () => {
  const { shares } = fixture([
    { kind: 'message.user', seq: 0, time: 0, text: 'a'.repeat(500_000) },
    { kind: 'message.assistant', seq: 1, time: 1, text: 'b'.repeat(800_000) },
  ]);
  const frame = await shares.execute('share.read', await command('share.read'), ctx);
  const result = await open(guest, frame) as { before: number; messages: { text: string }[] };
  assert.equal(result.before, 1);
  assert.equal(result.messages.length, 1);
  assert.match(result.messages[0]!.text, /消息太长/);
  assert.ok(frame.enc.ct.length < 800_000);
});

test('permission, provider and machine restrictions all apply before sending', async () => {
  const { shares, capabilities, writes } = fixture();
  const text = 'hi';
  const read = await command('share.send', 'read', { text });
  const write = await command('share.send', 'write', { text });
  await assert.rejects(shares.execute('share.send', read, ctx));
  await assert.rejects(shares.execute('share.send', { ...read, permission: 'write' }, ctx));
  await assert.rejects(shares.execute('share.send', write, { ...ctx, mode: 'plan' }));
  capabilities.send = false;
  await assert.rejects(shares.execute('share.send', write, ctx));
  capabilities.send = true;
  for (const extra of [{ provider: 'dsh' }, { id: 'private' }, { model: 'other' }, { permissionMode: 'full' },
    { attachments: [] }, { before: 1 }, { text: '   ' }, { text: 'a'.repeat(16_385) }, { nonce: 'invalid' }]) {
    const bad = await command('share.send', 'write', { text, ...extra });
    await assert.rejects(shares.execute('share.send', bad, ctx));
  }
  assert.deepEqual(writes, []);
});

test('only the explicit text and signed target are passed to send, concurrent replays fail', async () => {
  const { shares, writes } = fixture();
  const nonce = token();
  const args = await command('share.send', 'write', { text: 'send once', nonce });
  const results = await Promise.allSettled([shares.execute('share.send', args, ctx), shares.execute('share.send', args, ctx)]);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  const sent = results.find(r => r.status === 'fulfilled')!;
  assert.deepEqual(await open(guest, sent.value), { linkId, nonce, sent: true });
  assert.deepEqual(writes, [{ provider: 'codex', id: 'shared', text: 'send once' }]);
});

test('rejects cross-link, cross-agent, plaintext, expired, modified and mismatched requests', async () => {
  const { shares, queries, writes } = fixture();
  const normal = await command('share.read');
  for (const args of [
    { ...normal, grant: scope }, { ...normal, body: {} }, { ...normal, expiresAt: expiry + 1000 },
    { ...normal, linkId: token() }, { ...normal, permission: 'write' }, { ...normal, request: {} },
    await command('share.read', 'read', {}, { agentId: 'agent-B' }),
    await command('share.read', 'read', {}, { kind: 'other' }),
    await command('share.read', 'read', {}, { secret: token(32) }),
    await command('share.read', 'read', {}, {}, Date.now() - 1),
    await command('share.read', 'read', {}, {}, Date.now() + 8 * 86400_000),
    await command('share.read', 'read', { before: -1 }),
    await command('share.read', 'read', { op: 'share.send' }),
    await command('share.read', 'read', { linkId: token() }),
    await command('share.read', 'read', { sessionId: 'private' }),
    await command('share.read', 'read', { withRaw: true }),
  ]) await assert.rejects(shares.execute('share.read', args, ctx));
  await assert.rejects(shares.execute('share.send', normal, ctx));
  await initE2e();
  try {
    await assert.rejects(shares.execute('share.read', normal, ctx));
  } finally {
    await initE2e(room);
  }
  assert.deepEqual(queries, []);
  assert.deepEqual(writes, []);
});

test('rejects a stale connection, cancellation, and expiry during a read', async t => {
  const { shares, queries, summary } = fixture();
  const read = await command('share.read');
  await assert.rejects(shares.execute('share.read', read, { ...ctx, isCurrent: () => false }));
  assert.equal(queries.length, 0);
  await assert.rejects(shares.execute('share.read', read, { ...ctx, isCurrent: () => !queries.length }));
  assert.equal(queries.length, 1);
  summary.id = 'other';
  await assert.rejects(shares.execute('share.read', read, ctx));
  summary.id = 'shared';
  const now = Date.now();
  t.mock.method(Date, 'now', () => queries.length > 2 ? expiry : now);
  await assert.rejects(shares.execute('share.read', read, ctx));
  assert.equal(queries.length, 3);
});
