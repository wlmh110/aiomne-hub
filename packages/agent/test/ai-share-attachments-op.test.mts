// node --import tsx --test packages/agent/test/ai-share-attachments-op.test.mts
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CAPS, opNeedsFullAccess, opNeedsWrite, type AgentMode, type AiShareAttachmentsData, type CmdFrame,
} from '@aiomne/protocol';
import { deriveE2eKey, seal } from '@aiomne/protocol/crypto';
import { DeviceSession, openDeviceRequest } from '../src/devices.js';
import { encodePayload, initE2e } from '../src/e2e.js';
import type { OpContext } from '../src/ops.js';

process.env.AIOMNE_CODEX_DISABLE = '1';
process.env.AIOMNE_CODEX_APP_SERVER_DISABLE = '1';
const { aiRegistry } = await import('../src/ai/index.js');
const { handleOp } = await import('../src/ops.js');
const op = 'ai.shareAttachments';
const args = { provider: 'codex', id: 'demo' };
const cmd: CmdFrame = { type: 'cmd', id: 'read', to: 'host', op, args };
const token = (size = 32) => randomBytes(size).toString('base64url');
const denied = { code: 'MODE_DENIED' };
const context = (mode: AgentMode, authenticatedDeviceId?: string) => ({ mode, authenticatedDeviceId } as OpContext);

test('a paired device can select session attachments in any mode without claiming a write', async t => {
  assert.equal(CAPS.aiShareAttachments, op);
  assert.equal(opNeedsFullAccess(op) || opNeedsWrite(op), false);
  // Windows tmpdir is under AppData, which intentionally cannot be shared.
  const root = await mkdtemp(join(await realpath(process.cwd()), 'aiomne-share-op-'));
  const cwd = join(root, 'project');
  const output = join(root, 'output');
  const path = join(output, 'demo.pdf');
  await mkdir(cwd);
  await mkdir(output);
  const previous = process.env.AIOMNE_AI_META;
  process.env.AIOMNE_AI_META = join(cwd, 'metadata.json');
  const session = new DeviceSession('ws://127.0.0.1', 'room', () => {});
  t.after(async () => {
    session.close();
    await initE2e();
    if (previous === undefined) delete process.env.AIOMNE_AI_META;
    else process.env.AIOMNE_AI_META = previous;
    await unlink(path);
    await rmdir(output);
    await rmdir(cwd);
    await rmdir(root);
  });
  await writeFile(path, 'fixture');
  t.mock.method(aiRegistry, 'getSession', async (provider: string, id: string) => {
    assert.equal(provider, args.provider);
    assert.equal(id, args.id);
    return {
      summary: { provider, id, cwd, hidden: false, status: 'complete' }, total: 1, offset: 0, limit: 1,
      events: [{ kind: 'message.assistant', role: 'assistant', seq: 1, time: 1, text: '[PDF](<' + path + '>)' }],
    };
  });
  await initE2e(token());
  const id = token(16), secret = token();
  const grant = await encodePayload({ kind: 'device.grant.v1', id, room: 'room', mode: 'bypass', secret });
  const owner = await deriveE2eKey(secret);
  const frame: CmdFrame = {
    ...cmd, device: { id, mode: 'bypass', grant } as NonNullable<CmdFrame['device']>,
    args: { ...await seal(owner, { kind: 'cmd', op, to: cmd.to, args }) },
  };
  for (const mode of ['plan', 'edit', 'bypass'] as const) {
    const access = await session.authorize(frame.device!, mode);
    const request = await openDeviceRequest(frame, access.key, cmd.to, session);
    const result = await handleOp({ ...frame, args: request }, context(access.mode, id)) as AiShareAttachmentsData;
    assert.equal(result.files.length, 1);
    const [file] = result.files;
    assert.ok(file?.id && file.name === 'demo.pdf' && file.path === path);
  }
  await assert.rejects(openDeviceRequest({ ...frame, args }, owner, cmd.to), denied);
  await assert.rejects(openDeviceRequest({ ...frame, op: 'ai.session' }, owner, cmd.to), denied);
  await assert.rejects(openDeviceRequest(frame, await deriveE2eKey(token()), cmd.to), denied);
});

test('rejects room-only, guest, unverified, mismatched and unencrypted requests before looking up a session', async t => {
  const lookup = t.mock.method(aiRegistry, 'getSession', async () => assert.fail('unexpected session read'));
  t.after(async () => { await initE2e(); });
  const id = token(16);
  const withDevice: CmdFrame = { ...cmd, device: { id, mode: 'edit', grant: await seal(await deriveE2eKey(token()), {}) } };
  const ctx = context('edit', id);
  await initE2e();
  await assert.rejects(handleOp(withDevice, ctx), denied);
  await initE2e(token());
  await assert.rejects(handleOp(cmd, context('bypass')), denied);
  await assert.rejects(handleOp({ ...cmd, args: { linkId: 'guest' } }, ctx), denied);
  await assert.rejects(handleOp(withDevice, context('edit')), denied);
  await assert.rejects(handleOp(withDevice, context('edit', token(16))), denied);
  for (const invalid of [
    { path: './demo.pdf' }, { cwd: '.' }, { files: [] }, { ref: 'fake' }, { withRaw: true },
    { provider: 1 }, { provider: ' ' }, { id: '' }, { id: '../demo.pdf' }, { id: 'C:\\demo.pdf' },
    { id: 'x'.repeat(513) }, { provider: 'x'.repeat(65) },
  ]) {
    await assert.rejects(handleOp({ ...withDevice, args: { ...args, ...invalid } }, ctx), { code: 'BAD_REQUEST' });
  }
  assert.equal(lookup.mock.callCount(), 0);
});
