// node --import tsx --test packages/agent/test/ai-session-share.test.mts
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { after, test, type TestContext } from 'node:test';
import { deriveE2eKey, isSealed, open, seal } from '@aiomne/protocol/crypto';
import type { AiEvent, AiSendArgs } from '@aiomne/protocol';
import type { AiRegistry } from '../src/ai/index.js';
import type { AiSessionQuery } from '../src/ai/types.js';
import { SessionShares } from '../src/ai/session-share.js';
import { shareAttachmentOptions } from '../src/ai/share-files.js';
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

async function command(op: 'share.read' | 'share.send' | 'share.file', permission = 'read',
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
      assert.deepEqual(query.kinds, query.limit === 500 ? ['message.assistant'] : ['message.user', 'message.assistant']);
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
  return { writes, queries, capabilities, summary, registry, shares: new SessionShares(registry as unknown as AiRegistry) };
}

async function outsideFixture(t: TestContext) {
  const base = await fs.mkdtemp(path.join(await fs.realpath(process.cwd()), 'aiomne-outside-'));
  t.after(async () => { await fs.rm(base, { recursive: true, force: true }); });
  const work = path.join(base, 'original');
  const output = path.join(base, 'published');
  const models = path.join(output, 'CAD (final)');
  await fs.mkdir(work);
  await fs.mkdir(models, { recursive: true });
  const href = (file: string) => file.split(path.sep).join('/');
  const outside = path.join(output, 'result.pdf');
  const folder = href(models) + '/';
  await fs.writeFile(outside, 'external');
  await fs.writeFile(path.join(work, 'local.pdf'), 'same project');
  for (const name of ['a.step', 'b.step', '.hidden.pdf', 'auth.json', 'password.key']) {
    await fs.writeFile(path.join(models, name), name);
  }
  const nested = path.join(models, 'unrelated');
  await fs.mkdir(nested);
  await fs.writeFile(path.join(nested, 'c.step'), 'other');
  const events: AiEvent[] = [
    { kind: 'message.user', time: 1, seq: 1, text: '[mine](' + href(path.join(nested, 'c.step')) + ')' },
    { kind: 'message.assistant', time: 2, seq: 3, text: [
      '[local](./local.pdf)', '[models](' + folder + ')',
      ':codex-file-citation{path="' + href(outside) + '" purpose="output"}',
    ].join('\n') },
  ];
  const { summary, shares, registry } = fixture(events);
  summary.cwd = work;
  const options = () => shareAttachmentOptions(registry as unknown as AiRegistry, scope.provider, scope.sessionId);
  const ownerKey = await deriveE2eKey(token(32));
  async function run(op: 'share.read' | 'share.file', extraFiles: string[] | undefined, request: Record<string,unknown> = {}) {
    const grant = await seal(ownerKey, { ...scope, expiresAt: expiry, permission: 'read', extraFiles });
    const cmd = { ...await command(op, 'read', request), grant };
    return await open(guest, await shares.execute(op, cmd, { ...ctx, ownerKey, mode: 'plan' })) as any;
  }
  async function read(files?: string[]) {
    const data = await run('share.read', files);
    assert.equal(data.messages[0].files, undefined);
    return data.messages[1].files as Array<{ name: string; href: string; ref: string }>;
  }
  return { options, read, run, folder, outside, models, events, shares };
}

test('owner selects exact external files, including individual members of a linked folder', async t => {
  const { options, read, run, folder, shares } = await outsideFixture(t);
  const candidates = (await options()).files;
  assert.deepEqual(candidates.map(c => c.name).sort(), ['a.step', 'b.step', 'result.pdf']);
  assert.ok(candidates.every(c => /^[\w-]{43}$/.test(c.id)));
  const selected = candidates.filter(c => c.name !== 'b.step').map(c => c.id);
  assert.deepEqual((await read()).map(f => f.name), ['local.pdf']);
  const files = await read(selected);
  assert.deepEqual(files.map(f => f.name), ['local.pdf', 'a.step', 'result.pdf']);
  assert.equal(files[1]!.href, folder);
  const ref = files[1]!.ref;
  const stat = { ref, offset: 0, len: 0 };
  const { file } = await run('share.file', selected, stat);
  const chunk = { ref, offset: 0, len: file.size, version: file.version };
  const data = await run('share.file', selected, chunk);
  assert.equal(Buffer.from(data.file.data, 'base64').toString(), 'a.step');
  assert.equal((await run('share.file', [], chunk)).fileError, 'unavailable');
  assert.equal((await run('share.file', undefined, stat)).fileError, 'unavailable');
  await assert.rejects(run('share.read', ['not-an-id']), { code: 'MODE_DENIED' });
  await assert.rejects(run('share.read', Array(129).fill(selected[0])), { code: 'MODE_DENIED' });
  await assert.rejects(run('share.file', [], { ...stat, extraFiles: selected }), { code: 'MODE_DENIED' });
  await assert.rejects(shares.execute('share.read', await command('share.read', 'read', {}, { extraFiles: selected }), ctx),
    { code: 'MODE_DENIED' });
});

test('a folder without a trailing slash is opt-in, repeated citations share one selection and limits are visible', async t => {
  const { options, read, events, folder, models } = await outsideFixture(t);
  const link = '[models](' + folder.slice(0, -1) + ')';
  events[1]!.text = link + ' ' + link;
  const candidates = await options();
  assert.deepEqual(candidates.files.map(c => c.name), ['a.step', 'b.step']);
  assert.equal(candidates.limited, undefined);
  assert.deepEqual((await read([candidates.files[1]!.id])).map(file => file.name), ['b.step']);
  for (let i = 0; i < 65; i++) await fs.writeFile(path.join(models, 'part-' + i + '.step'), 'part');
  const more = await options();
  assert.equal(more.files.length, 64);
  assert.equal(more.limited, true);
});

test('output selection does not include replacements, new siblings or withdrawn links', async t => {
  const { options, read, run, outside, models, events } = await outsideFixture(t);
  const selected = (await options()).files.map(c => c.id);
  const previous = await read(selected);
  assert.equal(previous.length, 4);
  const ref = previous.find(f => f.name === 'result.pdf')!.ref;
  await fs.writeFile(outside, 'new version of a file');
  await fs.writeFile(path.join(models, 'new.step'), 'new');
  const check = await run('share.file', selected, { ref, offset: 0, len: 0 });
  assert.equal(check.file, undefined);
  assert.deepEqual((await read(selected)).map(f => f.name), ['local.pdf', 'a.step', 'b.step']);
  events[1]!.text = '[local](./local.pdf)';
  assert.deepEqual((await read(selected)).map(f => f.name), ['local.pdf']);
  assert.equal((await run('share.file', selected, { ref: previous[1]!.ref, offset: 0, len: 0 })).fileError, 'unavailable');
});

async function filesFixture(t: TestContext, text: string, permission = 'read') {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aiomne-share-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  const cwd = path.join(root, 'project');
  await fs.mkdir(cwd);
  const events: AiEvent[] = [
    { kind: 'message.user', time: 1, seq: 6, text: '[request](user.pdf)' },
    { kind: 'message.assistant', time: 2, seq: 9, text },
  ];
  const { shares, summary, writes } = fixture(events);
  summary.cwd = process.platform === 'win32' ? '\\\\?\\' + cwd : cwd;
  const local = { ...ctx, mode: 'plan' as const };
  const read = async () => {
    const page = await open(guest, await shares.execute('share.read', await command('share.read', permission), local)) as any;
    assert.equal(page.messages[0].files, undefined);
    assert.equal(page.canSend, false);
    return (page.messages[1].files ?? []) as { name: string; href: string; ref: string }[];
  };
  async function request(args: Record<string, unknown>, grant = {}) {
    const nonce = token();
    const page = await open(guest, await shares.execute('share.file',
      await command('share.file', permission, { ...args, nonce }, grant), local)) as any;
    assert.equal(page.nonce, nonce);
    assert.equal(page.linkId, linkId);
    return page;
  }
  const stat = (ref: string) => request({ ref, offset: 0, len: 0 });
  return { events, cwd, root, summary, read, request, stat, writes };
}

test('read-only guest gets explicit assistant deliverables, including Codex PDF citations and CAD files', async t => {
  const { cwd, read, stat, request, events, writes } = await filesFixture(t, '');
  const pdf = path.join(cwd, 'plan.pdf').replace(/\\/g, '/');
  events[1]!.text = [
    '[model](./Assembly.html) [3D](CAD/A_(1).step) [drawing](<A drawing.dxf>)',
    '![preview](render%20a.png) [archive](project.zip)',
    ':codex-file-citation{path="' + pdf + '" purpose="output"}',
    '\uE200visualize\uE202{"path":"interactive.html"}\uE201',
    '[archive again](project.zip)',
  ].join('\n');
  const expected = ['Assembly.html', 'A_(1).step', 'A drawing.dxf', 'render a.png', 'project.zip', 'plan.pdf', 'interactive.html'];
  const files = await read();
  assert.deepEqual(files.map(f => f.name), expected);
  assert.equal(files[5]!.href, pdf);
  const ref = files[4]!.ref;
  const data = randomBytes(384 * 1024 + 17);
  await fs.writeFile(path.join(cwd, 'project.zip'), data);
  const { file } = await stat(ref);
  assert.equal(file.size, data.length);
  assert.equal(file.data, '');
  assert.equal(file.name, 'project.zip');
  assert.equal(file.ref, ref);
  assert.deepEqual(files, await read());
  const [a, b] = await Promise.all([0, 384 * 1024].map(offset =>
    request({ ref, offset, len: 384 * 1024, version: file.version })));
  assert.deepEqual(Buffer.concat([Buffer.from(a.file.data, 'base64'), Buffer.from(b.file.data, 'base64')]), data);
  assert.deepEqual(writes, []);
});

test('only explicit in-project links grant file references, never arbitrary paths, examples or user input', async t => {
  const { read, request, cwd, root, events } = await filesFixture(t, '');
  events[1]!.text = [
    'plain: plan.pdf', '`[example](inline.pdf)`', '~~~js', '[example](code.pdf)', '~~~',
    '[remote](https://example.org/a.pdf) [other](../outside.pdf) [nested](sub/%2e%2e/file.pdf)',
    '[private](.private/info.json) [hidden](.env) [other](' + path.join(root, 'outside.pdf') + ')',
    '[unc](//not-local/share/file.pdf) [host](file://not-local/share/name.txt) [db](sessions.sqlite)',
    '[yes](./allowed.pdf)',
  ].join('\n');
  const files = await read();
  assert.deepEqual(files.map(f => f.name), ['allowed.pdf']);
  const ref = files[0]!.ref;
  const base = { ref, offset: 0, len: 0 };
  for (const extra of [{ path: path.join(cwd, 'user.pdf') }, { version: token(32) }, { offset: 1 },
    { len: 1 }, { offset: -1 }, { len: 384 * 1024 + 1, version: token(32) }, { ref: 'file.pdf' }]) {
    await assert.rejects(request({ ...base, ...extra }), { code: 'MODE_DENIED' });
  }
  assert.equal((await request(base, { sessionId: 'different' })).fileError, 'unavailable');
  assert.equal((await request({ ...base, ref: token() })).fileError, 'unavailable');
});

test('references follow the message, project, hidden status and file version even on a write share', async t => {
  const { read, stat, request, cwd, events, summary } = await filesFixture(t, '[result](report.pdf)', 'write');
  const [{ ref }] = await read() as [{ ref: string }];
  assert.equal((await stat(ref)).fileError, 'unavailable');
  const target = path.join(cwd, 'report.pdf');
  await fs.writeFile(target, 'valid');
  const { file } = await stat(ref);
  await fs.writeFile(target, 'changed');
  assert.equal((await request({ ref, len: 5, offset: 0, version: file.version })).fileError, 'changed');
  summary.hidden = true;
  assert.equal((await stat(ref)).fileError, 'unavailable');
  summary.hidden = false;
  events[1]!.text = 'withdrawn';
  assert.equal((await stat(ref)).fileError, 'unavailable');
});

test('file grants exclude linked directories, hard links, private config and oversized files', async t => {
  const { read, stat, cwd, root } = await filesFixture(t,
    '[link](link/outside.pdf) [copy](copy.pdf) [auth](auth.json) [big](big.zip)');
  const other = path.join(root, 'other');
  await fs.mkdir(other);
  const outside = path.join(other, 'outside.pdf');
  await fs.writeFile(outside, 'fixture');
  await fs.symlink(other, path.join(cwd, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.link(outside, path.join(cwd, 'copy.pdf'));
  await fs.writeFile(path.join(cwd, 'auth.json'), '{}');
  await fs.writeFile(path.join(cwd, 'big.zip'), '');
  await fs.truncate(path.join(cwd, 'big.zip'), 64 * 1024 * 1024 + 1);
  const files = await read();
  assert.ok(files.some(f => f.name === 'big.zip'));
  for (const file of files) {
    const result = await stat(file.ref);
    assert.equal(result.fileError, file.name === 'big.zip' ? 'tooLarge' : 'unavailable');
    assert.equal(result.file, undefined);
  }
});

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
    linkId, nonce, running: true, canSend: false, end: 7,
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
    return await open(guest, result) as { before?: number; end: number; messages: { key: string }[]; canSend: boolean };
  };
  const newest = await page();
  assert.equal(newest.canSend, true);
  assert.equal(newest.before, 4);
  assert.equal(newest.end, 64);
  assert.equal(newest.messages[0]?.key, '4');
  messages.push({ kind: 'message.user', time: 64, text: 'new', seq: 64 });
  const older = await page(newest.before);
  assert.equal(queries[1]?.limit, 4);
  assert.deepEqual(older.messages.map(m => m.key), ['0', '1', '2', '3']);
  assert.equal(older.before, undefined);
  assert.equal(older.end, newest.before);
  assert.deepEqual((await page(newest.end)).messages, newest.messages);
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
