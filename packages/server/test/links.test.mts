// node --import tsx --test packages/server/test/links.test.mts
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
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
const identity = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: (id: string, nonce: unknown, role = 'device') => sign('sha256', Buffer.from('aiomne.' + role + '.v1/' + id + '/' + nonce),
      { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  };
};
const key = identity();
const claim = ({ id, kind, proof }: Invitation, signer = key) => ({
  type: 'link.open', id, kind, proof, publicKey: kind === 'pair' ? signer.publicKey : undefined,
});
const deviceCaps = { 'ai.sessionShare': 1, 'device.pair': 1, e2e: 1 };
const ownerCaps = { ...deviceCaps, 'agent.invite': 1 };
const machineInvite = () => ({ id: randomBytes(16).toString('base64url'), proof: secret(), box: envelope(), ownerBox: envelope() });
const machineClaim = ({ id, proof }: ReturnType<typeof machineInvite>, signer = key) =>
  ({ type: 'agent.claim', id, proof, publicKey: signer.publicKey, name: 'Laptop' });
const invite = ({ id, proof, box }: Invitation, mode = 'edit') => ({ id, proof, box, mode, grant: envelope(), name: 'Phone' });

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
  async function manageDevices(action: string, args: Frame = {}, ok = true) {
    send({ type: 'device.manage', requestId: action, action, ...args });
    const result = await next('device.result');
    assert.equal(result.requestId, action);
    assert.equal(result.ok, ok, String(result.error || action));
    assert.ok(Array.isArray(result.devices) && Array.isArray(result.agents));
    return { devices: result.devices as Frame[], agents: result.agents as Frame[], expiresAt: result.expiresAt };
  }
  async function devices(action: string, args: Frame = {}, ok = true) {
    return (await manageDevices(action, args, ok)).devices;
  }
  return { next, send, manage, manageDevices, devices, disconnect: () => ws.close() };
}

async function server(t: TestContext, linkFile?: string, config: { token?: string; allowedRooms?: Set<string> } = {}) {
  const hub = new Hub({ token, linkFile, log() {}, ...config });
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
  async function peer(role: 'ui' | 'agent', room = 'main', mode = 'edit', caps: Frame = { 'ai.sessionShare': 1, e2e: 1 }, id = 'machine') {
    const client = await connect(url);
    client.send({ type: 'hello', role, token: config.token ?? token, room, agent: { id, mode, caps } });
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
  async function login(id: string, signer = key, refused = false) {
    const client = await connect(url);
    client.send({ type: 'device.hello', id });
    const { nonce } = await client.next('device.challenge');
    const signature = signer.sign(id, nonce);
    client.send({ type: 'device.auth', signature });
    const ready = await client.next(refused ? 'closed' : 'hello_ok');
    if (refused) assert.equal(ready.code, 4003);
    return { ...client, ready, signature };
  }
  async function agentLogin(id: string, signer = key, refused = false, domain = 'agent') {
    const client = await connect(url);
    client.send({ type: 'agent.hello', id });
    const { nonce } = await client.next('agent.challenge');
    const signature = signer.sign(id, nonce, domain);
    // The machine cannot change its room, pick an existing ID or grant itself administration.
    client.send({ type: 'agent.auth', room: 'other', signature, agent: { id: 'machine', mode: 'edit', caps: ownerCaps } });
    const ready = await client.next(refused ? 'closed' : 'hello_ok');
    if (refused) assert.equal(ready.code, 4003);
    else assert.equal(ready.self, 'joined-' + id);
    return { ...client, ready, signature };
  }
  return { hub, peer, open, login, agentLogin, stop, socket: () => connect(url) };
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
    const desktop = await s.peer('agent', 'main', 'edit', deviceCaps);
    const owner = await s.peer('ui');
    const invitation = link(kind);
    const issue = (ok = true) => kind === 'share' ? owner.manage('create', invitation, ok)
      : desktop.devices('create', invite(invitation), ok);
    await issue();
    await issue(false);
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
    const rows = kind === 'pair' ? await desktop.devices('list') : await owner.manage('list');
    assert.ok(Array.isArray(rows) && rows.length === 1 && (rows[0].usedAt || rows[0].pairedAt));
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

test('a guest can transfer a 45.5 MiB attachment without exhausting chat quotas or gaining filesystem access', async t => {
  const s = await server(t);
  const agent = await s.peer('agent', 'main', 'plan');
  const owner = await s.peer('ui');
  const invitation = { ...link(), canWrite: false };
  await owner.manage('create', invitation);
  const guest = await s.open(claim(invitation));
  for (const op of ['fs.stat', 'fs.read', 'fs.list']) {
    guest.send({ type: 'cmd', op, id: 'denied', body: envelope() });
    assert.equal((await guest.next('error')).code, 'BAD_REQUEST');
  }
  owner.send({ type: 'cmd', to: 'machine', op: 'share.file', id: 'direct', args: {} });
  assert.equal((await owner.next('result')).ok, false);
  const body = envelope();
  const send = (id: string, op = 'share.file') => guest.send({ type: 'cmd', op, id, body,
    to: 'another-machine', path: 'ignored', args: { grant: envelope(), permission: 'write' } });
  // Model the number of requests; one full-size double-Base64 response verifies the frame limit.
  const count = 2 + Math.ceil(45.5 * 1024 / 384);
  for (let i = 0; i < count; i++) {
    const id = 'file' + i;
    send(id);
    const cmd = await agent.next('cmd');
    assert.equal(cmd.op, 'share.file');
    assert.equal(cmd.to, 'machine');
    assert.deepEqual(cmd.args, { linkId: invitation.id, grant: invitation.grant, permission: 'read', expiresAt: invitation.expiresAt, body });
    const data = envelope();
    if (i === 1) data.enc.ct = 'A'.repeat(701000);
    agent.send({ type: 'result', id: cmd.id, ok: true, data: { ...data, path: 'never forward' } });
    assert.deepEqual(await guest.next('result'), { type: 'result', id, ok: true, data });
  }
  send('chat', 'share.read');
  const chat = await agent.next('cmd');
  assert.equal(chat.op, 'share.read');
  agent.send({ type: 'result', id: chat.id, ok: true, data: envelope() });
  assert.equal((await guest.next('result')).ok, true);
  send('write', 'share.send');
  assert.equal((await guest.next('result')).ok, false);
  assert.equal(s.hub.stats().inFlight, 0);
});

test('file reads limit concurrency, bound both envelopes and reject congestion without blocking conversation traffic', async t => {
  const s = await server(t);
  const agent = await s.peer('agent');
  const owner = await s.peer('ui');
  const invitation = { ...link(), permission: 'write' };
  await owner.manage('create', invitation);
  const guest = await s.open(claim(invitation));
  const request = (id: string, body: unknown = envelope()) => guest.send({ type: 'cmd', op: 'share.file', id, body });
  const big = envelope();
  big.enc.ct = 'x'.repeat(800 * 1024);
  for (const body of [{ ref: 'plaintext' }, big]) {
    request('bad', body);
    assert.equal((await guest.next('result')).ok, false);
  }
  const socket = s.hub['guests'].get(invitation.id)!.ws;
  let buffered = 5 * 1024 * 1024;
  Object.defineProperty(socket, 'bufferedAmount', { get: () => buffered, configurable: true });
  request('congested');
  assert.equal((await guest.next('result')).ok, false);
  buffered = 0;
  const ids = [];
  for (let i = 0; i < 4; i++) {
    request('p' + i);
    const cmd = await agent.next('cmd');
    assert.equal((cmd.args as Frame).permission, 'write');
    ids.push(cmd.id);
  }
  request('excess');
  assert.equal((await guest.next('result')).ok, false);
  assert.equal(s.hub.stats().inFlight, 4);
  agent.send({ type: 'result', id: ids.shift(), ok: true, data: big });
  assert.equal((await guest.next('result')).ok, false);
  buffered = 5 * 1024 * 1024;
  agent.send({ type: 'result', id: ids.shift(), ok: true, data: envelope() });
  assert.equal((await guest.next('result')).ok, false);
  buffered = 0;
  await owner.manage('update', { id: invitation.id, permission: 'read', expiresAt: invitation.expiresAt, grant: envelope() });
  assert.equal((await guest.next('link.status')).permission, 'read');
  agent.send({ type: 'result', id: ids.shift(), ok: true, data: envelope() });
  assert.equal((await guest.next('result')).ok, true);
  await owner.manage('revoke', { id: invitation.id });
  assert.deepEqual(await agent.next('cancel'), { type: 'cancel', id: ids[0] });
  assert.equal((await guest.next('link.status')).state, 'revoked');
  assert.equal(s.hub.stats().inFlight, 0);
});

test('the aggregate file window is per computer, releases on revocation and leaves room for chat', async t => {
  const s = await server(t);
  const agent = await s.peer('agent');
  const owner = await s.peer('ui');
  const share = async () => {
    const invitation = link();
    await owner.manage('create', invitation);
    const guest = await s.open(claim(invitation));
    return { guest, invitation };
  };
  const first = await share(), second = await share(), third = await share();
  const request = (id: string) => ({ type: 'cmd', op: 'share.file', id, body: envelope() });
  for (const { guest } of [first, second]) {
    for (let i = 0; i < 4; i++) {
      guest.send(request('f' + i));
      assert.equal((await agent.next('cmd')).op, 'share.file');
    }
  }
  third.guest.send(request('blocked'));
  assert.equal((await third.guest.next('result')).ok, false);
  third.guest.send({ ...request('conversation'), op: 'share.read' });
  const read = await agent.next('cmd');
  assert.equal(read.op, 'share.read');
  agent.send({ type: 'result', id: read.id, ok: true, data: envelope() });
  assert.equal((await third.guest.next('result')).ok, true);
  await owner.manage('revoke', { id: first.invitation.id });
  for (let i = 0; i < 4; i++) await agent.next('cancel');
  assert.equal(s.hub.stats().inFlight, 4);
  third.guest.send(request('resumed'));
  const resumed = await agent.next('cmd');
  assert.equal(resumed.op, 'share.file');
  agent.send({ type: 'result', id: resumed.id, ok: true, data: envelope() });
  assert.equal((await third.guest.next('result')).ok, true);
});

test('two tabs editing the same attachment grant commit once and only notify the guest once', async t => {
  const s = await server(t);
  const agent = await s.peer('agent', 'main', 'edit', deviceCaps);
  const pair = link('pair');
  await agent.devices('create', invite(pair));
  await s.open(claim(pair));
  const tabs = await Promise.all([s.login(pair.id), s.login(pair.id)]);
  const invitation = link();
  const { id, permission, expiresAt } = invitation;
  await tabs[0].manage('create', invitation);
  const guest = await s.open(claim(invitation));
  const changes = await Promise.all(tabs.map(async (tab, i) => {
    const [row] = await tab.manage('list') as Invitation[];
    assert.deepEqual(row?.grant, invitation.grant);
    return { id, permission, expiresAt: expiresAt + i * 60_000, grant: envelope(),
      prevGrantIv: row!.grant!.enc.iv, attachmentsChanged: true };
  }));
  for (const [i, tab] of tabs.entries())
    tab.send({ type: 'cmd', to: 'hub', id: 'edit', op: 'hub.link.update', args: changes[i] });
  const results = await Promise.all(tabs.map(tab => tab.next('result')));
  assert.deepEqual(results.map(row => row.ok).sort(), [false, true]);
  const winner = results.findIndex(row => row.ok);
  const saved = changes[winner]!;
  const other = tabs[1 - winner]!;
  const [record] = await other.manage('list') as Invitation[];
  assert.deepEqual(record?.grant, saved.grant);
  assert.equal(record?.expiresAt, saved.expiresAt);
  const status = await guest.next('link.status');
  assert.equal(status.attachmentsRevision, 1);
  assert.equal(status.expiresAt, saved.expiresAt);

  // A subsequent successful save acts as a barrier: no extra status from the
  // rejected tab may have been queued between the two committed revisions.
  await other.manage('update', { ...saved, grant: envelope(), prevGrantIv: saved.grant.enc.iv });
  assert.equal((await guest.next('link.status')).attachmentsRevision, 2);
  await other.manage('revoke', { id });
  assert.equal((await guest.next('link.status')).state, 'revoked');
});

test('attachment edits cancel only that link’s file requests, discard late replies and survive guest reconnect', async t => {
  const s = await server(t);
  const agent = await s.peer('agent', 'main', 'edit', deviceCaps);
  const pair = link('pair');
  await agent.devices('create', invite(pair));
  await s.open(claim(pair));
  const owner = await s.login(pair.id);
  const invitation = link(), other = link();
  const { id, permission } = invitation;
  await owner.manage('create', invitation);
  await owner.manage('create', other);
  const guest = await s.open(claim(invitation)), neighbor = await s.open(claim(other));
  const file = (id: string) => ({ type: 'cmd', op: 'share.file', id, body: envelope() });
  const ids = ['file0', 'file1', 'file2', 'file3'];
  const pending = new Set<unknown>();
  for (const id of ids) {
    guest.send(file(id));
    pending.add((await agent.next('cmd')).id);
  }
  guest.send({ type: 'cmd', op: 'share.read', id: 'chat', body: envelope() });
  const chat = await agent.next('cmd');
  neighbor.send(file('unrelated'));
  const unrelated = await agent.next('cmd');

  const extension = { id, permission, expiresAt: invitation.expiresAt + 60_000,
    prevGrantIv: invitation.grant!.enc.iv, grant: envelope() };
  await owner.manage('update', extension);
  assert.equal((await guest.next('link.status')).expiresAt, extension.expiresAt);
  assert.equal(s.hub.stats().inFlight, ids.length + 2);
  const update = { ...extension, prevGrantIv: extension.grant.enc.iv, grant: envelope(), attachmentsChanged: true };
  await owner.manage('update', update);
  const denied = new Set<unknown>(), cancelled = new Set<unknown>();
  for (let i = 0; i < ids.length; i++) {
    const reply = await guest.next('result');
    assert.equal(reply.ok, false);
    denied.add(reply.id);
    cancelled.add((await agent.next('cancel')).id);
  }
  assert.deepEqual(denied, new Set(ids));
  assert.deepEqual(cancelled, pending);
  const status = await guest.next('link.status');
  assert.equal(status.attachmentsRevision, 1);
  assert.equal(status.state, 'online');
  assert.equal(s.hub.stats().inFlight, 2);
  for (const id of pending) agent.send({ type: 'result', id, ok: true, data: envelope() });
  for (const [client, request, id] of [[guest, chat, 'chat'], [neighbor, unrelated, 'unrelated']] as const) {
    const data = envelope();
    agent.send({ type: 'result', id: request.id, ok: true, data });
    assert.deepEqual(await client.next('result'), { type: 'result', id, ok: true, data });
  }
  // All four file slots are reusable under the updated grant.
  const fresh = [];
  for (const id of ids) {
    guest.send(file(id));
    const cmd = await agent.next('cmd');
    assert.deepEqual((cmd.args as Frame).grant, update.grant);
    fresh.push(cmd.id);
  }
  for (const id of fresh) {
    agent.send({ type: 'result', id, ok: true, data: envelope() });
    assert.equal((await guest.next('result')).ok, true);
  }
  assert.equal(s.hub.stats().inFlight, 0);
  const resumed = await s.open({ type: 'link.open', id, kind: 'share', ticket: guest.ready.ticket });
  assert.equal(resumed.ready.attachmentsRevision, 1);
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
  const agent = await s.peer('agent');
  const owner = await s.peer('ui');
  const invitation = link();
  const { id } = invitation;
  await owner.manage('create', invitation);
  const guest = await s.open(claim(invitation));
  guest.send({ type: 'cmd', op: 'share.file', id: 'file', body: envelope() });
  const pending = await agent.next('cmd');
  const expiresAt = Date.now() + 650;
  await owner.manage('update', { id, permission: 'read', grant: envelope(), expiresAt });
  assert.equal((await guest.next('link.status')).expiresAt, expiresAt);
  assert.equal((await guest.next('link.status')).state, 'expired');
  assert.ok(Date.now() >= expiresAt);
  assert.equal((await guest.next('closed')).code, 4101);
  assert.deepEqual(await agent.next('cancel'), { type: 'cancel', id: pending.id });
  assert.equal(s.hub.stats().inFlight, 0);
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
  await owner.manage('create', pair, false);
  await owner.manage('update', pair, false);
  await owner.manage('revoke', { id: pair.id }, false);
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
  const desktop = await first.peer('agent', 'main', 'edit', deviceCaps);
  const owner = await first.peer('ui');
  const fresh = link('pair');
  const invitation = link();
  await desktop.devices('create', invite(fresh));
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
  const desktop = await s.peer('agent', 'main', 'edit', deviceCaps);
  const invitation = link('pair');
  await desktop.devices('create', invite(invitation));
  // A directory in the temporary file slot forces the write to fail, including on Windows.
  mkdirSync(file + '.tmp');
  try {
    await s.open(claim(invitation), 4100);
    const rows = await desktop.devices('list');
    assert.ok(Array.isArray(rows) && rows.length === 1 && !rows[0]?.pairedAt);
  } finally {
    rmdirSync(file + '.tmp');
  }
  assert.deepEqual((await s.open(claim(invitation))).ready.box, invitation.box);
});

test('a failed revoke remains visible and can be retried without losing the device or its shares', async t => {
  const file = snapshot(t);
  const s = await server(t, file);
  const desktop = await s.peer('agent', 'main', 'edit', deviceCaps);
  const pair = link('pair');
  await desktop.devices('create', invite(pair));
  await s.open(claim(pair));
  const owner = await s.login(pair.id);
  const share = link();
  await owner.manage('create', share);
  const guest = await s.open(claim(share));
  const snapshotBefore = readFileSync(file, 'utf8');
  mkdirSync(file + '.tmp');
  try {
    await desktop.devices('revoke', { id: pair.id }, false);
    assert.equal(readFileSync(file, 'utf8'), snapshotBefore);
    assert.equal((await desktop.devices('list'))[0]?.online, true);
    assert.equal((await owner.manage('list') as Frame[])[0]?.id, share.id);
  } finally {
    rmdirSync(file + '.tmp');
  }
  await desktop.devices('revoke', { id: pair.id });
  assert.equal((await owner.next('closed')).code, 4003);
  assert.equal((await guest.next('link.status')).state, 'revoked');
  await s.stop();
  const next = await server(t, file);
  await next.login(pair.id, key, true);
  await next.open({ type: 'link.open', id: share.id, kind: 'share', ticket: guest.ready.ticket }, 4100);
});

test('one-use machine invitation commits once, then requires a machine-specific signature on every connection', async t => {
  const file = snapshot(t);
  const s = await server(t, file);
  const owner = await s.peer('agent', 'main', 'edit', ownerCaps);
  const other = await s.peer('agent', 'other', 'edit', ownerCaps);
  const legacy = await s.peer('agent', 'legacy', 'edit', deviceCaps);
  const invite = machineInvite(), { id, box, ownerBox } = invite;
  const request = { ...machineClaim(invite), name: '  Lab\n' + 'x'.repeat(90) };
  await legacy.manageDevices('agent.create', invite, false);
  for (const patch of [{ proof: 'bad' }, { box: {} }, { ownerBox: null }, { expiresAt: Date.now() + 1 }])
    await owner.manageDevices('agent.create', { ...invite, ...patch }, false);
  const created = await owner.manageDevices('agent.create', invite);
  assert.equal(created.agents.length, 1);
  const pending = created.agents[0]!;
  assert.equal(Number(created.expiresAt) - Number(pending.createdAt), 600000);
  assert.equal(pending.expiresAt, created.expiresAt);
  assert.deepEqual(pending.ownerBox, ownerBox);
  assert.deepEqual(pending.missing, []);
  assert.equal(pending.online, false);
  assert.ok(!('proof' in pending || 'box' in pending || 'proofHash' in pending));
  await owner.manageDevices('agent.create', invite, false);
  assert.deepEqual((await other.manageDevices('list')).agents, []);
  await other.manageDevices('agent.revoke', { id }, false);
  await s.agentLogin(id, key, true);
  await s.open({ ...request, proof: secret() }, 4100);
  await s.open({ ...request, publicKey: secret() }, 4100);
  await s.open({ ...request, type: 'link.open', kind: 'pair' }, 4100);
  mkdirSync(file + '.tmp');
  try { await s.open(request, 4100); } finally { rmdirSync(file + '.tmp'); }
  const contenders = await Promise.all(Array.from({ length: 5 }, () => s.socket()));
  for (const client of contenders) client.send(request);
  const replies = await Promise.all(contenders.map(c => c.next()));
  const winner = replies.findIndex(r => r.type === 'agent.ready');
  assert.deepEqual(replies[winner], { type: 'agent.ready', id, box });
  assert.equal(replies.filter(r => r.type === 'closed' && r.code === 4100).length, 4);
  assert.equal((await contenders[winner]!.next('closed')).code, 1000);
  const persisted = readFileSync(file, 'utf8');
  for (const value of [token, invite.proof, box.enc.ct, 'proofHash']) assert.ok(!persisted.includes(value));
  await s.agentLogin(id, identity(), true);
  await s.agentLogin(id, key, true, 'device');
  await s.login(id, key, true);
  const agent = await s.agentLogin(id);
  const machine = 'joined-' + id;
  const peers = agent.ready.peers as Frame[];
  assert.deepEqual(peers.map(p => p.id), [machine]);
  assert.equal((peers[0]!.caps as Frame)['agent.invite'], undefined);
  assert.equal(peers[0]!.name, 'Lab' + 'x'.repeat(77));
  assert.deepEqual(s.hub.listAgents('main', token).map(p => p.id), ['machine', machine]);
  assert.deepEqual(s.hub.listAgents('other', token).map(p => p.id), ['machine']);
  const listed = (await owner.manageDevices('list')).agents[0]!;
  assert.ok(listed.online && listed.pairedAt && !listed.expiresAt && !listed.publicKey);
  const replay = await s.socket();
  replay.send({ type: 'agent.hello', id });
  await replay.next('agent.challenge');
  replay.send({ type: 'agent.auth', signature: agent.signature, agent: { caps: ownerCaps } });
  assert.equal((await replay.next('closed')).code, 4003);
  for (const action of ['list', 'agent.create', 'agent.revoke', 'revoke']) {
    const denied = await agent.manageDevices(action, invite, false);
    assert.deepEqual(denied.agents, []);
    assert.deepEqual(denied.devices, []);
  }
  for (const frame of [{ type: 'cmd', op: 'hub.peers', id: 'x', to: 'hub' }, { type: 'share.bridge' }, { type: 'hello', role: 'ui' }]) {
    agent.send(frame);
    await agent.next('error');
  }
  const collision = await s.socket();
  collision.send({ type: 'hello', token, room: 'main', role: 'agent', agent: { id: machine, caps: ownerCaps } });
  assert.equal((await collision.next('closed')).code, 4003);
  const unclaimed = machineInvite();
  await owner.manageDevices('agent.create', unclaimed);
  await s.stop();
  for (const config of [{ token: secret() }, { allowedRooms: new Set(['other']) }]) {
    const changed = await server(t, file, config);
    await changed.agentLogin(id, key, true);
    await changed.open(machineClaim(unclaimed), 4100);
    await changed.stop();
  }
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  rows.find((r: Frame) => r.id === unclaimed.id).expiresAt = Date.now() - 1;
  writeFileSync(file, JSON.stringify(rows));
  const again = await server(t, file);
  await again.open(machineClaim(unclaimed), 4100);
  await again.open(request, 4100);
  await again.agentLogin(id);
});

test('new browser grants sync to owner Agents, including pending devices, and stale updates fail atomically', async t => {
  const file = snapshot(t);
  const s = await server(t, file);
  const owner = await s.peer('agent', 'main', 'edit', ownerCaps);
  const otherOwner = await s.peer('agent', 'main', 'edit', ownerCaps, 'other');
  const otherRoom = await s.peer('agent', 'elsewhere', 'edit', ownerCaps);
  const machine = machineInvite(), { id } = machine;
  await owner.manageDevices('agent.create', machine);
  const a = invite(link('pair')), b = invite(link('pair'));
  for (const device of [a, b]) {
    await owner.manageDevices('create', device);
    for (const agent of [owner, otherOwner]) await agent.next('agent.sync');
  }
  const different = invite(link('pair'));
  await otherRoom.manageDevices('create', different);
  await otherRoom.next('agent.sync');
  const connecting = await s.peer('agent', 'main', 'edit', ownerCaps, 'connecting');
  await connecting.next('agent.sync');
  const missing = async () => (await connecting.manageDevices('list')).agents[0]!.missing;
  assert.deepEqual(await missing(), [a.id, b.id]);
  const wrap = (d: typeof a) => ({ id: d.id, iv: d.grant.enc.iv, grant: envelope() });
  const one = wrap(a), two = wrap(b);
  for (const wrong of [wrap(different), { ...two, iv: one.iv }, { ...two, grant: null }]) {
    await owner.manageDevices('agent.grant', { id, grants: [one, wrong] }, false);
    assert.deepEqual(await missing(), [a.id, b.id]);
  }
  await owner.manageDevices('agent.grant', { id, grants: [one, two] });
  assert.deepEqual(await missing(), []);
  const fresh = await s.peer('agent', 'main', 'edit', ownerCaps, 'fresh');
  await fresh.manageDevices('list'); // already in sync, no startup notification
  await owner.manageDevices('update', { id: a.id, mode: 'plan', grant: envelope() });
  for (const agent of [owner, otherOwner, connecting, fresh]) await agent.next('agent.sync');
  assert.deepEqual(await missing(), [a.id]);
  await owner.manageDevices('agent.grant', { id, grants: [one] }, false);
  await owner.manageDevices('revoke', { id: b.id });
  for (const value of [one.grant.enc.ct, two.grant.enc.ct]) assert.ok(!readFileSync(file, 'utf8').includes(value));
  await owner.manageDevices('agent.revoke', { id });
  await s.open(machineClaim(machine), 4100);
  assert.deepEqual((await owner.manageDevices('list')).agents, []);
});

test('joined desktops require their own device wrapper on commands, subscriptions and shares, with live revocation', async t => {
  const file = snapshot(t);
  const s = await server(t, file);
  const owner = await s.peer('agent', 'main', 'edit', ownerCaps);
  const browser = link('pair'), original = invite(browser);
  await owner.manageDevices('create', original);
  await owner.next('agent.sync');
  const machine = machineInvite(), { id } = machine;
  const to = 'joined-' + id;
  assert.deepEqual((await owner.manageDevices('agent.create', machine)).agents[0]!.missing, [browser.id]);
  const claimSocket = await s.socket();
  claimSocket.send(machineClaim(machine));
  await claimSocket.next('agent.ready');
  const joined = await s.agentLogin(id);
  await s.open(claim(browser));
  const phone = await s.login(browser.id);
  const native = await s.peer('ui');
  assert.deepEqual((phone.ready.peers as Frame[]).map(p => p.id), ['machine']);
  const cmd = { type: 'cmd', id: 'read', op: 'fs.read', to, args: envelope(), device: original };
  const sub = { type: 'sub', id: 'sub', topic: 'logs', to, args: envelope(), device: original };
  const share = { ...link(), agentId: to, permission: 'write' };
  const denied = async (client: Awaited<ReturnType<typeof connect>>) => {
    client.send(cmd);
    assert.equal((await client.next('result')).ok, false);
    client.send(sub);
    await client.next('error');
    await client.manage('create', share, false);
  };
  await denied(phone);
  const wrapper = envelope();
  const grant = { id: browser.id, grant: wrapper, iv: original.grant.enc.iv };
  const expected = { id: browser.id, grant: wrapper, mode: 'edit' };
  await owner.manageDevices('agent.grant', { id, grants: [grant] });
  assert.deepEqual(((await phone.next('peers')).peers as Frame[]).map(p => p.id), ['machine', to]);
  await native.next('peers');
  await denied(native);
  phone.send({ ...cmd, to: 'machine' });
  const normal = await owner.next('cmd');
  assert.deepEqual((normal.device as Frame).grant, original.grant);
  owner.send({ type: 'result', id: normal.id, ok: true, data: envelope() });
  await phone.next('result');
  phone.send(cmd);
  assert.deepEqual((await joined.next('cmd')).device, expected);
  phone.send(sub);
  assert.deepEqual((await joined.next('sub')).device, expected);
  await phone.manage('create', share);
  const guest = await s.open(claim(share));
  const read = { type: 'cmd', op: 'share.read', id: 'r', body: envelope() };
  guest.send(read);
  const forwarded = await joined.next('cmd');
  assert.deepEqual(forwarded.device, expected);
  joined.send({ type: 'result', id: forwarded.id, ok: true, data: envelope() });
  assert.equal((await guest.next('result')).ok, true);
  const revision = envelope();
  await owner.manageDevices('update', { id: browser.id, mode: 'plan', grant: revision });
  await owner.next('agent.sync');
  await joined.next('unsub');
  await joined.next('cancel');
  assert.equal((await phone.next('closed')).code, 4102);
  assert.equal((await guest.next('link.status')).permission, 'read');
  guest.send(read);
  assert.equal((await guest.next('result')).ok, false);
  const revised = { id: browser.id, grant: envelope(), iv: revision.enc.iv };
  await owner.manageDevices('agent.grant', { id, grants: [revised] });
  const again = await s.login(browser.id);
  again.send(cmd);
  assert.deepEqual((await joined.next('cmd')).device, { id: browser.id, mode: 'plan', grant: revised.grant });
  again.send(sub);
  await joined.next('sub');
  guest.send(read);
  const pendingGuestRequest = await joined.next('cmd');
  assert.deepEqual((pendingGuestRequest.device as Frame).grant, revised.grant);
  mkdirSync(file + '.tmp');
  try { await owner.manageDevices('agent.revoke', { id }, false); } finally { rmdirSync(file + '.tmp'); }
  assert.equal(s.hub.stats().inFlight, 2);
  assert.equal(s.hub.stats().subscriptions, 1);
  await owner.manageDevices('agent.revoke', { id });
  assert.equal(s.hub.stats().inFlight, 0);
  assert.equal(s.hub.stats().subscriptions, 0);
  assert.equal(s.hub.stats().agents, 1);
  assert.equal((await guest.next('link.status')).state, 'revoked');
  assert.equal((await joined.next('cancel')).id, pendingGuestRequest.id);
  assert.equal((await joined.next('closed')).code, 4003);
  await again.next('gap');
  assert.equal((await again.next('result')).ok, false);
  assert.deepEqual(((await again.next('peers')).peers as Frame[]).map(p => p.id), ['machine']);
  await s.agentLogin(id, key, true);
  await s.open({ type: 'link.open', kind: 'share', id: share.id, ticket: guest.ready.ticket }, 4100);
  await s.stop();
  const restored = await server(t, file);
  await restored.agentLogin(id, key, true);
  await restored.open(machineClaim(machine), 4100);
});

test('device authentication is bound to one socket, room, current token and persisted public key', async t => {
  const file = snapshot(t);
  const s = await server(t, file);
  const desktop = await s.peer('agent', 'main', 'edit', deviceCaps);
  const other = await s.peer('agent', 'other', 'edit', deviceCaps);
  const legacy = await s.peer('agent', 'legacy');
  const pair = link('pair'), args = invite(pair);
  await legacy.devices('create', args, false);
  await desktop.devices('create', { ...args, expiresAt: Date.now() + 3000 }, false);
  const [pending] = await desktop.devices('create', args);
  assert.equal(Number(pending?.expiresAt) - Number(pending?.createdAt), 600000);
  assert.equal(pending?.online, false);
  assert.equal(pending?.pairedAt, undefined);
  assert.deepEqual(await other.devices('list'), []);
  await other.devices('update', { id: pair.id, mode: 'bypass', grant: envelope() }, false);
  await other.devices('revoke', { id: pair.id }, false);
  await s.login(pair.id, key, true);
  for (const publicKey of [undefined, null, 'malformed', secret()]) await s.open({ ...claim(pair), publicKey }, 4100);
  await s.open(claim(pair));
  await s.login(pair.id, identity(), true);
  const first = await s.login(pair.id);
  const repeat = await s.socket();
  repeat.send({ type: 'device.hello', id: pair.id });
  await repeat.next('device.challenge');
  repeat.send({ type: 'device.auth', signature: first.signature });
  assert.equal((await repeat.next('closed')).code, 4003);
  assert.deepEqual(await first.manage('list'), []);
  const [row] = await desktop.devices('list');
  assert.ok(row?.online && row.pairedAt && !row.expiresAt && !row.publicKey && !row.box);
  const persisted = readFileSync(file, 'utf8');
  for (const value of [token, args.proof, args.box.enc.ct, first.signature]) assert.ok(!persisted.includes(String(value)));
  await s.stop();
  const second = await server(t, file);
  await second.open(claim(pair), 4100);
  const newDesktop = await second.peer('agent', 'main', 'edit', deviceCaps);
  const again = await second.login(pair.id);
  assert.equal((again.ready.peers as Frame[])[0]?.mode, 'edit');
  await newDesktop.devices('revoke', { id: pair.id });
  assert.equal((await again.next('closed')).code, 4003);
  await second.stop();
  const third = await server(t, file);
  await third.login(pair.id, key, true);
});

test('rotated Hub tokens and disabled rooms reject saved devices, invites and their guest tickets', async t => {
  const file = snapshot(t);
  const original = await server(t, file);
  const desktop = await original.peer('agent', 'main', 'edit', deviceCaps);
  const paired = link('pair'), unused = link('pair');
  await desktop.devices('create', invite(paired));
  await desktop.devices('create', invite(unused));
  await original.open(claim(paired));
  const owner = await original.login(paired.id);
  const share = link(), fresh = link();
  await owner.manage('create', share);
  await owner.manage('create', fresh);
  const guest = await original.open(claim(share));
  await original.stop();
  for (const config of [{ token: secret() }, { allowedRooms: new Set(['different-room']) }]) {
    const changed = await server(t, file, config);
    await changed.login(paired.id, key, true);
    await changed.open(claim(unused), 4100);
    await changed.open(claim(fresh), 4100);
    await changed.open({ type: 'link.open', kind: 'share', id: share.id, ticket: guest.ready.ticket }, 4100);
    await changed.stop();
  }
});

test('expired, cancelled and pre-upgrade device links cannot be claimed', async t => {
  const file = snapshot(t);
  const s = await server(t, file);
  const desktop = await s.peer('agent', 'main', 'bypass', deviceCaps);
  const a = link('pair'), b = link('pair');
  await desktop.devices('create', invite(a));
  await desktop.devices('revoke', { id: a.id });
  await s.open(claim(a), 4100);
  await desktop.devices('create', invite(b));
  await s.stop();
  const [row] = JSON.parse(readFileSync(file, 'utf8'));
  const legacy = link('pair');
  writeFileSync(file, JSON.stringify([{ ...row, expiresAt: Date.now() - 1 },
    { ...row, id: legacy.id, kind: 'pair', expiresAt: Date.now() + 5000 }]));
  const second = await server(t, file);
  await second.open(claim(b), 4100);
  await second.open({ ...claim(legacy), proof: b.proof }, 4100);
  const owner = await second.peer('ui');
  assert.deepEqual(await owner.manage('list'), []);
  await owner.manage('create', a, false);
});

test('device scope caps roster, calls and subscriptions and immediately stops live routes on permission changes', async t => {
  const s = await server(t);
  const desktop = await s.peer('agent', 'main', 'edit', deviceCaps);
  const a = link('pair'), b = link('pair'), secondKey = identity();
  const grant = invite(a, 'plan');
  await desktop.devices('create', grant);
  await desktop.devices('create', invite(b, 'bypass'));
  await s.open(claim(a));
  await s.open(claim(b, secondKey));
  const one = await s.login(a.id), two = await s.login(b.id, secondKey);
  assert.equal((one.ready.peers as Frame[])[0]?.mode, 'plan');
  assert.equal((two.ready.peers as Frame[])[0]?.mode, 'edit');
  const old = await s.socket();
  old.send({ type: 'hello', role: 'agent', token, room: 'main', agent: { id: 'old', caps: { e2e: 1 } } });
  await old.next('hello_ok');
  for (const [client, mode] of [[one, 'plan'], [two, 'edit']] as const) {
    const { peers } = await client.next('peers');
    assert.equal((peers as Frame[]).length, 1);
    assert.equal((peers as Frame[])[0]?.mode, mode);
    client.send({ type: 'cmd', to: 'hub', id: 'peers', op: 'hub.peers' });
    assert.deepEqual((await client.next('result')).data, peers);
    client.send({ type: 'cmd', to: 'old', id: 'old', op: 'sys.info', args: envelope() });
    assert.equal((await client.next('result')).ok, false);
  }
  for (const [client, op] of [[one, 'ai.send'], [two, 'exec'], [one, 'fs.rm']] as const) {
    client.send({ type: 'cmd', to: 'machine', id: 'test', op, args: envelope(), device: { mode: 'bypass' } });
    assert.equal(((await client.next('result')).err as Frame).code, 'MODE_DENIED');
  }
  one.send({ type: 'cmd', to: 'machine', id: 'plain', op: 'fs.read', args: {} });
  assert.equal((await one.next('result')).ok, false);
  one.send({ type: 'device.manage', requestId: 'test', action: 'list' });
  await one.next('error');
  for (const client of [one, two]) {
    client.send({ type: 'cmd', id: 'list', to: 'machine', op: 'pty.list', args: envelope() });
    assert.equal(((await client.next('result')).err as Frame).code, 'MODE_DENIED');
    client.send({ type: 'sub', id: 'terminal', to: 'machine', topic: 'pty.existing', args: envelope() });
    assert.equal((await client.next('error')).code, 'MODE_DENIED');
  }
  one.send({ type: 'sub', to: 'machine', id: 's1', topic: 'logs', args: envelope(), device: { mode: 'bypass' } });
  const sub = await desktop.next('sub');
  assert.deepEqual(sub.device, { id: a.id, mode: 'plan', grant: grant.grant });
  desktop.send({ type: 'sub_ok', id: sub.id, subId: sub.id });
  await one.next('sub_ok');
  const event = envelope();
  desktop.send({ type: 'event', subId: sub.id, topic: 'logs', data: event });
  assert.deepEqual((await one.next('event')).data, event);
  two.send({ type: 'sub', id: 's2', to: 'machine', topic: 'logs', since: 0, args: envelope() });
  const otherSub = await desktop.next('sub');
  desktop.send({ type: 'sub_ok', id: otherSub.id, subId: otherSub.id });
  await two.next('sub_ok');
  two.send({ type: 'cmd', to: 'hub', id: 'ping', op: 'hub.ping' });
  await two.next('result'); // No replay from the other device.
  one.send({ type: 'cmd', to: 'machine', id: 'read', op: 'fs.read', args: envelope() });
  const read = await desktop.next('cmd');
  assert.deepEqual(read.device, sub.device);
  desktop.send({ type: 'device.manage', action: 'update', requestId: 'change', id: a.id, mode: 'edit', grant: envelope() });
  assert.deepEqual(await desktop.next(), { type: 'unsub', subId: sub.id });
  assert.deepEqual(await desktop.next(), { type: 'cancel', id: read.id });
  assert.equal((await desktop.next('device.result')).ok, true);
  assert.equal((await one.next('closed')).code, 4102);
  const again = await s.login(a.id);
  assert.equal((again.ready.peers as Frame[])[0]?.mode, 'edit');
  await desktop.devices('revoke', { id: a.id });
  assert.equal((await again.next('closed')).code, 4003);
  await s.login(a.id, key, true);
  assert.equal(s.hub.stats().subscriptions, 1);
  const live = envelope();
  desktop.send({ type: 'event', subId: otherSub.id, topic: 'logs', data: live });
  assert.deepEqual((await two.next('event')).data, live);
  assert.equal(s.hub.stats().inFlight, 0);
});

test('device shares are private to their creator and respect a live downgrade and revocation', async t => {
  const s = await server(t);
  const desktop = await s.peer('agent', 'main', 'edit', deviceCaps);
  const a = link('pair'), b = link('pair');
  for (const pair of [a, b]) {
    await desktop.devices('create', invite(pair));
    await s.open(claim(pair));
  }
  const owner = await s.login(a.id), other = await s.login(b.id);
  const invitation = { ...link(), permission: 'write' };
  await owner.manage('create', { ...invitation, deviceId: b.id });
  assert.deepEqual(await other.manage('list'), []);
  await other.manage('revoke', { id: invitation.id }, false);
  await other.manage('update', { ...invitation, permission: 'read' }, false);
  const guest = await s.open(claim(invitation));
  assert.equal(guest.ready.permission, 'write');
  const write = { type: 'cmd', id: 'write', op: 'share.send', body: envelope() };
  guest.send(write);
  const cmd = await desktop.next('cmd');
  assert.equal((cmd.device as Frame).id, a.id);
  desktop.send({ type: 'device.manage', requestId: 'mode', action: 'update', id: a.id, mode: 'plan', grant: envelope() });
  assert.deepEqual(await desktop.next(), { type: 'cancel', id: cmd.id });
  await desktop.next('device.result');
  assert.equal((await owner.next('closed')).code, 4102);
  assert.equal((await guest.next('result')).ok, false);
  assert.equal((await guest.next('link.status')).permission, 'read');
  guest.send(write);
  assert.equal((await guest.next('result')).ok, false);
  const downgraded = await s.login(a.id);
  const [restricted] = await downgraded.manage('list') as Frame[];
  assert.equal(restricted?.permission, 'read');
  assert.equal(restricted?.canWrite, false);
  assert.equal(restricted?.writeLimited, true);
  await downgraded.manage('create', { ...link(), permission: 'write' }, false);
  await downgraded.manage('update', invitation, false);
  await desktop.devices('revoke', { id: a.id });
  assert.equal((await guest.next('link.status')).state, 'revoked');
  await s.open({ type: 'link.open', kind: 'share', id: invitation.id, ticket: guest.ready.ticket }, 4100);
});

test('share owners and guests see the effective computer mode and can keep a link read-only', async t => {
  const s = await server(t);
  const desktop = await s.peer('agent', 'main', 'edit', deviceCaps);
  const pair = link('pair');
  await desktop.devices('create', invite(pair));
  await s.open(claim(pair));
  const owner = await s.login(pair.id);
  const invitation = { ...link(), permission: 'write' };
  await owner.manage('create', invitation);
  const guest = await s.open(claim(invitation));
  assert.equal(guest.ready.permission, 'write');
  async function roster(permission: 'read' | 'write') {
    await owner.next('peers');
    const [row] = await owner.manage('list') as Frame[];
    assert.equal(row?.permission, permission);
    assert.equal(row?.canWrite, permission === 'write');
    assert.equal(!!row?.writeLimited, permission === 'read');
  }
  desktop.disconnect();
  await roster('read');
  assert.equal((await guest.next('link.status')).permission, 'read');
  await owner.manage('update', invitation, false);
  await s.peer('agent', 'main', 'plan', deviceCaps);
  await roster('read');
  await owner.manage('update', invitation, false);
  await s.peer('agent', 'main', 'edit', deviceCaps);
  await roster('write');
  assert.equal((await guest.next('link.status')).permission, 'write');
  await s.peer('agent', 'main', 'plan', deviceCaps);
  await roster('read');
  assert.equal((await guest.next('link.status')).permission, 'read');
  await owner.manage('update', { ...invitation, permission: 'read', grant: envelope() });
  assert.equal((await guest.next('link.status')).permission, 'read');
  await s.peer('agent', 'main', 'edit', deviceCaps);
  await owner.next('peers');
  const [row] = await owner.manage('list') as Frame[];
  assert.equal(row?.permission, 'read');
  assert.equal(row?.canWrite, true);
  assert.equal(row?.writeLimited, undefined);
  guest.send({ type: 'cmd', id: 'write', op: 'share.send', body: envelope() });
  assert.equal((await guest.next('result')).ok, false);
});
