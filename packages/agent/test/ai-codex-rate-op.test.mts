import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { CAPS, opNeedsFullAccess, opNeedsWrite, type CmdFrame } from '@aiomne/protocol';
import { initE2e } from '../src/e2e.js';
import type { OpContext } from '../src/ops.js';

const { aiRegistry } = await import('../src/ai/index.js');
const { handleOp } = await import('../src/ops.js');
const op = 'ai.codexRateLimits';
const request = (args = {}) => ({ type: 'cmd', id: 'check', op, to: 'agent', args,
  device: { id: 'paired' } } as CmdFrame);

test('only authenticated paired devices can read local account windows, including in read-only mode', async t => {
  assert.equal(CAPS.aiCodexRateLimits, op);
  assert.equal(opNeedsWrite(op) || opNeedsFullAccess(op), false);
  const flags = ['AIOMNE_CODEX_DISABLE', 'AIOMNE_CODEX_APP_SERVER_DISABLE'];
  const saved = flags.map(key => process.env[key]);
  for (const flag of flags) delete process.env[flag];
  t.after(async () => {
    flags.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    await initE2e();
  });
  const adapter = aiRegistry.getAdapter('codex')!;
  const calls: boolean[] = [];
  t.mock.method(adapter, 'readRateLimits', async (refresh: boolean) => { calls.push(refresh); return []; });
  const ctx = { mode: 'plan', authenticatedDeviceId: 'paired' } as OpContext;
  await initE2e();
  await assert.rejects(handleOp(request(), ctx), { code: 'MODE_DENIED' });
  await initE2e(randomBytes(32).toString('base64url'));
  for (const id of [undefined, 'another']) {
    await assert.rejects(handleOp(request(), { ...ctx, authenticatedDeviceId: id }), { code: 'MODE_DENIED' });
  }
  for (const args of [{ refresh: 'true' }, { provider: 'codex' }, { accountId: 'other' }, { url: 'other' }]) {
    await assert.rejects(handleOp(request(args), ctx), { code: 'BAD_REQUEST' });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await handleOp(request(), ctx), { limits: [] });
  assert.deepEqual(await handleOp(request({ refresh: true }), ctx), { limits: [] });
  process.env.AIOMNE_CODEX_DISABLE = '1';
  await assert.rejects(handleOp(request(), ctx), { code: 'UNSUPPORTED' });
  assert.deepEqual(calls, [false, true]);
});
