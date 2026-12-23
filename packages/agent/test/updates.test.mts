import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { ClientUpdater } from '../src/updates.js';
import { MAX_PACKAGE, stable, newer, verifyBundle, writeAtomic } from '../src/update-bundle.js';
import { launchInstalled } from '../src/update-launcher.js';
import { buildClient } from '../../../tools/build-client-update.mts';
import { signPackage } from '../../../tools/sign-client-update.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const version = '0.1.10';
const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const fixture = (body = 'ready()', v = version) => signPackage({
  format: 1, version: v,
  agent: 'exports.VERSION = ' + JSON.stringify(v) + '; exports.start = (ready, busy) => {' + body + '};',
  menu: { type: 'aiomne-menu-v1', version: v, script: 'menu' },
  desktop: { type: 'aiomne-desktop-v1', version: v, html: 'body', style: 'style', i18n: 'i18n', renderer: 'render' },
}, privateKey);

function temp(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'aiomne-update-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function release(data: Buffer, v = version) {
  return Response.json({ tag_name: 'v' + v, draft: false, prerelease: false,
    assets: [{ name: 'aiomne-client-v1.json', size: data.length, browser_download_url: 'https://invalid.example/' }] });
}

function feed(data: Buffer, v = version): typeof fetch {
  return async (input, options) => {
    assert.equal(options?.redirect, 'manual');
    assert.deepEqual(options?.headers, { 'user-agent': 'AIOmne-Client' });
    const url = String(input);
    if (url === 'https://api.github.com/repos/wlmh110/aiomne-hub/releases/latest') return release(data, v);
    if (url === 'https://github.com/wlmh110/aiomne-hub/releases/download/v' + v + '/aiomne-client-v1.json') {
      return Response.redirect('https://release-assets.githubusercontent.com/download');
    }
    assert.equal(url, 'https://release-assets.githubusercontent.com/download');
    return new Response(data);
  };
}

async function finished(client: ClientUpdater) {
  for (let i = 0; i < 100 && ['checking', 'downloading'].includes(client.status().state); i++) await wait(5);
  return client.status();
}

test('stable numeric versions only, no drafts, pre-releases, oversized or substituted artifacts', async t => {
  assert.ok(newer('0.1.10', '0.1.9'));
  assert.ok(!newer('0.1.0', '0.1.0'));
  for (const v of ['1.2', '0.02.1', '1.3.4-rc.1', '0.3.0/other', 'v1.2.3']) assert.ok(!stable(v));
  const data = fixture();
  assert.throws(() => verifyBundle(data)); // A test publisher cannot sign official releases.
  const bad = Buffer.from(data.toString().replace('ready()', 'abort()'));
  const dir = temp(t);
  for (const get of [
    feed(bad), feed(data, '0.2.0'), feed(data, '1.0.0-rc.1'),
    async () => Response.json({ draft: true, prerelease: false, tag_name: 'v1.0.0' }),
    async () => Response.json({ draft: false, prerelease: true, tag_name: 'v1.0.0' }),
    async () => Response.json({ draft: false, prerelease: false, tag_name: 'v1.0.0',
      assets: [{ name: 'aiomne-client-v1.json', size: MAX_PACKAGE + 1 }] }),
    async url => String(url).endsWith('latest') ? release(data) : Response.redirect('https://invalid.example'),
    async () => new Response(null, { status: 503 }),
  ] as (typeof fetch)[]) {
    const client = new ClientUpdater(dir, get, publicKey);
    client.request({ check: true });
    assert.equal((await finished(client)).state, 'failed');
    assert.ok(!existsSync(join(dir, 'pending.json')));
  }
  const old = new ClientUpdater(dir, feed(data, '0.0.9'), publicKey);
  old.request({ check: true });
  assert.equal((await finished(old)).state, 'current');
});

test('timer, cancellation and persisted opt-out, manual check with auto updates off', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = temp(t);
  let requests = 0;
  let resume: (value: Response) => void;
  const deferred = new Promise<Response>(resolve => { resume = resolve; });
  const client = new ClientUpdater(dir, async () => { requests++; return deferred; }, publicKey);
  client.start();
  client.start();
  assert.equal(requests, 0);
  t.mock.timers.tick(60_001);
  assert.equal(requests, 1);
  assert.equal(client.request({ check: true }).state, 'checking');
  assert.equal(requests, 1);
  client.request({ enabled: false });
  resume!(release(fixture()));
  await new Promise(setImmediate);
  t.mock.timers.tick(24 * 3600_000);
  assert.equal(requests, 1);
  assert.equal(client.status().state, 'idle');
  assert.ok(!existsSync(join(dir, 'pending.json')));
  const next = new ClientUpdater(dir, feed(fixture()), publicKey);
  assert.equal(next.status().enabled, false);
  next.start();
  t.mock.timers.tick(24 * 3600_000);
  assert.equal(next.status().state, 'idle');
  t.mock.timers.reset();
  next.request({ check: true });
  assert.equal((await finished(next)).state, 'ready');
  assert.equal(next.status().enabled, false);
  assert.equal(launchInstalled(dir, entry, publicKey), true);
  assert.equal(new ClientUpdater(dir).status().enabled, false);
});

test('turning off revokes automatic activation, tampering fails closed, newer releases replace pending ones', async t => {
  const dir = temp(t);
  let remote = feed(fixture());
  const client = new ClientUpdater(dir, (...args) => remote(...args), publicKey);
  client.request({ check: true });
  assert.equal((await finished(client)).version, version);
  remote = feed(fixture('ready()', '0.2.0'), '0.2.0');
  client.request({ check: true });
  assert.equal((await finished(client)).version, '0.2.0');
  client.request({ enabled: false });
  assert.equal(launchInstalled(dir, entry, publicKey), false);
  assert.equal(client.request({ enabled: true }).version, '0.2.0');
  client.stop();
  assert.equal(launchInstalled(dir, entry, publicKey), true);
  const active = join(dir, 'active.json');
  assert.equal(verifyBundle(readFileSync(active), publicKey).version, '0.2.0');
  writeFileSync(join(dir, 'pending.json'), fixture());
  assert.equal(launchInstalled(dir, entry, publicKey), true);
  assert.equal(verifyBundle(readFileSync(active), publicKey).version, '0.2.0');
  for (const file of [active, join(dir, 'pending.json')]) writeFileSync(file, 'broken');
  assert.equal(launchInstalled(dir, entry, publicKey), false);
});

test('failed trial preserves previous client and busy port allows retry', t => {
  const dir = temp(t);
  const pending = join(dir, 'pending.json');
  const active = join(dir, 'active.json');
  const old = fixture('ready()', '0.1.2');
  writeFileSync(active, old);
  writeFileSync(pending, fixture('busy()'));
  assert.ok(launchInstalled(dir, entry, publicKey));
  assert.ok(!existsSync(join(dir, 'trial')));
  assert.deepEqual(readFileSync(active), old);
  writeFileSync(pending, fixture('throw Error("bad startup")'));
  assert.ok(launchInstalled(dir, entry, publicKey));
  assert.equal(new ClientUpdater(dir).status().state, 'failed');
  assert.deepEqual(readFileSync(active), old);
  assert.ok(launchInstalled(dir, entry, publicKey));
  assert.deepEqual(readFileSync(active), old);
  writeFileSync(pending, fixture('ready()', '0.2.1'));
  assert.ok(launchInstalled(dir, entry, publicKey));
  assert.equal(verifyBundle(readFileSync(active), publicKey).version, '0.2.1');
});

test('real portable package stages and boots from a temporary home without changing identity or permissions', { timeout: 30_000 }, async t => {
  const home = temp(t);
  const dir = join(home, '.aiomne', 'updates');
  const config = join(home, '.aiomne', 'agent.json');
  const data = signPackage(buildClient(version), privateKey);
  writeAtomic(config, JSON.stringify({ id: 'local-test', name: 'test', mode: 'edit' }));
  const updater = new ClientUpdater(dir, feed(data), publicKey);
  updater.request({ enabled: false });
  updater.request({ check: true });
  assert.equal((await finished(updater)).state, 'ready');
  assert.ok(!existsSync(join(dir, 'active.json')));
  const setup = [
    "import os from 'node:os'; import http from 'node:http'; import {createPublicKey} from 'node:crypto';",
    "if(os.homedir() !== process.env.HOME) throw Error('not isolated');",
    'const listen = http.Server.prototype.listen;',
    "http.Server.prototype.listen = function(port, host, cb){ if(host!=='127.0.0.1') throw Error('non-local');",
    '  return listen.call(this,0,host,()=>{cb();setImmediate(()=>process.send(this.address().port))}); };',
    'import {launchInstalled} from ' + JSON.stringify(new URL('../src/update-launcher.ts', import.meta.url).href) + ';',
    "const key = createPublicKey(" + JSON.stringify(publicKey.export({ format: 'pem', type: 'spki' })) + ');',
    'if(!launchInstalled(' + JSON.stringify(dir) + ',process.argv[1],key)) throw Error("failed to load");',
  ].join('\n');
  for (let i = 0; i < 2; i++) {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', setup, entry], {
      cwd: new URL('../../../', import.meta.url), windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: home, USERPROFILE: home,
        LOCALAPPDATA: home, APPDATA: home, AIOMNE_TRAY: '0', AIOMNE_CODEX_DISABLE: '1' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], timeout: 12_000,
    });
    let errors = '';
    child.stderr!.on('data', chunk => { errors += chunk; });
    const exit = once(child, 'exit');
    try {
      const [port] = await Promise.race([once(child, 'message'), exit.then(() => { throw Error(errors); })]);
      const token = JSON.parse(readFileSync(join(home, '.aiomne/local-token.json'), 'utf8')).token;
      const state = await (await fetch('http://127.0.0.1:' + port + '/status', {
        headers: { 'x-aiomne-token': token }, signal: AbortSignal.timeout(3000),
      })).json();
      assert.equal(state.version, version);
      assert.equal(state.id, 'local-test');
      assert.equal(state.mode, 'edit');
      assert.deepEqual(state.updates, { enabled: false, state: 'idle' });
      assert.equal(state.pid, child.pid);
      assert.deepEqual(readFileSync(join(dir, 'active.json')), data);
      assert.ok(!existsSync(join(dir, 'pending.json')));
    } finally {
      child.kill();
      await exit;
    }
  }
});
