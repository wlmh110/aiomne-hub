// node --import tsx --test packages/server/test/links.test.mts
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { Hub } from '../src/hub.js';

// The hub only sees opaque envelopes. No real credentials, files or agents are involved.
type Frame = Record<string, unknown>;
const token = randomBytes(32).toString('base64url');
const secret = () => randomBytes(32).toString('base64url');
const envelope = () => ({ enc: { v: 1, iv: randomBytes(12).toString('base64'), ct: randomBytes(36).toString('base64') } });
function link(kind: 'share' | 'pair' = 'share') {
  return {
    kind, id: randomBytes(16).toString('base64url'), proof: secret(), permission: 'read',
    expiresAt: Date.now() + (kind === 'share' ? 20 : 10) * 60_000, label: envelope(), box: envelope(),
    ...(kind === 'share' ? { agentId: 'machine', grant: envelope(), canWrite: true } : {}),
  };
}
type Invitation = ReturnType<typeof link>;
const claim = ({ id, kind, proof }: Invitation) => ({ type: 'link.open', id, kind, proof });

async function connect(url: string) {
  const ws = new WebSocket(url);
  const frames: Frame[] = [];
  const events = new EventEmitter();
  const push = (frame: Frame) => { frames.push(frame); events.emit('frame'); };
  ws.on('message', raw => push(JSON.parse(String(raw))));
  ws.on('close', code => push({ type: 'closed', code }));
  await once(ws, 'open');
  const send = (frame: Frame) => ws.send(JSON.stringify(frame));
  const next = async (expected?: string) => {
    if (!frames.length) await once(events, 'frame', { signal: AbortSignal.timeout(4000) });
    const frame = frames.shift()!;
    if (expected) assert.equal(frame.type, expected);
    return frame;
  };
  async function manage(action: string, args: Frame = {}, ok = true) {
    send({ type: 'cmd', to: 'hub', op: 'hub.link.' + action, id: action, args });
    const result = await next('result');
    assert.equal(result.id, action);
    assert.equal(result.ok, ok, String(result.error || action));
    return result.data;
  }
  return { next, send, manage };
}

async function server(t: TestContext, linkFile?: string) {
  const hub = new Hub({ token, linkFile, log() {} });
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', socket => hub.onConnection(socket));
  await once(wss, 'listening');
  const address = wss.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'ws://127.0.0.1:' + address.port;
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
  }
  t.after(stop);
  async function peer(role: 'ui' | 'agent', room = 'main', mode = 'edit', caps: Frame = { 'ai.sessionShare': 1, e2e: 1 }) {
    const client = await connect(url);
    client.send({ type: 'hello', role, token, room, agent: { id: 'machine', mode, caps } });
    await client.next('hello_ok');
    return client;
  }
  async function open(request: Frame, rejectCode?: number) {
    const client = await connect(url);
    client.send(request);
    const ready = await client.next(rejectCode ? 'closed' : 'link.ready');
    if (rejectCode) assert.equal(ready.code, rejectCode);
    return { ...client, ready };
  }
  return { hub, peer, open, stop, socket: () => connect(url) };
}

for (const mode of ['plan', 'edit', 'bypass']) {
  test(mode + ' gates direct host controls before forwarding encrypted requests', async t => {
    const s = await server(t);
    const agent = await s.peer('agent', 'main', mode);
    const ui = await s.peer('ui');
    const controls = ['exec', 'pty.create', 'pty.write', 'pty.resize', 'pty.kill', 'proc.kill', 'svc.control'];
    const allowed = ['proc.list', 'svc.list', 'ai.session', 'fs.read'];
    if (mode !== 'plan') allowed.push('ai.send', 'fs.write', 'fs.rm');
    for (const op of [...controls, ...allowed]) {
      const args = envelope();
      ui.send({ type: 'cmd', to: 'machine', id: op, op, args });
      if (mode !== 'bypass' && controls.includes(op)) {
        const denied = await ui.next('result');
        assert.equal(denied.id, op);
        assert.equal(denied.ok, false);
        assert.equal((denied.err as Frame).code, 'MODE_DENIED');
      } else {
        const forwarded = await agent.next('cmd');
        assert.equal(forwarded.op, op);
        assert.deepEqual(forwarded.args, args);
        agent.send({ type: 'result', id: forwarded.id, ok: true, data: {} });
        assert.equal((await ui.next('result')).id, op);
      }
    }
  });
}

function snapshot(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'aiomne-link-test-'));
  const file = join(directory, 'links.json');
  t.after(() => {
    unlinkSync(file);
    rmdirSync(directory);
  });
  return file;
}

for (const kind of ['pair', 'share'] as const) {
  test(kind + ' delivers exactly one box under concurrent claims and rejects replay', async t => {
    const s = await server(t);
    if (kind === 'share') await s.peer('agent');
    const owner = await s.peer('ui');
    const invitation = link(kind);
    await owner.manage('create', invitation);
    await owner.manage('create', invitation, false);
    await s.open({ ...claim(invitation), proof: secret() }, 4100);
    await s.open({ ...claim(invitation), kind: kind === 'share' ? 'pair' : 'share' }, 4100);
    const contenders = await Promise.all(Array.from({ length: 8 }, () => s.socket()));
    for (const client of contenders) client.send(claim(invitation));
    const replies = await Promise.all(contenders.map(client => client.next()));
    assert.equal(replies.filter(reply => reply.type === 'closed' && reply.code === 4100).length, 7);
    const winner = replies.findIndex(reply => reply.type === 'link.ready');
    assert.ok(winner >= 0);
    const ready = replies[winner]!;
    assert.deepEqual(ready.box, invitation.box);
    assert.equal(ready.id, invitation.id);
    for (const field of ['proof', 'grant', 'label', 'roomKey', 'token', 'agentId', 'peers']) assert.ok(!(field in ready));
    if (kind === 'pair') {
      assert.ok(!('ticket' in ready));
      assert.equal((await contenders[winner]!.next('closed')).code, 1000);
      await owner.manage('revoke', { id: invitation.id }, false);
    } else {
      assert.match(String(ready.ticket), /^[A-Za-z0-9_-]{43}$/);
    }
    await s.open(claim(invitation), 4100);
    const rows = await owner.manage('list');
    assert.ok(Array.isArray(rows) && rows.length === 1 && rows[0].usedAt);
    for (const field of ['proof', 'proofHash', 'ticket', 'ticketHash', 'box', 'roomKey']) assert.ok(!(field in rows[0]));
  });
}

test('room isolation, owner-only controls and a fixed encrypted guest route', async t => {
  const s = await server(t);
  const agent = await s.peer('agent');
  const otherAgent = await s.peer('agent', 'other');
  const owner = await s.peer('ui');
  const other = await s.peer('ui', 'other');
  const invitation = link();
  await owner.manage('create', invitation);
  assert.deepEqual(await other.manage('list'), []);
  await other.manage('update', { ...invitation, permission: 'write' }, false);
  await other.manage('revoke', { id: invitation.id }, false);
  const guest = await s.open(claim(invitation));
  assert.equal(s.hub.stats().uis, 2);
  for (const request of [
    { type: 'hello', role: 'ui', room: 'main', token },
    { type: 'sub', id: 'sub', topic: 'ai.session', to: 'machine' },
    { type: 'cmd', id: 'admin', to: 'hub', op: 'hub.link.list' },
    { type: 'cmd', id: 'send', to: 'machine', op: 'ai.send' },
    { type: 'cmd', id: 'file', to: 'machine', op: 'fs.read' },
  ]) {
    guest.send(request);
    assert.equal((await guest.next('error')).code, 'BAD_REQUEST');
  }
  assert.equal(s.hub.stats().subscriptions, 0);
  assert.equal(s.hub.stats().uis, 2);
  owner.send({ type: 'cmd', op: 'share.read', id: 'direct', to: 'machine' });
  assert.equal((await owner.next('result')).ok, false);
  const body = envelope();
  guest.send({ type: 'cmd', id: 'read', op: 'share.read', body, to: 'attacker',
    args: { linkId: 'other', grant: envelope(), permission: 'write' } });
  const cmd = await agent.next('cmd');
  assert.equal(cmd.to, 'machine');
  assert.notEqual(cmd.id, 'read');
  assert.deepEqual(cmd.args, { linkId: invitation.id, permission: 'read', expiresAt: invitation.expiresAt, grant: invitation.grant, body });
  otherAgent.send({ type: 'result', id: cmd.id, ok: true, data: envelope() });
  otherAgent.send({ type: 'ping' });
  await otherAgent.next('pong');
  assert.equal(s.hub.stats().inFlight, 1);
  const data = envelope();
  agent.send({ type: 'result', id: cmd.id, ok: true, data: { ...data, raw: 'sensitive' } });
  assert.deepEqual(await guest.next(), { type: 'result', id: 'read', ok: true, data });
  for (const result of [{ ok: true, data: 'sensitive' }, { ok: false, error: 'sensitive' }]) {
    guest.send({ type: 'cmd', id: 'read', op: 'share.read', body });
    agent.send({ type: 'result', id: (await agent.next('cmd')).id, ...result });
    const reply = await guest.next('result');
    assert.equal(reply.ok, false);
    assert.doesNotMatch(JSON.stringify(reply), /sensitive/);
  }
});

test('live permission changes cancel only pending sends, revocation cancels remaining reads and tickets', async t => {
  const s = await server(t);
  const agent = await s.peer('agent');
  const owner = await s.peer('ui');
  const invitation = link();
  const { id } = invitation;
  await owner.manage('create', invitation);
  const guest = await s.open(claim(invitation));
  const send = { type: 'cmd', op: 'share.send', id: 'write', body: envelope() };
  guest.send(send);
  assert.equal((await guest.next('result')).ok, false);

  const update = { id, permission: 'write', expiresAt: Date.now() + 60 * 60_000, grant: envelope() };
  await owner.manage('update', update);
  assert.deepEqual(await guest.next(), { type: 'link.status', state: 'online', permission: 'write', expiresAt: update.expiresAt });
  guest.send(send);
  const write = await agent.next('cmd');
  assert.equal(write.op, 'share.send');
  assert.deepEqual(write.args, { linkId: id, permission: 'write', expiresAt: update.expiresAt, grant: update.grant, body: send.body });
  guest.send({ type: 'cmd', op: 'share.read', id: 'read', body: envelope() });
  const read = await agent.next('cmd');
  await owner.manage('update', { ...update, permission: 'read', grant: envelope() });
  assert.deepEqual(await agent.next(), { type: 'cancel', id: write.id });
  const denied = await guest.next('result');
  assert.equal(denied.id, 'write');
  assert.equal(denied.ok, false);
  assert.equal((await guest.next('link.status')).permission, 'read');
  assert.equal(s.hub.stats().inFlight, 1);
  agent.send({ type: 'result', id: write.id, ok: true, data: envelope() });
  agent.send({ type: 'ping' });
  await agent.next('pong');
  guest.send(send);
  assert.equal((await guest.next('result')).ok, false);

  await owner.manage('revoke', { id });
  assert.deepEqual(await agent.next(), { type: 'cancel', id: read.id });
  assert.equal((await guest.next('link.status')).state, 'revoked');
  assert.equal((await guest.next('closed')).code, 4100);
  assert.equal(s.hub.stats().inFlight, 0);
  await s.open({ type: 'link.open', id, kind: 'share', ticket: guest.ready.ticket }, 4100);
  await owner.manage('update', update, false);
});

test('shortening the remaining lifetime expires the live socket and prevents renewal', async t => {
  const s = await server(t);
  await s.peer('agent');
  const owner = await s.peer('ui');
  const invitation = link();
  const { id } = invitation;
  await owner.manage('create', invitation);
  const guest = await s.open(claim(invitation));
  const expiresAt = Date.now() + 650;
  await owner.manage('update', { id, permission: 'read', grant: envelope(), expiresAt });
  assert.equal((await guest.next('link.status')).expiresAt, expiresAt);
  assert.equal((await guest.next('link.status')).state, 'expired');
  assert.ok(Date.now() >= expiresAt);
  assert.equal((await guest.next('closed')).code, 4101);
  await s.open({ type: 'link.open', id, kind: 'share', ticket: guest.ready.ticket }, 4101);
  await owner.manage('update', invitation, false);
});

test('creation bounds, encrypted envelopes and read-only limits are enforced before and after claim', async t => {
  const s = await server(t);
  await s.peer('agent');
  const owner = await s.peer('ui');
  for (const patch of [
    { id: 'not-an-id' }, { proof: 'bad' }, { grant: {} }, { box: 'plaintext' }, { label: null },
    { permission: 'admin' }, { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 8 * 86400000 },
    { permission: 'write', canWrite: false }, { agentId: 'offline' },
  ]) await owner.manage('create', { ...link(), ...patch }, false);
  const pair = link('pair');
  await owner.manage('create', { ...pair, expiresAt: Date.now() + 660000 }, false);
  await owner.manage('create', pair);
  await owner.manage('update', pair, false);
  await owner.manage('revoke', { id: pair.id });
  await s.open(claim(pair), 4100);

  const invitation = { ...link(), canWrite: false };
  await owner.manage('create', invitation);
  const upgrade = { ...invitation, permission: 'write', canWrite: true };
  await owner.manage('update', upgrade, false);
  await s.open(claim(invitation));
  await owner.manage('update', upgrade, false);
  await s.peer('agent', 'plan', 'plan');
  const plan = await s.peer('ui', 'plan');
  await plan.manage('create', { ...link(), permission: 'write' }, false);
  await s.peer('agent', 'plain', 'edit', { 'ai.sessionShare': 1 });
  const plain = await s.peer('ui', 'plain');
  await plain.manage('create', link(), false);
});

test('snapshot persists one-use claims, ticket resumption, replacement and revocation across hub restarts', async t => {
  const file = snapshot(t);
  const first = await server(t, file);
  await first.peer('agent');
  const owner = await first.peer('ui');
  const fresh = link('pair');
  const invitation = link();
  await owner.manage('create', fresh);
  await owner.manage('create', invitation);
  const guest = await first.open(claim(invitation));
  const ticket = guest.ready.ticket;
  assert.equal(typeof ticket, 'string');
  const raw = readFileSync(file, 'utf8');
  for (const value of [token, invitation.proof, fresh.proof, ticket, invitation.box.enc.ct]) {
    assert.ok(!raw.includes(String(value)));
  }
  await first.stop();

  const second = await server(t, file);
  const restored = await second.peer('ui');
  await second.open(claim(invitation), 4100);
  assert.deepEqual((await second.open(claim(fresh))).ready.box, fresh.box);
  const resume = { type: 'link.open', kind: 'share', id: invitation.id, ticket };
  await second.open({ ...resume, ticket: secret() }, 4100);
  const one = await second.open(resume);
  assert.ok(!('box' in one.ready) && !('ticket' in one.ready));
  const two = await second.open(resume);
  assert.equal((await one.next('link.status')).state, 'replaced');
  assert.equal((await one.next('closed')).code, 4100);
  await restored.manage('revoke', { id: invitation.id });
  assert.equal((await two.next('link.status')).state, 'revoked');
  await second.stop();

  const third = await server(t, file);
  await third.open(resume, 4100);
  await third.open(claim(fresh), 4100);
  const records = await (await third.peer('ui')).manage('list');
  assert.ok(Array.isArray(records) && records.some(row => row.id === invitation.id && row.revokedAt));
});

test('a legacy share worker is authenticated, isolated from owner requests and retired on upgrade', async t => {
  const s = await server(t);
  const agent = await s.peer('agent', 'main', 'edit', { ai: 1, e2e: 1 });
  const owner = await s.peer('ui');
  const request = { type: 'share.bridge', token, room: 'main', agentId: 'machine' };
  const rogue = await s.socket();
  rogue.send({ ...request, token: secret() });
  assert.equal((await rogue.next('closed')).code, 4003);
  const bridge = await s.socket();
  bridge.send(request);
  await bridge.next('bridge.ready');
  const invitation = link();
  await owner.manage('create', invitation);
  const guest = await s.open(claim(invitation));
  guest.send({ type: 'cmd', op: 'share.read', id: 'r', body: envelope() });
  const req = await bridge.next('cmd');
  assert.equal(req.op, 'share.read');
  owner.send({ type: 'cmd', to: 'machine', op: 'ai.session', id: 'u', args: {} });
  const normal = await agent.next('cmd');
  assert.equal(normal.op, 'ai.session');
  bridge.send({ type: 'result', id: normal.id, ok: true, data: 'spoofed' });
  bridge.send({ type: 'result', id: req.id, ok: true, data: envelope() });
  assert.equal((await guest.next('result')).ok, true);
  agent.send({ type: 'result', id: normal.id, ok: true, data: 'native' });
  assert.equal((await owner.next('result')).data, 'native');
  const native = await s.peer('agent');
  assert.equal((await bridge.next('closed')).code, 4110);
  guest.send({ type: 'cmd', op: 'share.read', id: 'new', body: envelope() });
  assert.equal((await native.next('cmd')).op, 'share.read');
});

test('a failed snapshot commit never releases or consumes a one-use pairing box', async t => {
  const file = snapshot(t);
  const s = await server(t, file);
  const owner = await s.peer('ui');
  const invitation = link('pair');
  await owner.manage('create', invitation);
  // A directory in the temporary file slot forces the write to fail, including on Windows.
  mkdirSync(file + '.tmp');
  try {
    await s.open(claim(invitation), 4100);
    const rows = await owner.manage('list');
    assert.ok(Array.isArray(rows) && rows.length === 1 && !rows[0].usedAt);
  } finally {
    rmdirSync(file + '.tmp');
  }
  assert.deepEqual((await s.open(claim(invitation))).ready.box, invitation.box);
});
