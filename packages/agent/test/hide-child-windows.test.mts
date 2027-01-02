import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import '../src/hide-child-windows.js';

// Use the default child_process object. ESM named exports can keep the
// unwrapped version, unlike a bundled daemon using require('child_process').
test('hidden helpers preserve the native child promise and both output streams', async () => {
  const promise = promisify(cp.execFile)(process.execPath, [
    '-e', 'process.stdout.write("result");process.stderr.write("notice")',
  ], { encoding: 'utf8', windowsHide: true });
  assert.ok(promise.child.pid);
  assert.deepEqual(await promise, { stdout: 'result', stderr: 'notice' });
  const shell = await promisify(cp.exec)('echo dictation', { windowsHide: true });
  assert.equal(shell.stdout.trim(), 'dictation');
  assert.equal(shell.stderr, '');
  await assert.rejects(promisify(cp.execFile)(process.execPath, [
    '-e', 'process.stderr.write("bad");process.exitCode=2',
  ]), { code: 2, stdout: '', stderr: 'bad' });
});

test('hidden helpers retain callbacks without an options argument', { timeout: 5000 }, async () => {
  const output = await new Promise<string>((resolve, reject) => {
    cp.execFile(process.execPath, ['--version'], (err, stdout) => err ? reject(err) : resolve(stdout));
  });
  assert.equal(output.trim(), process.version);
  assert.equal(cp.execFileSync(process.execPath, ['--version'], { encoding: 'utf8', windowsHide: true }).trim(), process.version);
});
