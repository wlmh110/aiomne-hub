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
var overviewItem, overview, overviewOnly, lastCheck;
var permissionsItem, trayModes, changingMode = false;
var modes = ['plan', 'edit', 'bypass'];
var preference, locale, strings;
var languageFile = home + '/.aiomne/language.txt';
var languages = ['system', 'zh-CN', 'zh-TW', 'en'];
var translations = {
  'zh-CN': {
    overview: '本机概览', device: '设备名称', hub: '服务器', room: '房间', version: 'Agent 版本',
    permissions: '本机权限', encryption: '端到端加密', on: '已开启', off: '未开启',
    changeMode: '更改权限…', cancel: '取消', applyMode: '确认切换',
    confirmMode: '切换到“{mode}”吗？',
    modeNotice: 'AI 工具仍按自身权限执行任务。请仅在信任此房间的所有用户时启用。选择会保存到本机，已配置的 Agent 将重新连接。',
    modeChanged: '设备、服务器或权限已经变化。请核对当前状态后重试。',
    modeFailed: '无法确认权限已切换。请刷新本机概览，核对当前权限。',
    checked: '上次检查', automatic: '每 5 秒刷新', reload: '刷新',
    access: {
      plan: '远程用户可以查看文件和 AI 会话，无法写入文件、运行命令或发送消息。',
      edit: '可操作 AI 会话，读写或删除文件。不能直接执行命令、使用终端或控制进程和服务。',
      legacyEdit: '编辑模式仍可能允许运行命令和控制系统。请更新并重启本机后台程序以启用限制。',
      bypass: '除编辑权限外，还可执行任意命令、使用终端、控制进程和服务。'
    },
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
    overview: '本機概覽', device: '裝置名稱', hub: '伺服器', room: '房間', version: 'Agent 版本',
    permissions: '本機權限', encryption: '端對端加密', on: '已開啟', off: '未開啟',
    changeMode: '更改權限…', cancel: '取消', applyMode: '確認切換',
    confirmMode: '切換到「{mode}」嗎？',
    modeNotice: 'AI 工具仍會依自身權限執行任務。請僅在信任此房間的所有使用者時啟用。選擇會儲存在本機，已設定的 Agent 將重新連線。',
    modeChanged: '裝置、伺服器或權限已變更。請核對目前狀態後再試。',
    modeFailed: '無法確認權限已切換。請重新整理本機概覽，查看目前的權限。',
    checked: '上次檢查', automatic: '每 5 秒重新整理', reload: '重新整理',
    access: {
      plan: '遠端使用者可以查看檔案和 AI 對話，無法寫入檔案、執行指令或傳送訊息。',
      edit: '可操作 AI 對話，讀寫或刪除檔案。無法直接執行指令、使用終端機或控制程序和服務。',
      legacyEdit: '編輯模式仍可能允許執行指令和控制系統。請更新並重新啟動本機背景程式以啟用限制。',
      bypass: '除編輯權限外，還可執行任意指令、使用終端機、控制程序和服務。'
    },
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
    overview: 'Device overview', device: 'Device name', hub: 'Server', room: 'Room', version: 'Agent version',
    permissions: 'Local permissions', encryption: 'End-to-end encryption', on: 'Enabled', off: 'Disabled',
    changeMode: 'Change permissions…', cancel: 'Cancel', applyMode: 'Switch mode',
    confirmMode: 'Switch to {mode}?',
    modeNotice: 'AI tools retain their own permissions. Only proceed if you trust everyone in this room. The Agent saves this choice locally and reconnects if configured.',
    modeChanged: 'The device, server or permissions changed. Check the current status and try again.',
    modeFailed: 'Could not confirm the change. Refresh the device overview to check the current permissions.',
    checked: 'Last checked', automatic: 'Refreshes every 5 seconds', reload: 'Refresh',
    access: {
      plan: 'Remote users can read files and AI sessions. They cannot write files, run commands or send messages.',
      edit: 'Manage AI chats and read, write or delete files. No direct commands, terminal access or control of processes and services.',
      legacyEdit: 'Edit may still allow commands and system control. Update and restart the local agent to restrict access.',
      bypass: 'Full access adds arbitrary commands, terminal access and control of processes and services to Edit.'
    },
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
  if (overviewOnly) return;
  overviewItem.title = strings.overview;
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

function localRequest(operation, mode) {
  if (operation === 'mode' && modes.indexOf(mode) < 0) return null;
  if (['status', 'connection-code', 'mode'].indexOf(operation) < 0) return null;
  // Keep the local token out of argv. Ignore curl config and proxies, never
  // follow redirects, and keep the response exclusively in a private pipe.
  var file = home + '/.aiomne/local-token.json';
  var text = $.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null);
  var config = JSON.parse(ObjC.unwrap(text));
  if (typeof config.token !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(config.token) ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) return null;
  var args = ['-q', '--silent', '--noproxy', '*', '--max-redirs', '0', '--max-time', '2',
    '--header', '@-', '--write-out', '\n%{http_code}'];
  if (operation !== 'status') {
    args.push('--header', 'Content-Type: application/json', '--data',
      operation === 'mode' ? JSON.stringify({ mode: mode }) : '{}');
  }
  args.push('http://127.0.0.1:' + config.port + '/' + operation);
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
  if (operation === 'connection-code' && (status === '404' || status === '405' || status === '501')) return { unsupported: true };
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
    renderStatus();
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
    var reply = localRequest('connection-code');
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

function serverLabel() {
  return webAddress ? webAddress.replace(/^https?:\/\//, '').slice(0, -1) : '';
}

function createModeMenu(context) {
  var popup = $.NSMenu.alloc.initWithTitle('');
  popup.autoenablesItems = false;
  var heading = context ? item('', null, popup) : null;
  var choices = modes.map(function (mode, index) {
    var choice = item('', 'chooseMode:', popup);
    choice.tag = index;
    return choice;
  });
  return { menu: popup, heading: heading, choices: choices };
}

function canChangeMode() {
  return !!current && modes.indexOf(current.mode) >= 0 && !changingMode &&
    (!connectTask || !connectTask.isRunning);
}

function restrictsEdit(status) {
  return !!(status && status.caps && status.caps['mode.editRestricted'] === 1);
}

function modeDescription(mode) {
  return strings.access[mode === 'edit' && !restrictsEdit(current) ? 'legacyEdit' : mode];
}

function renderModes(group) {
  var allowed = canChangeMode();
  group.menu.title = strings.permissions;
  if (group.heading) group.heading.title = strings.permissions;
  group.choices.forEach(function (choice, i) {
    var mode = modes[i];
    choice.title = strings.modes[mode];
    choice.toolTip = modeDescription(mode);
    choice.state = current && current.mode === mode ? 1 : 0;
    choice.enabled = allowed;
  });
}

function confirmMode(mode) {
  var prompt = $.NSAlert.alloc.init;
  prompt.messageText = strings.confirmMode.replace('{mode}', strings.modes[mode]);
  var host = serverLabel();
  var context = host ? host + ' · ' + String(current.room || '').replace(/[\r\n\t]/g, ' ') : strings.setup;
  prompt.informativeText = context + '\n\n' + modeDescription(mode) + '\n\n' + strings.modeNotice;
  // Make the default response safe for Return, Escape and dismissed dialogs.
  prompt.addButtonWithTitle(strings.cancel);
  prompt.addButtonWithTitle(strings.applyMode);
  nativeApp.activateIgnoringOtherApps(true);
  return Number(prompt.runModal) === 1001; // NSAlertSecondButtonReturn
}

function chooseMode(sender) {
  var next = modes[Number(sender.tag)];
  if (!next || !canChangeMode() || next === current.mode) return;
  var before = current;
  var failure;
  changingMode = true;
  try {
    if (next !== 'plan' && !confirmMode(next)) return;
    // A second overview or desktop client can change the target during a prompt.
    var latest = localRequest('status');
    if (!latest || (next === 'edit' && restrictsEdit(before) !== restrictsEdit(latest)) ||
        ['id', 'pid', 'configured', 'hub', 'room', 'mode'].some(function (key) {
      return before[key] !== latest[key];
    })) {
      failure = strings.modeChanged;
    } else {
      var reply = localRequest('mode', next);
      if (!reply || reply.mode !== next) failure = strings.modeFailed;
    }
  } catch (_) {
    failure = strings.modeFailed;
  } finally {
    changingMode = false;
    refresh();
  }
  // Never move the checkmark optimistically. Show only the reported mode.
  if (failure || !current || current.mode !== next) {
    var alert = $.NSAlert.alloc.init;
    alert.messageText = strings.permissions;
    alert.informativeText = failure || strings.modeFailed;
    alert.addButtonWithTitle(strings.ok);
    alert.runModal;
  }
}

function showModes(sender) {
  if (!overview || !canChangeMode()) return;
  overview.modes.menu.popUpMenuPositioningItemAtLocationInView(overview.modes.heading, $.NSMakePoint(0, 0), sender);
}

// The menu helper is also distributed as a single script. Use AppKit directly
// and reuse the existing /status snapshot, never /config or the connection code.
function createOverview() {
  var win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(
    $.NSMakeRect(0, 0, 544, 430), 7, 2, false); // titled, closable, miniaturizable
  win.releasedWhenClosed = false;
  win.center;
  var view = win.contentView;
  function label(x, y, width, height, size, bold) {
    var field = $.NSTextField.labelWithString('');
    field.frame = $.NSMakeRect(x, y, width, height);
    field.font = bold ? $.NSFont.boldSystemFontOfSize(size) : $.NSFont.systemFontOfSize(size);
    field.textColor = bold ? $.NSColor.labelColor : $.NSColor.secondaryLabelColor;
    field.lineBreakMode = 4; // truncate long names at the tail
    view.addSubview(field);
    return field;
  }
  function separator(y) {
    var line = $.NSBox.alloc.initWithFrame($.NSMakeRect(26, y, 492, 1));
    line.boxType = 2; // NSBoxSeparator
    view.addSubview(line);
  }
  function button(x, y, width, action) {
    var control = $.NSButton.buttonWithTitleTargetAction('', actions, action);
    control.frame = $.NSMakeRect(x, y, width, 32);
    view.addSubview(control);
    return control;
  }
  var panel = {
    window: win, rows: {},
    modes: createModeMenu(true),
    changeMode: button(342, 115, 180, 'showModes:'),
    dot: label(26, 380, 24, 27, 17, true),
    status: label(52, 376, 346, 33, 22, true),
    time: label(53, 354, 450, 20, 12, false),
    reload: button(416, 370, 106, 'update:'),
    connect: button(192, 16, 180, 'connectToServer:'),
    open: button(378, 16, 144, 'openConsole:')
  };
  view.menu = panel.modes.menu;
  panel.dot.stringValue = '●';
  separator(339);
  ['device', 'hub', 'room', 'encryption', 'version', 'permissions'].forEach(function (key, i) {
    var y = key === 'permissions' ? 119 : 303 - i * 33;
    panel.rows[key] = {
      title: label(26, y, 160, 22, 13, false),
      value: label(190, y, key === 'permissions' ? 150 : 328, 22, 14, true)
    };
  });
  separator(153);
  panel.detail = label(26, 67, 492, 44, 13, false);
  panel.detail.lineBreakMode = 0; // word wrapping
  panel.detail.maximumNumberOfLines = 2;
  panel.detail.usesSingleLineMode = false;
  separator(61);
  return panel;
}

function showOverview() {
  if (!overview) overview = createOverview();
  refresh();
  nativeApp.activateIgnoringOtherApps(true);
  overview.window.makeKeyAndOrderFront(null);
}

function renderOverview(status, canConnect) {
  var ui = overview;
  ui.window.title = name + ' · ' + strings.overview;
  ui.status.stringValue = status;
  ui.dot.textColor = !current ? $.NSColor.secondaryLabelColor
    : current.connected ? $.NSColor.systemGreenColor : $.NSColor.systemOrangeColor;
  ui.time.stringValue = strings.checked + ' ' + lastCheck + '  ·  ' + strings.automatic;
  function row(key, value) {
    var fields = ui.rows[key];
    var text = typeof value === 'string' && value ? value.replace(/[\r\n\t]/g, ' ') : '—';
    fields.title.stringValue = strings[key];
    fields.value.stringValue = text;
    fields.value.toolTip = text;
  }
  var mode = current && current.mode;
  var knownMode = modes.indexOf(mode) !== -1;
  row('device', current && current.name);
  row('hub', serverLabel());
  row('room', current && hasServer && current.room);
  row('encryption', current && hasServer && current.caps && (current.caps.e2e === 1 ? strings.on : strings.off));
  row('version', current && current.version);
  row('permissions', knownMode ? strings.modes[mode] + ' · ' + mode : current && strings.unknown);
  renderModes(ui.modes);
  ui.changeMode.title = strings.changeMode;
  ui.changeMode.enabled = canChangeMode();
  ui.detail.stringValue = knownMode ? modeDescription(mode) : current ? strings.unknown : strings.offline;
  ui.reload.title = strings.reload;
  ui.connect.title = hasServer ? strings.change : strings.connect;
  ui.connect.enabled = canConnect;
  ui.open.title = strings.open;
  ui.open.enabled = Boolean(webAddress);
}

function syncMenuVisibility() {
  // Leave the full client's own icon in charge while it is running.
  try {
    // JXA can return the count as a string, including the truthy value "0".
    var packaged = Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.aiomne.desktop').count) > 0 ||
      Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier('dev.aiomne.desktop').count) > 0;
    if (statusItem.visible !== !packaged) statusItem.visible = !packaged;
  } catch (_) { /* The menu can still be used without Launch Services. */ }
}

function refresh() {
  if (agentParent && ($.getppid() !== agentParent || $.NSFileManager.defaultManager.fileExistsAtPath(plist))) {
    nativeApp.terminate(null);
    return;
  }
  if (!overviewOnly) syncMenuVisibility();
  syncLanguage();
  try { current = localRequest('status'); } catch (_) { current = null; }
  lastCheck = new Date().toTimeString().slice(0, 8);
  if (current) {
    sourceRoot = null;
    // Older agents could only start with a configured server. Retain the
    // last known state during a local restart to avoid offering setup again.
    hasServer = current.configured !== false;
  }
  if (sourceRoot && startupPending) startSourceAgent();
  startupPending = true;
  webAddress = current && current.configured !== false ? webURL(current.hub) : '';
  renderStatus();
}

function renderStatus() {
  var status = !current ? (sourceRoot ? strings.starting : strings.waiting)
    : current.connected ? strings.connected : current.configured === false ? strings.setup : strings.connecting;
  var canConnect = !!current && (!connectTask || !connectTask.isRunning);
  if (overview) renderOverview(status, canConnect);
  if (overviewOnly) return;
  permissionsItem.title = strings.permissions;
  permissionsItem.enabled = canChangeMode();
  renderModes(trayModes);
  openItem.enabled = Boolean(webAddress);
  statusLine.title = status;
  modeLine.title = current ? String(current.name || name).slice(0, 48) + ' · ' + (strings.modes[current.mode] || strings.unknown) : strings.offline;
  connectItem.hidden = hasServer;
  connectItem.enabled = !hasServer && canConnect;
  serverItem.hidden = !hasServer;
  serverItem.enabled = hasServer && !!current;
  serverHost.title = serverLabel();
  serverHost.hidden = !webAddress;
  switchItem.enabled = hasServer && canConnect;
  copyItem.enabled = !!current && current.connected === true;
  copyItem.title = copyTimer ? strings.copied : strings.copy;
  statusItem.button.toolTip = name + ' · ' + (copyTimer ? strings.copied : ObjC.unwrap(statusLine.title));
}

function run(argv) {
  overviewOnly = argv[0] === '--overview';
  if (argv[0] === '--agent') {
    ObjC.bindFunction('getppid', ['int', []]);
    agentParent = Number(argv[1]);
    if (!agentParent || $.getppid() !== agentParent) return;
    nodePath = argv[2];
    connectScript = argv[3];
  } else if (overviewOnly || argv[0] === '--installed') {
    nodePath = argv[1];
    connectScript = argv[2];
    if (!overviewOnly) sourceRoot = argv[3];
  }
  nativeApp = $.NSApplication.sharedApplication;
  nativeApp.setActivationPolicy(1); // Accessory: no Dock window or focus steal.
  ObjC.registerSubclass({
    name: 'AIOMenuActions',
    superclass: 'NSObject',
    methods: {
      'showOverview:': { types: ['void', ['id']], implementation: showOverview },
      'showModes:': { types: ['void', ['id']], implementation: showModes },
      'chooseMode:': { types: ['void', ['id']], implementation: chooseMode },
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
  if (overviewOnly) {
    showOverview();
    $.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
      actions, 'closeMenu:', $.NSWindowWillCloseNotification, overview.window);
  } else {
    createMenu();
    refresh();
  }
  timer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(5, actions, 'update:', null, true);
  nativeApp.run;
}

function createMenu() {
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
  overviewItem = item('', 'showOverview:');
  permissionsItem = item('');
  trayModes = createModeMenu(false);
  permissionsItem.submenu = trayModes.menu;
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
  statusItem.button.menu = menu;
}
