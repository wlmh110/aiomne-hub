// node --import tsx --test packages/agent/test/ai-codex-resolver.test.mts
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CodexCliResolver } from '../src/ai/control.js';

const windows = process.platform === 'win32';
const base = windows ? 'X:\\test' : '/test';
const ordinary = path.join(base, 'tools');
const local = path.join(base, 'Local');
const bin = path.join(local, 'OpenAI', 'Codex', 'bin');
const alias = path.join(local, 'Microsoft', 'WindowsApps');
const apps = path.join(base, 'WindowsApps');
const pkg = (version: number) => path.join(apps, 'OpenAI.Codex_' + version + '.0_x64__example');
const exe = (version: number) => path.join(pkg(version), 'app', 'resources', 'codex.exe');

// Never inspect the user's installations or invoke PowerShell.
function fixture(t: TestContext) {
  const env = process.env;
  process.env = { PATH: '', ProgramFiles: base, LOCALAPPDATA: local };
  t.after(() => {
    process.env = env;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const files = new Map<string, number>();
  const state = { now: 100_000, inaccessible: '', registration: '', probes: 0 };
  t.mock.method(Date, 'now', () => state.now);
  t.mock.method(fs, 'statSync', (name: string) => {
    if (name === state.inaccessible) throw Object.assign(new Error(), { code: 'EACCES' });
    if (!files.has(name)) throw Object.assign(new Error(), { code: 'ENOENT' });
    return { isFile: () => true, mtimeMs: files.get(name) };
  });
  t.mock.method(fs, 'readdirSync', (dir: string) => {
    if (dir === apps) return [1, 2, 10].map(v => path.basename(pkg(v)));
    if (dir === bin) return ['old', 'current'].map(name => ({ name, isDirectory: () => true }));
    return [];
  });
  const probe = t.mock.method(childProcess, 'execFileSync', () => {
    state.probes++;
    return state.registration;
  });
  syncBuiltinESMExports();
  assert.equal(execFileSync, probe);
  return { files, state, resolver: new CodexCliResolver() };
}

function slowProbe(t: TestContext) {
  const pending: ((out: string) => void)[] = [];
  t.mock.method(childProcess, 'execFile', (cmd, args, options, done) => {
    assert.equal(cmd, 'powershell.exe');
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 8000);
    pending.push(out => done(null, out, ''));
  });
  syncBuiltinESMExports();
  return pending;
}

test('slow AppX refresh never blocks capability reads or starts parallel probes', { skip: !windows }, async t => {
  const { files, resolver, state } = fixture(t);
  const probes = slowProbe(t);
  files.set(exe(1), 1);
  files.set(exe(2), 2);
  const requests = Array.from({ length: 10 }, () => resolver.resolveAsync());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolver.current(), null);
  assert.equal(state.probes, 0);
  assert.equal(probes.length, 1);
  probes[0]!(pkg(1));
  assert.ok((await Promise.all(requests)).every(cli => cli?.path === exe(1)));
  state.now += 60_000;
  assert.equal(resolver.current()?.path, exe(1));
  assert.equal(resolver.current()?.path, exe(1));
  assert.equal(probes.length, 2);
  probes[1]!(pkg(2));
  assert.equal((await resolver.resolveAsync())?.path, exe(2));
  files.delete(exe(2));
  assert.equal(resolver.current(), null);
  assert.equal(probes.length, 3);
  probes[2]!(pkg(1));
  assert.equal((await resolver.resolveAsync())?.path, exe(1));
  assert.equal(state.probes, 0);
});

test('invalidated AppX results cannot replace a newer probe, override or disable', { skip: !windows }, async t => {
  const { files, resolver } = fixture(t);
  const probes = slowProbe(t);
  files.set(exe(1), 1);
  files.set(exe(2), 2);
  const old = resolver.resolveAsync();
  resolver.invalidate();
  const next = resolver.resolveAsync();
  probes[1]!(pkg(2));
  assert.equal((await next)?.path, exe(2));
  probes[0]!(pkg(1));
  await old;
  assert.equal(resolver.current()?.path, exe(2));
  resolver.invalidate();
  const updating = resolver.resolveAsync();
  process.env.AIOMNE_CODEX_BIN = exe(2);
  probes[2]!(pkg(1));
  assert.equal((await updating)?.via, 'AIOMNE_CODEX_BIN');
  delete process.env.AIOMNE_CODEX_BIN;
  const disabling = resolver.resolveAsync();
  process.env.AIOMNE_CODEX_DISABLE = '1';
  probes[3]!(pkg(1));
  assert.equal(await disabling, null);
  assert.equal(resolver.current(), null);
});

test('ordinary PATH, strict explicit overrides and disable take effect without probing AppX', t => {
  const { files, state, resolver } = fixture(t);
  const shim = path.join(ordinary, windows ? 'codex.cmd' : 'codex');
  files.set(shim, 1);
  files.set(path.join(alias, 'codex.exe'), 1);
  files.set(exe(1), 1);
  process.env.PATH = [alias, path.dirname(exe(1)), ordinary].join(path.delimiter);
  assert.deepEqual(resolver.resolve(), { path: shim, via: 'PATH' });
  process.env.AIOMNE_CODEX_BIN = exe(1);
  assert.equal(resolver.resolve()?.via, 'AIOMNE_CODEX_BIN');
  files.delete(exe(1));
  assert.equal(resolver.resolve(), null);
  delete process.env.AIOMNE_CODEX_BIN;
  assert.equal(resolver.resolve()?.path, shim);
  process.env.AIOMNE_CODEX_DISABLE = '1';
  assert.equal(resolver.resolve(), null);
  assert.equal(state.probes, 0);
});

test('registration beats aliases, stale PATH builds and a staged higher package', { skip: !windows }, t => {
  const { files, state, resolver } = fixture(t);
  process.env.PATH = [alias, path.join(pkg(1), 'app'), path.dirname(exe(1)), path.join(bin, 'old')].join(';');
  files.set(path.join(pkg(1), 'app', 'codex.exe'), 1);
  for (const file of [path.join(alias, 'codex.exe'), exe(1), exe(10), path.join(bin, 'old', 'codex.exe')]) {
    files.set(file, 99);
  }
  state.registration = pkg(2);
  files.set(exe(2), 2);
  assert.equal(resolver.resolve()?.path, exe(2));
  state.registration = pkg(10);
  assert.equal(resolver.resolve()?.path, exe(2));
  assert.equal(state.probes, 1);
  resolver.invalidate();
  assert.equal(resolver.resolve()?.path, exe(10));
  assert.equal(state.probes, 2);
  state.registration = pkg(2);
  state.now += 60_000;
  assert.equal(resolver.resolve()?.path, exe(2));
  assert.equal(state.probes, 3);
});

test('a missing cached CLI triggers rediscovery immediately, an ACL error does not', t => {
  const { files, state, resolver } = fixture(t);
  const other = path.join(base, 'other');
  const name = windows ? 'codex.exe' : 'codex';
  const first = path.join(ordinary, name);
  const second = path.join(other, name);
  process.env.PATH = [ordinary, other].join(path.delimiter);
  files.set(first, 1);
  files.set(second, 2);
  assert.equal(resolver.resolve()?.path, first);
  state.inaccessible = first;
  assert.equal(resolver.resolve()?.path, first);
  state.inaccessible = '';
  files.delete(first);
  assert.equal(resolver.resolve()?.path, second);
  assert.equal(state.probes, 0);
});

test('an update can remove a package before the replacement is registered', { skip: !windows }, t => {
  const { files, state, resolver } = fixture(t);
  process.env.PATH = alias;
  files.set(path.join(alias, 'codex.exe'), 0);
  files.set(exe(1), 1);
  state.registration = pkg(1);
  assert.equal(resolver.resolve()?.path, exe(1));
  files.delete(exe(1));
  assert.equal(resolver.resolve(), null);
  assert.equal(resolver.resolve(), null);
  assert.equal(state.probes, 2);
  files.set(exe(2), 2);
  state.registration = pkg(2);
  state.now += 5_000;
  assert.equal(resolver.resolve()?.path, exe(2));
  assert.equal(state.probes, 3);
});

test('legacy installs remain usable when the registry has no CLI', { skip: !windows }, t => {
  const { files, resolver } = fixture(t);
  files.set(path.join(bin, 'codex.exe'), 1);
  const current = path.join(bin, 'current', 'codex.exe');
  files.set(current, 3);
  files.set(exe(2), 2);
  assert.equal(resolver.resolve()?.path, current);
  files.set(exe(10), 4);
  assert.equal(resolver.resolve(true)?.path, exe(10));
});
