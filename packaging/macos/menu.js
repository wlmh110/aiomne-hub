// macOS JavaScript for Automation. Run with /usr/bin/osascript -l JavaScript.
// A complete source install can start a local Agent on first use. Standalone
// menu archives and menus that already have an Agent parent only attach.
ObjC.import('AppKit');
ObjC.import('Foundation');

var name = 'AIOmne';
var home = ObjC.unwrap($.NSHomeDirectory());
var plist = home + '/Library/LaunchAgents/dev.aiomne.menubar.plist';
var nativeApp, statusItem, menu, actions, timer, agentParent;
var statusLine, modeLine, openItem, refreshItem, quitItem, webAddress, current;
var copyItem, copyWarning, copyTimer, ringImage;
var nodePath, connectScript, sourceRoot, connectItem, connectTask, startupPending;
var serverItem, serverMenu, serverHost, switchItem, hasServer = false;
var languageItem, languageMenu, languageWarning, languageChoices = [];
var preference, locale, strings;
var languageFile = home + '/.aiomne/language.txt';
var languages = ['system', 'zh-CN', 'zh-TW', 'en'];
var translations = {
  'zh-CN': {
    language: '语言', system: '跟随系统', saveFailed: '无法保存语言设置，请检查文件权限。',
    connected: '已连接服务器', connecting: '正在连接服务器…', waiting: '等待本机客户端启动',
    setup: '尚未配置服务器', connect: '粘贴连接码…', starting: '正在启动本机客户端…',
    manage: '管理服务器', change: '切换服务器…',
    helperFailed: '连接工具不可用，请检查 Node.js 和下载包中的 Connect.command。',
    offline: '后台连接程序未就绪', unknown: '未知权限',
    copy: '复制当前连接码', privateCode: '含长期凭据，仅限自己的可信设备',
    copied: '已复制连接码', copyFailed: '无法复制当前连接码，请检查本机连接后重试。',
    upgrade: '请先更新并重新启动本机后台程序，再复制连接码。', ok: '知道了',
    modes: { plan: '只读', edit: '编辑', bypass: '完全访问' },
    open: '打开 WebUI', refresh: '刷新连接状态', quit: '退出菜单栏（保留后台连接）'
  },
  'zh-TW': {
    language: '語言', system: '跟隨系統', saveFailed: '無法儲存語言設定，請檢查檔案權限。',
    connected: '已連線至伺服器', connecting: '正在連線至伺服器…', waiting: '等待本機用戶端啟動',
    setup: '尚未設定伺服器', connect: '貼上連線碼…', starting: '正在啟動本機用戶端…',
    manage: '管理伺服器', change: '切換伺服器…',
    helperFailed: '連線工具無法使用，請檢查 Node.js 及下載包中的 Connect.command。',
    offline: '背景連線程式尚未就緒', unknown: '未知權限',
    copy: '複製目前的連線碼', privateCode: '含長期憑證，僅限自己的信任裝置',
    copied: '已複製連線碼', copyFailed: '無法複製連線碼，請檢查本機連線再試一次。',
    upgrade: '請先更新並重新啟動本機背景程式，再複製連線碼。', ok: '知道了',
    modes: { plan: '唯讀', edit: '編輯', bypass: '完整存取' },
    open: '開啟 WebUI', refresh: '重新整理連線狀態', quit: '結束選單列程式（保留背景連線）'
  },
  en: {
    language: 'Language', system: 'Follow system', saveFailed: 'Could not save the language. Check file permissions.',
    connected: 'Connected to server', connecting: 'Connecting to server…', waiting: 'Waiting for the local client',
    setup: 'Server not configured', connect: 'Paste connection code…', starting: 'Starting local client…',
    manage: 'Manage server', change: 'Switch server…',
    helperFailed: 'Check Node.js and the Connect.command helper in your download.',
    offline: 'Local agent unavailable', unknown: 'Unknown permissions',
    copy: 'Copy current connection code', privateCode: 'Long-term credentials. Use only on your trusted devices.',
    copied: 'Connection code copied', copyFailed: 'Could not copy the code. Check the local connection and try again.',
    upgrade: 'Update and restart the local agent to copy a connection code.', ok: 'OK',
    modes: { plan: 'Read only', edit: 'Edit', bypass: 'Full access' },
    open: 'Open WebUI', refresh: 'Refresh connection status', quit: 'Quit menu bar app (keep agent running)'
  }
};

function item(label, action, parent) {
  var entry = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(label, action || null, '');
  if (action) entry.target = actions;
  else entry.enabled = false;
  (parent || menu).addItem(entry);
  return entry;
}

// The macOS display language can differ from the region and terminal locale.
function systemLocale() {
  try {
    var tag = ObjC.unwrap($.NSLocale.preferredLanguages.firstObject).toLowerCase().replace(/_/g, '-');
    if (/^zh(-|$)/.test(tag)) {
      if (/^zh-hans(-|$)/.test(tag)) return 'zh-CN';
      return /^zh-(hant|tw|hk|mo|cht)(-|$)/.test(tag) ? 'zh-TW' : 'zh-CN';
    }
  } catch (_) { /* No preferred language available. */ }
  return 'en';
}

function readPreference() {
  try {
    var text = $.NSString.stringWithContentsOfFileEncodingError(languageFile, $.NSUTF8StringEncoding, null);
    var value = ObjC.unwrap(text).trim();
    if (languages.indexOf(value) >= 0) return value;
  } catch (_) { /* A missing or unreadable preference follows macOS. */ }
  return 'system';
}

function syncLanguage() {
  var chosen = readPreference();
  var resolved = chosen === 'system' ? systemLocale() : chosen;
  if (preference === chosen && locale === resolved) return;
  preference = chosen;
  locale = resolved;
  strings = translations[locale];
  openItem.title = strings.open;
  connectItem.title = strings.connect;
  serverMenu.title = serverItem.title = strings.manage;
  switchItem.title = strings.change;
  copyWarning.title = strings.privateCode;
  refreshItem.title = strings.refresh;
  quitItem.title = strings.quit;
  languageMenu.title = languageItem.title = strings.language;
  languageWarning.title = strings.saveFailed;
  languageChoices[0].title = strings.system;
  languageChoices.forEach(function (entry, i) { entry.state = languages[i] === chosen ? 1 : 0; });
}

function chooseLanguage(sender) {
  var choice = languages[sender.tag];
  if (!choice) return;
  try {
    var fs = $.NSFileManager.defaultManager;
    var made = fs.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(home + '/.aiomne', true, null, null);
    var saved = made && $(choice + '\n').writeToFileAtomicallyEncodingError(languageFile, true, $.NSUTF8StringEncoding, null);
    if (!saved) throw Error();
    syncLanguage();
    languageWarning.hidden = preference === choice;
    renderStatus();
  } catch (_) {
    languageWarning.hidden = false;
  }
}

function localRequest(exportCode) {
  // Keep the local token out of argv. Ignore curl config and proxies, never
  // follow redirects, and keep the response exclusively in a private pipe.
  var file = home + '/.aiomne/local-token.json';
  var text = $.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null);
  var config = JSON.parse(ObjC.unwrap(text));
  if (typeof config.token !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(config.token) ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) return null;
  var args = ['-q', '--silent', '--noproxy', '*', '--max-redirs', '0', '--max-time', '2',
    '--header', '@-', '--write-out', '\n%{http_code}'];
  if (exportCode) args.push('--header', 'Content-Type: application/json', '--data', '{}');
  args.push('http://127.0.0.1:' + config.port + (exportCode ? '/connection-code' : '/status'));
  var task = $.NSTask.alloc.init;
  var input = $.NSPipe.pipe, output = $.NSPipe.pipe;
  task.launchPath = '/usr/bin/curl';
  task.arguments = args;
  task.standardInput = input;
  task.standardOutput = output;
  task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
  task.launch;
  var writer = input.fileHandleForWriting;
  try { writer.writeData($('x-aiomne-token: ' + config.token + '\n').dataUsingEncoding($.NSUTF8StringEncoding)); }
  finally { writer.closeFile; }
  var data = output.fileHandleForReading.readDataToEndOfFile;
  task.waitUntilExit;
  if (task.terminationStatus !== 0 || !data || !data.length) return null;
  var raw = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
  var status = raw.slice(-3);
  if (exportCode && (status === '404' || status === '405' || status === '501')) return { unsupported: true };
  if (status !== '200') return null;
  var response = JSON.parse(raw.slice(0, -4));
  return response.ok === true ? response : null;
}

function quietTask(executable, args) {
  var task = $.NSTask.alloc.init;
  task.launchPath = executable;
  task.arguments = args;
  task.standardInput = task.standardOutput = task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
  return task;
}

function startSourceAgent() {
  // Give existing login jobs the first refresh interval. Never take over an
  // occupied port, even if its credentials are missing or belong to another user.
  var root = sourceRoot;
  sourceRoot = null;
  try {
    var files = $.NSFileManager.defaultManager;
    if (!files.isExecutableFileAtPath(nodePath) ||
        !files.fileExistsAtPath(root + '/packages/agent/src/index.ts') ||
        !files.fileExistsAtPath(root + '/node_modules/tsx/package.json')) return;
    var probe = quietTask('/usr/bin/nc', ['-z', '-w', '1', '127.0.0.1', '8791']);
    probe.launch;
    probe.waitUntilExit;
    if (probe.terminationStatus !== 1) return;
    var agent = quietTask(nodePath, ['--import', 'tsx', root + '/packages/agent/src/index.ts']);
    agent.currentDirectoryPath = root;
    agent.launch;
  } catch (_) { /* Keep the menu available for an externally started Agent. */ }
}

function connectToServer() {
  if (!current || (connectTask && connectTask.isRunning)) return;
  try {
    var files = $.NSFileManager.defaultManager;
    if (!nodePath || !connectScript || !files.isExecutableFileAtPath(nodePath) ||
        !files.fileExistsAtPath(connectScript) ||
        !files.fileExistsAtPath(connectScript.replace(/Connect\.command$/, 'connect.mjs'))) throw Error();
    connectTask = quietTask('/bin/sh', [connectScript, '--menu', nodePath]);
    connectTask.launch;
    switchItem.enabled = connectItem.enabled = false;
  } catch (_) {
    connectTask = null;
    var alert = $.NSAlert.alloc.init;
    alert.messageText = name;
    alert.informativeText = strings.helperFailed;
    alert.addButtonWithTitle(strings.ok);
    alert.runModal;
  }
}

function copyConnectionCode() {
  if (!current || current.connected !== true) return;
  if (copyTimer) { copyTimer.invalidate; clearCopy(); }
  var failure = strings.copyFailed;
  try {
    var reply = localRequest(true);
    if (reply && reply.unsupported) failure = strings.upgrade;
    if (!reply || !reply.ok || typeof reply.code !== 'string' ||
        !/^(?:aiomne|wss?):\/\/[^\s/?#@\\]+(?:\/[^\s?#\\]*)?\?[^\s#]+$/.test(reply.code) ||
        !/[?&]room=[^&]+/.test(reply.code) || !/[?&]token=[^&]+/.test(reply.code)) throw Error();
    var board = $.NSPasteboard.generalPasteboard;
    board.clearContents;
    if (!board.setStringForType(reply.code, $.NSPasteboardTypeString)) throw Error();
  } catch (_) {
    var alert = $.NSAlert.alloc.init;
    alert.messageText = name;
    alert.informativeText = failure;
    alert.addButtonWithTitle(strings.ok);
    alert.runModal;
    return;
  }
  // The menu closes when clicked. Briefly show a checkmark on the menu bar.
  copyTimer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(3, actions, 'clearCopy:', null, false);
  statusItem.button.image = null;
  statusItem.button.title = '✓';
  renderStatus();
}

function clearCopy() {
  copyTimer = null;
  statusItem.button.title = ringImage ? '' : name;
  if (ringImage) statusItem.button.image = ringImage;
  renderStatus();
}

function webURL(hub) {
  // Preserve only the scheme, host and optional port. Never copy credentials.
  var match = /^(wss?|https?):\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?(?:[/?#]|$)/i.exec(hub || '');
  if (!match) return '';
  return (/s$/i.test(match[1]) ? 'https://' : 'http://') + match[2] + (match[3] || '') + '/';
}

function refresh() {
  if (agentParent && ($.getppid() !== agentParent || $.NSFileManager.defaultManager.fileExistsAtPath(plist))) {
    nativeApp.terminate(null);
    return;
  }
  // Leave the full client's own icon in charge while it is running.
  try {
    // JXA can return the count as a string, including the truthy value "0".
    var packaged = Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.aiomne.desktop').count) > 0 ||
      Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier('dev.aiomne.desktop').count) > 0;
    if (statusItem.visible !== !packaged) statusItem.visible = !packaged;
  } catch (_) { /* The menu can still be used without Launch Services. */ }
  syncLanguage();
  try { current = localRequest(false); } catch (_) { current = null; }
  if (current) {
    sourceRoot = null;
    // Older agents could only start with a configured server. Retain the
    // last known state during a local restart to avoid offering setup again.
    hasServer = current.configured !== false;
  }
  if (sourceRoot && startupPending) startSourceAgent();
  startupPending = true;
  webAddress = current && current.configured !== false ? webURL(current.hub) : '';
  openItem.enabled = Boolean(webAddress);
  renderStatus();
}

function renderStatus() {
  statusLine.title = !current ? (sourceRoot ? strings.starting : strings.waiting)
    : current.connected ? strings.connected : current.configured === false ? strings.setup : strings.connecting;
  modeLine.title = current ? String(current.name || name).slice(0, 48) + ' · ' + (strings.modes[current.mode] || strings.unknown) : strings.offline;
  var canConnect = !!current && (!connectTask || !connectTask.isRunning);
  connectItem.hidden = hasServer;
  connectItem.enabled = !hasServer && canConnect;
  serverItem.hidden = !hasServer;
  serverItem.enabled = hasServer && !!current;
  serverHost.title = webAddress ? webAddress.replace(/^https?:\/\//, '').slice(0, -1) : '';
  serverHost.hidden = !webAddress;
  switchItem.enabled = hasServer && canConnect;
  copyItem.enabled = !!current && current.connected === true;
  copyItem.title = copyTimer ? strings.copied : strings.copy;
  statusItem.button.toolTip = name + ' · ' + (copyTimer ? strings.copied : ObjC.unwrap(statusLine.title));
}

function run(argv) {
  if (argv[0] === '--agent') {
    ObjC.bindFunction('getppid', ['int', []]);
    agentParent = Number(argv[1]);
    if (!agentParent || $.getppid() !== agentParent) return;
    nodePath = argv[2];
    connectScript = argv[3];
  } else if (argv[0] === '--installed') {
    nodePath = argv[1];
    connectScript = argv[2];
    sourceRoot = argv[3];
  }
  nativeApp = $.NSApplication.sharedApplication;
  nativeApp.setActivationPolicy(1); // Accessory: no Dock window or focus steal.
  ObjC.registerSubclass({
    name: 'AIOMenuActions',
    superclass: 'NSObject',
    methods: {
      'update:': { types: ['void', ['id']], implementation: function () { refresh(); } },
      'connectToServer:': { types: ['void', ['id']], implementation: connectToServer },
      'copyConnectionCode:': { types: ['void', ['id']], implementation: copyConnectionCode },
      'clearCopy:': { types: ['void', ['id']], implementation: clearCopy },
      'chooseLanguage:': { types: ['void', ['id']], implementation: chooseLanguage },
      'openConsole:': { types: ['void', ['id']], implementation: function () {
        if (webAddress) $.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(webAddress));
      } },
      'closeMenu:': { types: ['void', ['id']], implementation: function () { nativeApp.terminate(null); } }
    }
  });
  actions = $.AIOMenuActions.alloc.init;
  statusItem = $.NSStatusBar.systemStatusBar.statusItemWithLength(-1); // NSVariableStatusItemLength
  statusItem.button.title = name;
  try {
    var ring = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription('circle.circle', name);
    if (ring && ring.isValid) {
      ring.template = true;
      statusItem.button.image = ring;
      ringImage = ring;
      statusItem.button.title = '';
    }
  } catch (_) { /* Keep a readable title if SF Symbols is unavailable. */ }
  menu = $.NSMenu.alloc.initWithTitle(name);
  menu.autoenablesItems = false;
  item(name);
  statusLine = item('');
  modeLine = item('');
  menu.addItem($.NSMenuItem.separatorItem);
  connectItem = item('', 'connectToServer:');
  serverItem = item('');
  serverMenu = $.NSMenu.alloc.initWithTitle('');
  serverMenu.autoenablesItems = false;
  serverItem.submenu = serverMenu;
  serverHost = item('', null, serverMenu);
  switchItem = item('', 'connectToServer:', serverMenu);
  serverMenu.addItem($.NSMenuItem.separatorItem);
  copyItem = item('', 'copyConnectionCode:', serverMenu);
  copyWarning = item('', null, serverMenu);
  openItem = item('', 'openConsole:');
  refreshItem = item('', 'update:');
  languageItem = item('');
  languageItem.enabled = true;
  languageMenu = $.NSMenu.alloc.initWithTitle('');
  languageMenu.autoenablesItems = false;
  languageItem.submenu = languageMenu;
  ['', '简体中文', '繁體中文', 'English'].forEach(function (label, i) {
    var entry = item(label, 'chooseLanguage:', languageMenu);
    entry.tag = i;
    languageChoices.push(entry);
  });
  languageWarning = item('');
  languageWarning.hidden = true;
  menu.addItem($.NSMenuItem.separatorItem);
  quitItem = item('', 'closeMenu:');
  statusItem.menu = menu;
  refresh();
  timer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(5, actions, 'update:', null, true);
  nativeApp.run;
}
