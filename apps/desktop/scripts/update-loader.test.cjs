// Test the production bootstrap with local WebCrypto, a disposable signer, and an in-memory DOM.
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign, webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const read = file => readFileSync(path.resolve(__dirname, file), 'utf8');
const source = read('../src/renderer/update-loader.js');
const key = 'MCowBQYDK2VwAyEA1EiUg7F4S1bSFO3Ti3HnkZkxTfkJX7fjxQs7Li/U1JA=';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const fixture = source.replace(key, publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
const ui = {
  type: 'aiomne-desktop-v1', version: '0.1.1', html: '<main>已更新</main>',
  style: 'main { color: teal }', i18n: 'localize()', renderer: 'render()',
};
function signed(overrides) {
  const payload = JSON.stringify({ ...ui, ...overrides }, null, 2);
  return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') };
}

async function boot(update, { code = fixture, crypto = webcrypto, fail, timeout, api = () => update } = {}) {
  const blobs = new Map();
  const styles = { disabled: false };
  const state = { scripts: [], markup: [], resources: [], body: 'original', styles };
  const document = {
    documentElement: { dataset: {} },
    querySelector: () => styles,
    body: {
      childNodes: [state.body],
      replaceChildren(content) { state.body = content.html ?? content; },
    },
    createElement(tag) {
      if (tag === 'template') return {
        set innerHTML(html) {
          state.markup.push(html);
          this.content = { html, querySelector: () => html.includes('<script') };
        },
      };
      return { tag, remove() { if (tag === 'link') state.styleRemoved = true; } };
    },
    head: {
      async appendChild(element) {
        const src = element.src || element.href;
        const blob = blobs.get(src);
        const text = blob ? await blob.text() : src;
        if (blob) state.resources.push([blob.type, text]);
        if (text === fail) return element.onerror(new Error('blocked resource'));
        if (element.tag === 'script') state.scripts.push(text);
        element.onload();
      },
    },
  };
  let timer;
  const URL = {
    createObjectURL(blob) {
      const id = 'blob:local-' + blobs.size;
      blobs.set(id, blob);
      return id;
    },
    revokeObjectURL(id) { blobs.delete(id); },
  };
  const started = vm.runInNewContext(code, {
    window: { aiomne: { desktopUpdate: api }, crypto },
    document, atob, btoa, Uint8Array, Blob, TextEncoder, URL,
    setTimeout(callback) { timer = callback; return 1; },
    clearTimeout() { timer = null; },
  });
  if (timeout) timer();
  await started;
  assert.equal(timer, null);
  assert.equal(blobs.size, 0);
  state.version = document.documentElement.dataset.desktopVersion;
  return state;
}

function builtin(state) {
  assert.equal(state.version, '0.1.0');
  assert.equal(state.styles.disabled, false);
  assert.equal(state.body, 'original');
  assert.deepEqual(state.scripts.slice(-2), ['i18n.js', 'renderer.js']);
}

test('both shells keep scripts local with a single loader and preserve Tauri bridge order', () => {
  const electron = read('../src/renderer/index.html');
  const tauri = read('../../desktop-tauri/renderer/index.html');
  const config = JSON.parse(read('../../desktop-tauri/src-tauri/tauri.conf.json'));
  const scripts = html => [...html.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(scripts(electron), ['update-loader.js']);
  assert.deepEqual(scripts(tauri), ['tauri-bridge.js', 'update-loader.js']);
  assert.ok(config.build.frontendDist.includes('../../desktop/src/renderer/update-loader.js'));
  for (const policy of [electron, config.app.security.csp]) {
    assert.match(policy, /script-src 'self' blob:;/);
    assert.match(policy, /style-src [^;]*blob:;/);
    assert.doesNotMatch(policy, /unsafe-eval|script-src [^;]*unsafe-inline/);
  }
  assert.match(electron, /connect-src 'none'/);
});

test('the exact signed bytes install markup, CSS and both scripts in order', async () => {
  for (const version of ['0.1.1', '0.10.0', '1.0.0']) {
    const state = await boot(signed({ version }));
    assert.equal(state.version, version);
    assert.equal(state.body, ui.html);
    assert.equal(state.styles.disabled, true);
    assert.deepEqual(state.resources, [
      ['text/css', ui.style], ['text/javascript', ui.i18n], ['text/javascript', ui.renderer],
    ]);
    assert.deepEqual(state.scripts, [ui.i18n, ui.renderer]);
  }
});

test('reject foreign signatures, tampering, malformed packages, oversized UTF-8 and unstable or older versions', async () => {
  const update = signed();
  const oversized = signed({ html: '新'.repeat(350000) });
  assert.ok(oversized.payload.length < 1024 * 1024);
  assert.ok(Buffer.byteLength(oversized.payload) > 1024 * 1024);
  for (const [data, opts] of [
    [update, { code: source }], [{ ...update, payload: update.payload + ' ' }],
    [{ ...update, signature: 'broken' }], [oversized], [signed({ type: 'agent' })],
    [signed({ html: null })], [signed({ style: '  ' })], [signed({ renderer: [] })],
    ...['0.1.0', '0.0.9', '0.1.2-beta', '0.1.2+build', '1.02.3', '1.0', '123456789.0.0', 123].map(version => [signed({ version })]),
  ]) {
    const state = await boot(data, opts);
    builtin(state);
    assert.deepEqual(state.markup, []);
    assert.deepEqual(state.resources, []);
  }
});

test('missing IPC, old WebViews, errors and timeouts use the built-in UI only once', async () => {
  for (const opts of [
    { api: null }, { crypto: {} }, { crypto: { subtle: { importKey() { throw new Error('unsupported'); } } } },
    { api() { throw new Error('connection refused'); } }, { api: () => null },
  ]) builtin(await boot(signed(), opts));
  const late = Promise.withResolvers();
  const state = await boot(late.promise, { timeout: true });
  late.resolve(signed());
  await new Promise(resolve => setImmediate(resolve));
  builtin(state);
  assert.deepEqual(state.scripts, ['i18n.js', 'renderer.js']);
  assert.deepEqual(state.markup, []);
});

test('blocked Blob resources restore the original body and stylesheet', async () => {
  for (const fail of [ui.style, ui.i18n, ui.renderer]) {
    const state = await boot(signed(), { fail });
    builtin(state);
    assert.equal(state.styleRemoved, true);
  }
  const blocked = await boot(signed({ html: '<script src="bad.js"></script>' }));
  builtin(blocked);
  assert.deepEqual(blocked.resources, []);
});
