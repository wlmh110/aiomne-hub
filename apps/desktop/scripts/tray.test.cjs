// Exercise the built main process without launching Electron or contacting the user's agent.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { inflateSync } = require('node:zlib');

const dist = path.resolve(__dirname, '../dist');
const main = path.join(dist, 'main.js');
const noop = () => {};

async function start(platform, { args = [], login = false, packaged = false, lock = true, failTray = false } = {}) {
  const windows = [], trays = [], handlers = {};
  const app = Object.assign(new EventEmitter(), {
    isPackaged: packaged, getVersion: () => 'test', getAppPath: () => '/desktop',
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
    setToolTip(text) { this.tooltip = text; }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: noop, send: noop, isDestroyed: () => false,
      });
      this.focuses = 0;
      windows.push(this);
    }
    async loadFile() {}
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() { this.focuses++; }
    isDestroyed() { return false; }
    isMinimized() { return false; }
  }
  const imports = {
    electron: {
      app, Tray, BrowserWindow, shell: {}, clipboard: {},
      ipcMain: { handle: (name, callback) => { handlers[name] = callback; } },
      Menu: { setApplicationMenu: noop, buildFromTemplate: items => items },
      nativeImage: { createFromPath: file => ({
        file, setTemplateImage(on) { this.template = on; }, isEmpty: () => false,
      }) },
    },
    './agentClient.js': {
      AgentClient: class {
        async getStatus() { return { name: 'test', connected: true }; }
        async readToken() { return { port: 1 }; }
      },
      LocalAgentError: Error, phaseFromError: () => 'offline', toApiError: e => ({ message: e.message }),
    },
    './shared.js': { APP_ID: 'test', WINDOW_TITLE: 'test', LOG_RING_SIZE: 10, isAgentMode: () => false },
    'node:fs': { existsSync: fs.existsSync }, 'node:path': path, 'node:url': require('node:url'),
  };
  const context = vm.createContext({
    Buffer, console, setTimeout: noop, clearTimeout: noop,
    process: Object.assign(new EventEmitter(), { platform, versions: {}, argv: ['electron', ...args], execPath: 'electron' }),
  });
  const mod = new vm.SourceTextModule(fs.readFileSync(main, 'utf8'), {
    context, initializeImportMeta(meta) { meta.url = pathToFileURL(main).href; },
  });
  await mod.link(spec => new vm.SyntheticModule(Object.keys(imports[spec]), function () {
    for (const [name, value] of Object.entries(imports[spec])) this.setExport(name, value);
  }, { context }));
  await mod.evaluate();
  await new Promise(setImmediate);
  return { app, windows, trays, handlers };
}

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
