import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { opNeedsFullAccess, opNeedsWrite, type AgentMode } from '@aiomne/protocol';
import { handleOp, type OpContext } from '../src/ops.js';

function invoke(mode: AgentMode, op: string, args: Record<string, unknown> = {}, ptys = {}) {
  return handleOp({ type: 'cmd', id: 'test', to: 'agent', op, args }, { mode, ptys } as OpContext);
}

const controls = ['exec', 'pty.create', 'pty.write', 'pty.resize', 'pty.kill', 'proc.kill', 'svc.control'];

test('all host controls are refused before validation or dispatch without full access', async () => {
  for (const op of controls) {
    assert.equal(opNeedsWrite(op), true, op);
    assert.equal(opNeedsFullAccess(op), true, op);
    for (const mode of ['plan', 'edit'] as const) {
      await assert.rejects(invoke(mode, op), { code: 'MODE_DENIED', message: /full access/ });
    }
  }
  for (const op of ['proc.list', 'svc.list', 'ai.session', 'fs.read']) {
    assert.equal(opNeedsFullAccess(op) || opNeedsWrite(op), false, op);
  }
  for (const op of ['ai.send', 'ai.queue', 'ai.interrupt', 'ai.approve', 'ai.new', 'fs.write', 'fs.rm']) {
    assert.equal(opNeedsWrite(op) && !opNeedsFullAccess(op), true, op);
    await assert.rejects(invoke('plan', op), { code: 'MODE_DENIED' });
  }
});

test('an existing terminal stops accepting input after a downgrade', async () => {
  const written: string[] = [];
  const ptys = { write: (_id: string, data: string) => written.push(data) };
  const input = { id: 'running', data: 'sample' };
  await invoke('bypass', 'pty.write', input, ptys);
  await assert.rejects(invoke('edit', 'pty.write', input, ptys), { code: 'MODE_DENIED' });
  assert.deepEqual(written, ['sample']);
});

test('edit retains write, read and delete for files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aiomne-edit-'));
  const path = join(dir, 'sample.txt');
  t.after(() => {
    if (existsSync(path)) unlinkSync(path);
    rmdirSync(dir);
  });
  await invoke('edit', 'fs.write', { path, content: 'sample' });
  const file = await invoke('edit', 'fs.read', { path }) as { data: string };
  assert.equal(Buffer.from(file.data, 'base64').toString(), 'sample');
  await invoke('edit', 'fs.rm', { path });
  assert.equal(existsSync(path), false);
});
