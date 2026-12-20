// Portable checks for the script-only deployment. No real login items or tokens.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function startMenu(args = []) {
  const state = { parent: 42, actions: {}, requests: [], opened: [], button: {}, items: [] };
  const app = { setActivationPolicy: p => assert.equal(p, 1), terminate() { state.quit = true; } };
  const menu = { addItem: entry => state.items.push(entry) };
  const context = vm.createContext({
    ObjC: {
      import() {}, unwrap: value => value, bindFunction() {},
      registerSubclass({ methods }) {
        for (const [key, action] of Object.entries(methods)) state.actions[key] = action.implementation;
      },
    },
    $: {
      NSHomeDirectory: () => '/test', getppid: () => state.parent,
      NSApplication: { sharedApplication: app }, AIOMenuActions: { alloc: { init: {} } },
      NSStatusBar: { systemStatusBar: { statusItemWithLength: () => state } },
      NSImage: { imageWithSystemSymbolNameAccessibilityDescription: () => ({ isValid: true }) },
      NSMenu: { alloc: { initWithTitle: () => menu } },
      NSMenuItem: { alloc: { initWithTitleActionKeyEquivalent: (title, action) => ({ title, action }) } },
      NSFileManager: { defaultManager: { fileExistsAtPath: () => state.installed } },
      NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => ({ count: state.packaged ? 1 : 0 }) },
      NSString: {
        stringWithContentsOfFileEncodingError: () => JSON.stringify(state.config),
        alloc: { initWithDataEncoding: data => data },
      },
      NSURL: { URLWithString: value => value },
      NSMutableURLRequest: { requestWithURLCachePolicyTimeoutInterval: url => ({
        url, setValueForHTTPHeaderField(value, key) { this[key] = value; },
      }) },
      NSURLConnection: { sendSynchronousRequestReturningResponseError(req) { state.requests.push(req); return JSON.stringify(state.status); } },
      NSWorkspace: { sharedWorkspace: { openURL: url => state.opened.push(url) } },
      NSTimer: { scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats: () => ({}) },
    },
  });
  vm.runInContext(readFileSync(path.join(__dirname, 'menu.js'), 'utf8'), context);
  context.run(args);
  state.refresh = state.actions['update:'];
  state.open = state.actions['openConsole:'];
  return state;
}

test('menu survives a missing Agent, recovers, and opens only the public origin', () => {
  const ui = startMenu();
  assert.equal(ui.button.image.template, true);
  assert.match(ui.button.toolTip, /等待/);
  ui.open();
  assert.deepEqual(ui.opened, []);
  ui.config = { token: 'a'.repeat(64), port: 8791 };
  ui.status = { ok: true, name: 'Mac', mode: 'edit', connected: true, hub: 'wss://example.org:9000/path?secret=abc#key' };
  ui.refresh();
  assert.equal(ui.requests[0].url, 'http://127.0.0.1:8791/status');
  assert.equal(ui.requests[0]['x-aiomne-token'], ui.config.token);
  assert.match(ui.button.toolTip, /已连接/);
  assert.ok(ui.items.some(item => item?.title === 'Mac · 编辑'));
  ui.open();
  assert.deepEqual(ui.opened, ['https://example.org:9000/']);
  for (const hub of ['javascript:alert(1)', 'https://user:pass@example.org', 'file:///tmp/a']) {
    ui.status.hub = hub;
    ui.refresh();
    ui.open();
  }
  ui.config.port = 'bad';
  ui.refresh();
  assert.match(ui.button.toolTip, /等待/);
  assert.equal(ui.opened.length, 1);
  assert.equal(ui.requests.length, 4);
});

test('an installed menu yields to the full app and can be closed independently', () => {
  const ui = startMenu();
  ui.packaged = true;
  ui.refresh();
  assert.equal(ui.visible, false);
  ui.packaged = false;
  ui.refresh();
  assert.equal(ui.visible, true);
  ui.actions['closeMenu:']();
  assert.equal(ui.quit, true);
});

test('source menu follows its parent and yields to the login item', () => {
  for (const change of [{ parent: 1 }, { installed: true }]) {
    const ui = startMenu(['--agent', '42']);
    assert.ok(ui.visible && !ui.quit);
    Object.assign(ui, change);
    ui.refresh();
    assert.equal(ui.quit, true);
  }
});

test('only a Mac desktop user without a login item starts the helper, with a clean environment', () => {
  const code = ts.transpileModule(readFileSync(path.join(__dirname, '../../packages/agent/src/tray.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const calls = [];
  const entry = '/repo/packages/agent/src/index.ts';
  const process = { platform: 'win32', argv: ['node', entry], env: { AIOMNE_TOKEN: 'private' }, getuid: () => 501, pid: 42 };
  let installed = false;
  let owner = 501;
  const modules = {
    'node:fs': { statSync: () => ({ uid: owner }), existsSync: file => file.endsWith('menu.js') || installed },
    'node:os': { homedir: () => '/test' }, 'node:path': path.posix,
    'node:child_process': { spawn(...args) { calls.push(args); return { once() {}, unref() {} }; } },
  };
  const exports = {};
  vm.runInNewContext(code, { require: name => modules[name], process, exports });
  exports.startMacMenu();
  process.platform = 'darwin';
  owner = 502;
  exports.startMacMenu();
  owner = 501;
  installed = true;
  exports.startMacMenu();
  installed = false;
  process.env.AIOMNE_TRAY = '0';
  exports.startMacMenu();
  assert.equal(calls.length, 0);
  delete process.env.AIOMNE_TRAY;
  exports.startMacMenu();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/usr/bin/osascript');
  assert.deepEqual([...calls[0][1]], ['-l', 'JavaScript', '/repo/packaging/macos/menu.js', '--agent', '42']);
  assert.ok(!JSON.stringify(calls).includes('private'));
});
