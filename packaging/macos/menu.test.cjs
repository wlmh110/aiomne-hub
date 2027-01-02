// Portable checks for the script-only deployment. No real login items or tokens.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const pcId = 'p'.repeat(22);
const pcToken = 'join1.' + pcId + '.' + 'q'.repeat(43);
const pcQuery = '?room=aiomne-join-v1&token=' + pcToken;
const pcCaps = { 'agent.invite': 1, e2e: 1 };

function startMenu(args = [], system = 'zh-CN', preference, cache) {
  const state = { parent: 42, actions: {}, requests: [], opened: [], button: {}, items: [], system, preference, writes: [],
    alerts: [], launches: [], clipboard: 'unchanged', appCounts: {}, windows: [],
    pairSteps: [], deviceRequests: [], popups: [] };
  const app = { setActivationPolicy: p => assert.equal(p, 1), activateIgnoringOtherApps() {}, terminate() { state.quit = true; } };
  function makeWindow() {
    const views = [];
    const win = {
      contentView: { addSubview: view => views.push(view) },
      makeKeyAndOrderFront() { this.visible = true; },
      close() { this.visible = false; this.onClose?.(); },
      text: () => views.map(view => view.stringValue).join('\n'),
      toolTips: () => views.map(view => view.toolTip).join('\n'),
      button: action => views.find(view => view.action === action),
    };
    state.windows.push(win);
    return win;
  }
  function makeMenu(title) {
    const items = title === 'AIOmne' ? state.items : [];
    return { title, items, addItem: entry => items.push(entry),
      popUpMenuPositioningItemAtLocationInView(anchor, _point, sender) {
        assert.ok(items.includes(anchor), 'JXA requires a real item from this menu as the anchor');
        state.popup = { menu: this, sender };
      } };
  }
  const wrap = text => ({
    dataUsingEncoding: () => text,
    writeToFileAtomicallyEncodingError(file, atomic) {
      state.writes.push({ file, atomic, text });
      if (state.readOnly) return false;
      state.preference = text;
      return true;
    },
  });
  const context = vm.createContext({
    ObjC: {
      import() {}, unwrap: value => value, bindFunction() {},
      registerSubclass({ methods }) {
        for (const [key, action] of Object.entries(methods)) state.actions[key] = action.implementation;
      },
    },
    $: Object.assign(wrap, {
      NSHomeDirectory: () => '/test', getppid: () => state.parent,
      NSDictionary: { dictionary: {} },
      NSLocale: { get preferredLanguages() { return { firstObject: state.system }; } },
      NSApplication: { sharedApplication: app }, AIOMenuActions: { alloc: { init: {} } },
      NSStatusBar: { systemStatusBar: { statusItemWithLength() { state.hasTray = true; return state; } } },
      NSWindow: { alloc: { initWithContentRectStyleMaskBackingDefer: makeWindow } },
      NSWindowWillCloseNotification: 'close',
      NSNotificationCenter: { defaultCenter: { addObserverSelectorNameObject(_, action, event, win) {
        if (event === 'close') win.onClose = state.actions[action];
      } } },
      NSMakeRect: (x, y, w, h) => ({ x, y, w, h }),
      NSMakePoint: (x, y) => ({ x, y }),
      NSTextField: { labelWithString: stringValue => ({ stringValue }), alloc: { initWithFrame: () => ({ stringValue: '' }) } },
      NSSecureTextField: { alloc: { initWithFrame: () => ({ stringValue: '' }) } },
      NSPopUpButton: { alloc: { initWithFramePullsDown() {
        const control = { items: [], addItemWithTitle(label) { this.items.push(label); },
          selectItemAtIndex(i) { this.indexOfSelectedItem = i; } };
        state.popups.push(control);
        return control;
      } } },
      NSView: { alloc: { initWithFrame: () => ({ fields: [], addSubview(f) { this.fields.push(f); } }) } },
      NSImageView: { alloc: { initWithFrame: () => ({}) } },
      NSData: { alloc: { initWithBase64EncodedStringOptions: data => data } },
      NSModalPanelRunLoopMode: 'modal', NSRunLoop: { currentRunLoop: { addTimerForMode(timer, mode) {
        assert.equal(mode, 'modal');
        state.qrTimer = timer;
      } } },
      NSFont: { systemFontOfSize() {}, boldSystemFontOfSize() {} }, NSColor: {},
      NSBox: { alloc: { initWithFrame: () => ({}) } },
      NSButton: {
        buttonWithTitleTargetAction: (title, target, action) => ({ title, action }),
        checkboxWithTitleTargetAction: (title, target, action) => ({ title, action }),
      },
      NSImage: { imageWithSystemSymbolNameAccessibilityDescription: () => ({ isValid: true }),
        alloc: { initWithData: data => ({ isValid: !!data }) } },
      NSAlert: { alloc: { get init() {
        const buttons = [];
        return {
          addButtonWithTitle(title) { buttons.push(title); return {}; },
          get runModal() {
            state.alerts.push(this.informativeText);
            if (state.pairSteps.length) {
              const step = state.pairSteps.shift();
              if (typeof step === 'function') return 1000 + step(this.accessoryView, buttons);
              return 1000 + step;
            }
            if (buttons.length > 1) {
              state.confirmButtons = buttons;
              state.duringConfirm?.();
            }
            return state.confirm ? '1001' : '1000'; // JXA may return a string.
          },
        };
      } } },
      NSPasteboardTypeString: 'public.utf8-plain-text',
      NSPasteboard: { generalPasteboard: {
        get clearContents() { state.clipboard = ''; },
        setStringForType(value, type) {
          if (state.blocked || type !== 'public.utf8-plain-text') return false;
          state.clipboard = value;
          return true;
        },
      } },
      NSMenu: { alloc: { initWithTitle: makeMenu } },
      NSMenuItem: { alloc: { initWithTitleActionKeyEquivalent: (title, action) => ({ title, action }) } },
      NSFileManager: { defaultManager: {
        fileExistsAtPath: file => file === '/test/.aiomne/updates/active.json' ? !!cache :
          file.endsWith('.plist') ? state.installed : !state.missing,
        isExecutableFileAtPath: file => !!file && !state.missing,
        createDirectoryAtPathWithIntermediateDirectoriesAttributesError: dir => dir === '/test/.aiomne',
      } },
      NSRunningApplication: { runningApplicationsWithBundleIdentifier: id => ({ count: state.appCounts[id] ?? 0 }) },
      NSString: {
        stringWithContentsOfFileEncodingError: file => file === '/test/.aiomne/language.txt' ? state.preference : JSON.stringify(state.config),
        alloc: { initWithDataEncoding: data => data },
      },
      NSURL: { URLWithString: value => value },
      NSFileHandle: { fileHandleWithNullDevice: {} },
      NSPipe: { get pipe() {
        const pipe = { fileHandleForReading: {}, fileHandleForWriting: { writeData(header) { pipe.header = header; } } };
        return pipe;
      } },
      NSTask: { alloc: { get init() { return {
        terminationStatus: 0,
        get launch() {
          const args = this.arguments, url = args.at(-1);
          if (args[0] === '-e') {
            cache.launches.push({ path: this.launchPath, args: Array.from(args), cwd: this.currentDirectoryPath, env: this.environment });
            try {
              this.standardOutput.fileHandleForReading.readDataToEndOfFile = cache.verify(args[1], url);
            } catch (_) { this.terminationStatus = 1; }
            return;
          }
          if (this.launchPath !== '/usr/bin/curl') {
            state.launches.push({ exe: this.launchPath, args: Array.from(args), cwd: this.currentDirectoryPath });
            if (this.launchPath === '/usr/bin/nc') this.terminationStatus = state.busy ? 0 : 1;
            if (this.launchPath === '/bin/sh') this.isRunning = true;
            return;
          }
          const req = { exe: this.launchPath, args, url };
          state.requests.push(req);
          this.standardInput.fileHandleForWriting.writeData = header => { req.header = header; };
          const copy = url.endsWith('/connection-code');
          let status = copy ? state.exportStatus || 200 : 200;
          let reply = copy ? state.reply : state.status;
          if (url.endsWith('/config')) {
            reply = { ok: true, config: { id: 'joined-' + pcId, room: 'actual-room', hasToken: true } };
          }
          if (url.endsWith('/mode')) {
            status = state.modeStatus || 200;
            const body = JSON.parse(args[args.indexOf('--data') + 1]);
            reply = { ok: status === 200, mode: body.mode };
            if (reply.ok && !state.ignoreModeWrite) state.status.mode = body.mode;
          }
          if (url.endsWith('/updates')) {
            const body = JSON.parse(args[args.indexOf('--data') + 1]);
            status = state.updateStatus || 200;
            const updates = { ...state.status.updates, ...(body.check ? { state: 'checking' } : body) };
            reply = { ok: status === 200, updates };
            if (reply.ok && !state.ignoreUpdateWrite) state.status.updates = updates;
          }
          if (url.endsWith('/devices')) {
            const body = JSON.parse(args[args.indexOf('--data') + 1]);
            state.deviceRequests.push(body);
            status = state.deviceStatus || 200;
            reply = state.devices?.(body) || { ok: true, devices: [] };
          }
          this.standardOutput.fileHandleForReading.readDataToEndOfFile = JSON.stringify(reply) + '\n' + status;
        },
      }; } } },
      NSWorkspace: { sharedWorkspace: { openURL: url => state.opened.push(url) } },
      NSTimer: { scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats: () => ({}),
        timerWithTimeIntervalTargetSelectorUserInfoRepeats: (ttl, target, action) => ({ ttl, action }) },
    }),
  });
  vm.runInContext(readFileSync(path.join(__dirname, 'menu.js'), 'utf8'), context);
  state.startResult = context.run(args);
  state.refresh = state.actions['update:'];
  state.open = state.actions['openConsole:'];
  state.copy = state.actions['copyConnectionCode:'];
  state.connect = state.actions['connectToServer:'];
  if (!state.hasTray) return state;
  state.overviewItem = state.items.find(item => item?.action === 'showOverview:');
  state.connectItem = state.items.find(item => item?.action === 'connectToServer:');
  state.server = state.items.find(item => item?.submenu?.items.some(child => child?.action === 'copyConnectionCode:'));
  state.copyItem = state.server.submenu.items.find(item => item?.action === 'copyConnectionCode:');
  state.switchItem = state.server.submenu.items.find(item => item?.action === 'connectToServer:');
  state.language = state.items.find(item => item?.submenu?.items.some(child => child?.action === 'chooseLanguage:'));
  state.choose = tag => state.actions['chooseLanguage:'](state.language.submenu.items[tag]);
  return state;
}

const installedArgs = ['--installed', '/opt/homebrew/bin/node', '/My Project/packaging/macos/Connect.command', '/My Project'];

// Sign isolated fixtures with a throwaway key. Only the test harness replaces
// the pinned public key, and it never writes to the actual update directory.
const keys = crypto.generateKeyPairSync('ed25519');
const pinnedKey = 'MCowBQYDK2VwAyEA1EiUg7F4S1bSFO3Ti3HnkZkxTfkJX7fjxQs7Li/U1JA=';
const testKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const signed = value => {
  const payload = JSON.stringify(value);
  const signature = crypto.sign(null, Buffer.from(payload), keys.privateKey).toString('base64');
  return { payload, signature };
};
const menuBundle = {
  type: 'aiomne-menu-v1', version: '0.1.1',
  script: 'function run(){throw Error()} function runBundledMenu(argv){return "已验证 · " + argv[0];}',
};
const release = (menu = signed(menuBundle), version = menuBundle.version) =>
  signed({ format: 1, version, agent: 'agent', menu, desktop: {} });

function menuCache(envelope, options = {}) {
  const bytes = Buffer.from(JSON.stringify(envelope));
  const cache = { launches: [], reads: 0, opens: 0 };
  cache.verify = (program, path) => {
    let result = '', at = 0;
    const fs = {
      constants: { O_RDONLY: 0, O_NOFOLLOW: 1, O_NONBLOCK: 2 },
      openSync(file, flags) {
        assert.equal(file, '/test/.aiomne/updates/active.json');
        assert.equal(flags, 3);
        cache.opens++;
        return 5;
      },
      fstatSync: () => ({ isFile: () => true, size: options.size ?? bytes.length }),
      readSync(fd, out, offset, count) {
        cache.reads++;
        const n = bytes.copy(out, offset, at, at + Math.min(count, 4096));
        at += n;
        return n;
      },
      closeSync() {},
    };
    vm.runInNewContext(options.productionKey ? program : program.replace(pinnedKey, testKey), {
      require: id => ({ 'node:fs': fs, 'node:crypto': crypto })[id],
      Buffer, TextDecoder, process: { argv: ['node', path], stdout: { write(s) { result += s; } } },
    });
    return result;
  };
  return cache;
}

test('every Mac launcher uses a single verified menu snapshot and skips the nested loader', () => {
  for (const args of [installedArgs, ['--overview', ...installedArgs.slice(1, 3)], ['--agent', '42', ...installedArgs.slice(1, 3)]]) {
    const cache = menuCache(release());
    const ui = startMenu(args, 'zh-CN', undefined, cache);
    assert.equal(ui.startResult, '已验证 · ' + args[0]);
    assert.equal(cache.opens, 1);
    assert.equal(cache.launches.length, 1);
    const [task] = cache.launches;
    assert.equal(task.path, installedArgs[1]);
    assert.equal(task.cwd, '/');
    assert.deepEqual(task.env, {});
    assert.equal(task.args.length, 3);
    assert.ok(task.args[1].includes(pinnedKey));
    assert.ok(!task.args[1].includes(menuBundle.script));
    assert.equal(task.args[2], '/test/.aiomne/updates/active.json');
    assert.deepEqual(ui.writes, []);
  }
  const cache = menuCache(release(signed({ ...menuBundle, script: readFileSync(path.join(__dirname, 'menu.js'), 'utf8') })));
  const menu = startMenu(installedArgs, 'zh-CN', undefined, cache);
  assert.equal(cache.launches.length, 1);
  assert.equal(menu.overviewItem.title, '本机概览');
  assert.equal(menu.hasTray, true);
});

test('the local menu rejects bad signatures, other bundle types, old versions and invalid scripts', () => {
  const inner = signed(menuBundle), outer = release(inner);
  const cases = [
    menuCache(outer, { productionKey: true }),
    menuCache({ ...outer, payload: outer.payload + ' ' }),
    menuCache(release({ ...inner, payload: inner.payload + ' ' })),
    menuCache(release(signed({ ...menuBundle, type: 'aiomne-desktop-v1' }))),
    menuCache(release(inner, '0.1.2')),
    menuCache(release(signed({ ...menuBundle, script: 'function broken(' }))),
    menuCache(release(signed({ ...menuBundle, script: menuBundle.script + ' '.repeat(512 * 1024) }))),
    ...['0.0.9', '0.1.0', '0.1.01', '1.0.0-beta'].map(version =>
      menuCache(release(signed({ ...menuBundle, version }), version))),
  ];
  for (const cache of cases) {
    const ui = startMenu(installedArgs, 'zh-CN', undefined, cache);
    assert.equal(cache.launches.length, 1);
    assert.equal(ui.hasTray, true);
    assert.equal(ui.startResult, undefined);
    assert.deepEqual(ui.writes, []);
  }
  const oversized = menuCache(outer, { size: 16 * 1024 * 1024 + 1 });
  assert.equal(startMenu(installedArgs, 'zh-CN', undefined, oversized).hasTray, true);
  assert.equal(oversized.reads, 0);
  const noNode = menuCache(outer);
  assert.equal(startMenu(['--installed', 'node'], 'zh-CN', undefined, noNode).hasTray, true);
  assert.deepEqual(noNode.launches, []);
});

const modeItems = menu => menu.items.filter(item => item?.action === 'chooseMode:');
const modeWrites = ui => ui.requests.filter(req => req.url.endsWith('/mode'));

function withAgent(args = []) {
  const ui = startMenu(args);
  ui.config = { token: 'a'.repeat(64), port: 8791 };
  ui.status = { ok: true, id: 'mac', pid: 42, mode: 'plan', configured: true, connected: true,
    hub: 'wss://example.org/private?token=secret', room: 'main', name: 'Studio' };
  ui.refresh();
  return ui;
}

const updateWrites = ui => ui.requests.filter(req => req.url.endsWith('/updates'));

test('update settings in the menu and overview share the Agent state and allow a check while disabled', () => {
  const ui = withAgent();
  ui.status.updates = { enabled: true, state: 'idle' };
  ui.actions['showOverview:']();
  const [win] = ui.windows;
  const menu = ui.items.find(item => item?.title === '软件更新').submenu;
  const toggle = menu.items.find(item => item?.action === 'toggleUpdates:');
  const check = menu.items.find(item => item?.action === 'checkUpdates:');
  const checkbox = win.button(toggle.action);
  const button = win.button(check.action);
  assert.ok(checkbox.enabled && toggle.enabled && check.enabled && button.enabled);
  assert.deepEqual([checkbox.state, toggle.state], [1, 1]);
  assert.equal(updateWrites(ui).length, 0);
  ui.actions[toggle.action](toggle);
  assert.deepEqual([checkbox.state, toggle.state], [0, 0]);
  assert.ok(button.enabled && check.enabled);
  ui.actions[button.action](button);
  assert.equal(ui.status.updates.enabled, false);
  assert.match(win.text(), /正在检查更新/);
  for (const state of ['checking', 'downloading']) {
    ui.status.updates.state = state;
    ui.refresh();
    assert.ok(!check.enabled && !button.enabled);
    ui.actions[check.action](check);
  }
  ui.status.updates = { enabled: false, state: 'ready', version: '2.0.0', checkedAt: 1700000000000 };
  ui.status.version = '1.0.0';
  ui.refresh();
  assert.match(win.text(), /下次启动时生效.*2\.0\.0/);
  assert.match(win.text(), /1\.0\.0/);
  assert.ok(menu.items.some(row => /下次启动时生效.*2\.0\.0/.test(row.title)));
  assert.match(win.toolTips(), /上次检查/);
  assert.equal(checkbox.state, 0);
  ui.actions[checkbox.action](checkbox);
  assert.deepEqual([checkbox.state, toggle.state], [1, 1]);
  assert.deepEqual(updateWrites(ui).map(req => {
    assert.equal(req.url, 'http://127.0.0.1:8791/updates');
    assert.equal(req.header, 'x-aiomne-token: ' + ui.config.token + '\n');
    assert.ok(!req.args.join(' ').includes(ui.config.token));
    return JSON.parse(req.args[req.args.indexOf('--data') + 1]);
  }), [{ enabled: false }, { check: true }, { enabled: true }]);
  assert.deepEqual(ui.launches, []);
  assert.deepEqual(ui.alerts, []);
});

test('standalone overview supports updates before pairing and rolls back unconfirmed settings', () => {
  const ui = withAgent(['--overview', ...installedArgs.slice(1, 3)]);
  const [win] = ui.windows;
  const toggle = win.button('toggleUpdates:');
  const check = win.button('checkUpdates:');
  ui.status.configured = ui.status.connected = false;
  ui.status.updates = { enabled: true, state: 'current' };
  ui.refresh();
  assert.ok(toggle.enabled && check.enabled && !ui.hasTray);
  assert.match(win.text(), /已是最新版本/);
  for (const status of [403, 404, 200]) {
    ui.updateStatus = status;
    ui.ignoreUpdateWrite = true;
    toggle.state = 0; // AppKit has already flipped the checkbox at click time.
    ui.actions[toggle.action](toggle);
    assert.equal(toggle.state, 1);
    assert.match(ui.alerts.at(-1), /未能确认/);
  }
  ui.ignoreUpdateWrite = false;
  ui.actions[toggle.action](toggle);
  assert.equal(toggle.state, 0);
  ui.actions[check.action](check);
  assert.equal(ui.status.updates.state, 'checking');
  assert.equal(ui.status.updates.enabled, false);
  assert.equal(ui.alerts.length, 3);
  assert.deepEqual(ui.launches, []);
});

test('missing and unsupported updaters offer no false switch and changes follow the display language', () => {
  const ui = withAgent();
  ui.actions['showOverview:']();
  const [win] = ui.windows;
  const menu = ui.items.find(item => item?.title === '软件更新').submenu;
  const toggle = win.button('toggleUpdates:');
  const check = win.button('checkUpdates:');
  for (const info of [undefined, { enabled: true, state: 'unsupported' }, { enabled: 'true', state: 'idle' }]) {
    ui.status.updates = info;
    ui.refresh();
    assert.ok(!toggle.enabled && !check.enabled && !toggle.state);
    assert.ok(menu.items.every(item => !item.enabled));
    ui.actions[toggle.action](toggle);
    ui.actions[check.action](check);
  }
  ui.status.updates = { enabled: true, state: 'failed' };
  ui.refresh();
  for (const [language, label, action, message] of [
    [1, '自动更新', '检查更新', /更新失败/],
    [2, '自動更新', '檢查更新', /更新失敗/],
    [3, 'Automatic updates', 'Check for updates', /Update failed/],
  ]) {
    ui.choose(language);
    assert.equal(toggle.title, label);
    assert.equal(check.title, action);
    assert.ok(menu.items.some(item => item.title === label && item.state === 1));
    assert.match(win.text(), message);
  }
  ui.config = null;
  ui.refresh();
  assert.ok(!toggle.enabled && !check.enabled && !toggle.state);
  assert.deepEqual(updateWrites(ui), []);
});

test('tray, overview context menu and permission button reflect the live mode', () => {
  const ui = withAgent();
  assert.equal(ui.button.menu, ui.menu);
  const permissions = ui.button.menu.items.find(item => item?.title === '本机权限');
  ui.actions['showOverview:']();
  const [win] = ui.windows;
  const button = win.button('showModes:');
  assert.ok(button.enabled);
  ui.actions[button.action](button);
  assert.equal(ui.popup.sender, button);
  assert.equal(ui.popup.menu, win.contentView.menu);
  const menus = [permissions.submenu, win.contentView.menu];
  for (const menu of menus) {
    assert.deepEqual(modeItems(menu).map(item => item.tag), [0, 1, 2]);
    assert.deepEqual(modeItems(menu).map(item => item.state), [1, 0, 0]);
  }
  ui.actions['chooseMode:'](modeItems(permissions.submenu)[0]);
  ui.status.mode = 'edit';
  ui.refresh();
  ui.choose(3);
  assert.equal(button.title, 'Change permissions…');
  for (const menu of menus) {
    assert.deepEqual(modeItems(menu).map(item => item.state), [0, 1, 0]);
    assert.match(modeItems(menu)[1].title, /Edit/);
  }
  ui.status.mode = 'unknown';
  ui.refresh();
  assert.equal(button.enabled, false);
  ui.config = null;
  ui.refresh();
  assert.equal(button.enabled, false);
  ui.actions['chooseMode:'](modeItems(win.contentView.menu)[2]);
  assert.deepEqual(ui.alerts, []);
  assert.deepEqual(modeWrites(ui), []);
});

test('edit and bypass require confirmation, then only the selected mode is posted locally', () => {
  const ui = withAgent(['--overview', ...installedArgs.slice(1, 3)]);
  const [win] = ui.windows;
  const items = modeItems(win.contentView.menu);
  const choose = ui.actions['chooseMode:'];
  for (const tag of [1, 2]) {
    choose(items[tag]);
    assert.deepEqual(ui.confirmButtons, ['取消', '确认切换']);
    assert.equal(ui.status.mode, 'plan');
    assert.equal(modeWrites(ui).length, 0);
  }
  assert.equal(ui.alerts.length, 2);
  ui.confirm = true;
  for (const [tag, mode] of [[1, 'edit'], [2, 'bypass'], [0, 'plan']]) {
    choose(items[tag]);
    const req = modeWrites(ui).at(-1);
    assert.equal(req.url, 'http://127.0.0.1:8791/mode');
    assert.equal(req.header, 'x-aiomne-token: ' + ui.config.token + '\n');
    assert.deepEqual(JSON.parse(req.args[req.args.indexOf('--data') + 1]), { mode });
    assert.equal(items[tag].state, 1);
    assert.ok(win.text().includes(mode));
  }
  assert.equal(modeWrites(ui).length, 3);
  assert.ok(ui.requests.every(req => /\/(status|mode)$/.test(req.url)));
  assert.ok(!JSON.stringify(ui.requests.map(req => req.args)).includes(ui.config.token));
  assert.doesNotMatch(JSON.stringify(ui.alerts), /private|secret/);
});

test('Edit tooltips and prompts use the live permissions, including during a client upgrade', () => {
  const ui = withAgent();
  ui.actions['showOverview:']();
  const menus = [ui.items.find(item => item?.title === '本机权限').submenu, ui.windows[0].contentView.menu];
  for (const restricted of [false, true]) {
    ui.status.caps = restricted ? { 'mode.editRestricted': 1 } : {};
    ui.refresh();
    for (const menu of menus) {
      const edit = modeItems(menu)[1];
      assert.match(edit.toolTip, restricted ? /可操作 AI 会话.*删除文件.*不能直接执行命令/ : /更新并重启/);
      ui.actions['chooseMode:'](edit);
      assert.ok(ui.alerts.at(-1).includes(edit.toolTip));
      assert.match(ui.alerts.at(-1), /AI 工具仍按自身权限/);
    }
  }
  ui.confirm = true;
  ui.duringConfirm = () => { ui.status.caps = {}; };
  ui.actions['chooseMode:'](modeItems(menus[0])[1]);
  assert.match(ui.alerts.at(-1), /变化/);
  assert.deepEqual(modeWrites(ui), []);
});

test('changed targets and failed permission writes never select the requested mode', () => {
  for (const patch of [{ id: 'another' }, { pid: 43 }, { configured: false }, { hub: 'wss://other.org' }, { room: 'dev' }, { mode: 'edit' }]) {
    const ui = withAgent();
    ui.confirm = true;
    ui.duringConfirm = () => Object.assign(ui.status, patch);
    const tray = ui.items.find(item => item?.title === '本机权限');
    ui.actions['chooseMode:'](modeItems(tray.submenu)[2]);
    assert.match(ui.alerts.at(-1), /变化/);
    assert.deepEqual(modeWrites(ui), [], JSON.stringify(patch));
  }
  for (const failure of [{ modeStatus: 403 }, { ignoreModeWrite: true }]) {
    const ui = withAgent(['--overview', ...installedArgs.slice(1, 3)]);
    const items = modeItems(ui.windows[0].contentView.menu);
    Object.assign(ui, failure, { confirm: true });
    ui.actions['chooseMode:'](items[1]);
    assert.equal(modeWrites(ui).length, 1);
    assert.match(ui.alerts.at(-1), /无法确认/);
    assert.deepEqual(items.map(item => item.state), [1, 0, 0]);
    assert.match(ui.windows[0].text(), /只读/);
  }
});

test('the local overview reopens one window and refreshes without exporting credentials', () => {
  const ui = startMenu(['--agent', '42', ...installedArgs.slice(1, 3)]);
  assert.equal(ui.windows.length, 0);
  assert.equal(ui.overviewItem.title, '本机概览');
  const show = ui.actions[ui.overviewItem.action];
  show();
  const [win] = ui.windows;
  assert.equal(win.releasedWhenClosed, false);
  assert.equal(win.button('openConsole:').enabled, false);
  assert.equal(win.button('connectToServer:').enabled, false);
  ui.config = { token: 'e'.repeat(64), port: 8791 };
  ui.status = { ok: true, configured: false, connected: false, hub: 'ws://127.0.0.1:8787' };
  ui.refresh();
  assert.match(win.text(), /尚未配置/);
  assert.doesNotMatch(win.text(), /127\.0\.0\.1/);
  assert.equal(win.button('connectToServer:').enabled, true);
  win.close();
  assert.ok(!ui.quit);
  show();
  assert.ok(win.visible && ui.windows.length === 1);

  // Older Agents omit configured. Only the public host and port belong in the UI.
  ui.status = { ok: true, name: 'Studio', room: 'Lab', version: '1.2.3', connected: false,
    hub: 'wss://example.org:9000/private?token=secret#fragment', mode: 'plan', caps: { e2e: 1, exec: 1 } };
  ui.actions[win.button('update:').action]();
  assert.match(win.text(), /正在连接/);
  ui.status.connected = true;
  ui.refresh();
  for (const value of ['已连接', 'Studio', 'Lab', '1.2.3', 'example.org:9000', '只读', '已开启']) {
    assert.ok(win.text().includes(value), value);
  }
  for (const text of [win.text(), win.toolTips()]) {
    assert.doesNotMatch(text, /private|secret|fragment/);
    assert.ok(!text.includes(ui.config.token));
  }
  assert.equal(win.button('openConsole:').enabled, true);
  ui.config = null;
  ui.refresh();
  assert.doesNotMatch(win.text() + win.toolTips(), /已连接|Studio|Lab|example\.org|只读|已开启/);
  assert.equal(win.button('openConsole:').enabled, false);
  assert.ok(ui.requests.every(req => req.url.endsWith('/status')));
  assert.deepEqual(ui.launches, []);
  assert.equal(ui.clipboard, 'unchanged');
});

test('the overview tracks permission, encryption and language changes', () => {
  const ui = startMenu();
  ui.config = { token: 'e'.repeat(64), port: 8791 };
  ui.status = { ok: true, configured: true, connected: true, caps: { e2e: 0 } };
  ui.actions[ui.overviewItem.action]();
  const [win] = ui.windows;
  for (const [mode, expected] of [['edit', /编辑/], ['bypass', /完全访问/], ['other', /未知权限/]]) {
    ui.status.mode = mode;
    ui.refresh();
    assert.match(win.text(), expected);
  }
  assert.match(win.text(), /未开启/);
  ui.status.mode = 'plan';
  ui.refresh();
  ui.choose(2);
  assert.equal(ui.overviewItem.title, '本機概覽');
  assert.match(win.text(), /唯讀/);
  ui.choose(3);
  assert.equal(ui.overviewItem.title, 'Device overview');
  assert.match(win.text(), /Read only/);
});

test('the overview describes Edit restrictions only when the agent enforces them', () => {
  const ui = startMenu();
  ui.config = { token: 'e'.repeat(64), port: 8791 };
  ui.status = { ok: true, configured: true, connected: true };
  ui.actions[ui.overviewItem.action]();
  const [win] = ui.windows;
  for (const [locale, legacy, edit, full] of [
    [1, /更新并重启/, /AI 会话.*删除文件.*不能直接执行命令.*终端.*进程和服务/, /任意命令.*终端.*进程和服务/],
    [2, /更新並重新啟動/, /AI 對話.*刪除檔案.*無法直接執行指令.*終端機.*程序和服務/, /任意指令.*終端機.*程序和服務/],
    [3, /Update and restart/, /AI chats.*delete files.*No direct commands.*terminal.*processes and services/, /arbitrary commands.*terminal.*processes and services/],
  ]) {
    ui.choose(locale);
    ui.status.mode = 'edit';
    delete ui.status.caps;
    ui.refresh();
    assert.match(win.text(), legacy);
    ui.status.caps = { 'mode.editRestricted': 1 };
    ui.refresh();
    assert.match(win.text(), edit);
    ui.status.mode = 'bypass';
    ui.refresh();
    assert.match(win.text(), full);
  }
});

test('standalone overview exits on close without creating a tray item or starting an Agent', () => {
  const ui = startMenu(['--overview', ...installedArgs.slice(1, 3)]);
  ui.refresh();
  assert.ok(!ui.hasTray && ui.windows[0].visible);
  assert.deepEqual(ui.launches, []);
  ui.windows[0].close();
  assert.equal(ui.quit, true);
});

test('source install starts one Agent without credentials, and allows setup before the first connection', () => {
  const ui = startMenu(installedArgs);
  assert.equal(ui.connectItem.enabled, false);
  assert.deepEqual(ui.launches, []);
  ui.refresh();
  ui.refresh();
  assert.deepEqual(ui.launches, [
    { exe: '/usr/bin/nc', args: ['-z', '-w', '1', '127.0.0.1', '8791'], cwd: undefined },
    { exe: installedArgs[1], args: ['--import', 'tsx', '/My Project/packages/agent/src/index.ts'], cwd: '/My Project' },
  ]);
  ui.config = { token: 'a'.repeat(64), port: 8791 };
  ui.status = { ok: true, configured: false, connected: false, hub: 'ws://127.0.0.1:8787' };
  ui.refresh();
  assert.equal(ui.connectItem.enabled, true);
  assert.equal(ui.connectItem.hidden, false);
  assert.equal(ui.server.hidden, true);
  assert.equal(ui.copyItem.enabled, false);
  assert.match(ui.button.toolTip, /尚未配置/);
  assert.equal(ui.connectItem.title, '粘贴连接码…');
  ui.choose(2);
  assert.equal(ui.connectItem.title, '貼上連線碼…');
  ui.choose(3);
  assert.equal(ui.connectItem.title, 'Paste connection code…');
  ui.open();
  assert.deepEqual(ui.opened, []);
  ui.connect();
  assert.match(ui.alerts.at(-1), /Update/);
  ui.status.caps = pcCaps;
  ui.refresh();
  let input;
  ui.pairSteps = [field => {
    input = field;
    assert.equal(ui.connectItem.enabled, false);
    field.stringValue = 'aiomne://example.org/prefix' + pcQuery;
    return 1;
  }, 1];
  ui.connect();
  assert.equal(input.stringValue, '');
  assert.equal(ui.launches.length, 2, 'never invoke an older installed Connect.command');
  const request = ui.requests.find(r => r.url.endsWith('/config'));
  assert.equal(request.args[request.args.indexOf('--config') + 1], '-');
  const lines = request.header.trim().split('\n');
  assert.equal(JSON.parse(lines[0].slice('header = '.length)), 'x-aiomne-token: ' + ui.config.token);
  assert.deepEqual(JSON.parse(JSON.parse(lines[1].slice('data = '.length))),
    { hub: 'wss://example.org/prefix', room: 'aiomne-join-v1', token: pcToken });
  for (const secret of [ui.config.token, pcToken]) {
    assert.ok(!JSON.stringify([ui.launches, ui.requests.map(r => r.args), ui.alerts]).includes(secret));
  }
  ui.status.configured = true;
  ui.status.hub = 'wss://example.org';
  ui.refresh();
  assert.match(ui.button.toolTip, /Connecting/);
  assert.equal(ui.connectItem.hidden, true);
  assert.equal(ui.server.hidden, false);
  assert.equal(ui.switchItem.enabled, true);
  ui.status.connected = true;
  ui.refresh();
  assert.equal(ui.copyItem.enabled, true);
  ui.open();
  assert.deepEqual(ui.opened, ['https://example.org/']);
});

test('the menu supports first administrator setup without a reusable connection code', () => {
  const ui = startMenu(installedArgs);
  ui.config = { token: 'a'.repeat(64), port: 8791 };
  ui.status = { ok: true, configured: false, connected: false, caps: { 'agent.invite': 1 } };
  ui.refresh();
  const setup = view => {
    assert.equal(view.fields[1].stringValue, 'main');
    view.fields[0].stringValue = 'https://admin.example.org/hub/';
    view.fields[2].stringValue = 'fixture-only';
    return 1;
  };
  ui.pairSteps = [2, setup, 0];
  ui.connect();
  assert.ok(!ui.requests.some(r => r.url.endsWith('/config')));
  ui.pairSteps = [2, setup, 1];
  ui.connect();
  const request = ui.requests.find(r => r.url.endsWith('/config'));
  assert.deepEqual(JSON.parse(JSON.parse(request.header.trim().split('\n')[1].slice('data = '.length))),
    { hub: 'wss://admin.example.org/hub', room: 'main', token: 'fixture-only', e2e: '', mode: 'plan' });
  assert.doesNotMatch(JSON.stringify([request.args, ui.alerts]), /fixture-only/);
});

test('configured clients manage the current server without automatically prompting or exporting', () => {
  const ui = startMenu(installedArgs);
  ui.config = { token: 'a'.repeat(64), port: 8791 };
  ui.status = { ok: true, connected: true, hub: 'wss://example.org:9000/private?token=secret#fragment' };
  ui.refresh(); // Older agents omit configured.
  assert.equal(ui.connectItem.hidden, true);
  assert.equal(ui.server.hidden, false);
  assert.ok(ui.server.enabled && !ui.copyItem.enabled && ui.switchItem.enabled);
  assert.ok(ui.server.submenu.items.some(item => item?.title === 'example.org:9000'));
  assert.doesNotMatch(JSON.stringify(ui.items), /private|secret|fragment/);
  assert.equal(ui.server.title, '管理服务器');
  assert.equal(ui.switchItem.title, '切换服务器…');
  ui.choose(2);
  assert.equal(ui.server.title, '管理伺服器');
  assert.equal(ui.switchItem.title, '切換伺服器…');
  ui.choose(3);
  assert.equal(ui.server.title, 'Manage server');
  assert.equal(ui.switchItem.title, 'Switch server…');
  ui.config = null;
  ui.refresh();
  assert.equal(ui.connectItem.hidden, true);
  assert.equal(ui.server.enabled, false);
  ui.config = { token: 'b'.repeat(64), port: 8791 };
  ui.status = { ok: true, configured: true, connected: false, hub: 'wss://name:password@example.org' };
  ui.refresh();
  assert.equal(ui.connectItem.hidden, true);
  assert.ok(ui.server.enabled && ui.switchItem.enabled && !ui.copyItem.enabled);
  assert.doesNotMatch(JSON.stringify(ui.items), /password|example\.org/);
  assert.deepEqual(ui.launches, []);
  assert.ok(ui.requests.every(req => req.url.endsWith('/status')));
  ui.actions[ui.switchItem.action]();
  assert.match(ui.alerts.at(-1), /Update/);
  assert.deepEqual(ui.launches, []);
});

test('startup yields to an existing service and never spawns from a standalone menu', () => {
  const external = startMenu(installedArgs);
  external.config = { token: 'a'.repeat(64), port: 8791 };
  external.status = { ok: true, connected: true };
  external.refresh();
  external.config = null;
  external.refresh();
  assert.deepEqual(external.launches, []);
  const busy = startMenu(installedArgs);
  busy.busy = true;
  busy.refresh();
  assert.deepEqual(busy.launches.map(t => t.exe), ['/usr/bin/nc']);
  for (const args of [[], installedArgs.slice(0, 3), ['--agent', '42', ...installedArgs.slice(1)]]) {
    const ui = startMenu(args);
    ui.refresh();
    assert.deepEqual(ui.launches, []);
  }
});

test('the first macOS display language wins over the region, with English fallback', () => {
  for (const [tag, label] of [['zh', '语言'], ['zh-Hans-HK', '语言'], ['zh_SG', '语言'],
    ['zh-Hant', '語言'], ['zh-HK', '語言'], ['zh_MO', '語言'], ['zh-TW', '語言'],
    ['en-GB', 'Language'], ['fr-CA', 'Language'], [null, 'Language']]) {
    const ui = startMenu([], tag, 'invalid');
    assert.equal(ui.language.title, label, tag);
    assert.equal(ui.language.submenu.items[0].state, 1);
    assert.deepEqual(ui.writes, []);
  }
});

test('language is editable while offline and shared changes apply on refresh', () => {
  const ui = startMenu([], 'zh-Hant-HK');
  const choices = ui.language.submenu.items;
  assert.deepEqual(choices.map(item => item.title), ['跟隨系統', '简体中文', '繁體中文', 'English']);
  ui.choose(3);
  assert.deepEqual(ui.writes, [{ file: '/test/.aiomne/language.txt', atomic: true, text: 'en\n' }]);
  assert.equal(ui.language.title, 'Language');
  assert.deepEqual(choices.map(item => item.state), [0, 0, 0, 1]);
  assert.match(ui.button.toolTip, /Waiting/);
  assert.ok(ui.items.some(item => item?.title === 'Open WebUI' && item.enabled === false));
  ui.system = 'zh-CN';
  ui.refresh();
  assert.equal(ui.language.title, 'Language');
  const later = startMenu([], 'zh-TW', ui.preference);
  assert.equal(later.language.title, 'Language');
  ui.choose(0);
  assert.equal(ui.language.title, '语言');
  assert.equal(ui.preference, 'system\n');
  ui.system = 'zh-Hant';
  ui.refresh();
  assert.equal(ui.language.title, '語言');
  ui.preference = 'zh-CN\r\n';
  ui.refresh();
  assert.equal(ui.language.title, '语言');
  assert.deepEqual(choices.map(item => item.state), [0, 1, 0, 0]);
  assert.equal(ui.requests.length, 0);
});

test('switching language preserves client data and shows failed saves without changing the checkmark', () => {
  const ui = startMenu([], 'en-US');
  ui.config = { token: 'b'.repeat(64), port: 8791 };
  ui.status = { ok: true, connected: true, name: 'Studio', mode: 'plan' };
  ui.refresh();
  ui.readOnly = true;
  ui.choose(2);
  const warning = ui.items.find(item => /Could not save/.test(item?.title));
  assert.equal(warning.hidden, false);
  assert.equal(ui.language.submenu.items[0].state, 1);
  ui.readOnly = false;
  ui.choose(2);
  assert.equal(warning.hidden, true);
  assert.match(ui.button.toolTip, /已連線/);
  assert.ok(ui.items.some(item => item?.title === 'Studio · 唯讀'));
  ui.choose(1);
  assert.ok(ui.items.some(item => item?.title === 'Studio · 只读'));
  assert.equal(ui.requests.length, 1);
});

test('the connection helper localizes invalid input without echoing it', () => {
  const input = 'not-a-connection-code';
  for (const [language, pattern] of [['en', /Paste the complete/], ['zh-CN', /连接码/], ['zh-TW', /連線碼/]]) {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'connect.mjs'), language], {
      input, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.ok(!result.stderr.includes(input) && !result.stdout);
  }
});

test('Mac pairing is local, defaults to read-only and only copies an invitation on request', () => {
  const ui = startMenu(installedArgs);
  const entry = ui.items.find(x => x?.action === 'showPairing:');
  const pair = ui.actions[entry.action];
  assert.equal(entry.enabled, false);
  ui.config = { token: 'e'.repeat(64), port: 8791 };
  ui.status = { ok: true, connected: true, hub: 'wss://example.org/hub', room: 'main' };
  ui.refresh();
  pair();
  assert.match(ui.alerts.at(-1), /端到端加密/);
  assert.equal(ui.deviceRequests.length, 0);
  ui.status.caps = {};
  ui.refresh();
  ui.pairSteps = [0];
  pair();
  assert.equal(ui.deviceRequests.length, 0);
  ui.pairSteps = [1];
  pair();
  assert.deepEqual(ui.deviceRequests.pop(), { action: 'enableEncryption', hub: ui.status.hub, room: ui.status.room });
  ui.status.caps = { e2e: 1 };
  ui.refresh();
  ui.actions[ui.overviewItem.action]();
  const button = ui.windows[0].button(entry.action);
  for (const [tag, title] of [[1, '设备配对'], [2, '裝置配對'], [3, 'Device pairing']]) {
    ui.choose(tag);
    assert.equal(entry.title, title);
    assert.equal(button.title, title);
  }
  const id = 'i'.repeat(22), secret = 's'.repeat(43);
  const url = 'https://example.org/#connect/' + id + '.' + secret;
  const expiresAt = Date.now() + 600000;
  ui.devices = body => body.action === 'create' ?
    { ok: true, url, qr: 'data:image/png;base64,YQ==', devices: [{ id, expiresAt, mode: 'plan' }], expiresAt } : null;
  let defaults, qr;
  ui.pairSteps = [view => {
    defaults = view.fields[2].placeholderString;
    view.fields[0].stringValue = 'tablet';
    return 1;
  }, image => { qr = image; return 0; }];
  pair();
  assert.equal(defaults, 'https://example.org/');
  assert.deepEqual(ui.deviceRequests, [{ action: 'list' }, { action: 'create', mode: 'plan', name: 'tablet', webUrl: '' }]);
  assert.equal(qr.image, null);
  assert.equal(ui.clipboard, 'unchanged');
  assert.ok(ui.qrTimer.ttl <= 600 && ui.qrTimer.ttl > 590);
  assert.equal(ui.qrTimer.action, 'expirePairing:');
  ui.pairSteps = [1, 1];
  pair();
  assert.equal(ui.clipboard, url);
  assert.match(ui.alerts.at(-1), /copied/);
  assert.ok(ui.requests.every(req => req.url.endsWith('/devices') || req.url.endsWith('/status')));
  assert.ok(ui.requests.every(req => req.header === 'x-aiomne-token: ' + ui.config.token + '\n'));
  const visible = JSON.stringify([ui.requests.map(r => r.args), ui.items, ui.alerts, ui.button, ui.opened]);
  assert.ok(!visible.includes(secret) && !visible.includes(ui.config.token));
  ui.deviceStatus = 404;
  pair();
  assert.match(ui.alerts.at(-1), /Update/);
});

test('Mac pairs only to the confirmed endpoint, confirms elevated permissions and requires explicit revocation', () => {
  const ui = startMenu(installedArgs);
  const pair = ui.actions['showPairing:'];
  ui.config = { token: 'a'.repeat(64), port: 8791 };
  ui.status = { ok: true, connected: true, hub: 'wss://example.org', room: 'main', caps: { e2e: 1 } };
  ui.refresh();
  ui.pairSteps = [view => { view.fields[2].stringValue = 'https://other.example.org/'; return 1; }, 0];
  pair();
  assert.deepEqual(ui.deviceRequests, [{ action: 'list' }]);
  assert.match(ui.alerts.at(-1), /信任/);
  const id = 'a'.repeat(22), waiting = 'b'.repeat(22);
  ui.devices = () => ({ ok: true, devices: [
    { id, name: 'tablet', mode: 'plan', pairedAt: Date.now(), online: true },
    { id: waiting, mode: 'plan', expiresAt: Date.now() + 600000 },
  ] });
  const choose = which => popup => { popup.selectItemAtIndex(which); return 1; };
  ui.pairSteps = [choose(1), choose(1), 0];
  pair();
  assert.equal(ui.deviceRequests.at(-1).action, 'list');
  ui.pairSteps = [choose(1), choose(1), 1];
  pair();
  assert.deepEqual(ui.deviceRequests.at(-1), { action: 'update', mode: 'edit', id });
  for (const index of [1, 2]) {
    ui.pairSteps = [choose(index), 2, 0];
    pair();
    assert.equal(ui.deviceRequests.at(-1).action, 'list');
    ui.pairSteps = [choose(index), 2, 1];
    pair();
    assert.deepEqual(ui.deviceRequests.at(-1), { action: 'revoke', id: index === 1 ? id : waiting });
  }
  ui.pairSteps = [choose(1), 2, () => { ui.status.room = 'another'; return 1; }];
  pair();
  assert.equal(ui.deviceRequests.at(-1).action, 'list');
  assert.match(ui.alerts.at(-1), /未能确认/);
});

test('only an explicit click exports to the pasteboard while connected', () => {
  const ui = startMenu();
  assert.equal(ui.copyItem.enabled, false);
  ui.copy();
  assert.equal(ui.requests.length, 0);
  ui.config = { token: 'e'.repeat(64), port: 8791 };
  ui.status = { ok: true, connected: false };
  ui.refresh();
  ui.copy();
  assert.equal(ui.requests.length, 1);
  ui.status.connected = true;
  ui.refresh();
  ui.copy();
  assert.equal(ui.copyItem.enabled, false, 'legacy exports are unavailable');
  ui.status.caps = pcCaps;
  ui.refresh();
  ui.choose(3);
  assert.ok(ui.requests.every(req => req.url.endsWith('/status')));
  assert.equal(ui.copyItem.enabled, true);
  assert.equal(ui.copyItem.title, 'Copy one-time computer invitation');
  ui.reply = { ok: true, code: 'aiomne://example.org/@prefix' + pcQuery };
  ui.copy();
  const req = ui.requests.at(-1);
  assert.equal(req.exe, '/usr/bin/curl');
  assert.equal(req.url, 'http://127.0.0.1:8791/connection-code');
  assert.equal(req.args[0], '-q');
  for (const [flag, value] of [['--header', '@-'], ['--max-redirs', '0'], ['--noproxy', '*'], ['--data', '{}']]) {
    assert.equal(req.args[req.args.indexOf(flag) + 1], value);
  }
  assert.equal(req.header, 'x-aiomne-token: ' + ui.config.token + '\n');
  assert.equal(ui.clipboard, ui.reply.code);
  assert.equal(ui.button.title, '✓');
  assert.match(ui.button.toolTip, /copied/);
  for (const secret of [ui.config.token, pcToken]) {
    assert.ok(!JSON.stringify([req.args, ui.items, ui.alerts, ui.button, ui.opened]).includes(secret));
  }
  ui.actions['clearCopy:']();
  assert.equal(ui.button.image.template, true);
  assert.equal(ui.copyItem.title, 'Copy one-time computer invitation');
  ui.status.connected = false;
  ui.refresh();
  assert.equal(ui.copyItem.enabled, false);
});

test('unsupported versions, redirects, offline state and bad replies cannot overwrite the clipboard', () => {
  const ui = startMenu();
  ui.config = { token: 'f'.repeat(64), port: 8791 };
  ui.status = { ok: true, connected: true, caps: pcCaps };
  ui.refresh();
  ui.reply = { ok: true, code: 'ws://localhost:8787?room=r&token=private' };
  for (const [language, pattern] of [[1, /更新/], [2, /更新/], [3, /Update/]]) {
    ui.choose(language);
    ui.exportStatus = 404;
    ui.copy();
    assert.match(ui.alerts.at(-1), pattern);
  }
  for (const status of [302, 403, 409, 422, 500]) {
    ui.exportStatus = status;
    ui.copy();
    assert.match(ui.alerts.at(-1), /Could not copy/);
  }
  ui.exportStatus = 200;
  for (const bad of ['aiomne://example.org?room=main', 'aiomne://example.org?room=r&token=private',
      'ws://remote.example' + pcQuery, 'aiomne://example.org' + pcQuery + '&e2e=demo']) {
    ui.reply.code = bad;
    ui.copy();
    ui.pairSteps = [input => { input.stringValue = bad; return 1; }];
    ui.connect();
  }
  assert.ok(!ui.requests.some(r => r.url.endsWith('/config')));
  assert.equal(ui.clipboard, 'unchanged');
  assert.ok(!JSON.stringify(ui.alerts).includes('private'));
  ui.reply.code = 'ws://localhost:8787' + pcQuery;
  ui.blocked = true;
  ui.copy();
  assert.match(ui.alerts.at(-1), /Could not copy/);
});

// Run connect.mjs in a VM with local-only fixtures, never the real home or Agent.
async function connect(input, supported = true) {
  const result = { prompts: [], requests: [], output: [] };
  const source = readFileSync(path.join(__dirname, 'connect.mjs'), 'utf8').replace(/^import .*$/gm, '');
  const stop = {};
  const process = { argv: ['', '', 'en'], exit(code) { result.code = code; throw stop; } };
  const sandbox = {
    URL, AbortSignal, process, wait: async () => {}, homedir: () => '/test', join: path.posix.join,
    readFileSync: target => target === 0 ? input : JSON.stringify({ port: 8791, token: 'test' }),
    console: { log: msg => result.output.push(msg), error: msg => result.output.push(msg) },
    spawnSync(exe, args) { result.prompts.push([exe, ...args]); return { status: 0 }; },
    fetch: async (url, options) => {
      result.requests.push({ url, options });
      if (options.body) result.patch = JSON.parse(options.body);
      const config = result.patch ? { id: 'joined-' + pcId, hub: result.patch.hub, room: 'actual-room' } : { id: 'mac' };
      return { ok: true, json: async () => ({ ok: true, connected: true, caps: supported ? pcCaps : {}, ...config, config }) };
    },
    stop,
  };
  await vm.runInNewContext('(async () => {' + source.replace('} catch {', '} catch (e) { if (e === stop) return;') + '})()', sandbox);
  return { ...result, code: result.code ?? process.exitCode };
}

test('connection helper preserves prefixes and IPv6 and confirms the assigned computer ID', async () => {
  for (const [address, hub] of [
    ['aiomne://example.org/hub/', 'wss://example.org/hub'],
    ['wss://[::1]:9000/a%20b', 'wss://[::1]:9000/a%20b'],
    ['ws://localhost:8787', 'ws://localhost:8787'],
  ]) {
    const result = await connect(address + pcQuery);
    assert.equal(result.code, 0);
    assert.equal(result.prompts.length, 1);
    assert.ok(result.prompts[0].some(arg => arg.includes(new URL(hub).host)));
    assert.deepEqual(result.patch, { hub, room: 'aiomne-join-v1', token: pcToken });
    assert.ok(result.requests.every(req => req.url.startsWith('http://127.0.0.1:8791/') && req.options.redirect === 'error'));
    assert.ok(!JSON.stringify([result.output, result.prompts]).includes(pcToken));
  }
});

test('connection helper rejects legacy credentials, unsafe hosts, mixed parameters and old Agents', async () => {
  const raw = 'aiomne://example.org' + pcQuery;
  const old = await connect(raw, false);
  assert.equal(old.code, 1);
  assert.equal(old.patch, undefined);
  assert.match(old.output[0], /Update/);
  for (const bad of ['aiomne://example.org?room=main&token=private', raw + '&e2e=secret', raw + '&token=duplicate',
    raw + '#fragment', 'ws://example.org' + pcQuery, raw.replace('example.org', 'user@example.org')]) {
    const result = await connect(bad);
    assert.equal(result.code, 1);
    assert.equal(result.requests.length, 0);
    assert.ok(!JSON.stringify(result.output).includes(pcToken));
    assert.doesNotMatch(JSON.stringify(result.output), /private/);
  }
});

test('computer records allow revocation only, and invited Macs cannot invite other devices', () => {
  const ui = startMenu(installedArgs);
  const pair = ui.actions['showPairing:'];
  ui.config = { token: 'a'.repeat(64), port: 8791 };
  ui.status = { ok: true, connected: true, hub: 'wss://example.org', room: 'main', caps: pcCaps };
  ui.refresh();
  ui.devices = () => ({ ok: true, devices: [
    { id: pcId, name: '[AIOmne-PC] Studio', mode: 'plan', pairedAt: Date.now(), online: true },
  ] });
  const select = popup => {
    assert.match(popup.items[1], /电脑.*Studio/);
    assert.doesNotMatch(popup.items[1], /只读|AIOmne-PC/);
    popup.selectItemAtIndex(1);
    return 1;
  };
  ui.pairSteps = [select, 0];
  pair();
  assert.equal(ui.deviceRequests.at(-1).action, 'list');
  ui.pairSteps = [select, 1];
  pair();
  assert.deepEqual(ui.deviceRequests.at(-1), { action: 'revoke', id: pcId });
  ui.status.caps = { ...pcCaps, 'agent.joined': 1 };
  ui.refresh();
  assert.equal(ui.copyItem.enabled, false);
  assert.equal(ui.items.find(entry => entry?.action === 'showPairing:').enabled, false);
  const count = ui.requests.length;
  pair();
  ui.copy();
  assert.equal(ui.requests.length, count);
});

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
  assert.equal(ui.requests[0].header, 'x-aiomne-token: ' + ui.config.token + '\n');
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
  ui.appCounts['com.aiomne.desktop'] = 1;
  ui.refresh();
  assert.equal(ui.visible, false);
  ui.appCounts['com.aiomne.desktop'] = 0;
  ui.refresh();
  assert.equal(ui.visible, true);
  ui.actions['closeMenu:']();
  assert.equal(ui.quit, true);
});

test('JXA string counts keep setup visible unless a desktop app is running', () => {
  const ui = startMenu(['--agent', '42']);
  ui.config = { token: 'a'.repeat(64), port: 8791 };
  ui.status = { ok: true, configured: false, connected: false };
  ui.appCounts = { 'com.aiomne.desktop': '0', 'dev.aiomne.desktop': '0' };
  ui.refresh();
  assert.equal(ui.visible, true);
  assert.equal(ui.connectItem.hidden, false);
  assert.equal(ui.connectItem.enabled, true);
  for (const id of Object.keys(ui.appCounts)) {
    ui.appCounts[id] = '1';
    ui.refresh();
    assert.equal(ui.visible, false, id + ' is running');
    ui.appCounts[id] = '0';
    ui.refresh();
    assert.equal(ui.visible, true, id + ' exited');
  }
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
  const process = { platform: 'win32', argv: ['node', entry], execPath: '/opt/bin/node', env: { AIOMNE_TOKEN: 'private' }, getuid: () => 501, pid: 42 };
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
  assert.deepEqual([...calls[0][1]], ['-l', 'JavaScript', '/repo/packaging/macos/menu.js', '--agent', '42',
    '/opt/bin/node', '/repo/packaging/macos/Connect.command']);
  assert.ok(!JSON.stringify(calls).includes('private'));
});
