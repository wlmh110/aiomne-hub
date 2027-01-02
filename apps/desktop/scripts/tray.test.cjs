// Exercise the built main process without launching Electron or contacting the user's agent.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { inflateSync } = require('node:zlib');

const dist = path.resolve(__dirname, '../dist');
const main = path.join(dist, 'main.js');
const invitationToken = 'join1.' + 'a'.repeat(22) + '.' + 'b'.repeat(43);
const invitationQuery = '?room=aiomne-join-v1&token=' + invitationToken;
const noop = () => {};

const agentDir = path.join('/test-home', '.aiomne');
const preferencePath = path.join(agentDir, 'language.txt');

async function start(platform, {
  args = [], login = false, packaged = false, lock = true, failTray = false,
  locale = 'en-US', files = new Map(), readOnly = false,
  clipboard = {}, getConnectionCode, updateClient, manageDevices, getStatus, connected = true,
} = {}) {
  const windows = [], trays = [], handlers = {}, sent = [];
  let tick;
  const app = Object.assign(new EventEmitter(), {
    isPackaged: packaged, getVersion: () => 'test', getAppPath: () => '/desktop',
    locale, getPreferredSystemLanguages() { return [this.locale]; }, getLocale: () => 'en',
    whenReady: async () => {}, quit() { this.quitCalled = true; },
    requestSingleInstanceLock(data) { this.lockData = data; return lock; },
    getLoginItemSettings(opts) { this.loginRead = opts; return { wasOpenedAtLogin: login, openAtLogin: login }; },
    setLoginItemSettings(opts) { this.loginWrite = opts; },
  });
  if (platform === 'win32') app.setAppUserModelId = id => { app.modelId = id; };
  if (platform === 'darwin') app.dock = {
    visible: true, isVisible() { return this.visible; },
    hide() { this.visible = false; }, async show() { this.visible = true; },
  };
  class Tray extends EventEmitter {
    constructor(image) {
      super();
      if (failTray) throw new Error('no tray');
      this.image = image;
      trays.push(this);
    }
    setContextMenu(menu) { this.menu = menu; }
    setToolTip(text) { this.tooltip = text; this.tooltipWrites = (this.tooltipWrites || 0) + 1; }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: noop, send: event => sent.push(event), isDestroyed: () => false,
      });
      this.focuses = 0;
      windows.push(this);
    }
    async loadFile(file) { this.webContents.mainFrame = { url: pathToFileURL(file).href }; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() { this.focuses++; }
    isDestroyed() { return false; }
    isMinimized() { return false; }
  }
  const imports = {
    electron: {
      app, Tray, BrowserWindow, shell: {}, clipboard,
      ipcMain: { handle: (name, callback) => {
        handlers[name] = (event, ...args) => {
          const sender = windows.at(-1)?.webContents;
          return callback(event ?? { sender, senderFrame: sender?.mainFrame }, ...args);
        };
      } },
      Menu: { setApplicationMenu: noop, buildFromTemplate: items => items },
      nativeImage: { createFromPath: file => ({
        file, setTemplateImage(on) { this.template = on; }, isEmpty: () => false,
      }) },
    },
    './agentClient.js': {
      AgentClient: class {
        tokenFile = path.join(agentDir, 'local-token.json');
        async getStatus() { return getStatus ? getStatus() : { name: 'test', connected }; }
        getConnectionCode = getConnectionCode;
        updateClient = updateClient;
        manageDevices = manageDevices;
        async readToken() { return { port: 1 }; }
      },
      LocalAgentError: Error, phaseFromError: () => 'offline', toApiError: e => ({ message: e.message }),
    },
    './shared.js': { APP_ID: 'test', WINDOW_TITLE: 'test', LOG_RING_SIZE: 10, isAgentMode: () => false },
    'node:fs': {
      existsSync: fs.existsSync,
      promises: {
        async lstat(file) {
          if (!files.has(file)) throw Error('missing file');
          return { isFile: () => true, size: Buffer.byteLength(files.get(file)) };
        },
      },
      async *createReadStream(file, { end }) { yield Buffer.from(files.get(file)).subarray(0, end + 1); },
      readFileSync(file) {
        if (!files.has(file)) throw Error('missing file');
        return files.get(file);
      },
      mkdirSync(dir) { assert.equal(dir, agentDir); },
      writeFileSync(file, text) {
        if (readOnly) throw Error('read-only preference');
        files.set(file, text);
      },
      renameSync(from, to) { files.set(to, files.get(from)); files.delete(from); },
      rmSync(file) { files.delete(file); },
    },
    'node:path': path, 'node:url': require('node:url'),
  };
  const context = vm.createContext({
    Buffer, TextDecoder, console, setTimeout: callback => { tick = callback; }, clearTimeout: noop,
    process: Object.assign(new EventEmitter(), { platform, versions: {}, pid: 42, argv: ['electron', ...args], execPath: 'electron' }),
  });
  const mod = new vm.SourceTextModule(fs.readFileSync(main, 'utf8'), {
    context, initializeImportMeta(meta) { meta.url = pathToFileURL(main).href; },
  });
  await mod.link(spec => new vm.SyntheticModule(Object.keys(imports[spec]), function () {
    for (const [name, value] of Object.entries(imports[spec])) this.setExport(name, value);
  }, { context }));
  await mod.evaluate();
  await new Promise(setImmediate);
  return { app, windows, trays, handlers, sent, poll: async () => { tick(); await new Promise(setImmediate); } };
}

test('a fixed desktop envelope exposes only bounded payload and signature fields', async () => {
  const active = path.join(agentDir, 'updates', 'active.json');
  const files = new Map();
  const { handlers } = await start('win32', { files });
  const read = handlers['aiomne:desktopUpdate'];
  const save = (payload, signature) => {
    const desktop = { payload, signature, other: 'private' };
    const release = { format: 1, version: '1.0.0', agent: 'private', menu: {}, desktop };
    files.set(active, JSON.stringify({ payload: JSON.stringify(release), signature: 'YQ==' }));
  };
  assert.equal(await read(), null);
  save('client', 'YQ==');
  assert.deepEqual({ ...await read(null, 'other.json') }, { payload: 'client', signature: 'YQ==' });
  for (const sig of ['!!!', 'A', 'A'.repeat(104)]) {
    save('client', sig);
    assert.equal(await read(), null);
  }
  save('字'.repeat(350_000), 'YQ==');
  assert.equal(await read(), null);
  files.set(active, Buffer.alloc(16 * 1024 * 1024 + 1));
  assert.equal(await read(), null);
});

test('update IPC sends only local preferences and one-shot checks, including when the Hub is offline', async () => {
  const requests = [];
  const { handlers } = await start('win32', {
    connected: false,
    updateClient: async request => {
      requests.push(request);
      if (request.enabled) throw new Error('private failure');
      return { enabled: false, state: request.check ? 'checking' : 'idle' };
    },
  });
  const send = handlers['aiomne:updateClient'];
  assert.equal((await send(null, { enabled: false })).updates.enabled, false);
  assert.equal((await send(null, { check: true })).updates.state, 'checking');
  assert.equal(handlers['aiomne:getState']().state.status.updates.enabled, false);
  const error = await send(null, { enabled: true });
  assert.equal(error.ok, false);
  assert.doesNotMatch(JSON.stringify(error), /private/);
  assert.deepEqual(requests, [{ enabled: false }, { check: true }, { enabled: true }]);
});

test('a manual check completes while dashboard polling is paused', async () => {
  let reads = 0;
  const { handlers, poll } = await start('win32', {
    getStatus: () => ({ name: 'device ' + (++reads), updates: { enabled: false, state: 'current' } }),
    updateClient: async () => ({ enabled: false, state: 'checking' }),
  });
  const status = () => handlers['aiomne:getState']().state.status;
  const before = status();
  handlers['aiomne:setPause'](null, true);
  await handlers['aiomne:updateClient'](null, { check: true });
  assert.equal(status().updates.state, 'checking');
  await poll();
  assert.equal(status().updates.state, 'current');
  assert.equal(status().name, before.name);
  const count = reads;
  await poll();
  assert.equal(reads, count);
});

test('computer invitations only reach the main-process clipboard after an explicit request', async () => {
  const code = 'aiomne://example.org/base' + invitationQuery;
  const copied = [];
  let requests = 0, rejectStatus;
  const clipboard = { writeText: text => copied.push(text) };
  const getConnectionCode = async () => {
    requests++;
    if (rejectStatus) throw Object.assign(new Error(code), { status: rejectStatus });
    return code;
  };
  const { handlers } = await start('win32', { getConnectionCode, clipboard, getStatus: () => ({ connected: true, canInvite: true }) });
  const copy = handlers['aiomne:copyConnectionCode'];
  assert.equal(requests, 0);
  const logs = JSON.stringify(handlers['aiomne:getLogs']());
  assert.deepEqual({ ...await copy(null, 'ignore draft') }, { ok: true });
  assert.deepEqual(copied, [code]);
  clipboard.writeText = () => { throw Error(code); };
  assert.equal((await copy()).error.kind, 'clipboard');
  for (const [status, expected] of [[404, 'unsupported'], [409, 'offline'], [422, 'unavailable']]) {
    rejectStatus = status;
    const result = await copy();
    assert.equal(result.error.kind, expected);
    assert.ok(!JSON.stringify(result).includes(code));
  }
  assert.equal(JSON.stringify(handlers['aiomne:getLogs']()), logs);
  handlers['aiomne:setPause'](null, true);
  assert.equal((await copy()).error.kind, 'offline');
  const offline = await start('darwin', { connected: false, getConnectionCode, clipboard });
  assert.equal((await offline.handlers['aiomne:copyConnectionCode']()).error.kind, 'offline');
  for (const status of [{ connected: true }, { connected: true, canInvite: true, joined: true }]) {
    const blocked = await start('win32', { getConnectionCode, clipboard, getStatus: () => status });
    assert.equal((await blocked.handlers['aiomne:copyConnectionCode']()).error.kind, 'unsupported');
  }
  assert.equal(requests, 5);
});

test('connection export uses an authenticated loopback POST and redacts error responses', async t => {
  const { AgentClient } = await import(pathToFileURL(path.join(dist, 'agentClient.js')).href);
  let status = 200;
  let caps;
  let code = 'ws://[::1]:8787/prefix' + invitationQuery;
  const server = http.createServer(async (req, res) => {
    if (req.url === '/status') {
      res.writeHead(200).end(JSON.stringify({ ok: true, configured: false, connected: false, caps }));
      return;
    }
    if (req.url === '/config') {
      res.writeHead(200).end(JSON.stringify({ ok: true, config: { hasToken: false } }));
      return;
    }
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/connection-code');
    assert.equal(req.headers['x-aiomne-token'], 'local-fixture');
    assert.equal(req.headers.origin, undefined);
    let payload = '';
    for await (const chunk of req) payload += chunk;
    assert.equal(payload, '{}');
    res.writeHead(status).end(JSON.stringify(status === 200 ? { ok: true, code } : { ok: false, error: code }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new AgentClient();
  client.readToken = async () => ({ port: server.address().port, token: 'local-fixture' });
  const legacy = await client.getStatus();
  assert.equal(legacy.configured, false);
  assert.equal(legacy.editRestricted, false);
  caps = { 'mode.editRestricted': 1, 'agent.invite': 1, 'agent.joined': 1 };
  assert.equal((await client.getStatus()).editRestricted, true);
  assert.equal((await client.getStatus()).canInvite, true);
  assert.equal((await client.getStatus()).joined, true);
  assert.equal((await client.getConfig()).hasToken, false);
  assert.equal(await client.getConnectionCode(), code);
  for (const bad of ['aiomne://example.org?room=main&token=fixture', 'ws://example.org' + invitationQuery,
    code + '&e2e=private', code + '#fragment', 'aiomne://user@example.org' + invitationQuery]) {
    code = bad;
    await assert.rejects(client.getConnectionCode(), err => err.kind === 'invalid' && !err.message.includes('fixture'));
  }
  status = 409;
  await assert.rejects(client.getConnectionCode(), err => err.status === 409 && !err.message.includes('fixture'));
});

test('pairing IPC never caches an invitation or exposes private failures', async () => {
  let connected = true, count = 0;
  const { handlers, poll } = await start('win32', {
    getStatus: () => ({ connected, encrypted: true, hub: 'wss://example.org', room: 'main' }),
    manageDevices: async () => {
      if (++count > 1) throw Error('private failure');
      return { devices: [], url: 'private link' };
    },
  });
  const send = handlers['aiomne:manageDevices'];
  assert.equal((await send(null, { action: 'create' })).url, 'private link');
  const error = await send(null, { action: 'list' });
  assert.equal(error.ok, false);
  assert.doesNotMatch(JSON.stringify([error, handlers['aiomne:getState'](), handlers['aiomne:getLogs']()]), /private/);
  connected = false;
  await poll();
  assert.equal((await send(null, { action: 'list' })).error.kind, 'offline');
  assert.equal(count, 2);
});

test('only the desktop main frame can bootstrap pairing on the current unencrypted connection', async () => {
  const endpoint = { hub: 'wss://example.org', room: 'main' };
  const requests = [];
  let encrypted = false;
  const { handlers, windows, poll } = await start('win32', {
    getStatus: () => ({ connected: true, encrypted, ...endpoint }),
    manageDevices: async request => { requests.push(request); return { devices: [], url: 'not for bootstrap' }; },
  });
  const send = handlers['aiomne:manageDevices'];
  const setup = { action: 'enableEncryption', ...endpoint };
  const sender = windows[0].webContents, senderFrame = sender.mainFrame;
  for (const event of [{ sender, senderFrame: { ...senderFrame } }, { sender: {}, senderFrame }, { sender }])
    assert.throws(() => send(event, setup), /Unauthorized desktop frame/);
  const url = senderFrame.url;
  senderFrame.url = 'https://example.org/';
  assert.throws(() => handlers['aiomne:getConfig'](), /Unauthorized desktop frame/);
  senderFrame.url = url + '#pairing';
  for (const request of [{ ...setup, room: 'other' }, { action: 'create' }, { action: 'list' }])
    assert.equal((await send(null, request)).ok, false);
  const reply = await send(null, setup);
  assert.equal(reply.ok, true);
  assert.equal(reply.url, undefined);
  encrypted = true;
  await poll();
  assert.equal((await send(null, setup)).ok, false);
  assert.deepEqual(requests, [setup]);
});

test('device actions use authenticated local POSTs, with no arbitrary fields or credential export', async t => {
  const { AgentClient } = await import(pathToFileURL(path.join(dist, 'agentClient.js')).href);
  const received = [], id = 'd'.repeat(22);
  const server = http.createServer(async (req, res) => {
    assert.equal(req.url, '/devices');
    assert.equal(req.headers['x-aiomne-token'], 'mock');
    assert.equal(req.headers.origin, undefined);
    assert.equal(req.method, 'POST');
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body));
    const result = { devices: [{ id, name: 'test', grant: 'private' }], token: 'private', url: 'invite', qr: 'png' };
    if (received.length > 5) return res.writeHead(403).end(JSON.stringify({ error: 'private' }));
    res.end(JSON.stringify({ ok: true, ...result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new AgentClient();
  client.readToken = async () => ({ port: server.address().port, token: 'mock' });
  const good = [
    { action: 'enableEncryption', hub: 'wss://example.org', room: 'main' },
    { action: 'list' }, { action: 'create', name: 'test', mode: 'plan', webUrl: '' },
    { action: 'update', id, mode: 'edit' }, { action: 'revoke', id },
  ];
  for (const request of good) {
    const reply = await client.manageDevices(request);
    assert.doesNotMatch(JSON.stringify(reply), /private/);
    assert.equal(reply.url, request.action === 'create' ? 'invite' : undefined);
  }
  for (const bad of [{ action: 'list', id }, { action: 'update', id, mode: 'other' },
    { action: 'create', name: 'test', mode: 'plan', expiresAt: 1 }, { action: 'revoke', id: 'bad' }]) {
    await assert.rejects(client.manageDevices(bad));
  }
  assert.deepEqual(received, good);
  await assert.rejects(client.manageDevices(good[0]), e => e.status === 403 && !e.message.includes('private'));
});

test('desktop pairing shows an invitation only while pending, with confirmed changes and revocation', async () => {
  const renderer = fs.readFileSync(path.join(dist, 'renderer/renderer.js'), 'utf8');
  const html = fs.readFileSync(path.join(dist, 'renderer/index.html'), 'utf8');
  const tauri = fs.readFileSync(path.join(dist, '../../desktop-tauri/renderer/index.html'), 'utf8');
  const ids = text => [...text.matchAll(/id="(pair-[\w-]+)"/g)].map(match => match[1]);
  assert.deepEqual(ids(html), ids(tauri));
  const fields = {}, requests = [];
  function element() {
    return {
      value: '', dataset: {}, children: [], classList: { toggle: noop }, setAttribute: noop,
      addEventListener(name, callback) { this[name] = callback; },
      removeAttribute(k) { delete this[k]; }, cloneNode: element,
      replaceChildren() { this.children = []; }, appendChild(node) { this.children.push(node); },
      append(...nodes) { this.children.push(...nodes); },
    };
  }
  for (const id of [...ids(html), 'modal', 'modal-title', 'modal-body', 'modal-confirm', 'toast']) fields[id] = element();
  fields['pair-mode'].value = 'plan';
  const document = {
    documentElement: { lang: 'zh-CN' }, readyState: 'loading', visibilityState: 'visible',
    createElement: element, getElementById: id => fields[id], querySelector: noop, querySelectorAll: () => [],
    addEventListener(k, fn) { this[k] = fn; },
  };
  const id = 'a'.repeat(22), url = 'https://demo.example/#connect/' + id + '.' + 'b'.repeat(43);
  const expiresAt = Date.now() + 600000;
  const device = { id, name: '<tablet>', mode: 'plan', expiresAt };
  let devices = [], clipboard = '', expire;
  const window = {
    addEventListener: noop, aiomne: {
      async manageDevices(body) {
        requests.push(structuredClone(body));
        if (body.action === 'create') {
          devices = [{ ...device }];
          return { ok: true, devices, qr: 'data:image/png;base64,YQ==', url, expiresAt };
        }
        if (body.action === 'update') devices = [{ ...devices[0], mode: body.mode }];
        if (body.action === 'revoke') devices = [];
        return { ok: true, devices };
      },
      async copyText(value) { clipboard = value; return { ok: true }; },
    },
  };
  const context = vm.createContext({
    window, document, URL, navigator: { language: 'zh-CN' },
    setTimeout(fn, ms) { if (ms > 10000) expire = fn; }, clearTimeout: noop,
  });
  vm.runInContext(fs.readFileSync(path.join(dist, 'renderer/i18n.js'), 'utf8'), context);
  vm.runInContext(renderer.replace('window.aiomneGoPage =',
    'window.inspect = { applyState, wireEvents, closeModal }; window.aiomneGoPage ='), context);
  const paint = (encrypted, hub = 'wss://demo.example/hub') => window.inspect.applyState({
    phase: 'connected', status: { connected: true, encrypted, hub, room: 'r' },
  }, true);
  const tick = () => new Promise(setImmediate);
  window.inspect.wireEvents();
  paint(false);
  window.aiomneGoPage('devices');
  assert.match(fields['pair-status'].textContent, /端到端加密/);
  assert.equal(fields['pair-enable'].hidden, false);
  fields['pair-enable'].click();
  assert.match(fields['modal-body'].textContent, /一次性邀请/);
  window.inspect.closeModal(false);
  await tick();
  assert.equal(requests.length, 0);
  paint(true);
  assert.equal(fields['pair-enable'].hidden, true);
  await tick();
  assert.equal(fields['pair-web'].placeholder, 'https://demo.example/');
  fields['pair-web'].value = 'https://name:password@example.org/';
  fields['pair-create'].click();
  assert.deepEqual(requests, [{ action: 'list' }]);
  fields['pair-web'].value = 'https://other.example/app/';
  fields['pair-create'].click();
  assert.match(fields['modal-body'].textContent, /other\.example/);
  window.inspect.closeModal(false);
  await tick();
  assert.equal(requests.length, 1);
  fields['pair-web'].value = '';
  fields['pair-create'].click();
  await tick();
  assert.equal(requests.at(-1).mode, 'plan');
  assert.equal(fields['pair-invite'].hidden, false);
  assert.equal(clipboard, '');
  await fields['pair-copy'].click();
  assert.equal(clipboard, url);
  devices = [{ ...device, pairedAt: Date.now(), online: true }];
  fields['pair-refresh'].click();
  await tick();
  assert.equal(fields['pair-invite'].hidden, true);
  assert.equal(fields['pair-qr'].src, undefined);
  const row = () => fields['pair-devices'].children[0].children;
  const mode = row()[1];
  mode.value = 'edit';
  mode.change();
  assert.match(fields['modal-body'].textContent, /AI 会话/);
  window.inspect.closeModal(true);
  await tick();
  assert.deepEqual(requests.at(-1), { action: 'update', id, mode: 'edit' });
  row()[2].click();
  assert.match(fields['modal-title'].textContent, /<tablet>/);
  window.inspect.closeModal(false);
  await tick();
  assert.equal(requests.at(-1).action, 'update');
  row()[2].click();
  window.inspect.closeModal(true);
  await tick();
  assert.deepEqual(requests.at(-1), { action: 'revoke', id });
  devices = [{ ...device, name: '[AIOmne-PC] Laptop', pairedAt: Date.now() }];
  fields['pair-refresh'].click();
  await tick();
  assert.equal(row().length, 2, 'no remote mode selector for a computer');
  assert.match(row()[0].children[0].textContent, /电脑.*Laptop/);
  row()[1].click();
  assert.match(fields['modal-body'].textContent, /电脑/);
  window.inspect.closeModal(true);
  await tick();
  assert.deepEqual(requests.at(-1), { action: 'revoke', id });
  fields['pair-create'].click();
  await tick();
  expire();
  await tick();
  assert.equal(fields['pair-invite'].hidden, true);
  fields['pair-create'].click();
  await tick();
  paint(true, 'wss://new.example');
  assert.equal(fields['pair-invite'].hidden, true);
  assert.equal(fields['pair-qr'].src, undefined);
  window.inspect.applyState({ phase: 'connected', status: { connected: true, encrypted: true, joined: true } }, true);
  assert.equal(fields['pair-fields'].disabled, true);
  assert.equal(fields['pair-refresh'].disabled, true);
  assert.match(fields['pair-status'].textContent, /管理电脑/);
});

test('the local update API validates requests, responses and the running version separately', async t => {
  const { AgentClient } = await import(pathToFileURL(path.join(dist, 'agentClient.js')).href);
  let updates = { enabled: true, state: 'ready', version: '1.2.0', checkedAt: Date.now() };
  const received = [];
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers['x-aiomne-token'], 'test-only');
    if (req.url === '/status') return res.end(JSON.stringify({ ok: true, version: '1.1.0', updates }));
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/updates');
    let text = '';
    for await (const chunk of req) text += chunk;
    received.push(JSON.parse(text));
    res.end(JSON.stringify({ ok: true, updates }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new AgentClient();
  client.readToken = async () => ({ port: server.address().port, token: 'test-only' });
  const status = await client.getStatus();
  assert.equal(status.version, '1.1.0');
  assert.deepEqual(status.updates, updates);
  for (const invalid of [{}, { enabled: 'false' }, { check: false }, { check: true, enabled: true }, { url: 'example' }]) {
    await assert.rejects(client.updateClient(invalid));
  }
  updates = { ...updates, enabled: false };
  assert.deepEqual(await client.updateClient({ enabled: false }), updates);
  assert.deepEqual(await client.updateClient({ check: true }), updates);
  assert.deepEqual(received, [{ enabled: false }, { check: true }]);
  updates = undefined;
  assert.equal((await client.getStatus()).updates, undefined);
  await assert.rejects(client.updateClient({ check: true }));
});

test('desktop settings check once when disabled and show only confirmed update state', async () => {
  const renderer = fs.readFileSync(path.join(dist, 'renderer/renderer.js'), 'utf8');
  const i18n = fs.readFileSync(path.join(dist, 'renderer/i18n.js'), 'utf8');
  for (const [language, upgrade, ready] of [
    ['zh-CN', /升级并重启/, /下次启动/],
    ['zh-TW', /升級並重新啟動/, /下次啟動/],
    ['en', /Update and restart/, /next launch/],
  ]) {
    const fields = {}, requests = [];
    for (const key of ['f-updates', 'updates-status', 'updates-meta', 'updates-note', 'updates-check', 'toast']) {
      fields[key] = { dataset: {}, addEventListener(name, fn) { this[name] = fn; } };
    }
    const document = {
      readyState: 'loading', documentElement: { lang: language }, addEventListener: noop,
      getElementById: id => fields[id], querySelector: noop, querySelectorAll: () => [],
    };
    let response;
    const window = {
      addEventListener: noop,
      aiomne: { async updateClient(body) { requests.push({ ...body }); return response; } },
    };
    const context = vm.createContext({ window, document, navigator: { language }, URL, setTimeout: noop });
    vm.runInContext(i18n, context);
    vm.runInContext(renderer.replace('window.aiomneGoPage =',
      'window.inspect = { applyState, wireEvents }; window.aiomneGoPage ='), context);
    window.inspect.wireEvents();
    const paint = updates => window.inspect.applyState({
      phase: 'connected', status: Object.freeze({ version: '1.0.0', connected: false, updates }),
    }, true);
    const box = fields['f-updates'], button = fields['updates-check'], message = fields['updates-status'];
    paint(undefined);
    assert.ok(box.disabled && button.disabled);
    assert.match(message.textContent, upgrade);
    paint({ enabled: true, state: 'idle' });
    assert.ok(box.checked && !box.disabled);
    response = { ok: true, updates: { enabled: false, state: 'idle' } };
    box.checked = false;
    box.change();
    assert.ok(box.disabled && button.disabled);
    await new Promise(setImmediate);
    assert.ok(!box.checked && !button.disabled);
    response = { ok: true, updates: { enabled: false, state: 'checking' } };
    button.click();
    button.click();
    await new Promise(setImmediate);
    assert.deepEqual(requests, [{ enabled: false }, { check: true }]);
    assert.ok(!box.checked && button.disabled);
    const pending = { enabled: false, version: '1.2.0', checkedAt: Date.now() };
    paint({ ...pending, state: 'downloading' });
    assert.match(message.textContent, /1\.2\.0/);
    assert.equal(button.disabled, true);
    paint({ ...pending, state: 'ready' });
    assert.equal(button.disabled, false);
    assert.match(fields['updates-meta'].textContent, /1\.0\.0/);
    assert.doesNotMatch(fields['updates-meta'].textContent, /—/);
    assert.match(message.textContent, ready);
    assert.equal(box.checked, false);
    response = { ok: false };
    box.checked = true;
    box.change();
    await new Promise(setImmediate);
    assert.equal(box.checked, false);
    assert.equal(fields.toast.dataset.kind, 'bad');
    paint({ enabled: true, state: 'unsupported' });
    assert.equal(button.disabled, true);
  }
});

test('Tauri only requests the local desktop envelope and update endpoints', async () => {
  const seen = [];
  const window = { __TAURI__: { core: { async invoke(name, args) {
    if (name === 'agent_get') return { ok: true };
    if (name === 'agent_post' || name === 'desktop_update' || name === 'copy_text') seen.push([name, args]);
    if (name === 'desktop_update') return { payload: 'desktop', signature: 'YQ==' };
    return { ok: true, updates: { enabled: false, state: 'checking' } };
  } } } };
  const code = fs.readFileSync(path.join(dist, '../../desktop-tauri/renderer/tauri-bridge.js'), 'utf8');
  vm.runInNewContext(code, { window, document: {}, setInterval: noop, setTimeout, clearTimeout });
  assert.equal((await window.aiomne.desktopUpdate()).payload, 'desktop');
  await window.aiomne.updateClient({ enabled: false });
  await window.aiomne.updateClient({ check: true });
  await window.aiomne.manageDevices({ action: 'list' });
  await window.aiomne.copyText('invitation');
  assert.deepEqual(structuredClone(seen), [
    ['desktop_update', undefined],
    ['agent_post', { path: '/updates', body: { enabled: false } }],
    ['agent_post', { path: '/updates', body: { check: true } }],
    ['agent_post', { path: '/devices', body: { action: 'list' } }],
    ['copy_text', { text: 'invitation' }],
  ]);
});

test('Edit and full access have distinct localized warnings, including with an older agent', () => {
  const renderer = fs.readFileSync(path.join(dist, 'renderer/renderer.js'), 'utf8');
  const i18n = fs.readFileSync(path.join(dist, 'renderer/i18n.js'), 'utf8');
  for (const [language, edit, legacy, full] of [
    ['zh-CN', /AI 会话.*删除文件.*不能直接执行命令.*终端.*进程和服务/, /更新并重启/, /任意命令.*终端.*进程和服务/],
    ['zh-TW', /AI 對話.*刪除檔案.*無法直接執行指令.*終端機.*程序和服務/, /更新並重新啟動/, /任意指令.*終端機.*程序和服務/],
    ['en', /AI chats.*delete files.*cannot directly run commands.*terminal.*processes and services/, /Update and restart/, /arbitrary commands.*terminal.*processes and services/],
  ]) {
    const fields = { modal: {}, 'modal-body': {}, 'edit-access': {}, 'mode-text': {} };
    const document = {
      readyState: 'loading', addEventListener: noop, getElementById: id => fields[id],
      querySelector: noop, querySelectorAll: () => [],
    };
    const window = {};
    const context = vm.createContext({ window, document, navigator: { language }, URL });
    vm.runInContext(i18n, context);
    vm.runInContext(renderer.replace('window.aiomneGoPage =',
      'window.inspect = { applyState, requestMode, closeModal }; window.aiomneGoPage ='), context);
    const ui = window.inspect;
    for (const restricted of [false, true]) {
      ui.applyState({ phase: 'connected', status: { mode: 'edit', editRestricted: restricted } }, true);
      const label = window.aiomneI18n.t(restricted ? 'editAccess' : 'legacyEditAccess');
      assert.equal(fields['edit-access'].textContent, label);
      assert.ok(fields['mode-text'].textContent.includes(label));
      ui.requestMode('edit');
      assert.match(fields['modal-body'].textContent, restricted ? edit : legacy);
      ui.closeModal(false);
      ui.requestMode('bypass');
      assert.match(fields['modal-body'].textContent, full);
      ui.closeModal(false);
    }
  }
});

test('a local-only desktop offers setup without blocking local settings or requiring a Hub connection', async () => {
  const messages = [];
  let focused = false, saved;
  const fields = {
    modal: {}, 'conn-label': {}, 'hub-pill': { dataset: {} }, 'hub-url': {}, 'save-btn': {}, 'copy-code-btn': {},
    'code-editor': {}, 'server-fields': {}, 'manage-server-btn': { setAttribute: noop },
    'f-token': { value: '' }, 'banner-action': {}, 'form-status': { dataset: {} },
    'f-connect-code': { value: '', classList: { toggle: noop }, focus() { focused = true; } },
    'overview-banner': { dataset: {}, querySelector: selector => fields[selector.slice(1)] },
  };
  const state = { phase: 'connected', status: { configured: false, connected: false, canInvite: true, hub: 'ws://localhost' } };
  const window = {
    aiomne: {
      async getState() { return state; },
      async getConfig() { return { ok: true, config: { hasToken: state.status.configured, e2e: '' } }; },
      async saveConfig(patch) {
        saved = patch;
        state.status.configured = !!patch.token;
        return this.getConfig();
      },
      async copyConnectionCode() {},
    },
    aiomneI18n: {
      t: key => key,
      bind(node, key) { if (node) { node.textContent = key; messages.push(key); } },
    },
  };
  const document = {
    readyState: 'loading', addEventListener: noop, getElementById: id => fields[id],
    querySelector: noop, querySelectorAll: () => [],
  };
  const source = fs.readFileSync(path.join(dist, 'renderer/renderer.js'), 'utf8');
  vm.runInNewContext(source.replace('window.aiomneGoPage =',
    'window.inspect = { applyState, onApplyCode, onSave, closeModal, page: () => currentPage }; window.aiomneGoPage ='),
    { window, document, navigator: {}, URL });
  const ui = window.inspect;
  ui.applyState(state);
  await new Promise(setImmediate);
  assert.equal(fields['conn-label'].textContent, 'localReady');
  assert.equal(fields['hub-pill'].textContent, 'unconfigured');
  assert.equal(fields['hub-url'].textContent, '—');
  assert.equal(fields['code-editor'].hidden, false);
  assert.equal(fields['server-fields'].hidden, false);
  assert.equal(fields['manage-server-btn'].hidden, true);
  assert.equal(fields['copy-code-btn'].disabled, true);
  assert.equal(fields['save-btn'].disabled, false);
  assert.equal(ui.page(), 'overview');
  fields['banner-action'].onclick();
  assert.equal(ui.page(), 'settings');
  assert.equal(focused, true);
  await ui.onSave();
  assert.equal(saved.token, undefined);
  assert.ok(messages.includes('savedLocal') && !messages.includes('reconnecting'));
  fields['f-connect-code'].value = 'aiomne://example.org' + invitationQuery;
  const applying = ui.onApplyCode();
  ui.closeModal(true);
  await applying;
  assert.equal(saved.hub, 'wss://example.org');
  assert.equal(saved.token, invitationToken);
  assert.equal(saved.room, 'aiomne-join-v1');
  assert.ok(!('e2e' in saved));
  assert.equal(fields['f-connect-code'].value, '');
  assert.equal(fields['overview-banner'].hidden, true);
  assert.equal(fields['hub-pill'].textContent, 'hubOffline');
  assert.equal(fields['code-editor'].hidden, true);
  assert.equal(fields['server-fields'].hidden, true);
  assert.equal(fields['manage-server-btn'].hidden, false);
  assert.equal(fields['copy-code-btn'].disabled, true);
  delete state.status.configured; // Legacy agent with no setup flag.
  ui.applyState(state);
  assert.equal(fields['overview-banner'].hidden, true);
  assert.equal(fields['conn-label'].textContent, 'connected');
});

test('a configured desktop hides inputs until requested and keeps manual edits across polling', async () => {
  const fields = {}, saves = [];
  let focus, reads = 0;
  for (const id of ['go-manage-server','manage-server-btn','copy-code-btn','server-summary','server-status','hub-url',
    'server-fields','code-editor','f-connect-code','f-hub','f-token','f-room','f-e2e','save-btn','apply-code-btn']) {
    fields[id] = {
      dataset: {}, value: '', classList: { toggle: noop }, focus() { focus = id; },
      addEventListener(type, callback) { this[type] = callback; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const status = { configured: true, connected: true, hub: 'wss://user:private@example.org/proxy/?token=hidden',
    room: 'main', mode: 'plan' };
  const state = { phase: 'connected', status };
  const window = {
    addEventListener: noop,
    aiomne: {
      async getState() { return state; },
      async getConfig() {
        reads++;
        return { ok: true, config: { hub: 'wss://example.org/proxy', room: 'main', e2e: 'fixture-key' } };
      },
      async saveConfig(patch) { saves.push(patch); return { ok: true, config: { hasToken: true } }; },
      async copyConnectionCode() {},
    },
    aiomneI18n: {
      t: (key, ...values) => key === 'serverSummary' ? values.join(' ') : key,
      bind(node, key) { if (node) node.textContent = key; },
    },
  };
  const document = {
    readyState: 'loading', addEventListener: noop, getElementById: id => fields[id],
    querySelector: noop, querySelectorAll: () => [],
  };
  const source = fs.readFileSync(path.join(dist, 'renderer/renderer.js'), 'utf8');
  vm.runInNewContext(source.replace('window.aiomneGoPage =',
    'window.inspect = { applyState, onSave, onApplyCode, wireEvents }; window.aiomneGoPage ='),
    { window, document, navigator: {}, URL });
  const ui = window.inspect;
  const manage = fields['manage-server-btn'];
  ui.wireEvents();
  ui.applyState(state);
  window.aiomneGoPage('settings');
  assert.equal(fields['server-summary'].textContent, 'example.org/proxy main');
  assert.equal(fields['hub-url'].textContent, 'example.org/proxy');
  assert.equal(fields['code-editor'].hidden, true);
  assert.equal(fields['server-fields'].hidden, true);
  assert.equal(manage['aria-expanded'], 'false');
  assert.equal(fields['copy-code-btn'].hidden, false);
  assert.equal(reads, 0);
  status.connected = false;
  ui.applyState(state);
  assert.equal(fields['code-editor'].hidden, true);
  assert.equal(fields['copy-code-btn'].disabled, true);
  fields['go-manage-server'].click();
  assert.equal(fields['server-fields'].disabled, true);
  assert.equal(fields['save-btn'].disabled, true);
  assert.equal(fields['code-editor'].hidden, false);
  await new Promise(setImmediate);
  assert.equal(fields['server-fields'].disabled, false);
  assert.equal(fields['save-btn'].disabled, false);
  assert.equal(focus, 'f-connect-code');
  assert.equal(reads, 1);
  assert.equal(fields['f-e2e'].value, 'fixture-key');
  fields['f-connect-code'].value = 'unfinished';
  fields['f-token'].value = 'draft';
  fields['f-token'].input();
  status.connected = true;
  ui.applyState(state);
  ui.applyState(state, true);
  assert.equal(fields['code-editor'].hidden, false);
  assert.equal(fields['server-fields'].hidden, false);
  assert.equal(fields['f-token'].value, 'draft');
  assert.equal(manage['aria-expanded'], 'true');
  await ui.onApplyCode();
  assert.equal(fields['code-editor'].hidden, false);
  manage.click();
  assert.equal(saves.length, 0);
  assert.equal(fields['f-token'].value, '');
  assert.equal(fields['f-e2e'].value, '');
  assert.equal(fields['f-connect-code'].value, '');
  assert.equal(fields['server-fields'].hidden, true);
  await ui.onSave();
  assert.deepEqual({ ...saves[0] }, { mode: 'plan' });
  assert.equal(reads, 1);
  manage.click();
  await new Promise(setImmediate);
  await ui.onSave();
  assert.equal(saves[1].hub, 'wss://example.org/proxy');
  assert.equal(fields['server-fields'].hidden, true);
  assert.equal(fields['code-editor'].hidden, true);

  // A late response after cancellation must not repopulate the hidden key.
  let finish;
  window.aiomne.getConfig = () => new Promise(resolve => { finish = resolve; });
  manage.click();
  ui.applyState(state);
  await ui.onSave();
  assert.equal(saves.length, 2);
  assert.equal(fields['save-btn'].disabled, true);
  manage.click();
  finish({ ok: true, config: { e2e: 'late-fixture-key' } });
  await new Promise(setImmediate);
  assert.equal(fields['f-e2e'].value, '');
  assert.equal(fields['save-btn'].disabled, false);

  window.aiomne.getConfig = async () => ({ ok: false, error: { message: 'unavailable' } });
  manage.click();
  await new Promise(setImmediate);
  assert.equal(fields['server-fields'].disabled, true);
  assert.equal(fields['code-editor'].hidden, false);
  await ui.onSave();
  assert.equal(saves.length, 2);
  manage.click();
  status.joined = true;
  status.hub = 'wss://example.org/proxy';
  window.aiomne.getConfig = async () => ({ ok: true, config: { ...status, hasE2e: true, e2e: '' } });
  ui.applyState(state);
  manage.click();
  await new Promise(setImmediate);
  assert.equal(fields['copy-code-btn'].disabled, true);
  fields['f-room'].value = 'new-room';
  await ui.onSave();
  assert.equal(saves.length, 2, 'room changes require a complete replacement configuration');
  fields['f-room'].value = 'main';
  await ui.onSave();
  assert.deepEqual(Object.keys(saves[2]).sort(), ['mode', 'name', 'tags']);
});

test('renderer permits one-time invitations with supported agents and keeps drafts safe', async () => {
  const fields = {
    'copy-code-btn': {}, 'copy-code-status': { dataset: {} }, 'connect-code-status': { dataset: {} },
    'f-connect-code': { value: 'draft', classList: { toggle: noop } }, 'f-token': { value: 'pending' },
    'modal': { hidden: true },
  };
  let copies = 0, saved;
  const window = {
    aiomne: {
      async copyConnectionCode(...args) { assert.equal(args.length, 0); copies++; return { ok: true }; },
      async getConfig() { return { ok: true, config: { hasE2e: true } }; },
      async saveConfig(cfg) { saved = cfg; return { ok: false }; },
    },
    aiomneI18n: { t: key => key, bind(node, key) { if (node) node.textContent = key; } },
  };
  const document = { readyState: 'loading', addEventListener: noop, getElementById: id => fields[id] };
  const source = fs.readFileSync(path.join(dist, 'renderer/renderer.js'), 'utf8');
  vm.runInNewContext(source.replace('window.aiomneGoPage =', `
    window.inspect = {
      parseConnectionCode, onCopyCode, onApplyCode, confirm: yes => modalResolve(yes),
      state: (connected, paused, attrs = {}) => { latestState = { phase: 'connected', status: { connected, encrypted: true, ...attrs }, paused }; renderCodeCopy(); },
    };
    window.aiomneGoPage =`), { window, document, URL });
  const ui = window.inspect;
  for (const values of [[false, false], [true, true]]) {
    ui.state(...values);
    assert.equal(fields['copy-code-btn'].disabled, true);
    await ui.onCopyCode();
  }
  for (const attrs of [{}, { version: '0.2.1' }, { canInvite: false, version: '1.1.1' },
    { caps: {}, version: '1.1.1' }, { version: '0.2.2', id: 'joined-' + 'x'.repeat(22) },
    { caps: { 'agent.invite': 1, 'agent.joined': 1 } }, { canInvite: true, encrypted: false }]) {
    ui.state(true, false, attrs);
    assert.equal(fields['copy-code-btn'].disabled, true);
    await ui.onCopyCode();
  }
  ui.state(true, false, { version: '0.2.2' });
  await Promise.all([ui.onCopyCode(), ui.onCopyCode()]);
  assert.equal(copies, 1);
  assert.equal(fields['copy-code-status'].textContent, 'copiedCode');
  assert.equal(fields['f-connect-code'].value, 'draft');
  assert.equal(fields['f-token'].value, 'pending');
  assert.equal(saved, undefined);
  const code = 'aiomne://example.org:8443/path/' + invitationQuery;
  assert.equal(ui.parseConnectionCode(code).hub, 'wss://example.org:8443/path');
  assert.equal(ui.parseConnectionCode(code).token, invitationToken);
  assert.equal(ui.parseConnectionCode('ws://[::1]/proxy' + invitationQuery).hub, 'ws://[::1]/proxy');
  assert.throws(() => ui.parseConnectionCode(code + '#fragment'), /codeFragment/);
  assert.throws(() => ui.parseConnectionCode(code.replace('example.org', 'name@example.org')), /codeCredentials/);
  for (const invalid of ['aiomne://example.org?room=main&token=fixture', code + '&e2e=secret',
    code + '&token=extra', code.replace('aiomne:', 'ws:'), code.replace('join1.', 'join1.!')]) {
    assert.throws(() => ui.parseConnectionCode(invalid));
  }
  fields['f-connect-code'].value = code;
  ui.state(true, false, { version: '0.2.1' });
  await ui.onApplyCode();
  assert.equal(saved, undefined);
  ui.state(true, false, { caps: { 'agent.invite': 1, 'agent.joined': 1 } });
  const cancelled = ui.onApplyCode();
  assert.equal(fields.modal.hidden, false);
  ui.confirm(false);
  await cancelled;
  assert.equal(saved, undefined);
  const accepting = ui.onApplyCode();
  ui.confirm(true);
  await accepting;
  assert.equal(fields.modal.hidden, true);
  assert.deepEqual({ ...saved }, { hub: 'wss://example.org:8443/path', room: 'aiomne-join-v1', token: invitationToken });
});

test('system language refreshes the tray and renderer, even with Agent reporting paused', async () => {
  const { app, handlers, trays, sent, poll } = await start('win32', { locale: 'zh-Hans-CN' });
  const tray = trays[0];
  assert.deepEqual({ ...handlers['aiomne:getLanguage']() }, { preference: 'system', locale: 'zh-CN' });
  assert.equal(tray.menu[0].label, '打开 AIOmne');
  assert.equal(tray.menu[2].label, '状态：已连接');
  assert.match(tray.tooltip, /已连接 \(test\)/);
  const { menu, tooltipWrites } = tray;
  await poll();
  assert.equal(tray.menu, menu);
  assert.equal(tray.tooltipWrites, tooltipWrites);
  handlers['aiomne:setPause'](null, true);
  app.locale = 'zh_HK';
  await poll();
  assert.equal(tray.menu[0].label, '開啟 AIOmne');
  assert.match(tray.menu[4].label, /繼續/);
  assert.match(tray.tooltip, /已暫停/);
  assert.equal(sent.filter(event => event === 'aiomne:languageChanged').length, 1);
  for (const [input, expected] of [['zh-MO', 'zh-TW'], ['zh-Hant-US', 'zh-TW'], ['zh-TW', 'zh-TW'],
    ['zh-Hans-HK', 'zh-CN'], ['zh', 'zh-CN'], ['ja-JP', 'en']]) {
    app.locale = input;
    assert.equal(handlers['aiomne:getLanguage']().locale, expected);
  }
  app.getPreferredSystemLanguages = () => { throw Error('OS lookup failed'); };
  app.getLocale = () => 'zh-Hant';
  assert.equal(handlers['aiomne:getLanguage']().locale, 'zh-TW');
});

test('explicit language survives restart, can return to system, and never edits Agent settings', async () => {
  const files = new Map([[preferencePath, 'unsupported\n']]);
  const { handlers, trays } = await start('darwin', { locale: 'zh-MO', files });
  assert.equal(handlers['aiomne:getLanguage']().preference, 'system');
  assert.throws(() => handlers['aiomne:setLanguage'](null, 'fr'), /Invalid display language/);
  assert.equal(files.get(preferencePath), 'unsupported\n');
  assert.deepEqual({ ...handlers['aiomne:setLanguage'](null, 'en') }, { preference: 'en', locale: 'en' });
  assert.equal(trays[0].menu[0].label, 'Open AIOmne');
  assert.match(trays[0].tooltip, /agent connected/);
  assert.deepEqual([...files], [[preferencePath, 'en\n']]);
  const next = await start('darwin', { args: ['--tray'], locale: 'zh-CN', files });
  assert.equal(next.trays[0].menu[0].label, 'Open AIOmne');
  next.trays[0].menu[0].click();
  next.app.locale = 'zh-Hant';
  await next.poll();
  assert.equal(next.handlers['aiomne:getLanguage']().locale, 'en');
  assert.deepEqual({ ...next.handlers['aiomne:setLanguage'](null, 'system') }, { preference: 'system', locale: 'zh-TW' });
  assert.deepEqual([...files], [[preferencePath, 'system\n']]);
  const locked = await start('win32', { files, readOnly: true });
  assert.throws(() => locked.handlers['aiomne:setLanguage'](null, 'zh-CN'), /read-only preference/);
  assert.equal(locked.trays[0].menu[0].label, 'Open AIOmne');
  assert.equal(files.get(preferencePath), 'system\n');
});

test('sandbox preload exposes only language methods and relays the browser event', async () => {
  const callbacks = {}, events = [];
  let api;
  const electron = {
    ipcRenderer: {
      on: (name, callback) => { callbacks[name] = callback; },
      invoke: async (...args) => args,
    },
    contextBridge: { exposeInMainWorld: (_key, value) => { api = value; } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(dist, 'preload.js'), 'utf8'), {
    require: () => electron, window: { dispatchEvent: event => events.push(event.type) }, Event,
  });
  assert.deepEqual(await api.getLanguage(), ['aiomne:getLanguage']);
  assert.deepEqual(await api.desktopUpdate(), ['aiomne:desktopUpdate']);
  assert.deepEqual(await api.updateClient({ check: true }), ['aiomne:updateClient', { check: true }]);
  assert.deepEqual(await api.manageDevices({ action: 'list' }), ['aiomne:manageDevices', { action: 'list' }]);
  assert.deepEqual(await api.setLanguage('zh-TW'), ['aiomne:setLanguage', 'zh-TW']);
  callbacks['aiomne:languageChanged']();
  assert.deepEqual(events, ['languagechange']);
});

test('Windows manual launch, hide on close, reopen, background login arguments', async () => {
  const { app, windows, trays, handlers } = await start('win32');
  assert.equal(app.modelId, 'test');
  assert.equal(trays[0].image.file, path.join(dist, 'tray.png'));
  const win = windows[0];
  win.emit('ready-to-show');
  assert.equal(win.visible, true);
  win.emit('close', { preventDefault: noop });
  assert.equal(win.visible, false);
  trays[0].emit('click');
  assert.equal(win.visible, true);
  assert.equal(windows.length, 1);
  handlers['aiomne:setAutostart'](null, true);
  assert.deepEqual([...app.loginWrite.args], ['/desktop', '--tray']);
  assert.deepEqual(app.loginWrite.args, app.loginRead.args);
});

test('tray launches stay silent until a manual second launch', async () => {
  const { app, windows, trays } = await start('win32', { args: ['--tray'], packaged: true });
  assert.equal(trays.length, 1);
  assert.equal(windows.length, 0);
  assert.equal(app.lockData.trayLaunch, true);
  assert.deepEqual([...app.loginRead.args], ['--tray']);
  app.emit('second-instance', {}, [], '', { trayLaunch: true });
  assert.equal(windows.length, 0);
  app.emit('second-instance', {}, [], '', {});
  assert.equal(windows.length, 1);
  windows[0].emit('ready-to-show');
  app.emit('second-instance', {}, ['--tray']);
  assert.equal(windows[0].focuses, 1);
  const second = await start('win32', { args: ['--tray'], lock: false });
  assert.equal(second.app.quitCalled, true);
  assert.equal(second.trays.length, 0);
  assert.equal(second.windows.length, 0);
});

test('macOS menu bar template, native menu, Dock visibility and source login safeguards', async () => {
  const { app, windows, trays, handlers } = await start('darwin', { args: ['--tray'] });
  assert.equal(windows.length, 0);
  assert.equal(app.dock.visible, false);
  assert.equal(trays[0].image.file, path.join(dist, 'trayTemplate.png'));
  assert.equal(trays[0].image.template, true);
  assert.equal(trays[0].listenerCount('click'), 0);
  trays[0].menu[0].click();
  assert.equal(app.dock.visible, true);
  windows[0].emit('ready-to-show');
  assert.equal(windows[0].visible, true);
  windows[0].emit('close', { preventDefault: noop });
  assert.equal(app.dock.visible, false);
  assert.equal(handlers['aiomne:getAutostart']().supported, false);
  assert.equal(handlers['aiomne:setAutostart'](null, true).ok, false);
  assert.equal(app.loginWrite, undefined);
});

test('packaged macOS login opens in the background', async () => {
  const { app, windows, trays } = await start('darwin', { packaged: true, login: true });
  assert.equal(windows.length, 0);
  assert.equal(trays.length, 1);
  assert.equal(app.dock.visible, false);
  app.emit('activate');
  assert.equal(windows.length, 1);
});

test('tray failure leaves a visible, closable window', async () => {
  const { app, windows } = await start('darwin', { args: ['--tray'], failTray: true });
  windows[0].emit('ready-to-show');
  assert.equal(windows[0].visible, true);
  windows[0].emit('close', { preventDefault: () => assert.fail('no tray to hide to') });
  app.emit('window-all-closed');
  assert.equal(app.quitCalled, true);
});

test('both menu bar scales use a transparent ring mask', () => {
  for (const size of [16, 32]) {
    const png = fs.readFileSync(path.join(dist, size === 16 ? 'trayTemplate.png' : 'trayTemplate@2x.png'));
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    // build.cjs emits a single IDAT chunk and unfiltered RGBA rows.
    const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    const alpha = x => pixels[(size / 2) * (size * 4 + 1) + 1 + x * 4 + 3];
    assert.equal(alpha(0), 0);
    assert.equal(alpha(size / 2), 0);
    assert.equal(alpha(size * 5 / 32 | 0), 255);
  }
});
